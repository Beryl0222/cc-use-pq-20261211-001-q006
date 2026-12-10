import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { issue, preview, trace, verify } from "../src/dispatch/archive.js";
import { unloading } from "../src/custody/unloading.js";
import { catalog, fixture, piece, receipt, source } from "./fixtures.js";

const siteCheck = { inspection: "SiteCheck", crate: "BoxN", objects: ["Brick"], minute: 20 };

function spareCatalog() {
  const scope = catalog();
  scope.crates.push({ crate: "BoxS", seal: "TieS", owner: "North", capacity: 900, model: "M7" });
  return scope;
}

test("a released spare carries its part once independent sealing arrives, leaving the rest of the book alone", async t => {
  const data = await fixture();
  t.after(data.close);
  await data.json("catalog.json", spareCatalog());
  const swapped = source("Slate", "North", 16, [piece("Dish", "BoxS", "TieS"), piece("Brick", "BoxN", "TieN", 2)]);
  await writeFile(data.path("north.book"), swapped.file);
  await data.json("receipts.json", {
    receipts: [
      receipt("NorthAccepted", "Slate", "BoxN", "TieN", swapped.proof),
      { ...receipt("SpareSealed", "Slate", "BoxS", "TieS", swapped.proof), minute: 33 },
      data.checks[1],
    ],
    inspections: [siteCheck],
    releases: [{ release: "SpareRelease", book: "Slate", object: "Dish", crate: "BoxS", minute: 21 }],
  });
  // The spare's sealing certificate is still on its way: no bay is consumed yet.
  const pending = await preview(data.inputs, 32);
  assert.equal(pending.checked[0].state, "receipts_held");
  assert.deepEqual(pending.checked[0].crates.map(row => [row.crate, row.inspection.state]), [
    ["BoxN", "confirmed"], ["BoxS", "missing"],
  ]);
  assert.equal(pending.schedule[0].state, "not_ready");
  assert.equal(pending.schedule[1].chosen!.from, 59);

  const archive = data.path("archive.json");
  const frozen = await issue(data.inputs, 35, archive);
  const [slate] = frozen.report.checked;
  assert.equal(slate.state, "ready");
  assert.deepEqual(slate.items.map(row => [row.object, row.state, row.carrier ?? null]), [
    ["Brick", "accepted", null], ["Dish", "accepted", "BoxS"],
  ]);
  assert.deepEqual(slate.crates, [
    { crate: "BoxN", total: 500, inspection: { state: "confirmed", witness: ["NorthAccepted"] } },
    { crate: "BoxS", total: 500, inspection: { state: "confirmed", witness: ["SpareSealed"] } },
  ]);
  assert.equal(frozen.report.schedule[0].chosen!.bay, "Main");
  assert.equal(frozen.report.schedule[0].chosen!.from, 51);
  assert.equal(frozen.report.schedule[1].chosen!.from, 63);
  assert.equal((await verify(data.inputs, archive)).verified, true);
  // The receiver can reopen the exact original frame approved for the spare crate.
  const dish = await trace(archive, data.inputs.inventory, "Slate", "Dish");
  const original = Buffer.from(dish.originalBase64, "base64").toString();
  assert.match(original, /"crate":"BoxS"/);
  assert.match(original, /"seal":"TieS"/);
});

test("a transfer-point restriction holds parts not cleared for the original crate", async t => {
  const data = await fixture();
  t.after(data.close);
  await data.json("receipts.json", { receipts: data.checks, inspections: [siteCheck] });
  const held = await preview(data.inputs, 35);
  assert.equal(held.checked[0].state, "objects_held");
  assert.deepEqual(held.checked[0].items.map(row => [row.object, row.state]), [
    ["Brick", "accepted"], ["Dish", "restricted"],
  ]);
  assert.deepEqual(held.checked[0].crates.map(row => [row.crate, row.total]), [["BoxN", 1000]]);
  assert.equal(held.schedule[0].state, "not_ready");
  assert.equal(held.schedule[1].chosen!.from, 59);
  // A contradictory copy of the same finding clears nothing, not even previously cleared parts.
  await data.json("receipts.json", {
    receipts: data.checks,
    inspections: [siteCheck, { ...siteCheck, objects: ["Brick", "Dish"] }],
  });
  const disputed = await preview(data.inputs, 35);
  assert.deepEqual(disputed.checked[0].items.map(row => [row.object, row.state]), [
    ["Brick", "restricted"], ["Dish", "restricted"],
  ]);
});

test("a same-model spare without its own release is rejected and a stale sealing proof cannot authorize it", async t => {
  const data = await fixture();
  t.after(data.close);
  const scope = spareCatalog();
  scope.crates.push({ crate: "BoxS2", seal: "TieS2", owner: "North", capacity: 900, model: "M7" });
  await data.json("catalog.json", scope);
  const swapped = source("Slate", "North", 16, [piece("Dish", "BoxS2", "TieS2"), piece("Brick", "BoxN", "TieN", 2)]);
  await writeFile(data.path("north.book"), swapped.file);
  const earlier = source("Slate", "North", 16, [
    piece("Dish", "BoxS2", "TieS2"), { ...piece("Brick", "BoxN", "TieN", 2), mass: 450 },
  ]);
  const releases = [{ release: "SpareRelease", book: "Slate", object: "Dish", crate: "BoxS", minute: 21 }];
  const sealing = [
    receipt("NorthAccepted", "Slate", "BoxN", "TieN", swapped.proof),
    receipt("OldSpare", "Slate", "BoxS2", "TieS2", earlier.proof),
    data.checks[1],
  ];
  // BoxS2 is the same model as the released BoxS, but the release names BoxS only.
  await data.json("receipts.json", { receipts: sealing, releases });
  const blocked = await preview(data.inputs, 35);
  assert.equal(blocked.checked[0].items[1].state, "unreleased");
  assert.equal(blocked.checked[0].state, "objects_held");
  assert.deepEqual(blocked.checked[0].crates.map(row => row.crate), ["BoxN"]);

  // Released now, but the only certificate for BoxS2 belongs to an earlier packing.
  releases.push({ release: "SpareRelease2", book: "Slate", object: "Dish", crate: "BoxS2", minute: 22 });
  await data.json("receipts.json", { receipts: sealing, releases });
  const stale = await preview(data.inputs, 35);
  assert.equal(stale.checked[0].items[1].state, "accepted");
  assert.equal(stale.checked[0].items[1].carrier, "BoxS2");
  assert.equal(stale.checked[0].state, "receipts_held");
  assert.deepEqual(stale.checked[0].crates.map(row => [row.crate, row.inspection.state]), [
    ["BoxN", "confirmed"], ["BoxS2", "missing"],
  ]);

  // The fresh certificate bound to the current content digest completes the sealing.
  sealing.push({ ...receipt("NewSpare", "Slate", "BoxS2", "TieS2", swapped.proof), minute: 33 });
  await data.json("receipts.json", { receipts: sealing, releases });
  const ready = await preview(data.inputs, 35);
  assert.equal(ready.checked[0].state, "ready");
  assert.deepEqual(ready.checked[0].crates[1].inspection.witness, ["NewSpare"]);
});

test("bay choice and crate loads follow the parts actually carried after the swap", async t => {
  const data = await fixture();
  t.after(data.close);
  const scope = spareCatalog();
  scope.loans[0].pieces[0] = { object: "Dish", crate: "BoxN", mass: 200, tolerance: 15, display: "Daily" };
  await data.json("catalog.json", scope);
  const swapped = source("Slate", "North", 16, [
    { ...piece("Dish", "BoxS", "TieS"), mass: 200 }, piece("Brick", "BoxN", "TieN", 2),
  ]);
  await writeFile(data.path("north.book"), swapped.file);
  await data.json("receipts.json", {
    receipts: [
      receipt("NorthAccepted", "Slate", "BoxN", "TieN", swapped.proof),
      receipt("SpareSealed", "Slate", "BoxS", "TieS", swapped.proof),
      data.checks[1],
    ],
    inspections: [siteCheck],
    releases: [{ release: "SpareRelease", book: "Slate", object: "Dish", crate: "BoxS", minute: 21 }],
  });
  const report = await preview(data.inputs, 35);
  assert.equal(report.checked[0].state, "ready");
  assert.deepEqual(report.checked[0].crates.map(row => [row.crate, row.total]), [["BoxN", 500], ["BoxS", 200]]);
  // 700g in total now fits the small bay that 1000g could not use.
  assert.deepEqual(report.schedule[0].attempts.map(item => item.status), ["wrong_destination", "scheduled"]);
  assert.equal(report.schedule[0].chosen!.bay, "Small");
  assert.equal(report.schedule[0].chosen!.from, 47);
  const brick = report.checked[0].items[0];
  assert.equal(brick.object, "Brick");
  assert.equal(brick.state, "accepted");
  assert.equal(brick.carrier, undefined);
  assert.equal(brick.observedMass, 500);
});

test("unregistered, foreign or conflictingly released substitutes cannot carry a part", async t => {
  const data = await fixture();
  t.after(data.close);
  const scope = spareCatalog();
  scope.crates.push({ crate: "BoxS2", seal: "TieS2", owner: "North", capacity: 900, model: "M7" });
  await data.json("catalog.json", scope);
  const attempt = async (crate: string, seal: string, releases: unknown[]) => {
    const booked = source("Slate", "North", 16, [piece("Dish", crate, seal), piece("Brick", "BoxN", "TieN", 2)]);
    await writeFile(data.path("north.book"), booked.file);
    await data.json("receipts.json", {
      receipts: [receipt("NorthAccepted", "Slate", "BoxN", "TieN", booked.proof), data.checks[1]],
      releases,
    });
    const report = await preview(data.inputs, 35);
    return report.checked[0].items[1].state;
  };
  const grant = (crate: string, minute = 21) => ({ release: "R1", book: "Slate", object: "Dish", crate, minute });
  assert.equal(await attempt("BoxX", "TieX", [grant("BoxX")]), "wrong_crate");
  assert.equal(await attempt("BoxE", "TieE", [grant("BoxE")]), "wrong_crate");
  assert.equal(await attempt("BoxS", "TieS", [grant("BoxS"), grant("BoxS2", 22)]), "unreleased");
  assert.equal(await attempt("BoxS", "TieS", [grant("BoxS")]), "accepted");
});

test("the receiving bay audit matches the substitute crate and its actual load", async t => {
  const data = await fixture();
  t.after(data.close);
  await data.json("catalog.json", spareCatalog());
  const swapped = source("Slate", "North", 16, [piece("Dish", "BoxS", "TieS"), piece("Brick", "BoxN", "TieN", 2)]);
  await writeFile(data.path("north.book"), swapped.file);
  await data.json("receipts.json", {
    receipts: [
      receipt("NorthAccepted", "Slate", "BoxN", "TieN", swapped.proof),
      receipt("SpareSealed", "Slate", "BoxS", "TieS", swapped.proof),
      data.checks[1],
    ],
    inspections: [siteCheck],
    releases: [{ release: "SpareRelease", book: "Slate", object: "Dish", crate: "BoxS", minute: 21 }],
  });
  const report = data.path("report.json");
  const ready = await issue(data.inputs, 35, report);
  const delivered = (crate: string, mass: number, minute: number, name: string) => ({
    receipt: name, book: "Slate", crate, bay: "Main", receiver: "Atrium",
    proof: swapped.proof, minute, mass, result: "unloaded",
  });
  await data.json("unloading.json", {
    format: "loan-unloading/1", handoff: ready.checksum,
    receipts: [
      delivered("BoxN", 500, 55, "CrateN"),
      delivered("BoxS", 500, 56, "CrateS"),
      delivered("BoxN", 1000, 57, "OldTotal"),
      delivered("BoxS2", 500, 58, "WrongSpare"),
    ],
  });
  const audit = await unloading(report, data.path("unloading.json"), 80);
  assert.deepEqual(audit.confirmed.map(row => [row.crate, row.state, row.receipt ?? null]), [
    ["BoxN", "unloaded", "CrateN"], ["BoxS", "unloaded", "CrateS"], ["BoxE", "missing", null],
  ]);
  assert.deepEqual(audit.ignored.map(row => [row.receipt, row.reason]), [
    ["OldTotal", "mass_mismatch"], ["WrongSpare", "unregistered_crate"],
  ]);
});
