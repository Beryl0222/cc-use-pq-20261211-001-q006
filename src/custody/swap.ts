import { archived, writeOnce } from "../dispatch/archive.js";
import { catalog, type Catalog, type Crate } from "../catalog/loans.js";
import { canonical, fields, id, interval, list, natural, order, sha, type Interval } from "../catalog/schema.js";
import { hash } from "../wire/frame.js";
import { evidence, readJson } from "../wire/intake-files.js";
import { disposition, readPlan, type Attempt, type Placement } from "../dispatch/receiving.js";

export const SWAP_REQUEST_FORMAT = "loan-swap-request/1";
export const TRANSFER_INSPECTION_FORMAT = "loan-transfer-inspection/1";
export const CRATE_RELEASES_FORMAT = "loan-crate-releases/1";
export const SEALING_CERTIFICATES_FORMAT = "loan-sealing-certificates/1";
export const SWAP_DOSSIER_FORMAT = "loan-swap-dossier/1";
export const SWAP_AUDIT_FORMAT = "loan-crate-swap-audit/1";

/** A component class token (e.g. ceramic / masonry) or an explicit object id. */
type ScopeKind = string;

export interface SwapRequest {
  format: typeof SWAP_REQUEST_FORMAT;
  id: string;
  handoff: string;
  book: string;
  sourceCrate?: string;
  targetCrate: string;
  /** Lender-proposed move list. Empty means the workbench derives the required set. */
  objects: string[];
  minute: number;
}

export interface TransferInspection {
  id: string;
  book: string;
  crate: string;
  point: string;
  minute: number;
  /** Component classes the inspected crate is still allowed to carry. */
  allowedKinds: ScopeKind[];
  /** Explicit objects the inspected crate may still carry. */
  allowedObjects: string[];
  note?: string;
}

export type ReleaseState = "active" | "revoked" | "superseded";
export interface CrateRelease {
  id: string;
  crate: string;
  model?: string;
  owner?: string;
  kinds: ScopeKind[];
  objects: string[];
  seal?: string;
  from: number;
  to: number;
  minute: number;
  state: ReleaseState;
  supersedes?: string;
  note?: string;
}

export interface SealingCertificate {
  id: string;
  book: string;
  crate: string;
  seal: string;
  authority?: string;
  minute: number;
  proof: string;
  objects: string[];
  state: "confirmed" | "held";
  note?: string;
}

export type PieceRole = "moved" | "retained";
export type PieceDecision = "moved" | "retained" | "not_moved" | "blocked";
export interface SwapPiece {
  object: string;
  kind: string | null;
  mass: number;
  registeredCrate: string;
  filedCrate: string;
  filedSeal: string | null;
  role: PieceRole;
  decision: PieceDecision;
  reasons: string[];
  evidence?: { source: string; start: number; end: number };
  releaseId?: string;
  seal?: string;
  certificateId?: string;
}

export interface DistinguishedEvidence {
  kind: "same_model_crate" | "stale_authorization" | "other_crate_sealing" | "proof_mismatch" | "conflicting_record";
  ref: string;
  crate?: string;
  model?: string;
  seal?: string;
  reason: string;
}

export interface SwapLocation {
  crate: string;
  mass?: number;
  after?: number;
  duration?: number;
  state: "scheduled" | "no_candidate" | "not_evaluated" | "no_plan_request";
  attempts: Attempt[];
  chosen?: Placement | null;
  missing?: string[];
}

export interface SwapAudit {
  format: typeof SWAP_AUDIT_FORMAT;
  handoff: string;
  cutoff: number;
  request: { id: string; book: string; targetCrate: string; objects: string[]; minute: number };
  inputs: { catalog: string; request: string; transfer: string; releases: string; sealing: string; plan: string | null };
  book: string;
  lender: string;
  receiver: string;
  state: "blocked" | "sealing_pending" | "approved";
  source: {
    crate: string;
    seal: string;
    total: number;
    capacity: number;
    inspectionId?: string;
    inspectionMinute?: number;
    allowedKinds: string[];
    allowedObjects: string[];
  } | null;
  target: {
    crate: string;
    model: string | null;
    owner: string;
    capacity: number;
    status: string;
    idle: boolean;
  };
  pieces: SwapPiece[];
  move: { objects: string[]; mass: number; seal: string | null; releaseId: string | null; certificateIds: string[] };
  retained: { objects: string[]; mass: number; crate: string | null; seal: string | null };
  sealing: {
    state: "complete" | "pending" | "held" | "conflicting";
    seal: string | null;
    witnesses: string[];
    missing: string[];
    reasons: string[];
  };
  identity: { targetCrate: string; model: string | null; sameModelCrates: string[] };
  distinguished: DistinguishedEvidence[];
  blockers: string[];
  location: SwapLocation | null;
  originalLocation: { request: string; state: string; chosen: Placement | null } | null;
}

/* ------------------------------------------------------------------ */
/* Document parsers                                                    */
/* ------------------------------------------------------------------ */

function kindsList(value: unknown, label: string): string[] {
  if (value === undefined) {
    return [];
  }
  const rows = list(value, 512, entry => id(entry, label));
  const result = [...new Set(rows)];
  return result.sort(order);
}

function optionalNote(raw: Record<string, unknown>): string | undefined {
  if (raw.note === undefined) {
    return undefined;
  }
  if (typeof raw.note !== "string" || Buffer.byteLength(raw.note) > 1500 || raw.note.includes("\0")) {
    throw new Error("invalid inspection note");
  }
  return raw.note;
}

export function parseSwapRequest(raw: unknown): SwapRequest {
  const row = fields(raw, ["format", "id", "handoff", "book", "sourceCrate", "targetCrate", "target", "objects", "minute"], "swap request");
  if (row.format !== SWAP_REQUEST_FORMAT) {
    throw new Error("swap request format is unknown");
  }
  let targetCrate: string;
  if (row.targetCrate !== undefined) {
    targetCrate = id(row.targetCrate, "target crate");
  } else {
    const target = fields(row.target, ["crate", "seal"], "swap target");
    targetCrate = id(target.crate, "target crate");
  }
  const objects = kindsList(row.objects, "requested object");
  const request: SwapRequest = {
    format: SWAP_REQUEST_FORMAT,
    id: id(row.id, "swap request id"),
    handoff: sha(row.handoff, "handoff report checksum"),
    book: id(row.book, "book"),
    targetCrate,
    objects: objects.sort(order),
    minute: natural(row.minute, "swap request minute"),
  };
  if (row.sourceCrate !== undefined) {
    request.sourceCrate = id(row.sourceCrate, "source crate");
  }
  return request;
}

function transferInspection(raw: unknown): TransferInspection {
  const data = fields(raw, ["id", "book", "crate", "point", "minute", "allowedKinds", "onlyKinds",
    "allowedObjects", "restriction", "note"], "transfer inspection");
  let allowedKinds: string[] = [];
  let allowedObjects: string[] = [];
  if (data.restriction !== undefined) {
    const restriction = fields(data.restriction, ["kinds", "allowedKinds", "onlyKinds", "objects", "allowedObjects"], "use restriction");
    allowedKinds = kindsList(restriction.kinds ?? restriction.allowedKinds ?? restriction.onlyKinds, "allowed kind");
    allowedObjects = kindsList(restriction.objects ?? restriction.allowedObjects, "allowed object");
  }
  allowedKinds = kindsList(data.allowedKinds ?? data.onlyKinds ?? allowedKinds, "allowed kind");
  allowedObjects = kindsList(data.allowedObjects ?? allowedObjects, "allowed object");
  if (allowedKinds.length === 0 && allowedObjects.length === 0) {
    throw new Error("transfer inspection must restrict at least one component kind or object");
  }
  return {
    id: id(data.id, "transfer inspection id"), book: id(data.book, "book"), crate: id(data.crate, "crate"),
    point: id(data.point, "transfer point"), minute: natural(data.minute, "transfer inspection minute"),
    allowedKinds, allowedObjects, note: optionalNote(data),
  };
}

export function parseTransferDocument(raw: unknown): TransferInspection[] {
  const row = fields(raw, ["format", "inspections"], "transfer inspection document");
  if (row.format !== TRANSFER_INSPECTION_FORMAT) {
    throw new Error("transfer inspection document format is unknown");
  }
  return list(row.inspections, 500, transferInspection).sort((a, b) =>
    order(a.book, b.book) || order(a.crate, b.crate) || a.minute - b.minute || order(a.id, b.id));
}

function release(raw: unknown): CrateRelease {
  const row = fields(raw, ["id", "crate", "model", "modelCode", "owner", "kinds", "objects", "seal",
    "from", "to", "minute", "state", "supersedes", "note"], "crate release");
  if (row.state !== "active" && row.state !== "revoked" && row.state !== "superseded") {
    throw new Error("invalid crate release disposition");
  }
  const kinds = kindsList(row.kinds, "release kind");
  const objects = kindsList(row.objects, "release object");
  if (kinds.length === 0 && objects.length === 0) {
    throw new Error("crate release must name component kinds or objects");
  }
  const window = interval(row.from, row.to, "authorization window");
  const result: CrateRelease = {
    id: id(row.id, "release id"), crate: id(row.crate, "crate"),
    kinds, objects, from: window.from, to: window.to,
    minute: natural(row.minute, "release minute"), state: row.state,
  };
  if (row.model !== undefined || row.modelCode !== undefined) {
    result.model = id(row.model ?? row.modelCode, "crate model");
  }
  if (row.owner !== undefined) {
    result.owner = id(row.owner, "release owner");
  }
  if (row.seal !== undefined) {
    result.seal = id(row.seal, "release seal");
  }
  if (row.supersedes !== undefined) {
    result.supersedes = id(row.supersedes, "superseded release");
  }
  const note = optionalNote(row);
  if (note !== undefined) {
    result.note = note;
  }
  return result;
}

export function parseReleasesDocument(raw: unknown): CrateRelease[] {
  const row = fields(raw, ["format", "releases"], "crate releases document");
  if (row.format !== CRATE_RELEASES_FORMAT) {
    throw new Error("crate releases document format is unknown");
  }
  return list(row.releases, 20_000, release).sort((a, b) =>
    order(a.crate, b.crate) || a.minute - b.minute || order(a.id, b.id));
}

function certificate(raw: unknown): SealingCertificate {
  const row = fields(raw, ["id", "book", "crate", "seal", "authority", "minute", "proof", "objects", "state", "note"],
    "sealing certificate");
  if (row.state !== "confirmed" && row.state !== "held") {
    throw new Error("invalid sealing certificate disposition");
  }
  const objects = kindsList(row.objects, "sealed object");
  if (objects.length === 0) {
    throw new Error("sealing certificate must list sealed objects");
  }
  const result: SealingCertificate = {
    id: id(row.id, "sealing certificate id"), book: id(row.book, "book"), crate: id(row.crate, "crate"),
    seal: id(row.seal, "seal"), minute: natural(row.minute, "sealing minute"),
    proof: sha(row.proof, "book proof"), objects, state: row.state,
  };
  if (row.authority !== undefined) {
    result.authority = id(row.authority, "sealing authority");
  }
  const note = optionalNote(row);
  if (note !== undefined) {
    result.note = note;
  }
  return result;
}

export function parseSealingDocument(raw: unknown): SealingCertificate[] {
  const row = fields(raw, ["format", "certificates"], "sealing certificates document");
  if (row.format !== SEALING_CERTIFICATES_FORMAT) {
    throw new Error("sealing certificates document format is unknown");
  }
  return list(row.certificates, 20_000, certificate).sort((a, b) =>
    order(a.book, b.book) || order(a.crate, b.crate) || a.minute - b.minute || order(a.id, b.id));
}

/* ------------------------------------------------------------------ */
/* Evidence selection helpers                                          */
/* ------------------------------------------------------------------ */

function duplicateConflicts<T extends { id: string }>(rows: readonly T[]): Set<string> {
  const byId = new Map<string, T[]>();
  for (const row of rows) {
    const entries = byId.get(row.id) ?? [];
    entries.push(row);
    byId.set(row.id, entries);
  }
  const conflicts = new Set<string>();
  for (const [id, entries] of byId) {
    if (entries.some(row => canonical(row) !== canonical(entries[0]))) {
      conflicts.add(id);
    }
  }
  return conflicts;
}

function selectTransfer(rows: readonly TransferInspection[], book: string, preferredCrate: string | undefined, cutoff: number) {
  const matches = rows.filter(row => row.minute <= cutoff && row.book === book &&
    (preferredCrate === undefined || row.crate === preferredCrate));
  if (matches.length === 0) {
    return { state: "missing" as const, inspection: undefined, witnesses: [] as string[] };
  }
  const latestMinute = Math.max(...matches.map(row => row.minute));
  const latest = matches.filter(row => row.minute === latestMinute);
  const witnesses = [...new Set(matches.map(row => row.id))].sort(order);
  if (latest.some(row => canonical(row) !== canonical(latest[0]))) {
    return { state: "conflict" as const, inspection: undefined, witnesses: latest.map(row => row.id).sort(order) };
  }
  return { state: "ok" as const, inspection: latest[0], witnesses };
}

function covers(scope: { kinds: string[]; objects: string[] }, object: string, kind: string | null): boolean {
  return scope.objects.includes(object) || (kind !== null && scope.kinds.includes(kind));
}

/* ------------------------------------------------------------------ */
/* Core evaluation                                                     */
/* ------------------------------------------------------------------ */

export type HandoffEnvelope = Awaited<ReturnType<typeof archived>>;

export interface SwapEvaluation {
  envelope: HandoffEnvelope;
  catalog: Catalog;
  catalogRaw: unknown;
  cutoff: number;
  request: SwapRequest;
  transfers: readonly TransferInspection[];
  releases: readonly CrateRelease[];
  certificates: readonly SealingCertificate[];
  planRaw?: unknown;
  requestRaw: unknown;
  transferRaw: unknown;
  releasesRaw: unknown;
  sealingRaw: unknown;
}

interface ReleaseVerdict {
  release?: CrateRelease;
  reasons: string[];
}

function evaluateRelease(piece: SwapPiece, target: Crate, loanLender: string,
  visible: readonly CrateRelease[], conflicts: Set<string>, cutoff: number): ReleaseVerdict {
  const reasons: string[] = [];
  let best: CrateRelease | undefined;
  for (const row of visible) {
    if (row.crate !== target.crate) {
      continue;
    }
    let usable = true;
    if (conflicts.has(row.id)) {
      reasons.push("conflicting_authorization");
      usable = false;
    }
    if (row.state === "revoked") {
      reasons.push("authorization_revoked");
      usable = false;
    } else if (row.state === "superseded") {
      reasons.push("authorization_superseded");
      usable = false;
    }
    if (cutoff < row.from) {
      reasons.push("authorization_not_yet_valid");
      usable = false;
    }
    if (cutoff >= row.to) {
      reasons.push("authorization_expired");
      usable = false;
    }
    if (row.owner !== undefined && row.owner !== loanLender) {
      reasons.push("authorization_owner_mismatch");
      usable = false;
    }
    if (target.model !== undefined && row.model !== undefined && row.model !== target.model) {
      reasons.push("authorization_model_mismatch");
      usable = false;
    }
    if (usable && !covers(row, piece.object, piece.kind)) {
      reasons.push("release_scope_mismatch");
      usable = false;
    }
    if (usable) {
      if (!best || row.minute > best.minute || (row.minute === best.minute && order(row.id, best.id) < 0)) {
        best = row;
      }
    }
  }
  if (visible.every(row => row.crate !== target.crate)) {
    reasons.unshift("no_authorization_for_crate");
  }
  return { release: best, reasons: [...new Set(reasons)].sort() };
}

function evaluateSealing(targetCrateId: string, moved: readonly SwapPiece[], recordProof: string | undefined,
  certificates: readonly SealingCertificate[], conflicts: Set<string>, cutoff: number) {
  const missingObjects = moved.map(piece => piece.object);
  const reasons: string[] = [];
  const visible = certificates.filter(cert => cert.minute <= cutoff);
  const bookCerts = visible.filter(cert => cert.objects.length > 0 && cert.crate === targetCrateId);
  const bound = bookCerts.filter(cert => cert.proof === recordProof);
  const relevant = bound.filter(cert => moved.some(piece => cert.objects.includes(piece.object)));
  if (relevant.length === 0) {
    return { state: "pending" as const, seal: null, witnesses: [] as string[],
      missing: missingObjects.slice().sort(order), reasons: recordProof ? [] : ["handoff_has_no_proof"] };
  }
  if (relevant.some(cert => conflicts.has(cert.id))) {
    return { state: "conflicting" as const, seal: null, witnesses: relevant.map(c => c.id).sort(order),
      missing: missingObjects.slice().sort(order), reasons: ["conflicting_sealing_record"] };
  }
  if (relevant.some(cert => cert.state === "held")) {
    return { state: "held" as const, seal: null, witnesses: relevant.map(c => c.id).sort(order),
      missing: missingObjects.slice().sort(order), reasons: ["sealing_certificate_held"] };
  }
  const bySeal = new Map<string, SealingCertificate[]>();
  for (const cert of relevant.filter(cert => cert.state === "confirmed")) {
    const entries = bySeal.get(cert.seal) ?? [];
    entries.push(cert);
    bySeal.set(cert.seal, entries);
  }
  const complete: Array<{ seal: string; certs: SealingCertificate[]; covered: Set<string> }> = [];
  for (const [seal, certs] of bySeal) {
    const covered = new Set(certs.flatMap(cert => cert.objects));
    if (missingObjects.every(object => covered.has(object))) {
      complete.push({ seal, certs, covered });
    }
  }
  if (complete.length === 0) {
    const covered = new Set(relevant.flatMap(cert => cert.objects));
    return { state: "pending" as const, seal: null, witnesses: relevant.map(c => c.id).sort(order),
      missing: missingObjects.filter(object => !covered.has(object)).sort(order), reasons: ["sealing_incomplete"] };
  }
  if (complete.length > 1) {
    reasons.push("seal_conflict");
    return { state: "conflicting" as const, seal: null,
      witnesses: complete.flatMap(group => group.certs.map(cert => cert.id)).sort(order),
      missing: [], reasons };
  }
  const group = complete[0];
  const witnesses = [...new Set(group.certs.map(cert => cert.id))].sort(order);
  return { state: "complete" as const, seal: group.seal, witnesses, missing: [], reasons: [] };
}

export function evaluateSwap(input: SwapEvaluation): SwapAudit {
  const { envelope, catalog: scope, cutoff, request } = input;
  natural(cutoff, "swap cutoff");
  if (cutoff < envelope.report.cutoff) {
    throw new Error("swap cutoff precedes the original handoff decision");
  }
  if (request.minute > cutoff) {
    throw new Error("swap request is dated after the decision cutoff");
  }
  if (request.handoff !== envelope.checksum) {
    throw new Error("swap request is bound to another handoff checksum");
  }
  const loan = scope.loans.get(request.book);
  const record = envelope.report.checked.find(row => row.book === request.book);
  if (!loan || !record) {
    throw new Error("swap request references a book absent from the signed handoff");
  }
  const targetCrate = scope.crates.get(request.targetCrate);
  if (!targetCrate) {
    throw new Error("swap request names an unregistered spare crate " + request.targetCrate);
  }

  const transferSelection = selectTransfer(input.transfers, request.book, request.sourceCrate, cutoff);
  const blockers: string[] = [];
  const distinguished: DistinguishedEvidence[] = [];

  if (transferSelection.state !== "ok" || !transferSelection.inspection) {
    blockers.push("transfer_inspection_" + transferSelection.state);
  }
  const inspection = transferSelection.inspection;
  const sourceCrateId = inspection?.crate ?? request.sourceCrate ?? loan.pieces[0]?.crate ?? "";
  const sourceCrateRecord = record.crates.find(row => row.crate === sourceCrateId);
  if (inspection && !sourceCrateRecord) {
    blockers.push("transfer_crate_not_in_handoff");
  }
  const sourceCatalogCrate = scope.crates.get(sourceCrateId);

  if (targetCrate.owner !== loan.lender) {
    blockers.push("spare_owner_mismatch");
  }
  if (targetCrate.status === "retired") {
    blockers.push("spare_crate_retired");
  }
  if (targetCrate.status === "in_use") {
    blockers.push("spare_crate_in_use");
  }

  // Distinguish same-model physical crates in the catalog and in evidence. The
  // inspected source crate is already identified by the transfer record, so the
  // lookalike list focuses on other boxes that could be presented as the spare.
  const sameModelCrates = [...scope.crates.values()]
    .filter(crate => crate.crate !== targetCrate.crate && crate.crate !== sourceCrateId &&
      targetCrate.model !== undefined && crate.model === targetCrate.model)
    .map(crate => crate.crate).sort(order);
  for (const id of sameModelCrates) {
    distinguished.push({ kind: "same_model_crate", ref: "catalog:" + id, crate: id, model: targetCrate.model,
      reason: "same_model_different_crate_identity" });
  }

  const visibleReleases = input.releases.filter(row => row.minute <= cutoff);
  const releaseConflicts = duplicateConflicts(visibleReleases);
  for (const row of visibleReleases) {
    if (row.crate !== targetCrate.crate) {
      if (targetCrate.model !== undefined && row.model === targetCrate.model) {
        distinguished.push({ kind: "same_model_crate", ref: row.id, crate: row.crate, model: row.model,
          reason: "authorization_for_another_crate" });
      }
      continue;
    }
    const staleReasons: string[] = [];
    if (releaseConflicts.has(row.id)) staleReasons.push("conflicting_authorization");
    if (row.state === "revoked") staleReasons.push("authorization_revoked");
    if (row.state === "superseded") staleReasons.push("authorization_superseded");
    if (cutoff >= row.to) staleReasons.push("authorization_expired");
    if (cutoff < row.from) staleReasons.push("authorization_not_yet_valid");
    if (staleReasons.length > 0) {
      distinguished.push({ kind: "stale_authorization", ref: row.id, crate: row.crate, model: row.model,
        reason: staleReasons.sort().join("+") });
    }
  }

  const visibleCertificates = input.certificates.filter(row => row.minute <= cutoff);
  const certificateConflicts = duplicateConflicts(visibleCertificates);
  for (const cert of visibleCertificates) {
    if (cert.book !== request.book) {
      continue;
    }
    if (cert.crate !== targetCrate.crate) {
      distinguished.push({ kind: "other_crate_sealing", ref: cert.id, crate: cert.crate, seal: cert.seal,
        reason: "sealing_for_another_crate" });
    } else if (record.proof !== undefined && cert.proof !== record.proof) {
      distinguished.push({ kind: "proof_mismatch", ref: cert.id, crate: cert.crate, seal: cert.seal,
        reason: "sealing_proof_differs_from_handoff" });
    }
    if (certificateConflicts.has(cert.id)) {
      distinguished.push({ kind: "conflicting_record", ref: cert.id, crate: cert.crate, seal: cert.seal,
        reason: "duplicate_records_disagree" });
    }
  }

  const policyByObject = new Map(loan.pieces.map(piece => [piece.object, piece]));
  const findingByObject = new Map(record.items.map(item => [item.object, item]));
  const proposed = new Set(request.objects);
  const requestedUnknown = request.objects.filter(object => !policyByObject.has(object));
  for (const object of requestedUnknown) {
    blockers.push("unknown_requested_object:" + object);
  }

  const pieces: SwapPiece[] = [];
  const candidates: SwapPiece[] = [];
  for (const policy of loan.pieces) {
    const finding = findingByObject.get(policy.object);
    const filedCrate = finding?.filedCrate ?? finding?.crate ?? policy.crate;
    const row: SwapPiece = {
      object: policy.object,
      kind: policy.kind ?? null,
      mass: finding?.observedMass ?? policy.mass,
      registeredCrate: policy.crate,
      filedCrate,
      filedSeal: finding?.filedSeal ?? null,
      role: "retained",
      decision: "retained",
      reasons: [],
    };
    if (finding?.span) {
      row.evidence = { ...finding.span };
    }
    if (!finding || finding.state !== "accepted") {
      row.decision = "blocked";
      row.reasons.push("original_" + (finding?.state ?? "absent"));
      blockers.push("original_piece_not_accepted:" + policy.object);
      pieces.push(row);
      continue;
    }
    const onSource = filedCrate === sourceCrateId;
    if (!onSource) {
      row.decision = "retained";
      row.reasons.push("not_on_inspected_crate");
      pieces.push(row);
      continue;
    }
    const permitted = inspection
      ? covers({ kinds: inspection.allowedKinds, objects: inspection.allowedObjects }, policy.object, policy.kind ?? null)
      : false;
    const required = !permitted;
    const proposedHere = request.objects.length === 0 || proposed.has(policy.object);
    if (required) {
      if (!proposedHere) {
        row.decision = "blocked";
        row.reasons.push("required_piece_not_in_request");
        blockers.push("required_piece_not_requested:" + policy.object);
        pieces.push(row);
        continue;
      }
      row.role = "moved";
      row.decision = "moved";
      candidates.push(row);
    } else if (proposedHere && request.objects.length > 0) {
      // The workbench judges by the actual restriction: a conforming sibling is
      // never swept into the swap just because the request lists the book.
      row.decision = "not_moved";
      row.reasons.push("within_transfer_restriction");
    }
    pieces.push(row);
  }

  // Release gates for every candidate component.
  for (const piece of candidates) {
    const verdict = evaluateRelease(piece, targetCrate, loan.lender, visibleReleases, releaseConflicts, cutoff);
    if (!verdict.release) {
      piece.decision = "blocked";
      piece.reasons.push(...verdict.reasons);
      for (const reason of verdict.reasons) {
        blockers.push("release:" + piece.object + ":" + reason);
      }
    } else {
      piece.releaseId = verdict.release.id;
    }
  }

  const movedMass = candidates.reduce((sum, piece) => sum + piece.mass, 0);
  if (movedMass > targetCrate.capacity) {
    blockers.push("spare_capacity");
    for (const piece of candidates) {
      piece.reasons.push("spare_capacity");
      if (piece.decision === "moved") {
        piece.decision = "blocked";
      }
    }
  }

  const sealing = evaluateSealing(request.targetCrate, candidates, record.proof,
    visibleCertificates, certificateConflicts, cutoff);
  if (sealing.state === "conflicting") {
    blockers.push("sealing_conflict");
  }
  if (sealing.state === "held") {
    blockers.push("sealing_held");
  }

  const feasible = blockers.length === 0 &&
    candidates.every(piece => piece.decision !== "blocked") &&
    sealing.state !== "conflicting" && sealing.state !== "held";

  let state: SwapAudit["state"];
  let location: SwapLocation | null = null;
  if (!feasible) {
    state = "blocked";
  } else if (sealing.state !== "complete") {
    state = "sealing_pending";
  } else {
    state = "approved";
    for (const piece of candidates) {
      piece.decision = "moved";
      piece.seal = sealing.seal ?? undefined;
      const cert = visibleCertificates
        .filter(cert => cert.crate === request.targetCrate && cert.seal === sealing.seal &&
          cert.objects.includes(piece.object))
        .sort((a, b) => b.minute - a.minute || order(a.id, b.id))[0];
      piece.certificateId = cert?.id;
    }
    location = computeSpareLocation(input.planRaw, scope, request.book, record.receiver, record.received,
      envelope.report.cutoff, cutoff, candidates, targetCrate.crate);
  }

  const movedRows = pieces.filter(piece => piece.role === "moved" && piece.decision === "moved");
  const retainedRows = pieces.filter(piece => piece.role === "retained" && piece.decision !== "blocked");
  const retainedMass = retainedRows.reduce((sum, piece) => sum + piece.mass, 0);
  const handoffSchedule = envelope.report.schedule.find(row => row.book === request.book) ?? null;

  const audit: SwapAudit = {
    format: SWAP_AUDIT_FORMAT,
    handoff: envelope.checksum,
    cutoff,
    request: { id: request.id, book: request.book, targetCrate: request.targetCrate,
      objects: [...request.objects].sort(order), minute: request.minute },
    inputs: {
      catalog: hash(canonical(input.catalogRaw)),
      request: hash(canonical(input.requestRaw)),
      transfer: hash(canonical(input.transferRaw)),
      releases: hash(canonical(input.releasesRaw)),
      sealing: hash(canonical(input.sealingRaw)),
      plan: input.planRaw === undefined ? null : hash(canonical(input.planRaw)),
    },
    book: request.book,
    lender: loan.lender,
    receiver: record.receiver,
    state,
    source: inspection ? {
      crate: sourceCrateId,
      seal: sourceCatalogCrate?.seal ?? "",
      total: sourceCrateRecord?.total ?? 0,
      capacity: sourceCatalogCrate?.capacity ?? 0,
      inspectionId: inspection.id,
      inspectionMinute: inspection.minute,
      allowedKinds: [...inspection.allowedKinds].sort(order),
      allowedObjects: [...inspection.allowedObjects].sort(order),
    } : null,
    target: {
      crate: targetCrate.crate,
      model: targetCrate.model ?? null,
      owner: targetCrate.owner,
      capacity: targetCrate.capacity,
      status: targetCrate.status ?? "unmarked",
      idle: targetCrate.status === "idle",
    },
    pieces: pieces.sort((a, b) => order(a.object, b.object)),
    move: {
      objects: movedRows.map(piece => piece.object).sort(order),
      mass: movedRows.reduce((sum, piece) => sum + piece.mass, 0),
      seal: sealing.state === "complete" ? sealing.seal : null,
      releaseId: movedRows[0]?.releaseId ?? null,
      certificateIds: [...new Set(movedRows.map(piece => piece.certificateId).filter((id): id is string => !!id))].sort(order),
    },
    retained: {
      objects: retainedRows.map(piece => piece.object).sort(order),
      mass: retainedMass,
      crate: sourceCrateId || null,
      seal: sourceCatalogCrate?.seal ?? null,
    },
    sealing,
    identity: { targetCrate: targetCrate.crate, model: targetCrate.model ?? null, sameModelCrates },
    distinguished: distinguished.sort((a, b) => order(a.kind, b.kind) || order(a.ref, b.ref) || order(a.reason, b.reason)),
    blockers: [...new Set(blockers)].sort(order),
    location,
    originalLocation: handoffSchedule ? {
      request: handoffSchedule.request,
      state: handoffSchedule.state,
      chosen: handoffSchedule.chosen ?? null,
    } : null,
  };
  return audit;
}

export function computeSpareLocation(planRaw: unknown, scope: Catalog, book: string, receiver: string,
  arrived: number | undefined, reportCutoff: number, cutoff: number, moved: readonly SwapPiece[], crate: string): SwapLocation {
  if (planRaw === undefined) {
    return { crate, state: "not_evaluated", attempts: [] };
  }
  const plan = readPlan(planRaw, scope);
  const requestPlan = plan.requests.find(row => row.book === book);
  if (!requestPlan) {
    return { crate, state: "no_plan_request", attempts: [] };
  }
  const loan = scope.loans.get(book)!;
  const mass = moved.reduce((sum, piece) => sum + piece.mass, 0);
  const after = Math.max(cutoff, arrived ?? reportCutoff);
  const calendar = new Map<string, Interval[]>();
  for (const [bay, ranges] of plan.calendar) {
    calendar.set(bay, ranges.map(range => ({ ...range })));
  }
  const attempts: Attempt[] = [];
  let chosen: Placement | null = null;
  for (const placement of requestPlan.options) {
    const bay = scope.facilities.get(placement.bay);
    const blocked = calendar.get(placement.bay) ?? [];
    const status = disposition(placement, bay, mass, after, loan.deposit, receiver, blocked);
    attempts.push({ placement: { ...placement }, status });
    if (status === "scheduled") {
      chosen = { ...placement };
      calendar.set(placement.bay, [...blocked, placement]);
      break;
    }
  }
  return { crate, mass, after, duration: loan.deposit,
    state: chosen ? "scheduled" : "no_candidate", attempts, chosen };
}

/* ------------------------------------------------------------------ */
/* File-level workflow and signed envelope                             */
/* ------------------------------------------------------------------ */

export interface SwapFileInput {
  report: string;
  catalog: string;
  cutoff?: number;
  request?: string;
  transfer?: string;
  releases?: string;
  sealing?: string;
  plan?: string;
  /** Bundled dossier containing all raw documents inline. */
  dossier?: string;
}

interface Dossier {
  format: typeof SWAP_DOSSIER_FORMAT;
  request: unknown;
  transfer: unknown;
  releases: unknown;
  sealing: unknown;
  plan?: unknown;
}

async function loadSources(input: SwapFileInput) {
  const envelope = await archived(input.report);
  const [catalogRaw, dossierRaw, requestRaw, transferRaw, releasesRaw, sealingRaw, planRaw] = await Promise.all([
    readJson(input.catalog),
    input.dossier ? readJson(input.dossier) : Promise.resolve(undefined),
    input.request ? readJson(input.request) : Promise.resolve(undefined),
    input.transfer ? readJson(input.transfer) : Promise.resolve(undefined),
    input.releases ? readJson(input.releases) : Promise.resolve(undefined),
    input.sealing ? readJson(input.sealing) : Promise.resolve(undefined),
    input.plan ? readJson(input.plan) : Promise.resolve(undefined),
  ]);
  let dossier: Dossier | undefined;
  if (dossierRaw !== undefined) {
    dossier = fields(dossierRaw, ["format", "request", "transfer", "releases", "sealing", "plan"], "swap dossier") as unknown as Dossier;
    if (dossier.format !== SWAP_DOSSIER_FORMAT) {
      throw new Error("swap dossier format is unknown");
    }
  }
  const requestDocument = requestRaw ?? dossier?.request;
  const transferDocument = transferRaw ?? dossier?.transfer;
  const releasesDocument = releasesRaw ?? dossier?.releases;
  const sealingDocument = sealingRaw ?? dossier?.sealing;
  const planDocument = planRaw ?? dossier?.plan;
  if (requestDocument === undefined || transferDocument === undefined ||
      releasesDocument === undefined || sealingDocument === undefined) {
    throw new Error("swap workflow requires request, transfer, releases and sealing evidence");
  }
  const scope = catalog(catalogRaw);
  const request = parseSwapRequest(requestDocument);
  const transfers = parseTransferDocument(transferDocument);
  const releases = parseReleasesDocument(releasesDocument);
  const certificates = parseSealingDocument(sealingDocument);
  return { catalog: scope, catalogRaw, envelope, request, transfers, releases, certificates,
    requestRaw: requestDocument, transferRaw: transferDocument, releasesRaw: releasesDocument,
    sealingRaw: sealingDocument, planRaw: planDocument };
}

export async function swapAudit(input: SwapFileInput): Promise<SwapAudit> {
  if (input.cutoff === undefined) {
    throw new Error("missing swap cutoff minute");
  }
  const sources = await loadSources(input);
  return evaluateSwap({ ...sources, cutoff: input.cutoff });
}

export interface SwapEnvelope {
  checksum: string;
  audit: SwapAudit;
}

export async function issueSwap(input: SwapFileInput, destination: string): Promise<SwapEnvelope> {
  const audit = await swapAudit(input);
  const envelope: SwapEnvelope = { checksum: hash(canonical(audit)), audit };
  await writeOnce(destination, envelope);
  return envelope;
}

export async function readSwapEnvelope(file: string): Promise<SwapEnvelope> {
  const value = fields(await readJson(file), ["checksum", "audit"], "swap archive envelope");
  const checksum = sha(value.checksum, "swap checksum");
  const audit = fields(value.audit, [
    "format", "handoff", "cutoff", "request", "inputs", "book", "lender", "receiver", "state",
    "source", "target", "pieces", "move", "retained", "sealing", "identity", "distinguished",
    "blockers", "location", "originalLocation",
  ], "swap audit");
  if (audit.format !== SWAP_AUDIT_FORMAT || hash(canonical(audit)) !== checksum) {
    throw new Error("swap archive payload or checksum does not match");
  }
  natural(audit.cutoff, "archived swap minute");
  return { checksum, audit: audit as unknown as SwapAudit };
}

export async function verifySwap(input: Omit<SwapFileInput, "cutoff">, file: string) {
  const saved = await readSwapEnvelope(file);
  const reproduced = await swapAudit({ ...input, cutoff: saved.audit.cutoff });
  if (hash(canonical(reproduced)) !== saved.checksum) {
    throw new Error("swap audit cannot be reproduced from those inputs");
  }
  return { verified: true as const, checksum: saved.checksum };
}

/** Receiving-hall evidence: reopen the original packing frame for a moved object. */
export async function swapTrace(swapFile: string, reportFile: string, inventory: string, object: string) {
  const saved = await readSwapEnvelope(swapFile);
  const handoff = await archived(reportFile);
  if (handoff.checksum !== saved.audit.handoff) {
    throw new Error("swap approval is not bound to that handoff report");
  }
  const piece = saved.audit.pieces.find(row => row.object === object);
  if (!piece?.evidence) {
    throw new Error("swap approval has no original packing evidence for that object");
  }
  const stamp = handoff.report.streams.find(row => row.source === piece.evidence!.source);
  if (!stamp) {
    throw new Error("handoff report has no source stamp for the recorded span");
  }
  const originalBase64 = await evidence(inventory, stamp, piece.evidence);
  return {
    book: saved.audit.book,
    object,
    role: piece.role,
    decision: piece.decision,
    adoptedSeal: piece.seal ?? saved.audit.move.seal,
    releaseId: piece.releaseId ?? saved.audit.move.releaseId,
    certificateId: piece.certificateId ?? null,
    span: piece.evidence,
    originalBase64,
  };
}

/* Alternative vocabulary aliases for programmatic callers. */
export const auditSwap = evaluateSwap;
export const runSwapAudit = swapAudit;
export const createSwapApproval = issueSwap;
export const verifySwapApproval = verifySwap;
