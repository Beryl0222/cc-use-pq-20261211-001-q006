import { canonical, fields, id, list, natural, order, sha } from "../catalog/schema.js";

export interface Receipt {
  receipt: string;
  book: string;
  crate: string;
  museum: string;
  seal: string;
  proof: string;
  minute: number;
  state: "confirmed" | "held";
}

export interface SiteInspection {
  inspection: string;
  crate: string;
  objects: string[];
  minute: number;
}

export interface Release {
  release: string;
  book: string;
  object: string;
  crate: string;
  minute: number;
}

export interface Clearance {
  receipts: Receipt[];
  inspections: SiteInspection[];
  releases: Release[];
}

export type Decision = {
  state: "missing" | "conflicting" | "held" | "confirmed";
  witness: string[];
};

function receipt(raw: unknown): Receipt {
  const row = fields(raw, ["receipt", "book", "crate", "museum", "seal", "proof", "minute", "state"], "receipt");
  if (row.state !== "confirmed" && row.state !== "held") {
    throw new Error("invalid crate inspection disposition");
  }
  return { receipt: id(row.receipt, "receipt"), book: id(row.book, "book"), crate: id(row.crate, "crate"),
    museum: id(row.museum, "museum"), seal: id(row.seal, "seal"), proof: sha(row.proof, "book proof"),
    minute: natural(row.minute, "confirmation minute"), state: row.state };
}

function inspection(raw: unknown): SiteInspection {
  const row = fields(raw, ["inspection", "crate", "objects", "minute"], "site inspection");
  return { inspection: id(row.inspection, "inspection"), crate: id(row.crate, "crate"),
    objects: list(row.objects, 2048, entry => id(entry, "cleared object")),
    minute: natural(row.minute, "inspection minute") };
}

function release(raw: unknown): Release {
  const row = fields(raw, ["release", "book", "object", "crate", "minute"], "crate release");
  return { release: id(row.release, "release"), book: id(row.book, "book"), object: id(row.object, "object"),
    crate: id(row.crate, "crate"), minute: natural(row.minute, "release minute") };
}

export function clearances(raw: unknown): Clearance {
  const input = fields(raw, ["receipts", "inspections", "releases"], "receipt list");
  return {
    receipts: list(input.receipts, 20_000, receipt),
    inspections: list(input.inspections ?? [], 5_000, inspection),
    releases: list(input.releases ?? [], 20_000, release),
  };
}

function grouping<T>(items: Iterable<T>, key: (item: T) => string): Map<string, T[]> {
  const result = new Map<string, T[]>();
  for (const item of items) {
    const name = key(item);
    const prior = result.get(name) ?? [];
    prior.push(item);
    result.set(name, prior);
  }
  return result;
}

export class ReceiptIndex {
  private readonly byCrate: Map<string, Receipt[]>;
  private readonly conflicting: Set<string>;
  private readonly allowed = new Map<string, Set<string>>();
  private readonly substitutions = new Set<string>();

  constructor(input: Clearance, cutoff: number) {
    const visible = input.receipts.filter(item => item.minute <= cutoff);
    const byReceipt = grouping(visible, item => item.museum + "/" + item.receipt);
    this.conflicting = new Set();
    for (const [key, copies] of byReceipt) {
      if (copies.slice(1).some(item => canonical(item) !== canonical(copies[0]))) {
        this.conflicting.add(key);
      }
    }
    this.byCrate = grouping(visible, item => item.book + "/" + item.crate);
    const findings = grouping(input.inspections.filter(item => item.minute <= cutoff), item => item.inspection);
    for (const copies of findings.values()) {
      const first = copies[0];
      for (const copy of copies) {
        if (!this.allowed.has(copy.crate)) {
          this.allowed.set(copy.crate, new Set());
        }
      }
      // A finding whose id carries contradictory content clears nothing, but the
      // crate stays restricted: conflicting evidence must hold, never open.
      if (copies.slice(1).some(item => canonical(item) !== canonical(first))) {
        continue;
      }
      const cleared = this.allowed.get(first.crate)!;
      for (const object of first.objects) {
        cleared.add(object);
      }
    }
    const grants = grouping(input.releases.filter(item => item.minute <= cutoff), item => item.release);
    for (const copies of grants.values()) {
      const first = copies[0];
      if (copies.slice(1).some(item => canonical(item) !== canonical(first))) {
        continue;
      }
      this.substitutions.add(first.book + "/" + first.object + "/" + first.crate);
    }
  }

  /** Parts a transfer-point inspection cleared for the crate, or undefined when unrestricted. */
  allowedObjects(crate: string): ReadonlySet<string> | undefined {
    return this.allowed.get(crate);
  }

  /** Whether the lender released this exact object to this exact crate for this book. */
  released(book: string, object: string, crate: string): boolean {
    return this.substitutions.has(book + "/" + object + "/" + crate);
  }

  check(book: string, crate: string, seal: string, museum: string, proof: string, arrived: number): Decision {
    const visible = (this.byCrate.get(book + "/" + crate) ?? []).filter(item =>
      item.museum === museum && item.minute >= arrived && item.seal === seal && item.proof === proof);
    if (visible.length === 0) {
      return { state: "missing", witness: [] };
    }
    const latest = visible.reduce((best, item) => Math.max(best, item.minute), arrived);
    const selected = visible.filter(item => item.minute === latest);
    const witness = [...new Set(selected.map(item => item.receipt))].sort(order);
    if (selected.some(item => this.conflicting.has(item.museum + "/" + item.receipt)) ||
        selected.some(item => item.state !== selected[0].state)) {
      return { state: "conflicting", witness };
    }
    return { state: selected[0].state, witness };
  }
}
