import { issue } from "../src/dispatch/archive.js";
import { swapAudit, type SwapAudit } from "../src/custody/swap.js";
import { catalog as baseCatalog, fixture, plan as basePlan } from "./fixtures.js";

interface RawPiece { object: string; kind?: string }
interface RawCrate { crate: string; seal: string; owner: string; capacity: number; model?: string; status?: string }
interface RawCatalog {
  version: number;
  edition: string;
  loans: Array<{ book: string; lender: string; receiver: string; from: number; to: number; deposit: number; pieces: RawPiece[] }>;
  crates: RawCrate[];
  facilities: unknown[];
}

export interface SwapPaths {
  report: string;
  catalog: string;
  request: string;
  transfer: string;
  releases: string;
  sealing: string;
  plan: string;
  inventory: string;
}

export function swapCatalog(): RawCatalog {
  const value = baseCatalog() as unknown as RawCatalog;
  value.edition = "Winter-Swap";
  for (const piece of value.loans[0].pieces) {
    if (piece.object === "Dish") {
      piece.kind = "ceramic";
    }
    if (piece.object === "Brick") {
      piece.kind = "masonry";
    }
  }
  value.crates[0].model = "CR-200";
  value.crates.push(
    { crate: "BoxS", seal: "TieS-Proposal", owner: "North", capacity: 1100, model: "CR-200", status: "idle" },
    { crate: "BoxS2", seal: "TieS2", owner: "North", capacity: 900, model: "CR-200", status: "idle" },
  );
  return value;
}

/** Late receiving options so the spare subset can book a smaller bay after 55. */
export function swapPlan() {
  const value = basePlan();
  value.requests[0] = {
    id: "SlateDelivery", book: "Slate", handling: "reserved",
    options: [
      { bay: "Outside", from: 56, to: 68 },
      { bay: "Small", from: 60, to: 72 },
      { bay: "Main", from: 63, to: 75 },
    ],
  };
  return value;
}

export function transferDocument(overrides: Record<string, unknown> = {}) {
  return {
    format: "loan-transfer-inspection/1",
    inspections: [{
      id: "Transfer-Slate-1", book: "Slate", crate: "BoxN", point: "TransferYard",
      minute: 40, allowedKinds: ["ceramic"],
      note: "转运点现场检查：BoxN 仅允许陶瓷类部件",
      ...overrides,
    }],
  };
}

export function releasesDocument() {
  return {
    format: "loan-crate-releases/1",
    releases: [
      { id: "Release-BoxS-Masonry", crate: "BoxS", model: "CR-200", owner: "North",
        kinds: ["masonry"], from: 30, to: 240, minute: 38, state: "active" },
      { id: "Release-BoxS-Old", crate: "BoxS", model: "CR-200", owner: "North",
        kinds: ["masonry"], from: 10, to: 45, minute: 12, state: "active",
        note: "旧授权窗口已在换箱决定前结束" },
      { id: "Release-BoxS2-Masonry", crate: "BoxS2", model: "CR-200", owner: "North",
        kinds: ["masonry"], from: 30, to: 240, minute: 38, state: "active" },
    ],
  };
}

export function sealingDocument(proof: string) {
  return {
    format: "loan-sealing-certificates/1",
    certificates: [
      { id: "Seal-BoxS-1", book: "Slate", crate: "BoxS", seal: "TieS-New", authority: "North-Seal",
        minute: 52, proof, objects: ["Brick"], state: "confirmed" },
      { id: "Seal-BoxS2-1", book: "Slate", crate: "BoxS2", seal: "TieS2", authority: "North-Seal",
        minute: 52, proof, objects: ["Brick"], state: "confirmed" },
    ],
  };
}

export function swapRequestDocument(handoff: string, overrides: Record<string, unknown> = {}) {
  return {
    format: "loan-swap-request/1", id: "Swap-Slate-1", handoff, book: "Slate",
    targetCrate: "BoxS", objects: ["Brick", "Dish"], minute: 48, ...overrides,
  };
}

export interface SwapScenario {
  f: Awaited<ReturnType<typeof fixture>>;
  handoff: string;
  paths: SwapPaths;
  slateProof: string;
  run: (at: number, extra?: Partial<SwapPaths>) => Promise<SwapAudit>;
}

export interface SwapScenarioOptions {
  catalog?: unknown;
  plan?: unknown;
}

export async function swapScenario(options: SwapScenarioOptions = {}): Promise<SwapScenario> {
  const f = await fixture();
  // The signed handoff is frozen against the original plan (Slate -> Main 51-63).
  await f.json("catalog.json", options.catalog ?? swapCatalog());
  const reportPath = f.path("handoff.json");
  const issued = await issue(f.inputs, 35, reportPath);
  // The plan used for spare-crate storage is the later, post-inspection arrangement.
  await f.json("plan.json", options.plan ?? swapPlan());
  const handoff = issued.checksum;
  const slateProof = f.slate.proof;
  await f.json("swap-request.json", swapRequestDocument(handoff));
  await f.json("transfer.json", transferDocument());
  await f.json("releases.json", releasesDocument());
  await f.json("sealing.json", sealingDocument(slateProof));
  const paths: SwapPaths = {
    report: reportPath,
    catalog: f.inputs.catalog,
    request: f.path("swap-request.json"),
    transfer: f.path("transfer.json"),
    releases: f.path("releases.json"),
    sealing: f.path("sealing.json"),
    plan: f.inputs.plan,
    inventory: f.inputs.inventory,
  };
  return {
    f, handoff, paths, slateProof,
    run: (at, extra = {}) => swapAudit({ ...paths, ...extra, cutoff: at }),
  };
}
