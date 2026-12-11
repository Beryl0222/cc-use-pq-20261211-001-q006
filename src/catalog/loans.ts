import { byTime, fields, id, interval, list, natural, order, positive, unique, type Interval } from "./schema.js";

export interface ObjectPolicy {
  object: string;
  crate: string;
  mass: number;
  tolerance: number;
  display: string;
  /** Component class used by transfer restrictions and crate releases. */
  kind?: string;
}

export interface Loan {
  book: string;
  lender: string;
  receiver: string;
  window: Interval;
  pieces: ObjectPolicy[];
  deposit: number;
}

export type CrateStatus = "idle" | "available" | "in_use" | "retired";

export interface Crate {
  crate: string;
  seal: string;
  owner: string;
  capacity: number;
  /** Model/type code: same model is not the same physical crate. */
  model?: string;
  status?: CrateStatus;
}

export interface Facility {
  owner: string;
  bay: string;
  maximumMass: number;
  windows: Interval[];
}

export interface Catalog {
  edition: string;
  loans: Map<string, Loan>;
  crates: Map<string, Crate>;
  facilities: Map<string, Facility>;
}

function componentKind(row: Record<string, unknown>): string | undefined {
  const value = row.kind ?? row.category ?? row.componentClass;
  if (value === undefined) {
    return undefined;
  }
  return id(value, "component kind");
}

function objectPolicy(raw: unknown): ObjectPolicy {
  const row = fields(raw, ["object", "crate", "mass", "tolerance", "display", "kind", "category", "componentClass"], "object policy");
  const mass = positive(row.mass, "registered mass");
  return { object: id(row.object, "object"), crate: id(row.crate, "crate"), mass,
    tolerance: natural(row.tolerance, "tolerance", mass), display: id(row.display, "display"),
    kind: componentKind(row) };
}

function loan(raw: unknown): Loan {
  const row = fields(raw, ["book", "lender", "receiver", "from", "to", "pieces", "deposit"], "loan");
  const pieces = list(row.pieces, 2048, objectPolicy);
  if (pieces.length === 0) {
    throw new Error("loan without objects");
  }
  unique(pieces, item => item.object, "object within loan");
  return { book: id(row.book, "book"), lender: id(row.lender, "lender"), receiver: id(row.receiver, "receiver"),
    window: interval(row.from, row.to, "loan window"), pieces: pieces.sort((a, b) => order(a.object, b.object)),
    deposit: positive(row.deposit, "deposit duration") };
}

function crate(raw: unknown): Crate {
  const row = fields(raw, ["crate", "seal", "owner", "capacity", "model", "modelCode", "status"], "crate");
  const result: Crate = { crate: id(row.crate, "crate"), seal: id(row.seal, "seal"),
    owner: id(row.owner, "owner"), capacity: positive(row.capacity, "crate capacity") };
  const model = row.model ?? row.modelCode;
  if (model !== undefined) {
    result.model = id(model, "crate model");
  }
  if (row.status !== undefined) {
    if (row.status !== "idle" && row.status !== "available" && row.status !== "in_use" && row.status !== "retired") {
      throw new Error("invalid crate status");
    }
    result.status = row.status;
  }
  return result;
}

function facility(raw: unknown): Facility {
  const row = fields(raw, ["owner", "bay", "maximumMass", "windows"], "bay");
  const windows = list(row.windows, 500, raw => {
    const value = fields(raw, ["from", "to"], "availability");
    return interval(value.from, value.to, "availability");
  }).sort(byTime);
  for (let i = 1; i < windows.length; i++) {
    if (windows[i - 1].to > windows[i].from) {
      throw new Error("bay has overlapping availability");
    }
  }
  return { owner: id(row.owner, "owner"), bay: id(row.bay, "bay"),
    maximumMass: positive(row.maximumMass, "maximum receiving mass"), windows };
}

export function catalog(raw: unknown): Catalog {
  const row = fields(raw, ["version", "edition", "loans", "crates", "facilities"], "loan catalog");
  if (row.version !== 1) {
    throw new Error("unsupported catalog version");
  }
  const loans = unique(list(row.loans, 1000, loan), item => item.book, "book");
  const crates = unique(list(row.crates, 3000, crate), item => item.crate, "crate");
  const facilities = unique(list(row.facilities, 250, facility), item => item.bay, "bay");
  const objectOwners = new Map<string, string>();
  for (const item of loans.values()) {
    for (const policy of item.pieces) {
      const owner = objectOwners.get(policy.object);
      if (owner && owner !== item.lender) {
        throw new Error("object assigned to different lending museums");
      }
      objectOwners.set(policy.object, item.lender);
      if (crates.get(policy.crate)?.owner !== item.lender) {
        throw new Error("catalog assigns an object to a crate outside the lending museum");
      }
    }
  }
  return { edition: id(row.edition, "edition"), loans, crates, facilities };
}
