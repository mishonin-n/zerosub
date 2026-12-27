import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parsePrepaidCredits, readConsoleCredit, readConsoleStates, writeConsoleStates, type CdpDeps } from "./console-credits";

// Fork tests (PLG-81): an API key's credit read from the Claude Console through Chrome's DevTools.

const ORG = "00000000-0000-4000-8000-000000000001";
const minor = (amount: number) => ({ money: null, credits: { amount_minor: amount, exponent: 2 } });
// The shape of `GET /api/organizations/<org>/prepaid/credits` as the Console's Billing page gets it (2026-12-27).
const PREPAID = {
  amount: 11136,
  currency: "USD",
  tranches: [],
  promo_tranches: [
    {
      remaining_amount_minor_units: 11135,
      expires_at: "2027-01-28T00:00:00Z",
      shown_expires_at: "2027-01-25T14:19:13Z",
      granted_amount_minor_units: 20000,
      granted_at: "2026-12-25T15:43:10.094000Z",
      remaining: minor(11135),
      granted: minor(20000),
      program_id: "subscription_api_credit",
      name: "API credit (Ultra)",
    },
    { granted_at: "2026-03-15T00:00:00Z", remaining: minor(1), granted: minor(1000), program_id: "credit_grant", name: "Credit grant" },
  ],
};

describe("parsePrepaidCredits", () => {
  it("takes the subscription credit: what is left, how much came and when, and the expiry the Console shows", () => {
    expect(parsePrepaidCredits(PREPAID, "2026-12-27T08:40:00.000Z")).toEqual({
      readAt: "2026-12-27T08:40:00.000Z",
      remainingUsd: 111.35,
      balanceUsd: 111.36,
      grantUsd: 200,
      grantedAt: "2026-12-25T15:43:10.094Z",
      expiresAt: "2027-01-25T14:19:13.000Z",
      name: "API credit (Ultra)",
    });
  });

  it("reads an organization without a subscription credit as nothing left, not as a failed read", () => {
    // mishonin.t's organization on 2026-12-27: no credit linked to it.
    expect(parsePrepaidCredits({ amount: 0, currency: "USD", tranches: [], promo_tranches: [] }, "2026-12-27T08:58:00.000Z")).toEqual({
      readAt: "2026-12-27T08:58:00.000Z", remainingUsd: 0, balanceUsd: 0, grantUsd: null, grantedAt: null, expiresAt: null, name: null,
    });
    // Only another program's credit: the subscription's is 0, the whole balance is what the Console says.
    expect(parsePrepaidCredits({ amount: 1, promo_tranches: [PREPAID.promo_tranches[1]] }, "x")).toMatchObject({ remainingUsd: 0, balanceUsd: 0.01, grantUsd: null });
  });

  it("leaves out of what is left a credit that expired, but still names it as the last one", () => {
    const expired = { ...PREPAID, amount: 0, promo_tranches: [{ ...PREPAID.promo_tranches[0], remaining: minor(500) }] };
    expect(parsePrepaidCredits(expired, "2027-01-26T00:00:00.000Z")).toMatchObject({
      remainingUsd: 0, balanceUsd: 0, grantUsd: 200, expiresAt: "2027-01-25T14:19:13.000Z",
    });
  });

  it("has no reading for an answer that isn't the Console's", () => {
    expect(parsePrepaidCredits(null, "x")).toBeNull();
    expect(parsePrepaidCredits({}, "x")).toBeNull();
    expect(parsePrepaidCredits({ promo_tranches: "no" }, "x")).toBeNull();
  });
});

/** A browser that answers the DevTools commands the reader sends; `status` is what the Console's endpoint answers. */
function fakeChrome(status: number, body: unknown = PREPAID) {
  const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  let closed = false;
  const deps: CdpDeps = {
    timeoutMs: 5_000,
    fetch: async (url) => {
      expect(url).toBe("http://127.0.0.1:9222/json/version");
      return { ok: true, status: 200, json: async () => ({ webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/x" }) };
    },
    socket: () => {
      const listeners = new Map<string, Array<(event: { data?: unknown }) => void>>();
      const emit = (type: string, data?: unknown) => setTimeout(() => listeners.get(type)?.forEach((listener) => listener({ data })), 0);
      emit("open");
      return {
        addEventListener: (type, listener) => listeners.set(type, [...(listeners.get(type) ?? []), listener]),
        close: () => {
          closed = true;
        },
        send: (data) => {
          const { id, method, params } = JSON.parse(data) as { id: number; method: string; params: Record<string, unknown> };
          sent.push({ method, params });
          let result: unknown = {};
          if (method === "Target.createTarget") result = { targetId: "t1" };
          if (method === "Target.attachToTarget") result = { sessionId: "s1" };
          if (method === "Runtime.evaluate") {
            const expression = String(params.expression);
            result = expression.startsWith("location.origin")
              ? { result: { value: "https://platform.claude.com complete" } }
              : { result: { value: { status, body: JSON.stringify(body) } } };
          }
          emit("message", JSON.stringify({ id, result }));
        },
      };
    },
  };
  return { deps, sent, closed: () => closed };
}

describe("readConsoleCredit", () => {
  it("returns a reading of nothing left for an organization with no credit, rather than failing", async () => {
    const chrome = fakeChrome(200, { amount: 0, currency: "USD", tranches: [], promo_tranches: [] });
    const reading = await readConsoleCredit({ cdp: "http://127.0.0.1:9222", org: ORG }, chrome.deps);
    expect(reading).toMatchObject({ remainingUsd: 0, balanceUsd: 0, grantUsd: null, expiresAt: null });
    expect(chrome.closed()).toBe(true);
  });

  it("fails on an answer it doesn't know", async () => {
    const chrome = fakeChrome(200, { something: "else" });
    await expect(readConsoleCredit({ cdp: "http://127.0.0.1:9222", org: ORG }, chrome.deps)).rejects.toThrow("shape");
  });

  it("reads the endpoint from a background tab on the Console's origin, then closes the tab", async () => {
    const chrome = fakeChrome(200);
    const reading = await readConsoleCredit({ cdp: "http://127.0.0.1:9222", org: ORG }, chrome.deps);
    expect(reading).toMatchObject({ remainingUsd: 111.35, expiresAt: "2027-01-25T14:19:13.000Z" });
    expect(chrome.sent[0]).toEqual({ method: "Target.createTarget", params: { url: "https://platform.claude.com/robots.txt", background: true } });
    const fetchCall = chrome.sent.find((call) => call.method === "Runtime.evaluate" && String(call.params.expression).startsWith("fetch("));
    expect(String(fetchCall?.params.expression)).toContain(`/api/organizations/${ORG}/prepaid/credits`);
    expect(chrome.sent.at(-1)).toEqual({ method: "Target.closeTarget", params: { targetId: "t1" } });
    expect(chrome.closed()).toBe(true);
  });

  it("says when the browser isn't signed in to the Console, and still closes the tab", async () => {
    const chrome = fakeChrome(403, { error: "account_session_invalid" });
    await expect(readConsoleCredit({ cdp: "http://127.0.0.1:9222", org: ORG }, chrome.deps)).rejects.toThrow("not signed in");
    expect(chrome.sent.at(-1)?.method).toBe("Target.closeTarget");
  });

  it("says when Chrome doesn't answer", async () => {
    const deps: CdpDeps = { ...fakeChrome(200).deps, fetch: async () => Promise.reject(new Error("ECONNREFUSED")) };
    await expect(readConsoleCredit({ cdp: "http://127.0.0.1:9222", org: ORG }, deps)).rejects.toThrow("didn't answer");
  });
});

describe("console states", () => {
  it("keeps the last reading and error per account", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "zerosub-console-")), "api-credits-console.json");
    const reading = parsePrepaidCredits(PREPAID, "2026-12-27T08:40:00.000Z");
    await writeConsoleStates(new Map([["k", { reading, error: null, attemptedAt: "2026-12-27T08:40:00.000Z" }]]), path);
    expect((await readConsoleStates(path)).get("k")).toEqual({ reading, error: null, attemptedAt: "2026-12-27T08:40:00.000Z" });
    expect((await readConsoleStates(join(path, "missing"))).size).toBe(0);
  });
});
