import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { archived } from "../src/dispatch/archive.js";
import { issueSwap, swapAudit, swapTrace, verifySwap } from "../src/custody/swap.js";
import { swapScenario, sealingDocument, releasesDocument, transferDocument, swapRequestDocument, swapCatalog } from "./swap-support.js";

test("swap approves only the component class barred by the transfer inspection and books the spare from moved mass", async t => {
  const scenario = await swapScenario();
  t.after(scenario.f.close);
  const audit = await scenario.run(55);

  assert.equal(audit.state, "approved");
  assert.equal(audit.book, "Slate");
  assert.deepEqual(audit.blockers, []);

  const byObject = new Map(audit.pieces.map(row => [row.object, row]));
  const brick = byObject.get("Brick")!;
  const dish = byObject.get("Dish")!;

  // The masonry piece is outside BoxN's ceramic-only restriction and moves.
  assert.deepEqual([brick.kind, brick.role, brick.decision, brick.filedCrate, brick.filedSeal],
    ["masonry", "moved", "moved", "BoxN", "TieN"]);
  assert.equal(brick.releaseId, "Release-BoxS-Masonry");
  assert.equal(brick.seal, "TieS-New");
  assert.equal(brick.certificateId, "Seal-BoxS-1");
  assert.ok(brick.evidence);

  // The ceramic sibling is allowed in the original crate and is not cascaded into the swap,
  // even though the lender listed both objects in the request.
  assert.deepEqual([dish.kind, dish.role, dish.decision, dish.filedCrate, dish.filedSeal, dish.reasons],
    ["ceramic", "retained", "not_moved", "BoxN", "TieN", ["within_transfer_restriction"]]);
  assert.equal(dish.seal, undefined);

  assert.deepEqual(audit.move, {
    objects: ["Brick"], mass: 500, seal: "TieS-New",
    releaseId: "Release-BoxS-Masonry", certificateIds: ["Seal-BoxS-1"],
  });
  assert.deepEqual(audit.retained, { objects: ["Dish"], mass: 500, crate: "BoxN", seal: "TieN" });

  // The spare bay is chosen from the 500 g actually carried by BoxS: Small (max 700) now passes,
  // whereas the whole-book 1000 g would have failed mass there.
  assert.equal(audit.location?.state, "scheduled");
  assert.equal(audit.location?.mass, 500);
  assert.deepEqual(audit.location?.attempts.map(row => [row.placement.bay, row.status]), [
    ["Outside", "wrong_destination"], ["Small", "scheduled"],
  ]);
  assert.deepEqual(audit.location?.chosen, { bay: "Small", from: 60, to: 72 });

  // The original register's frozen placement is echoed but never rewritten.
  assert.deepEqual(audit.originalLocation, { request: "SlateDelivery", state: "scheduled",
    chosen: { bay: "Main", from: 51, to: 63 } });

  // Same-model sibling crate and the expired old authorization are explicitly distinguished.
  assert.deepEqual(audit.identity.sameModelCrates, ["BoxS2"]);
  const distinguishedRefs = audit.distinguished.map(row => [row.kind, row.ref, row.reason]);
  assert.ok(distinguishedRefs.some(([kind, ref]) => kind === "same_model_crate" && ref === "catalog:BoxS2"));
  assert.ok(distinguishedRefs.some(([kind, ref]) => kind === "same_model_crate" && ref === "Release-BoxS2-Masonry"));
  assert.ok(distinguishedRefs.some(([kind, ref, reason]) =>
    kind === "stale_authorization" && ref === "Release-BoxS-Old" && reason.includes("authorization_expired")));
  assert.ok(distinguishedRefs.some(([kind, ref]) => kind === "other_crate_sealing" && ref === "Seal-BoxS2-1"));

  // The signed handoff itself is unchanged: both original pieces remain filed in BoxN.
  const handoff = await archived(scenario.paths.report);
  assert.deepEqual(handoff.report.checked[0].items.map(row => [row.object, row.state, row.filedCrate]), [
    ["Brick", "accepted", "BoxN"], ["Dish", "accepted", "BoxN"],
  ]);
});

test("new independent sealing can arrive after the transfer inspection: pending first, approved later", async t => {
  const scenario = await swapScenario();
  t.after(scenario.f.close);

  const pending = await scenario.run(48);
  assert.equal(pending.state, "sealing_pending");
  assert.equal(pending.sealing.state, "pending");
  assert.deepEqual(pending.sealing.missing, ["Brick"]);
  assert.equal(pending.location, null);
  assert.equal(pending.move.seal, null);
  assert.deepEqual(pending.move.objects, ["Brick"]);
  // Feasibility was already judged from actual components and the valid release.
  assert.equal(pending.pieces.find(row => row.object === "Brick")?.releaseId, "Release-BoxS-Masonry");

  const approved = await scenario.run(55);
  assert.equal(approved.state, "approved");
  assert.equal(approved.sealing.state, "complete");
  assert.equal(approved.location?.chosen?.bay, "Small");
});

test("a same-model other crate or an old authorization cannot be substituted for the approved spare", async t => {
  const scenario = await swapScenario();
  t.after(scenario.f.close);

  // Only the expired BoxS authorization remains; the valid grant belongs to BoxS2.
  await scenario.f.json("releases.json", {
    format: "loan-crate-releases/1",
    releases: [releasesDocument().releases[1]],
  });
  const blocked = await scenario.run(55);
  assert.equal(blocked.state, "blocked");
  assert.ok(blocked.blockers.some(reason => reason.startsWith("release:Brick:authorization_expired")));
  assert.equal(blocked.move.objects.length, 0);
  assert.ok(blocked.distinguished.some(row => row.ref === "Release-BoxS-Old" && row.kind === "stale_authorization"));

  // A superseded authorization is rejected even if its window still looks open.
  await scenario.f.json("releases.json", {
    format: "loan-crate-releases/1",
    releases: [{
      id: "Release-BoxS-Revoked", crate: "BoxS", model: "CR-200", owner: "North",
      kinds: ["masonry"], from: 30, to: 240, minute: 38, state: "superseded",
    }],
  });
  const superseded = await scenario.run(55);
  assert.equal(superseded.state, "blocked");
  assert.ok(superseded.blockers.some(reason => reason.includes("authorization_superseded")));

  // Pointing the request at the same-model sibling works only with that sibling's own
  // release and sealing — identity is the crate id, not the model code.
  await scenario.f.json("releases.json", releasesDocument());
  await scenario.f.json("swap-request.json", swapRequestDocument(scenario.handoff, { targetCrate: "BoxS2" }));
  const sibling = await scenario.run(55);
  assert.equal(sibling.state, "approved");
  assert.equal(sibling.target.crate, "BoxS2");
  assert.equal(sibling.move.seal, "TieS2");
  assert.equal(sibling.move.certificateIds[0], "Seal-BoxS2-1");
  assert.equal(sibling.location?.chosen?.bay, "Small");
  assert.ok(sibling.distinguished.some(row => row.kind === "other_crate_sealing" && row.ref === "Seal-BoxS-1"));
});

test("sealing bound to another book proof or conflicting seals cannot approve the swap", async t => {
  const scenario = await swapScenario();
  t.after(scenario.f.close);

  await scenario.f.json("sealing.json", sealingDocument(scenario.f.stamp.proof));
  const wrongProof = await scenario.run(55);
  assert.equal(wrongProof.state, "sealing_pending");
  assert.equal(wrongProof.sealing.state, "pending");
  assert.ok(wrongProof.distinguished.some(row => row.kind === "proof_mismatch" && row.ref === "Seal-BoxS-1"));

  const conflicting = sealingDocument(scenario.slateProof);
  conflicting.certificates.push({
    id: "Seal-BoxS-OldTry", book: "Slate", crate: "BoxS", seal: "TieS-Old", authority: "North-Seal",
    minute: 50, proof: scenario.slateProof, objects: ["Brick"], state: "confirmed",
  });
  await scenario.f.json("sealing.json", conflicting);
  const conflict = await scenario.run(55);
  assert.equal(conflict.state, "blocked");
  assert.equal(conflict.sealing.state, "conflicting");
  assert.ok(conflict.blockers.includes("sealing_conflict"));
});

test("spare capacity is measured against the moved pieces only", async t => {
  const scenario = await swapScenario();
  t.after(scenario.f.close);
  const catalog = swapCatalog();
  for (const crate of catalog.crates) {
    if (crate.crate === "BoxS") {
      crate.capacity = 400;
    }
  }
  await scenario.f.json("catalog.json", catalog);
  const tooSmall = await scenario.run(55);
  assert.equal(tooSmall.state, "blocked");
  assert.ok(tooSmall.blockers.includes("spare_capacity"));
  assert.ok(tooSmall.pieces.find(row => row.object === "Brick")!.reasons.includes("spare_capacity"));
});

test("a transfer inspection for an unregistered crate blocks the approval", async t => {
  const scenario = await swapScenario();
  t.after(scenario.f.close);
  await scenario.f.json("transfer.json", transferDocument({ crate: "BoxGhost" }));
  const audit = await scenario.run(55);
  assert.equal(audit.state, "blocked");
  assert.ok(audit.blockers.includes("transfer_crate_not_in_handoff"));
});

test("object-scoped restrictions and releases work without catalog component kinds", async t => {
  const catalog = swapCatalog();
  for (const piece of catalog.loans[0].pieces) {
    delete piece.kind;
  }
  const scenario = await swapScenario({ catalog });
  t.after(scenario.f.close);
  await scenario.f.json("transfer.json", transferDocument({ allowedKinds: [], allowedObjects: ["Dish"] }));
  await scenario.f.json("releases.json", {
    format: "loan-crate-releases/1",
    releases: [{
      id: "Release-BoxS-Brick", crate: "BoxS", model: "CR-200", owner: "North",
      objects: ["Brick"], from: 30, to: 240, minute: 38, state: "active",
    }],
  });
  const audit = await scenario.run(55);
  assert.equal(audit.state, "approved");
  assert.equal(audit.pieces.find(row => row.object === "Brick")?.decision, "moved");
  assert.equal(audit.pieces.find(row => row.object === "Dish")?.decision, "not_moved");
  assert.equal(audit.move.seal, "TieS-New");
  assert.equal(audit.location?.chosen?.bay, "Small");
});

test("issued swap approval replays, verifies and retrieves the exact original packing frame", async t => {
  const scenario = await swapScenario();
  t.after(scenario.f.close);
  const out = scenario.f.path("swap-audit.json");
  const envelope = await issueSwap({ ...scenario.paths, cutoff: 55 }, out);
  assert.equal(envelope.audit.state, "approved");
  const verified = await verifySwap(scenario.paths, out);
  assert.equal(verified.verified, true);
  assert.equal(verified.checksum, envelope.checksum);

  const evidence = await swapTrace(out, scenario.paths.report, scenario.paths.inventory, "Brick");
  const original = await readFile(scenario.f.path("north.book"));
  assert.deepEqual(Buffer.from(evidence.originalBase64, "base64"),
    original.subarray(evidence.span.start, evidence.span.end));
  const frame = Buffer.from(evidence.originalBase64, "base64").toString("utf8");
  const payload = JSON.parse(frame.slice(frame.indexOf(":") + 1));
  assert.equal(payload.type, "piece");
  assert.equal(payload.object, "Brick");
  assert.equal(payload.crate, "BoxN");
  assert.equal(payload.seal, "TieN");
  assert.equal(evidence.adoptedSeal, "TieS-New");

  // Tampering with the signed envelope is rejected.
  const tampered = JSON.parse(await readFile(out, "utf8"));
  tampered.audit.state = "blocked";
  await writeFile(out, JSON.stringify(tampered));
  await assert.rejects(() => verifySwap(scenario.paths, out), /checksum/);
});

test("a signed swap approval cannot be replayed after evidence or handoff binding changes", async t => {
  const scenario = await swapScenario();
  t.after(scenario.f.close);
  const out = scenario.f.path("swap-replay.json");
  await issueSwap({ ...scenario.paths, cutoff: 55 }, out);
  assert.equal((await verifySwap(scenario.paths, out)).verified, true);

  // Change the sealing evidence after signing: replay must reproduce a different audit.
  const changed = sealingDocument(scenario.slateProof);
  changed.certificates.push({
    id: "Seal-BoxS-Late", book: "Slate", crate: "BoxS", seal: "TieS-Late", authority: "North-Seal",
    minute: 54, proof: scenario.slateProof, objects: ["Brick"], state: "confirmed",
  });
  await scenario.f.json("sealing.json", changed);
  await assert.rejects(() => verifySwap(scenario.paths, out), /cannot be reproduced/);

  // A request bound to a different handoff checksum is rejected before any decision.
  await scenario.f.json("swap-request.json", swapRequestDocument("0".repeat(64)));
  await assert.rejects(() => scenario.run(55), /bound to another handoff/);
});

test("swap CLI issues, verifies and traces through the workbench command line", async t => {
  const scenario = await swapScenario();
  t.after(scenario.f.close);
  const baseArgs = ["dist/src/cli.js", "swap",
    "--report", scenario.paths.report, "--catalog", scenario.paths.catalog,
    "--request", scenario.paths.request, "--transfer", scenario.paths.transfer,
    "--releases", scenario.paths.releases, "--sealing", scenario.paths.sealing,
    "--plan", scenario.paths.plan, "--at", "55"];
  const preview = spawnSync(process.execPath, baseArgs, { encoding: "utf8", cwd: "/workspace" });
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).state, "approved");

  const out = scenario.f.path("cli-swap.json");
  const issueArgs = ["dist/src/cli.js", "issue-swap",
    "--report", scenario.paths.report, "--catalog", scenario.paths.catalog,
    "--request", scenario.paths.request, "--transfer", scenario.paths.transfer,
    "--releases", scenario.paths.releases, "--sealing", scenario.paths.sealing,
    "--plan", scenario.paths.plan, "--at", "55", "--out", out];
  const issue = spawnSync(process.execPath, issueArgs, { encoding: "utf8", cwd: "/workspace" });
  assert.equal(issue.status, 0, issue.stderr);
  assert.equal(JSON.parse(issue.stdout).audit.state, "approved");

  const verify = spawnSync(process.execPath, ["dist/src/cli.js", "verify-swap",
    "--report", scenario.paths.report, "--catalog", scenario.paths.catalog,
    "--request", scenario.paths.request, "--transfer", scenario.paths.transfer,
    "--releases", scenario.paths.releases, "--sealing", scenario.paths.sealing,
    "--plan", scenario.paths.plan, "--out", out], { encoding: "utf8", cwd: "/workspace" });
  assert.equal(verify.status, 0, verify.stderr);
  assert.deepEqual(JSON.parse(verify.stdout), { verified: true, checksum: JSON.parse(issue.stdout).checksum });

  const trace = spawnSync(process.execPath, ["dist/src/cli.js", "swap-trace",
    "--swap", out, "--report", scenario.paths.report, "--inventory", scenario.paths.inventory,
    "--object", "Brick"], { encoding: "utf8", cwd: "/workspace" });
  assert.equal(trace.status, 0, trace.stderr);
  const traced = JSON.parse(trace.stdout);
  assert.equal(traced.adoptedSeal, "TieS-New");
  assert.match(Buffer.from(traced.originalBase64, "base64").toString(), /Brick/);

  const badFlag = spawnSync(process.execPath, [...baseArgs, "--unknown", "x"], { encoding: "utf8", cwd: "/workspace" });
  assert.equal(badFlag.status, 1);
  assert.match(badFlag.stderr, /unrecognized/);
});

test("bundled dossier mode produces the same audit", async t => {
  const scenario = await swapScenario();
  t.after(scenario.f.close);
  const dossier = scenario.f.path("dossier.json");
  await scenario.f.json("dossier.json", {
    format: "loan-swap-dossier/1",
    request: JSON.parse(await readFile(scenario.paths.request, "utf8")),
    transfer: JSON.parse(await readFile(scenario.paths.transfer, "utf8")),
    releases: JSON.parse(await readFile(scenario.paths.releases, "utf8")),
    sealing: JSON.parse(await readFile(scenario.paths.sealing, "utf8")),
    plan: JSON.parse(await readFile(scenario.paths.plan, "utf8")),
  });
  const audit = await swapAudit({
    report: scenario.paths.report, catalog: scenario.paths.catalog, dossier, cutoff: 55,
  });
  assert.equal(audit.state, "approved");
  assert.equal(audit.location?.chosen?.bay, "Small");
});
