// FROZEN CONTRACT — wire protocol over the single MessagePort (iframe <-> host).
// Reuses the existing `everloop:` envelope. `event_id` is the correlation id for ALL
// messages and, for writes, the server idempotency key. Messages carry NO launch_id /
// session pass / student_id — the privileged host adaptor binds those when it forwards
// to the backend. The package never sees them.

import type { Context, Wallet } from "./connector";

export const SCHEMA_VERSION = 1;

// ---------- handshake ----------
// Runs once per PAGE the package loads: a multi-page package repeats it on every page, and
// the host answers each time with a fresh MessagePort.
//
// iframe -> host window (parent.postMessage, "*"): "a page is here". Sent by connector
// >= 2.1.0 as soon as it runs (repeated briefly until init arrives). It carries nothing the
// host trusts: the host only checks that ev.source is its own iframe, then sends init.
// Older connectors send no hello; for those the host sends init on the iframe's load event.
export interface HelloMessage {
  type: "everloop:hello";
  schema_version: 1;
  doc: string; // one id per loaded page, so a repeated hello is not taken for a new page
  connector?: string; // connector version (informational)
}
// host -> iframe (window.postMessage, transfer [MessagePort]). targetOrigin MUST be "*":
// the iframe is sandboxed without allow-same-origin, so its origin is opaque ("null") and
// the browser silently drops a message addressed to play_origin. The init carries no
// secret; the transferred port is the private channel.
export interface InitMessage {
  type: "everloop:init";
  schema_version: 1;
}
// iframe -> host (over the port), exactly once per page:
export interface ReadyMessage {
  type: "everloop:ready";
  schema_version: 1;
}
// host -> iframe (over the port): initial context + wallet snapshot:
export interface ContextMessage {
  type: "everloop:context";
  schema_version: 1;
  context: Context;
  wallet: Wallet;
}

// ---------- request messages (iframe -> host over the port) ----------
interface Base {
  schema_version: 1;
  event_id: string; // UUID; correlation id (+ idempotency key for writes)
}
export interface EarnMsg extends Base {
  type: "everloop:earn";
  subject: string;
  amount: number;
  source: string;
}
export interface PurchaseMsg extends Base {
  type: "everloop:purchase";
  subject: string;
  item_key: string;
  price: number;
}
export interface SetStateMsg extends Base {
  type: "everloop:set-state";
  slot: string;
  blob: unknown; // opaque; size-capped server-side
}
export interface LogEventMsg extends Base {
  type: "everloop:log-event";
  event_type: string;
  subject?: string;
  data?: Record<string, unknown>;
}
export interface GetContextMsg extends Base {
  type: "everloop:get-context";
}
export interface GetWalletMsg extends Base {
  type: "everloop:get-wallet";
  subject: string;
}
export interface GetInventoryMsg extends Base {
  type: "everloop:get-inventory";
  subject: string;
}
export interface GetStateMsg extends Base {
  type: "everloop:get-state";
  slot: string;
}

export type RequestMessage =
  | EarnMsg
  | PurchaseMsg
  | SetStateMsg
  | LogEventMsg
  | GetContextMsg
  | GetWalletMsg
  | GetInventoryMsg
  | GetStateMsg;

// ---------- confirm (host -> iframe over the port) ----------
// `payload` is one of the *Confirm / Wallet / Context / InventoryItem[] / opaque-blob shapes,
// chosen by the request `type`. The host NEVER synthesises `accepted` locally — it relays the
// server's decision; `status:"pending"` is a real state during offline retry.
export interface ConfirmMessage {
  type: "everloop:confirm";
  schema_version: 1;
  event_id: string; // echoes the request event_id
  status: "accepted" | "rejected" | "pending";
  payload?: unknown;
  reject_reason?: string;
}
