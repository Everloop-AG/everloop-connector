// FROZEN CONTRACT — HTTP API between the EverLoop host adaptor (FE, privileged) and
// Everloop-CMS-Backend. The in-iframe package NEVER calls these; only the host does,
// carrying the session pass. All connector reads/writes flow through ONE choke point:
// POST /launches/:launchId/events (type-dispatched). Reads for the launcher chrome use
// the dedicated GETs under studentAuth.

import type { Context, Wallet } from "./connector";
import type { RequestMessage, ConfirmMessage } from "./messages";

export const API_BASE = "/api/v1";

// GET /secure-player/play-url/:packageId   (studentAuth)
//   query: { subject: string; student_id: string }
export interface PlayUrlResponse {
  playUrl: string; // signed CloudFront URL to the package index.html on play.<domain>
  play_origin: string; // e.g. "https://play.agrader.sg" — handshake targetOrigin + iframe src origin
  sessionPass: string; // HMAC session pass — HOST-ONLY; never transferred into the iframe
  launch_id: string;
  subject: string;
  context: Context;
  wallet: Wallet;
}

// POST /launches   (studentAuth)
//   binds body.student_id ∈ req.user.student_ids (cross-student 403 gate)
export interface CreateLaunchRequest {
  package_id: string;
  package_version?: string;
  student_id: string;
  subject: string;
}
export interface CreateLaunchResponse {
  launch_id: string;
  sessionPass: string;
  context: Context;
  wallet: Wallet;
}

// POST /launches/:launchId/events   (sessionPassAuth; header "X-Session-Pass")
//   body = exactly one RequestMessage (validated against message_protocol.schema.json)
//   response = one ConfirmMessage (server-decided)
export type EventRequest = RequestMessage;
export type EventResponse = ConfirmMessage;

// POST /launches/:launchId/end   (sessionPassAuth; sendBeacon-friendly, pass may be in body)
export interface EndLaunchRequest {
  sessionPass?: string;
}

// --- launcher-chrome reads (studentAuth; NOT the in-iframe path) ---
// GET /quests/wallet   query: { subject, student_id } -> Wallet
// GET /quests/context  query: { package_id, student_id } -> Context

// --- admin / edu upload (adminAuth) ---
// POST /packages   (adminAuth UPLOAD_PACKAGE)  — init presigned upload
export interface InitUploadRequest {
  package_id: string;
  filename: string;
}
export interface InitUploadResponse {
  upload_id: string;
  uploadUrl: string; // presigned S3 PUT (upload bucket)
}
// POST /packages/:packageId/versions   (adminAuth UPLOAD_PACKAGE)  — finalize + scan/unzip
export interface FinalizeVersionRequest {
  upload_id: string;
}
export interface FinalizeVersionResponse {
  version: string;
  status: "staged" | "failed";
  reasons?: string[];
}
// POST /packages/:packageId/versions/:version/publish   (adminAuth PUBLISH_PACKAGE)
export interface PublishResponse {
  status: "published";
}
