/**
 * Universal external HITL provider contract (mirrors hitl-sdk / hitl-core).
 *
 * `HITL_BACKEND=local-web` (default) preserves the legacy loopback review page
 * for tests and headless development. `HITL_BACKEND=external` delegates approval
 * to hitl-core: POST /approvals then poll GET /approvals/{id} until a signed
 * decision arrives. Decisions are verified with HMAC-SHA256 over canonical JSON,
 * checked for locked-field integrity, and re-validated against the action's Zod
 * schema. Any timeout, tamper, or backend error fails closed.
 */

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { exec as execCb } from "node:child_process";
import type { ZodTypeAny } from "zod";

export const DEFAULT_TIMEOUT_SEC = 600;
export const ALLOWED_STATUS = ["approved", "rejected", "adjusted"] as const;
export const REVIEW_MODES = ["card", "diff", "text"] as const;
export const RISK_LEVELS = ["low", "medium", "high", "critical"] as const;
export const DECISION_FIELDS = [
  "request_id", "status", "payload", "comment", "edited", "reviewer", "nonce", "timestamp",
] as const;
export const REQUEST_FIELDS = [
  "request_id", "service", "action", "actor", "rationale", "payload",
  "original_payload", "display_context", "locked_fields", "review_mode",
  "risk_level", "expires_at", "created_at", "callback_url",
] as const;

export type ApprovalStatus = (typeof ALLOWED_STATUS)[number];
export type ReviewMode = (typeof REVIEW_MODES)[number];
export type RiskLevel = (typeof RISK_LEVELS)[number];

export interface ApprovalRequest {
  request_id: string;
  service: string;
  action: string;
  actor: string;
  rationale: string;
  payload: Record<string, unknown>;
  original_payload: Record<string, unknown>;
  display_context: Record<string, unknown>;
  locked_fields: string[];
  review_mode: ReviewMode;
  risk_level: RiskLevel;
  expires_at: number;
  created_at: number;
  callback_url: string | null;
}

export interface ApprovalResponse {
  request_id: string;
  status: ApprovalStatus;
  payload: Record<string, unknown>;
  comment: string;
  edited: boolean;
  reviewer: string;
  signature: string;
  nonce: string;
  timestamp: number;
}

export interface ApprovalOptions {
  /** Zod action schema used to re-validate an external decision's payload. */
  schema?: ZodTypeAny;
}

export interface HitlProvider {
  requestApproval(request: ApprovalRequest, opts?: ApprovalOptions): Promise<ApprovalResponse>;
}

export class ApprovalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApprovalError";
  }
}

export class LockedFieldError extends ApprovalError {
  constructor(message: string) {
    super(message);
    this.name = "LockedFieldError";
  }
}

// ── Canonical JSON, signing, validation ──────────────────────────────────────

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    if (typeof (value as { toJSON?: unknown }).toJSON === "function") {
      return sortKeys((value as { toJSON: () => unknown }).toJSON());
    }
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(entries.map(([k, v]) => [k, sortKeys(v)]));
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new ApprovalError("non-serializable value");
  }
  return value;
}

/** Deterministic JSON matching hitl-core's `canonical_json`. */
export function canonicalJson(value: unknown): string {
  const json = JSON.stringify(sortKeys(value));
  if (json === undefined) return "null";
  return json;
}

/** The exact decision fields covered by the HMAC (everything except `signature`). */
export function signingDict(response: Partial<ApprovalResponse>): Record<string, unknown> {
  return Object.fromEntries(DECISION_FIELDS.map((field) => [field, response[field]]));
}

export function signResponse(response: ApprovalResponse, secret: string): string {
  if (!secret) throw new ApprovalError("HITL_SIGNING_SECRET is required");
  const digest = createHmac("sha256", secret)
    .update(canonicalJson(signingDict(response)), "utf8")
    .digest("hex");
  response.signature = digest;
  return digest;
}

export function verifyResponse(response: ApprovalResponse, secret: string): boolean {
  if (!secret || typeof response.signature !== "string" || !response.signature) return false;
  const supplied = response.signature.startsWith("sha256=")
    ? response.signature.slice(7)
    : response.signature;
  if (!/^[0-9a-f]{64}$/i.test(supplied)) return false;
  const expected = createHmac("sha256", secret)
    .update(canonicalJson(signingDict(response)), "utf8")
    .digest("hex");
  return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(supplied.toLowerCase(), "hex"));
}

function fieldValue(data: Record<string, unknown>, path: string): unknown {
  const parts = path.split(".");
  // Accept both "jid" (sdk/policies) and "payload.jid" / "$.jid" (hitl-core).
  if (parts[0] === "payload" || parts[0] === "$") parts.shift();
  let cur: unknown = data;
  for (const part of parts) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur) || !(part in cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** Reject any decision that alters a locked field of the original payload. */
export function validateLockedFields(
  original: Record<string, unknown>,
  edited: Record<string, unknown>,
  lockedFields: string[],
): void {
  for (const path of lockedFields) {
    if (canonicalJson(fieldValue(original, path)) !== canonicalJson(fieldValue(edited, path))) {
      throw new LockedFieldError(`locked field changed: ${path}`);
    }
  }
}

export function validateRequest(request: ApprovalRequest): void {
  if (typeof request.request_id !== "string" || request.request_id.length < 8) {
    throw new ApprovalError("invalid request_id");
  }
  if (!request.service || !request.action) {
    throw new ApprovalError("service and action are required");
  }
  if (!REVIEW_MODES.includes(request.review_mode)) {
    throw new ApprovalError(`invalid review_mode: ${String(request.review_mode)}`);
  }
  if (!RISK_LEVELS.includes(request.risk_level)) {
    throw new ApprovalError(`invalid risk_level: ${String(request.risk_level)}`);
  }
  if (!Number.isFinite(request.expires_at) || request.expires_at <= Date.now() / 1000) {
    throw new ApprovalError("request expired");
  }
}

function normalizeResponse(raw: unknown, requestId: string): ApprovalResponse {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApprovalError("approval response must be a JSON object");
  }
  const data = raw as Record<string, unknown>;
  if (data.request_id !== requestId) {
    throw new ApprovalError("response request_id does not match URL");
  }
  if (!ALLOWED_STATUS.includes(data.status as ApprovalStatus)) {
    throw new ApprovalError("invalid approval status");
  }
  const timestamp = data.timestamp;
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) {
    throw new ApprovalError("missing or invalid decision timestamp");
  }
  if (typeof data.nonce !== "string" || !data.nonce) {
    throw new ApprovalError("missing decision nonce");
  }
  const payload = data.payload && typeof data.payload === "object" && !Array.isArray(data.payload)
    ? (data.payload as Record<string, unknown>)
    : {};
  return {
    request_id: requestId,
    status: data.status as ApprovalStatus,
    payload,
    comment: typeof data.comment === "string" ? data.comment : "",
    edited: data.edited === true,
    reviewer: typeof data.reviewer === "string" ? data.reviewer : "",
    signature: typeof data.signature === "string" ? data.signature : "",
    nonce: data.nonce,
    timestamp,
  };
}

export function envNumber(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// ── External backend (hitl-core) ─────────────────────────────────────────────

export class ExternalBackend implements HitlProvider {
  readonly url: string;
  readonly token: string;
  readonly secret: string;
  readonly timeout: number;
  readonly pollInterval: number;
  readonly timestampSkew: number;

  constructor(
    url: string,
    token: string,
    secret: string,
    timeout = DEFAULT_TIMEOUT_SEC,
    pollInterval = 0.5,
    timestampSkew = 300,
  ) {
    if (!url || !token || !secret) {
      throw new ApprovalError("HITL_URL, HITL_TOKEN and HITL_SIGNING_SECRET are required");
    }
    this.url = url.replace(/\/+$/, "");
    this.token = token;
    this.secret = secret;
    this.timeout = timeout;
    this.pollInterval = Math.max(0.01, pollInterval);
    this.timestampSkew = timestampSkew;
  }

  private async request(method: string, path: string, body?: ApprovalRequest): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(5000, Math.max(100, this.timeout * 1000)));
    try {
      const response = await fetch(this.url + path, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : canonicalJson(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new ApprovalError(`hitl-core HTTP ${response.status}: ${path}`);
      }
      const data = await response.json();
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new ApprovalError(`hitl-core invalid JSON response: ${path}`);
      }
      return data as Record<string, unknown>;
    } catch (error) {
      if (error instanceof ApprovalError) throw error;
      throw new ApprovalError(`hitl-core unreachable: ${path}: ${(error as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async requestApproval(request: ApprovalRequest, opts?: ApprovalOptions): Promise<ApprovalResponse> {
    validateRequest(request);
    // Only the canonical wire fields are sent to hitl-core.
    const wire = Object.fromEntries(REQUEST_FIELDS.map((field) => [field, request[field]])) as unknown as ApprovalRequest;
    await this.request("POST", "/approvals", wire);

    const deadline = Math.min(Date.now() + this.timeout * 1000, request.expires_at * 1000);
    while (Date.now() < deadline) {
      const data = await this.request("GET", `/approvals/${encodeURIComponent(request.request_id)}`);
      if (data.status !== "pending" && data.response) {
        const response = normalizeResponse(data.response, request.request_id);
        if (!verifyResponse(response, this.secret)) {
          throw new ApprovalError("invalid HITL signature");
        }
        if (this.timestampSkew > 0 && Math.abs(Date.now() / 1000 - response.timestamp) > this.timestampSkew) {
          throw new ApprovalError("decision timestamp outside allowed skew");
        }
        validateLockedFields(request.original_payload, response.payload, request.locked_fields);
        if (response.status !== "rejected" && opts?.schema) {
          const parsed = opts.schema.safeParse(response.payload);
          if (!parsed.success) {
            throw new ApprovalError(
              `invalid decision payload: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
            );
          }
        }
        return response;
      }
      const waitMs = Math.min(this.pollInterval * 1000, Math.max(0, deadline - Date.now()));
      if (waitMs > 0) await Bun.sleep(waitMs);
    }
    throw new ApprovalError("approval timed out");
  }
}

// ── Local-web backend (legacy loopback review page) ──────────────────────────

const TEMPLATES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "templates");
const TEMPLATE_PATH = join(TEMPLATES_DIR, "hitl.html");
const MESSAGE_TEMPLATE_PATH = join(TEMPLATES_DIR, "message-review.html");
const STYLESHEET_PATH = join(TEMPLATES_DIR, "hitl.css");
const MESSAGE_ACTIONS = [
  "send-text", "send-image", "send-video", "send-audio", "send-document",
  "send-sticker", "send-location", "send-contact", "send-poll", "edit-message",
  "forward-message", "send-batch", "send-reaction", "delete-message",
];

/**
 * Escape JSON text embedded in HTML <script> blocks so untrusted payload data
 * cannot close the script element (</script>), open HTML comments, or break
 * JS/JSON line parsing (U+2028/U+2029). Escapes stay valid JSON string content.
 */
export function escapeJsonForScript(raw: string): string {
  return raw
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function renderTemplate(
  templatePath: string,
  requestId: string,
  action: string,
  payload: Record<string, unknown>,
  referencedMsg?: Record<string, unknown> | null,
  resolvedNames?: Record<string, string>,
  accountPhone?: string,
): string {
  let refMsgDisplay = referencedMsg ? JSON.stringify(referencedMsg, null, 2) : "";
  let payloadDisplay: string;
  try {
    payloadDisplay = JSON.stringify(payload, null, 2);
  } catch {
    payloadDisplay = String(payload);
  }
  let html: string;
  try {
    html = readFileSync(templatePath, "utf-8");
  } catch {
    return `<!doctype html><html><body><h2>Template not found: ${templatePath}</h2></body></html>`;
  }
  // Function replacements avoid $& / $' interpretation in the replacement string.
  html = html.replace(/\{\{FUNC_NAME\}\}/g, () => action);
  html = html.replace(/\{\{PAYLOAD_JSON\}\}/g, () => escapeJsonForScript(payloadDisplay));
  html = html.replace(/\{\{REQUEST_ID\}\}/g, () => requestId);
  html = html.replace(/\{\{REFERENCED_MSG\}\}/g, () => escapeJsonForScript(refMsgDisplay));
  html = html.replace(/\{\{RESOLVED_NAMES\}\}/g, () => escapeJsonForScript(JSON.stringify(resolvedNames || {})));
  html = html.replace(/\{\{ACCOUNT_PHONE\}\}/g, () => accountPhone || "unknown");
  return html;
}

function parseQuery(url: string): Map<string, string> {
  const params = new Map<string, string>();
  const idx = url.indexOf("?");
  if (idx === -1) return params;
  for (const pair of url.slice(idx + 1).split("&")) {
    const [key, ...rest] = pair.split("=");
    if (key) params.set(decodeURIComponent(key), decodeURIComponent(rest.join("=")));
  }
  return params;
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => resolve(body));
    request.on("error", reject);
  });
}

interface LocalInFlight {
  request: ApprovalRequest;
  resolve: (response: ApprovalResponse) => void;
  timeout: ReturnType<typeof setTimeout>;
  close: () => void;
}

export class LocalWebBackend implements HitlProvider {
  readonly timeout: number;
  readonly signingSecret: string;
  private readonly activeRequests = new Map<string, LocalInFlight>();

  constructor(timeout = DEFAULT_TIMEOUT_SEC, signingSecret?: string) {
    this.timeout = timeout;
    this.signingSecret = signingSecret ?? process.env.HITL_SIGNING_SECRET ?? "local-web";
  }

  async requestApproval(request: ApprovalRequest): Promise<ApprovalResponse> {
    validateRequest(request);
    return new Promise<ApprovalResponse>((resolve) => {
      const server = createServer(async (req, res) => {
        try {
          if (req.method === "GET") {
            this.handleGet(req, res);
          } else if (req.method === "POST") {
            await this.handlePost(req, res);
          } else {
            res.writeHead(405).end("Method not allowed");
          }
        } catch (error) {
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end(`Internal error: ${(error as Error).message}`);
        }
      });

      const timeout = setTimeout(() => {
        const pending = this.activeRequests.get(request.request_id);
        if (pending) this.activeRequests.delete(request.request_id);
        server.close();
        resolve({
          request_id: request.request_id,
          status: "rejected",
          payload: {},
          edited: false,
          comment: "HITL timeout expired (no response received)",
          reviewer: "",
          signature: "",
          nonce: "",
          timestamp: Date.now() / 1000,
        });
      }, Math.min(this.timeout * 1000, Math.max(0, request.expires_at * 1000 - Date.now())));

      this.activeRequests.set(request.request_id, {
        request,
        resolve,
        timeout,
        close: () => server.close(),
      });

      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;
        const url = `http://127.0.0.1:${port}/review?id=${request.request_id}`;
        process.stderr.write(
          `\n🚀 [HITL] ACTION REVIEW REQUIRED\n` +
          `📱 Account: ${String(request.display_context.account_phone || "unknown")}\n` +
          `🔗 ${url}\n` +
          `📝 Action: ${request.action}\n` +
          `If the browser doesn't open, connect from a machine with a GUI:\n` +
          `   ssh -L ${port}:localhost:${port} your-host\n`,
        );
        if (!process.env.WHATS_PROXY_NO_BROWSER) {
          setTimeout(() => {
            try {
              execCb(`xdg-open '${url}'`, () => {});
            } catch { /* URL remains available on stderr */ }
          }, 200);
        }
      });
    });
  }

  private handleGet(request: IncomingMessage, response: ServerResponse): void {
    const url = request.url || "/";
    if (url === "/assets/hitl.css") {
      try {
        response.writeHead(200, { "Content-Type": "text/css; charset=utf-8" });
        response.end(readFileSync(STYLESHEET_PATH));
      } catch {
        response.writeHead(404).end("CSS not found");
      }
      return;
    }
    if (!url.startsWith("/review")) {
      response.writeHead(404).end("Not found");
      return;
    }
    const requestId = parseQuery(url).get("id") || "";
    const pending = this.activeRequests.get(requestId);
    if (!pending) {
      response.writeHead(404, { "Content-Type": "text/plain" });
      response.end("Review request not found.");
      return;
    }

    const approval = pending.request;
    const isMessage = approval.review_mode === "diff" || MESSAGE_ACTIONS.includes(approval.action);
    const templatePath = isMessage ? MESSAGE_TEMPLATE_PATH : TEMPLATE_PATH;
    const resolvedNames = (approval.display_context.resolved_names as Record<string, string>) || {};
    const referencedMsg = (approval.display_context.referenced_msg as Record<string, unknown>) || null;
    const accountPhone = approval.display_context.account_phone as string | undefined;

    const html = renderTemplate(templatePath, requestId, approval.action, approval.payload, referencedMsg, resolvedNames, accountPhone);
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(html);
  }

  private async handlePost(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.url !== "/submit") {
      response.writeHead(404).end("Not found");
      return;
    }
    let body: string;
    try {
      body = await readBody(request);
    } catch {
      response.writeHead(400, { "Content-Type": "text/plain" });
      response.end("Failed to read request body.");
      return;
    }
    let submitted: Record<string, unknown>;
    try {
      submitted = JSON.parse(body);
      if (!submitted || typeof submitted !== "object" || Array.isArray(submitted)) throw new Error("not an object");
    } catch {
      response.writeHead(400, { "Content-Type": "text/plain" });
      response.end("Invalid JSON.");
      return;
    }

    const requestId = String(submitted.id || "");
    const pending = this.activeRequests.get(requestId);
    if (!pending) {
      response.writeHead(404, { "Content-Type": "text/plain" });
      response.end("Review request not found.");
      return;
    }

    const status = String(submitted.status || "rejected");
    if (!ALLOWED_STATUS.includes(status as ApprovalStatus)) {
      response.writeHead(400, { "Content-Type": "text/plain" });
      response.end("Invalid status.");
      return;
    }

    let payload: Record<string, unknown> | null = null;
    const rawPayload = submitted.payload;
    if (rawPayload && typeof rawPayload === "object" && !Array.isArray(rawPayload)) {
      payload = rawPayload as Record<string, unknown>;
    } else if (typeof rawPayload === "string") {
      try {
        const parsed = JSON.parse(rawPayload);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed;
      } catch { /* keep null */ }
    }
    if (!payload) payload = { ...pending.request.payload };

    // Compare only fields that existed in the original — the template's sync()
    // adds helper fields like `to`, which must NOT count as a reviewer edit.
    const edited = Object.keys(pending.request.payload).some(
      (k) => canonicalJson(payload![k]) !== canonicalJson(pending.request.payload[k]),
    );

    try {
      validateLockedFields(pending.request.original_payload, payload, pending.request.locked_fields);
    } catch (error) {
      response.writeHead(403, { "Content-Type": "text/plain" });
      response.end((error as Error).message);
      return;
    }

    const decision: ApprovalResponse = {
      request_id: requestId,
      status: status as ApprovalStatus,
      payload: status === "rejected" ? {} : payload,
      comment: String(submitted.comment || ""),
      edited: status === "rejected" ? false : edited,
      reviewer: String(submitted.reviewer || "local-user"),
      signature: "",
      nonce: randomUUID(),
      timestamp: Date.now() / 1000,
    };
    signResponse(decision, this.signingSecret);

    response.writeHead(200, { "Content-Type": "application/json" });
    response.end('{"ok":true}');

    clearTimeout(pending.timeout);
    this.activeRequests.delete(requestId);
    pending.close();
    pending.resolve(decision);
  }
}

// ── Factory ──────────────────────────────────────────────────────────────────

export function providerFromEnv(env: NodeJS.ProcessEnv = process.env): HitlProvider {
  const backend = env.HITL_BACKEND || "local-web";
  const timeout = envNumber(env.HITL_TIMEOUT, DEFAULT_TIMEOUT_SEC);
  if (backend === "external") {
    return new ExternalBackend(
      env.HITL_URL || "",
      env.HITL_TOKEN || "",
      env.HITL_SIGNING_SECRET || "",
      timeout,
      envNumber(env.HITL_POLL_INTERVAL, 0.5),
    );
  }
  if (backend === "local-web") return new LocalWebBackend(timeout);
  throw new ApprovalError(`unknown HITL_BACKEND: ${backend}`);
}
