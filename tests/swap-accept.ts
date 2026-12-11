import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { issueSwap, swapTrace, verifySwap } from "../src/custody/swap.js";
import { swapScenario } from "./swap-support.js";

// End-to-end demonstration of the transfer-point crate substitution workflow:
// transfer restriction -> per-component eligibility -> spare authorization ->
// independent sealing arrival -> spare-only storage location -> signed approval
// -> replay verification -> retrieval of the exact original packing frame.
const scenario = await swapScenario();
try {
  const pending = await scenario.run(48);
  assert.equal(pending.state, "sealing_pending");

  const audit = await scenario.run(55);
  assert.equal(audit.state, "approved");
  assert.deepEqual(audit.move.objects, ["Brick"]);
  assert.equal(audit.move.mass, 500);
  assert.equal(audit.move.seal, "TieS-New");
  assert.deepEqual(audit.location?.chosen, { bay: "Small", from: 60, to: 72 });
  assert.deepEqual(audit.retained.objects, ["Dish"]);
  assert.deepEqual(audit.originalLocation?.chosen, { bay: "Main", from: 51, to: 63 });
  assert.ok(audit.distinguished.some(row => row.ref === "Release-BoxS-Old"));
  assert.ok(audit.distinguished.some(row => row.ref === "BoxS2" || row.ref === "catalog:BoxS2"));

  const archive = scenario.f.path("swap-approval.json");
  const issued = await issueSwap({ ...scenario.paths, cutoff: 55 }, archive);
  const replay = await verifySwap(scenario.paths, archive);
  assert.equal(replay.verified, true);
  assert.equal(replay.checksum, issued.checksum);

  const trace = await swapTrace(archive, scenario.paths.report, scenario.paths.inventory, "Brick");
  const original = await readFile(scenario.f.path("north.book"));
  assert.deepEqual(Buffer.from(trace.originalBase64, "base64"),
    original.subarray(trace.span.start, trace.span.end));
  const frame = Buffer.from(trace.originalBase64, "base64").toString("utf8");
  const packed = JSON.parse(frame.slice(frame.indexOf(":") + 1));
  assert.equal(packed.crate, "BoxN");
  assert.equal(trace.adoptedSeal, "TieS-New");

  console.log(JSON.stringify({
    swap: "Slate",
    pendingAt48: pending.state,
    approvedAt55: audit.state,
    moved: audit.move,
    retained: audit.retained.objects,
    spareLocation: audit.location?.chosen,
    untouchedOriginalLocation: audit.originalLocation?.chosen,
    distinguished: audit.distinguished.map(row => row.ref),
    replayVerified: replay.verified,
    originalFrameVerified: true,
  }, null, 2));
} finally {
  await scenario.f.close();
}
