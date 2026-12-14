// FROZEN CONTRACT — package-facing connector surface (EverLoop quests data layer).
// Source of truth: docs/plug-n-play-feature/everloop-quests-project-layer-plan.md §4
//                  + 00-ARCHITECTURE-LOCK.md.
// Canonical copy lives in everloop-connector/contract/. Vendored verbatim into
// Everloop-CMS-Backend + Everloop-CMS. DO NOT edit a vendored copy — edit the canonical
// one, re-stamp contractHash.txt, re-vendor. Drift is caught by the contractHash check.
//
// Model (LOCKED): the package decides game rules + coin AMOUNTS; EverLoop stores/guards.
// There is NO EverLoop-decided score / achievement / eBucks here. `earn` supplies the
// amount; EverLoop applies kill-switch -> daily cap -> idempotency -> tag -> wallet/ledger.

export type Subject = string; // package-defined (e.g. "english"); EverLoop stores verbatim
export type Slot = string; // opaque save-slot key
export type Uuid = string; // event_id / correlation id

export interface Context {
  studentName: string;
  level: string; // current level for the active subject (e.g. "P3")
  picture: string | null; // profile picture URL (null = placeholder)
  subject: Subject; // the subject this package is bound to (one package = one subject)
  academicYear: string; // e.g. "AY2026" (resolved from ay_config)
  currentLessonWeek: number | null; // null on break / closure weeks
}

export interface Wallet {
  subject: Subject;
  balance: number; // current spendable balance
  lifetime_earned: number; // monotonic; never decreases
}

export interface InventoryItem {
  item_key: string;
  price: number; // price paid (package-set)
  acquired_at: string; // ISO timestamp
}

export type ConfirmStatus = "accepted" | "rejected" | "pending";

export interface EarnConfirm {
  status: ConfirmStatus;
  subject: Subject;
  credited: number; // coins actually credited — 0 when earning is suppressed (pilot)
  suppressed: boolean; // true when rewards_enabled=false; event recorded, 0 paid, audited
  balance: number;
  lifetime_earned: number;
  reject_reason?: string;
}

export interface PurchaseConfirm {
  status: ConfirmStatus;
  subject: Subject;
  item_key: string;
  balance: number; // balance after debit
  reject_reason?: string; // e.g. "insufficient_funds"
}

export interface SetStateConfirm {
  status: ConfirmStatus;
  slot: Slot;
  reject_reason?: string; // e.g. "blob_too_large"
}

export interface LogConfirm {
  status: ConfirmStatus;
}

export interface EarnInput {
  subject: Subject;
  amount: number; // package-decided
  source: string; // package-defined label (e.g. "practice", "weekly-quiz")
  event_id: Uuid; // client UUID; idempotency key
}

export interface PurchaseInput {
  subject: Subject;
  item_key: string;
  price: number; // package-set price
  event_id: Uuid;
}

export interface LogEventInput {
  type: string; // package-defined event type (meaning is the package's)
  subject?: Subject;
  event_id: Uuid;
  data?: Record<string, unknown>;
}

export interface EverLoopConnector {
  readonly version: string;
  readonly schemaVersion: number; // 1

  // --- context + reads ---
  getContext(): Promise<Context>;
  getWallet(subject: Subject): Promise<Wallet>;
  getInventory(subject: Subject): Promise<InventoryItem[]>;
  getState(slot: Slot): Promise<unknown | null>; // opaque blob; EverLoop never interprets it

  // --- writes (requests; EverLoop decides/guards the outcome) ---
  setState(slot: Slot, blob: unknown): Promise<SetStateConfirm>; // size-capped
  earn(input: EarnInput): Promise<EarnConfirm>; // amount supplied by package; cap/dedupe/tag/suppress
  purchase(input: PurchaseInput): Promise<PurchaseConfirm>; // atomic debit + inventory row
  logEvent(input: LogEventInput): Promise<LogConfirm>; // append-only; package defines meaning

  // --- lifecycle ---
  onReady(cb: () => void): void;
  isReady(): boolean;
  isPreview(): boolean;
}

declare global {
  interface Window {
    EverLoop: EverLoopConnector;
    EVERLOOP_PREVIEW?: Partial<{ context: Context; wallet: Wallet }>;
  }
}
