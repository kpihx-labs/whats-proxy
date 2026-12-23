/**
 * Human-in-the-loop review for potentially consequential WhatsApp actions.
 *
 * Builds a universal `ApprovalRequest` (including `display_context` enrichment
 * from the local Store) and delegates the decision to the configured
 * `HitlProvider`:
 *   - `HITL_BACKEND=local-web` (default): loopback editable review page on an
 *     OS-assigned port — preserves all legacy tests and local workflows.
 *   - `HITL_BACKEND=external`: hitl-core signed approval queue.
 *
 * Both backends fail closed: any timeout, tamper, or backend error returns a
 * `rejected` response so no action is executed.
 */

import { randomUUID } from "node:crypto";
import type { ZodTypeAny } from "zod";

import {
  ApprovalError,
  DEFAULT_TIMEOUT_SEC,
  canonicalJson,
  envNumber,
  providerFromEnv,
  type ApprovalRequest,
  type ApprovalResponse,
  type HitlProvider,
  type ReviewMode,
  type RiskLevel,
} from "./hitl/provider.ts";

export interface HITLResponse {
  /** `approved` after a reviewer accepts, `adjusted` after an edited decision, else `rejected`. */
  status: "approved" | "rejected" | "adjusted";
  /** The reviewed payload, or null when rejected or timed out. */
  payload: Record<string, unknown> | null;
  /** Whether the reviewer submitted JSON different from the original. */
  edited: boolean;
  /** Optional reviewer rationale. */
  comment: string;
}

export interface RequestApprovalOpts {
  reviewMode?: string;
  store?: any;
  accountPhone?: string;
  /** Identity fields locked by preflight — forwarded to the provider. */
  lockedFields?: string[];
  /** Action Zod schema used by ExternalBackend to re-validate edited decisions. */
  schema?: ZodTypeAny;
  rationale?: string;
  riskLevel?: RiskLevel;
  /** Provider override (used in tests). */
  provider?: HitlProvider;
}

// ── Display context enrichment ───────────────────────────────────────────────

const MESSAGE_ACTIONS = [
  "send-text", "send-image", "send-video", "send-audio", "send-document",
  "send-sticker", "send-location", "send-contact", "send-poll", "edit-message",
  "forward-message", "send-batch", "send-reaction", "delete-message",
];

const REFERENCED_MESSAGE_ACTIONS = ["delete-message", "edit-message", "send-reaction", "forward-message"];

/**
 * Resolve contact/group names and referenced messages from the local Store so
 * both local-web and external review UIs get human-readable context.
 */
export function buildDisplayContext(
  action: string,
  payload: Record<string, unknown>,
  store?: any,
  accountPhone?: string,
): Record<string, unknown> {
  const resolvedNames: Record<string, string> = {};
  if (store) {
    const jidsToResolve = new Set<string>();
    if (payload.jid) jidsToResolve.add(String(payload.jid));
    if (payload.to) jidsToResolve.add(String(payload.to));
    if (payload.to_jid) jidsToResolve.add(String(payload.to_jid));
    if (payload.from_chat) jidsToResolve.add(String(payload.from_chat));
    if (Array.isArray(payload.jids)) for (const j of payload.jids) jidsToResolve.add(String(j));
    if (Array.isArray(payload.to)) for (const j of payload.to) jidsToResolve.add(String(j));
    if (Array.isArray(payload.contacts)) {
      for (const c of payload.contacts) if (c && c.phone) jidsToResolve.add(String(c.phone));
    }
    for (const jid of jidsToResolve) {
      try {
        const name = store.resolveContactName(jid);
        if (name) resolvedNames[jid] = name;
      } catch { /* non-fatal */ }
    }
  }

  let referencedMsg: Record<string, unknown> | null = null;
  if (REFERENCED_MESSAGE_ACTIONS.includes(action) && store) {
    const messageId = String(payload.message_id || payload.from_message_id || "");
    const jid = String(payload.jid || "");
    if (messageId) {
      try {
        const msg = store.getMessage(messageId);
        if (msg) {
          referencedMsg = msg as unknown as Record<string, unknown>;
          const msgJid = (msg as any)?.key?.remoteJid;
          if (msgJid && !resolvedNames[msgJid]) {
            try {
              const name = store.resolveContactName(msgJid);
              if (name) resolvedNames[msgJid] = name;
            } catch { /* non-fatal */ }
          }
        }
      } catch { /* message not in store — non-fatal */ }
      if (!referencedMsg && jid) {
        try {
          const chat = store.getChat(jid);
          if (chat) referencedMsg = { info: { name: (chat as any)?.name || (chat as any)?.pushName || jid, jid } };
        } catch { /* non-fatal */ }
      }
    }
  }

  return {
    resolved_names: resolvedNames,
    referenced_msg: referencedMsg,
    account_phone: accountPhone || "unknown",
  };
}

/** Map whats-proxy's legacy review mode onto the canonical HITL modes. */
export function mapReviewMode(mode?: string): ReviewMode {
  if (mode === "message") return "diff";
  if (mode === "card" || mode === "diff" || mode === "text") return mode;
  return "card";
}

const CRITICAL_ACTIONS = new Set([
  "delete-message", "group-leave", "group-disband", "community-leave", "raw",
  "contact-block", "community-participants",
]);
const HIGH_ACTIONS = new Set(["group-invite", "profile-privacy", "chat-manage", "contact-tags"]);

/** Derive a conservative risk level for the review card. */
export function riskForAction(action: string, payload: Record<string, unknown>): RiskLevel {
  if (CRITICAL_ACTIONS.has(action)) return "critical";
  if (HIGH_ACTIONS.has(action) && !["get", "list", "list_by_tag"].includes(String(payload.action))) {
    return "high";
  }
  return "medium";
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Open a human review (local web page or external hitl-core) and await a decision.
 *
 * Args:
 *   action: Kebab-case action being reviewed.
 *   payload: Validated action payload proposed by the caller.
 *   opts: Review mode, Store for display enrichment, account phone, locked
 *     identity fields, and Zod schema for decision re-validation.
 *
 * Returns:
 *   The approval decision, submitted payload, edit flag, and reviewer comment.
 *   A timeout or provider failure produces `status="rejected"` (fail-closed).
 *
 * Examples:
 *   await requestApproval("send-text", { jid: "33600000000", text: "Hello" })
 *   // => { status: "approved", payload: { jid: "33600000000", text: "Hello" }, edited: false, comment: "" }
 *
 *   await requestApproval("delete-message", { jid: "120363@g.us", message_id: "ABC" })
 *   // => { status: "rejected", payload: null, edited: false, comment: "Too destructive" }
 */
export function requestApproval(
  action: string,
  payload: Record<string, unknown>,
  opts?: RequestApprovalOpts,
): Promise<HITLResponse> {
  const now = Date.now() / 1000;
  const timeoutSec = envNumber(process.env.HITL_TIMEOUT, DEFAULT_TIMEOUT_SEC);
  const request: ApprovalRequest = {
    request_id: randomUUID(),
    service: "whats-proxy",
    action,
    actor: opts?.accountPhone || "unknown",
    rationale: opts?.rationale || `Human review required for ${action}`,
    payload,
    original_payload: JSON.parse(canonicalJson(payload)) as Record<string, unknown>,
    display_context: buildDisplayContext(action, payload, opts?.store, opts?.accountPhone),
    locked_fields: opts?.lockedFields || [],
    review_mode: mapReviewMode(opts?.reviewMode ?? (MESSAGE_ACTIONS.includes(action) ? "message" : "default")),
    risk_level: opts?.riskLevel || riskForAction(action, payload),
    created_at: now,
    expires_at: now + timeoutSec,
    callback_url: process.env.HITL_CALLBACK_URL || null,
  };

  const provider = opts?.provider || providerFromEnv();
  return provider.requestApproval(request, { schema: opts?.schema })
    .then((response: ApprovalResponse) => {
      if (response.status === "rejected") {
        return {
          status: "rejected" as const,
          payload: null,
          edited: false,
          comment: response.comment || "Rejected",
        };
      }
      return {
        status: response.status,
        payload: response.payload,
        edited: response.edited,
        comment: response.comment,
      };
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`\n⚠️ [HITL] Approval failed (fail-closed): ${message}\n`);
      return {
        status: "rejected" as const,
        payload: null,
        edited: false,
        comment: `HITL approval failed (fail-closed): ${message}`,
      };
    });
}

export { ApprovalError } from "./hitl/provider.ts";
