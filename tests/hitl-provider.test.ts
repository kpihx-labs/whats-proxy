/**
 * whats-proxy — universal HITL provider tests (local-web + external hitl-core).
 *
 * Covers the canonical request/response contract, HMAC signing and tamper
 * detection, locked-field / identity enforcement, Zod re-validation, backend
 * failures, and fail-closed timeouts.
 */

import { describe, expect, test } from "bun:test";
import { z } from "zod";

import {
  ApprovalError,
  ExternalBackend,
  LocalWebBackend,
  canonicalJson,
  providerFromEnv,
  signResponse,
  validateLockedFields,
  verifyResponse,
  type ApprovalRequest,
  type ApprovalResponse,
} from "../src/whats_proxy/hitl/provider.ts";
import {
  buildDisplayContext,
  mapReviewMode,
  requestApproval,
  riskForAction,
} from "../src/whats_proxy/hitl.ts";
import { protectAction, type ActionPolicy } from "../src/whats_proxy/actions/policies.ts";
import { okResult } from "../src/whats_proxy/helpers.ts";
import type { ActionContext, ActionDef } from "../src/whats_proxy/actions/types.ts";

const SECRET = "test-signing-secret";
const TOKEN = "test-bearer-token";
const PAYLOAD = { jid: "33600000000@s.whatsapp.net", text: "Hello" };
const SCHEMA = z.object({ jid: z.string(), text: z.string() });

function makeRequest(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  const now = Date.now() / 1000;
  return {
    request_id: "req-0123456789abcdef",
    service: "whats-proxy",
    action: "send-text",
    actor: "33600000000",
    rationale: "Human review required for send-text",
    payload: { ...PAYLOAD },
    original_payload: { ...PAYLOAD },
    display_context: { resolved_names: {}, referenced_msg: null, account_phone: "33600000000" },
    locked_fields: [],
    review_mode: "diff",
    risk_level: "medium",
    created_at: now,
    expires_at: now + 600,
    callback_url: null,
    ...overrides,
  };
}

function makeDecision(overrides: Partial<ApprovalResponse> = {}): ApprovalResponse {
  return {
    request_id: "req-0123456789abcdef",
    status: "approved",
    payload: { ...PAYLOAD },
    comment: "Looks good",
    edited: false,
    reviewer: "reviewer@example.org",
    signature: "",
    nonce: "nonce-1234",
    timestamp: Date.now() / 1000,
    ...overrides,
  };
}

function signedDecision(overrides: Partial<ApprovalResponse> = {}, secret = SECRET): ApprovalResponse {
  const decision = makeDecision(overrides);
  signResponse(decision, secret);
  return decision;
}

type MockCoreHandler = (req: Request) => Response | Promise<Response>;

function mockCore(handler: MockCoreHandler) {
  const server = Bun.serve({ port: 0, fetch: handler });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

describe("canonical signing and locked-field validation", () => {
  test("canonicalJson sorts keys recursively with compact separators", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } }))
      .toBe('{"a":{"c":3,"d":2},"b":1}');
  });

  test("signs and verifies a decision; rejects tamper, wrong secret and missing signature", () => {
    const decision = makeDecision();
    signResponse(decision, SECRET);
    expect(decision.signature).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyResponse(decision, SECRET)).toBe(true);
    expect(verifyResponse({ ...decision, signature: `sha256=${decision.signature}` }, SECRET)).toBe(true);
    expect(verifyResponse(decision, "wrong-secret")).toBe(false);
    expect(verifyResponse({ ...decision, signature: "" }, SECRET)).toBe(false);
    // Tamper with a decision field after signing
    expect(verifyResponse({ ...decision, payload: { ...PAYLOAD, text: "tampered" } }, SECRET)).toBe(false);
    expect(verifyResponse({ ...decision, status: "adjusted" }, SECRET)).toBe(false);
    expect(verifyResponse({ ...decision, comment: "different" }, SECRET)).toBe(false);
  });

  test("validateLockedFields accepts unchanged flat and dotted paths, rejects changes", () => {
    const original = { jid: "a@s.whatsapp.net", nested: { id: "ABC" } };
    const edited = { jid: "a@s.whatsapp.net", nested: { id: "ABC" }, text: "new" };
    expect(() => validateLockedFields(original, edited, ["jid", "nested.id", "payload.jid"])).not.toThrow();
    expect(() => validateLockedFields(original, { ...edited, jid: "b@s.whatsapp.net" }, ["jid"]))
      .toThrow(/locked field changed: jid/);
    expect(() => validateLockedFields(original, { ...edited, nested: { id: "DEF" } }, ["nested.id"]))
      .toThrow(/locked field changed: nested.id/);
  });

  test("providerFromEnv selects backend from HITL_BACKEND and HITL_TIMEOUT", () => {
    expect(providerFromEnv({})).toBeInstanceOf(LocalWebBackend);
    const external = providerFromEnv({
      HITL_BACKEND: "external",
      HITL_URL: "http://127.0.0.1:7678",
      HITL_TOKEN: TOKEN,
      HITL_SIGNING_SECRET: SECRET,
      HITL_TIMEOUT: "12.5",
    });
    expect(external).toBeInstanceOf(ExternalBackend);
    expect((external as ExternalBackend).timeout).toBe(12.5);
    expect(() => providerFromEnv({ HITL_BACKEND: "unknown" })).toThrow(/unknown HITL_BACKEND/);
    expect(() => new ExternalBackend("", TOKEN, SECRET)).toThrow(/HITL_URL/);
  });
});

describe("ExternalBackend (hitl-core)", () => {
  test("POSTs the canonical 14-field request, polls, verifies HMAC and Zod schema", async () => {
    const seen: Array<{ method: string; path: string; auth: string | null; body: unknown }> = [];
    let polls = 0;
    const core = mockCore(async (req) => {
      const url = new URL(req.url);
      seen.push({
        method: req.method,
        path: url.pathname,
        auth: req.headers.get("authorization"),
        body: req.method === "POST" ? await req.json() : null,
      });
      if (url.pathname === "/approvals" && req.method === "POST") {
        return Response.json({ ok: true, request_id: makeRequest().request_id, expires_at: makeRequest().expires_at }, { status: 201 });
      }
      if (url.pathname.startsWith("/approvals/") && req.method === "GET") {
        polls++;
        if (polls === 1) return Response.json({ status: "pending", request: makeRequest(), response: null });
        return Response.json({ status: "adjusted", request: makeRequest(), response: signedDecision({ status: "adjusted", edited: true, payload: { ...PAYLOAD, text: "Edited" } }) });
      }
      return Response.json({ ok: false }, { status: 404 });
    });

    try {
      const backend = new ExternalBackend(core.url, TOKEN, SECRET, 5, 0.01);
      const request = makeRequest({ locked_fields: ["jid"] });
      const decision = await backend.requestApproval(request, { schema: SCHEMA });
      expect(decision.status).toBe("adjusted");
      expect(decision.payload).toEqual({ ...PAYLOAD, text: "Edited" });
      expect(decision.edited).toBe(true);
      expect(decision.reviewer).toBe("reviewer@example.org");

      const post = seen.find((s) => s.method === "POST");
      expect(post?.path).toBe("/approvals");
      expect(post?.auth).toBe(`Bearer ${TOKEN}`);
      const body = post?.body as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual([
        "action", "actor", "callback_url", "created_at", "display_context",
        "expires_at", "locked_fields", "original_payload", "payload",
        "rationale", "request_id", "review_mode", "risk_level", "service",
      ]);
      expect(body.locked_fields).toEqual(["jid"]);
      expect(body.display_context).toEqual(request.display_context);
      expect(seen.filter((s) => s.method === "GET").map((s) => s.path))
        .toEqual([`/approvals/${request.request_id}`, `/approvals/${request.request_id}`]);
    } finally {
      core.stop();
    }
  });

  test("fails closed on tampered decision signature", async () => {
    const core = mockCore((req) => {
      const url = new URL(req.url);
      if (req.method === "POST") return Response.json({ ok: true }, { status: 201 });
      const decision = signedDecision();
      // Tamper after signing
      decision.payload = { ...PAYLOAD, text: "redirected" };
      return Response.json({ status: "approved", response: decision });
    });
    try {
      const backend = new ExternalBackend(core.url, TOKEN, SECRET, 5, 0.01);
      await expect(backend.requestApproval(makeRequest(), { schema: SCHEMA }))
        .rejects.toThrow(/invalid HITL signature/);
    } finally {
      core.stop();
    }
  });

  test("fails closed when a signed decision modifies a locked identity field", async () => {
    const core = mockCore((req) => {
      if (req.method === "POST") return Response.json({ ok: true }, { status: 201 });
      return Response.json({
        status: "adjusted",
        response: signedDecision({
          status: "adjusted", edited: true,
          payload: { ...PAYLOAD, jid: "99999999999@s.whatsapp.net" },
        }),
      });
    });
    try {
      const backend = new ExternalBackend(core.url, TOKEN, SECRET, 5, 0.01);
      await expect(backend.requestApproval(makeRequest({ locked_fields: ["jid"] }), { schema: SCHEMA }))
        .rejects.toThrow(/locked field changed: jid/);
    } finally {
      core.stop();
    }
  });

  test("fails closed when a signed decision violates the action Zod schema", async () => {
    const core = mockCore((req) => {
      if (req.method === "POST") return Response.json({ ok: true }, { status: 201 });
      return Response.json({
        status: "approved",
        response: signedDecision({ payload: { ...PAYLOAD, text: 42 as unknown as string } }),
      });
    });
    try {
      const backend = new ExternalBackend(core.url, TOKEN, SECRET, 5, 0.01);
      await expect(backend.requestApproval(makeRequest(), { schema: SCHEMA }))
        .rejects.toThrow(/invalid decision payload/);
    } finally {
      core.stop();
    }
  });

  test("fails closed on HTTP/auth errors and stale decision timestamps", async () => {
    const core = mockCore(() => Response.json({ ok: false }, { status: 401 }));
    try {
      const backend = new ExternalBackend(core.url, TOKEN, SECRET, 5, 0.01);
      await expect(backend.requestApproval(makeRequest())).rejects.toThrow(/hitl-core HTTP 401/);
    } finally {
      core.stop();
    }

    const stale = mockCore((req) => {
      if (req.method === "POST") return Response.json({ ok: true }, { status: 201 });
      return Response.json({ status: "approved", response: signedDecision({ timestamp: Date.now() / 1000 - 3600 }) });
    });
    try {
      const backend = new ExternalBackend(stale.url, TOKEN, SECRET, 5, 0.01);
      await expect(backend.requestApproval(makeRequest())).rejects.toThrow(/timestamp outside allowed skew/);
    } finally {
      stale.stop();
    }
  });

  test("fails closed when no decision arrives before timeout", async () => {
    const core = mockCore((req) => {
      if (req.method === "POST") return Response.json({ ok: true }, { status: 201 });
      return Response.json({ status: "pending", response: null });
    });
    try {
      const backend = new ExternalBackend(core.url, TOKEN, SECRET, 0.15, 0.02);
      await expect(backend.requestApproval(makeRequest())).rejects.toThrow(/approval timed out/);

      // requestApproval wrapper converts provider failure into a rejected decision
      const wrapper = await requestApproval("send-text", { ...PAYLOAD }, {
        provider: backend,
        schema: SCHEMA,
      });
      expect(wrapper.status).toBe("rejected");
      expect(wrapper.payload).toBeNull();
      expect(wrapper.comment).toContain("approval timed out");
    } finally {
      core.stop();
    }
  });
});

describe("LocalWebBackend and display context", () => {
  test("buildDisplayContext enriches names, referenced message and accountPhone", () => {
    const store = {
      resolveContactName: (jid: string) => (jid.startsWith("336") ? "Alice" : "Group"),
      getMessage: (id: string) => ({ key: { id, remoteJid: "33600000000@s.whatsapp.net" }, message: { conversation: "hi" } }),
      getChat: () => null,
    };
    const ctx = buildDisplayContext(
      "delete-message",
      { jid: "33600000000@s.whatsapp.net", message_id: "MSG1" },
      store,
      "33600000000",
    );
    expect(ctx.account_phone).toBe("33600000000");
    expect(ctx.resolved_names).toEqual({ "33600000000@s.whatsapp.net": "Alice" });
    expect(ctx.referenced_msg).toMatchObject({ key: { id: "MSG1" } });
  });

  test("maps legacy review modes and derives risk levels", () => {
    expect(mapReviewMode("message")).toBe("diff");
    expect(mapReviewMode("default")).toBe("card");
    expect(mapReviewMode("text")).toBe("text");
    expect(riskForAction("delete-message", {})).toBe("critical");
    expect(riskForAction("chat-manage", { action: "delete" })).toBe("high");
    expect(riskForAction("send-text", {})).toBe("medium");
  });

  test("local-web renders display_context and refuses locked-field edits", async () => {
    const stderr: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => { stderr.push(String(chunk)); return true; }) as never;
    try {
      const review = requestApproval("send-text", { ...PAYLOAD }, {
        lockedFields: ["jid"],
        accountPhone: "33600000000",
        provider: new LocalWebBackend(5),
      });
      for (let attempt = 0; attempt < 30 && stderr.length === 0; attempt++) await Bun.sleep(10);
      const url = stderr.join("").match(/🔗 (http:\/\/127\.0\.0\.1:\d+\/review\?id=[a-f0-9-]+)\n/)?.[1];
      expect(url).toBeDefined();
      const page = await fetch(url!);
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain("33600000000");
      const id = html.match(/id:\s*'([^']+)'/)?.[1];
      expect(id).toBeDefined();
      const baseUrl = url!.split("/review?")[0];

      const refused = await fetch(`${baseUrl}/submit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, status: "approved", payload: { jid: "999@s.whatsapp.net", text: "Edited" } }),
      });
      expect(refused.status).toBe(403);

      const accepted = await fetch(`${baseUrl}/submit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, status: "adjusted", payload: { jid: PAYLOAD.jid, text: "Edited" }, comment: "Approved with edit" }),
      });
      expect(accepted.status).toBe(200);
      const decision = await review;
      expect(decision.status).toBe("adjusted");
      expect(decision.edited).toBe(true);
      expect(decision.payload).toEqual({ jid: PAYLOAD.jid, text: "Edited" });
      expect(decision.comment).toBe("Approved with edit");
    } finally {
      process.stderr.write = originalWrite;
    }
  });

  test("local-web fails closed on timeout", async () => {
    const stderr: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => { stderr.push(String(chunk)); return true; }) as never;
    try {
      const decision = await requestApproval("send-text", { ...PAYLOAD }, {
        provider: new LocalWebBackend(0.1),
      });
      expect(decision.status).toBe("rejected");
      expect(decision.payload).toBeNull();
      expect(decision.comment).toContain("HITL timeout expired");
    } finally {
      process.stderr.write = originalWrite;
    }
  });

  test("escapes </script> breakout in embedded review JSON (hitl.html and message-review.html)", async () => {
    const attack = "</script><script>alert(1)</script>";
    const payload = { ...PAYLOAD, text: attack, notes: "a&b\u2028c\u2029d" };
    const stderr: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => { stderr.push(String(chunk)); return true; }) as never;
    try {
      for (const action of ["send-text", "chat-manage"]) {
        stderr.length = 0;
        const review = new LocalWebBackend(5).requestApproval(makeRequest({
          request_id: "0123456789abcdef0123456789abcdef",
          action,
          payload,
          original_payload: payload,
          review_mode: action === "send-text" ? "diff" : "card",
          display_context: {
            resolved_names: { "33600000000@s.whatsapp.net": attack },
            referenced_msg: { text: attack },
            account_phone: "33600000000",
          },
        }));
        for (let attempt = 0; attempt < 30 && stderr.length === 0; attempt++) await Bun.sleep(10);
        const url = stderr.join("").match(/🔗 (http:\/\/127\.0\.0\.1:\d+\/review\?id=[a-f0-9-]+)\n/)?.[1];
        expect(url).toBeDefined();
        const html = await (await fetch(url!)).text();
        // Only the legitimate closing tags of each <script> block may appear.
        expect(html.match(/<\/script>/g)?.length).toBe(html.match(/<script\b/g)?.length);
        expect(html).not.toContain(attack);
        expect(html).not.toContain("<script>alert(1)</script>");
        expect(html).toContain("\\u003c/script\\u003e\\u003cscript\\u003ealert(1)\\u003c/script\\u003e");
        expect(html).toContain("a\\u0026b\\u2028c\\u2029d");
        // Escaped JSON remains parseable for the review UI.
        const embedded = html.match(/<script type="application\/json" id="payload-data">([\s\S]*?)<\/script>/)?.[1];
        expect(JSON.parse(embedded!)).toMatchObject({ text: attack });

        // Approve so the local server closes cleanly.
        const id = html.match(/id:\s*'([^']+)'/)?.[1];
        expect(id).toBeDefined();
        const baseUrl = url!.split("/review?")[0];
        const approved = await fetch(`${baseUrl}/submit`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id, status: "approved", payload }),
        });
        expect(approved.status).toBe(200);
        expect((await review).status).toBe("approved");
      }
    } finally {
      process.stderr.write = originalWrite;
    }
  });
});

describe("protectAction end-to-end with external backend", () => {
  const envKeys = ["HITL_BACKEND", "HITL_URL", "HITL_TOKEN", "HITL_SIGNING_SECRET", "HITL_TIMEOUT"] as const;

  function withExternalEnv(url: string, fn: () => Promise<void>): Promise<void> {
    const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    Object.assign(process.env, {
      HITL_BACKEND: "external",
      HITL_URL: url,
      HITL_TOKEN: TOKEN,
      HITL_SIGNING_SECRET: SECRET,
      HITL_TIMEOUT: "5",
    });
    return fn().finally(() => {
      for (const k of envKeys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });
  }

  function protectedAction() {
    let executed = 0;
    const def: ActionDef = {
      meta: { action: "send-text", category: "Messaging", description: "", arguments: [] },
      schema: SCHEMA,
      handler: async (args) => {
        executed++;
        return okResult(args);
      },
    };
    const policy: ActionPolicy = {
      approval: true,
      preflight: () => null,
      identityFields: ["jid"],
      lockIdentity: () => true,
    };
    const context = { sock: { user: { id: "33600000000:123" } }, store: {} } as unknown as ActionContext;
    return { def: protectAction(def, policy), context, executions: () => executed };
  }

  test("applies an adjusted external decision and records HITL traceability", async () => {
    let requestId = "";
    const core = mockCore(async (req) => {
      if (req.method === "POST") {
        requestId = String(((await req.json()) as Record<string, unknown>).request_id);
        return Response.json({ ok: true }, { status: 201 });
      }
      return Response.json({
        status: "adjusted",
        response: signedDecision({
          request_id: requestId,
          status: "adjusted", edited: true,
          payload: { ...PAYLOAD, text: "Approved edit" },
          comment: "Reviewed externally",
        }),
      });
    });
    try {
      await withExternalEnv(core.url, async () => {
        const { def, context, executions } = protectedAction();
        const output = await def.handler({ ...PAYLOAD }, context);
        expect(output.meta.status).toBe("approved");
        expect(output.meta.edited).toBe(true);
        expect(output.meta.comment).toBe("Reviewed externally");
        expect(executions()).toBe(1);
        expect((output.data as Record<string, unknown>)._hitl).toMatchObject({
          edited: true,
          approved: { ...PAYLOAD, text: "Approved edit" },
        });
      });
    } finally {
      core.stop();
    }
  });

  test("never executes the action on an externally tampered locked field", async () => {
    let requestId = "";
    const core = mockCore(async (req) => {
      if (req.method === "POST") {
        requestId = String(((await req.json()) as Record<string, unknown>).request_id);
        return Response.json({ ok: true }, { status: 201 });
      }
      return Response.json({
        status: "adjusted",
        response: signedDecision({
          request_id: requestId,
          status: "adjusted", edited: true,
          payload: { ...PAYLOAD, jid: "99999999999@s.whatsapp.net", text: "Redirected" },
        }),
      });
    });
    try {
      await withExternalEnv(core.url, async () => {
        const { def, context, executions } = protectedAction();
        const output = await def.handler({ ...PAYLOAD }, context);
        expect(output.meta.status).toBe("rejected");
        expect(output.meta.comment).toContain("locked field changed: jid");
        expect(executions()).toBe(0);
      });
    } finally {
      core.stop();
    }
  });
});
