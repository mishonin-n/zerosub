import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { anthropicPrice } from "../shared/anthropic-prices";
import type { AgentTimelineItem } from "./adapter";
import { accountSpend, ceilingReached, CONFIRMED_MS, creditLimitAction, creditOf, parseCredits, spendFile, writeSpendFile, type CreditView } from "./api-credits";
import { ApiUsageStore, hourTokens, tokensSince, usageHour } from "./api-usage";
import { detectClaudeLimit } from "./limits";

// Fork tests (PLG-81): spend and credit of Claude accounts on an Anthropic API key.

const H = 60 * 60_000;
const T0 = Date.parse("2026-12-25T14:19:00Z");
const million = (input: number, cachedInput = 0, cacheWrite = 0, output = 0) => ({
  input: (input + cachedInput + cacheWrite) * 1_000_000,
  cachedInput: cachedInput * 1_000_000,
  cacheWrite: cacheWrite * 1_000_000,
  output: output * 1_000_000,
});

async function store() {
  const dir = await mkdtemp(join(tmpdir(), "zerosub-credit-"));
  return { dir, usage: new ApiUsageStore(join(dir, "api-usage.json")) };
}

describe("anthropicPrice", () => {
  it("knows the current models by family and version, whatever the id's suffix or prefix", () => {
    expect(anthropicPrice("claude-opus-5-5")).toEqual({ input: 4, output: 20, cachedInput: 0.2, cacheWrite: 5 });
    expect(anthropicPrice("claude-opus-5-6[1m]")?.input).toBe(4);
    expect(anthropicPrice("claude-fable-5-2")).toMatchObject({ input: 8, output: 40, cachedInput: 0.2 });
    expect(anthropicPrice("claude-sonnet-5-6")).toMatchObject({ input: 2, output: 10, cachedInput: 0.1 });
    expect(anthropicPrice("claude-haiku-5-5")).toMatchObject({ input: 0.1, output: 0.5 });
    expect(anthropicPrice("us.anthropic.claude-sonnet-4-5-20250929-v1:0")).toMatchObject({ input: 3, output: 15 });
    expect(anthropicPrice("claude-opus-4-1-20250805")).toMatchObject({ input: 15, output: 75 });
    expect(anthropicPrice("claude-opus-4-5-20251101")).toMatchObject({ input: 5, output: 25 });
  });

  it("has no price for a model it doesn't know", () => {
    expect(anthropicPrice("gpt-5")).toBeNull();
    expect(anthropicPrice("unknown")).toBeNull();
  });
});

describe("hourly counts", () => {
  it("counts a key's messages by hour, and tells what was spent since a time across months", async () => {
    const { usage } = await store();
    await usage.countMessages("key", "s1", [{ id: "m1", model: "claude-opus-5-5", count: million(1, 0, 0, 1) }], T0 - 2 * H);
    await usage.countMessages("key", "s1", [{ id: "m2", model: "claude-opus-5-5", count: million(0, 10, 1, 0) }], T0 + H);
    // The same message read again at the next turn is not counted twice.
    await usage.countMessages("key", "s1", [{ id: "m2", model: "claude-opus-5-5", count: million(0, 10, 1, 0) }], T0 + 2 * H);
    await usage.countMessages("key", "s2", [{ id: "m3", model: "claude-sonnet-5-6", count: million(1) }], Date.parse("2027-01-02T00:00:00Z"));
    const file = await usage.read();
    expect(Object.keys(file.hours?.key ?? {}).sort()).toEqual([usageHour(T0 - 2 * H), usageHour(T0 + H), "2027-01-02T00"]);
    const since = tokensSince(file, "key", T0);
    expect(Object.keys(since.models).sort()).toEqual(["claude-opus-5-5", "claude-sonnet-5-6"]);
    expect(since.models["claude-opus-5-5"]).toEqual(million(0, 10, 1, 0));
  });

  it("forgets an account's hours with the account", async () => {
    const { usage } = await store();
    await usage.countMessages("key", "s1", [{ id: "m1", model: "claude-opus-5-5", count: million(1) }], Date.now());
    await usage.forget("key");
    expect((await usage.read()).hours?.key).toBeUndefined();
  });
});

describe("credit", () => {
  const credits = parseCredits({
    accounts: {
      "mishonin.n api": { usd: 200, since: "2026-12-25T14:19:00Z" },
      "claude-t": { usd: 100, since: "2026-12-25T00:00:00Z", ceilingUsd: 5 },
      broken: { usd: -1, since: "yesterday" },
    },
  });

  it("reads credits by label or id and leaves out entries that don't parse", () => {
    expect([...credits.keys()].sort()).toEqual(["claude-t", "mishonin.n api"]);
    expect(creditOf(credits, { id: "claude-n", label: "mishonin.n api" })?.usd).toBe(200);
    expect(creditOf(credits, { id: "claude-t", label: "mishonin.t api" })?.ceilingUsd).toBe(5);
    expect(creditOf(credits, { id: "other", label: "other" })).toBeNull();
    expect(parseCredits(null).size).toBe(0);
    expect(parseCredits({ accounts: [] }).size).toBe(0);
  });

  it("is left minus what was spent since it, at list prices; the month is counted apart", async () => {
    const { usage } = await store();
    // Before the credit: $4 + $20 = $24 this month, not taken from the credit.
    await usage.countMessages("claude-n", "s1", [{ id: "m1", model: "claude-opus-5-5", count: million(1, 0, 0, 1) }], T0 - 2 * H);
    // After: 10M cache reads ($2) + 1M cache writes ($5) + 1M output ($20) = $27.
    await usage.countMessages("claude-n", "s1", [{ id: "m2", model: "claude-opus-5-5", count: million(0, 10, 1, 1) }], T0 + H);
    const spend = accountSpend({ id: "claude-n", label: "mishonin.n api" }, await usage.read(), credits, T0 + 2 * H);
    expect(spend.monthUsd).toBe(51);
    expect(spend.credit).toMatchObject({ usd: 200, spentUsd: 27, remainingUsd: 173, ceilingUsd: null, complete: true });
    expect(ceilingReached(spend.credit)).toBe(false);
  });

  it("never goes below zero, and says when a model had no price", async () => {
    const { usage } = await store();
    await usage.countMessages("claude-t", "s1", [{ id: "m1", model: "claude-opus-5-5", count: million(0, 0, 0, 6) }], T0);
    await usage.countMessages("claude-t", "s1", [{ id: "m2", model: "some-new-model", count: million(1) }], T0);
    const spend = accountSpend({ id: "claude-t", label: "mishonin.t api" }, await usage.read(), credits, T0 + H);
    expect(spend.credit).toMatchObject({ spentUsd: 120, remainingUsd: 0, complete: false });
    expect(spend.monthComplete).toBe(false);
    expect(ceilingReached(spend.credit)).toBe(true);
  });

  it("shows nothing spent before the first counted turn", async () => {
    const { usage } = await store();
    const spend = accountSpend({ id: "claude-n", label: "mishonin.n api" }, await usage.read(), credits, T0);
    expect(spend).toMatchObject({ monthUsd: null, uncounted: 0, countedAt: null });
    expect(spend.credit).toMatchObject({ spentUsd: 0, remainingUsd: 200 });
  });

  it("writes api-spend.json for every key account, without keys or text", async () => {
    const { dir, usage } = await store();
    await usage.countMessages("claude-n", "s1", [{ id: "m1", model: "claude-opus-5-5", count: million(0, 0, 0, 1) }], T0 + H);
    const path = join(dir, "api-spend.json");
    await writeSpendFile(spendFile([{ id: "claude-n", label: "mishonin.n api" }, { id: "claude-t", label: "mishonin.t api" }], await usage.read(), credits, T0 + H), path);
    const written = JSON.parse(await readFile(path, "utf8"));
    expect(written.version).toBe(1);
    expect(Object.keys(written.accounts)).toEqual(["claude-n", "claude-t"]);
    expect(written.accounts["claude-n"]).toMatchObject({ label: "mishonin.n api", monthUsd: 20, credit: { remainingUsd: 180 } });
    expect(written.accounts["claude-t"].credit).toMatchObject({ usd: 100, spentUsd: 0, ceilingUsd: 5 });
  });
});

describe("credit refusal", () => {
  const completed = { kind: "completed" } as const;
  const turn = (text: string): AgentTimelineItem[] => [
    { type: "user_message", text: "fix the bug" },
    { type: "assistant_message", text },
  ];

  it("takes an exhausted credit for a budget limit, as Claude Code shows it or passes the API's error through", () => {
    for (const text of [
      "Credit balance is too low",
      "Credit balance is too low · Add funds: https://console.anthropic.com/settings/billing",
      'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}',
    ]) {
      expect(detectClaudeLimit({ outcome: completed, timeline: turn(text) })?.kind, text).toBe("budget");
    }
  });

  it("doesn't take a reply that only talks about it for a limit", () => {
    for (const text of ["The docs say: Credit balance is too low means you should buy credits.", "Why is my credit balance is too low?"]) {
      expect(detectClaudeLimit({ outcome: completed, timeline: turn(text) }), text).toBeNull();
    }
  });
});

describe("card lines", () => {
  it("shows what is left, when the next credit comes and this month's spend", async () => {
    const { apiSpendLines } = await import("../shared/api-spend-lines");
    const credits = parseCredits({
      accounts: { k: { usd: 121.87, since: "2026-12-27T08:15:00Z", nextGrantAt: "2027-01-01T00:00:00Z", expiresAt: "2027-01-25T14:19:00Z" } },
    });
    const { usage } = await store();
    await usage.countMessages("k", "s1", [{ id: "m1", model: "claude-opus-5-5", count: million(0, 0, 0, 1) }], Date.parse("2026-12-27T09:00:00Z"));
    const apiSpend = accountSpend({ id: "k", label: "k" }, await usage.read(), credits, Date.parse("2026-12-27T09:30:00Z"));
    expect(apiSpend.credit).toMatchObject({ source: "written", nextGrantAt: "2027-01-01T00:00:00Z", expiresAt: "2027-01-25T14:19:00Z" });
    expect(apiSpendLines({ apiSpend })).toEqual([
      "Credit left ≈$101.87 ($121.87 at 2026-12-27 08:15 UTC, ≈$20.00 spent since)",
      "next credit expected 2027-01-01 · this one expires 2027-01-25",
      "This month ≈$20.00 at Anthropic's list prices",
    ]);
    expect(apiSpendLines({ apiSpend: null })).toEqual([]);
    expect(apiSpendLines({})).toEqual([]);
  });
});

describe("credit from the Console", () => {
  const source = { console: { cdp: "http://127.0.0.1:9222", org: "00000000-0000-4000-8000-000000000001" } };
  const credits = parseCredits({ accounts: { k: source } });
  const reading = {
    readAt: "2026-12-27T08:40:00.000Z",
    remainingUsd: 111.35,
    grantUsd: 200,
    grantedAt: "2026-12-25T15:43:10.094Z",
    expiresAt: "2027-01-25T14:19:13.000Z",
    name: "API credit (Ultra)",
  };

  it("takes a console-only entry, and needs usd and since without one", () => {
    expect(creditOf(credits, { id: "k", label: "k" })?.console?.org).toBe(source.console.org);
    expect(parseCredits({ accounts: { a: {} } }).size).toBe(0);
    expect(parseCredits({ accounts: { a: { console: { org: "not-an-id" } } } }).size).toBe(0);
  });

  it("is the Console's balance minus what was spent since it was read; the next credit comes when this one expires", async () => {
    const { apiSpendLines } = await import("../shared/api-spend-lines");
    const { usage } = await store();
    await usage.countMessages("k", "s1", [{ id: "m1", model: "claude-opus-5-5", count: million(0, 0, 0, 1) }], Date.parse("2026-12-27T07:00:00Z"));
    await usage.countMessages("k", "s1", [{ id: "m2", model: "claude-opus-5-5", count: million(0, 0, 0, 0.5) }], Date.parse("2026-12-27T09:10:00Z"));
    const now = Date.parse("2026-12-27T09:30:00Z");
    const apiSpend = accountSpend({ id: "k", label: "k" }, await usage.read(), credits, now, new Map([["k", { reading, error: null, attemptedAt: reading.readAt }]]));
    expect(apiSpend.credit).toMatchObject({
      source: "console", state: "available", usd: 111.35, spentUsd: 10, remainingUsd: 101.35, grantUsd: 200,
      nextGrantAt: reading.expiresAt, expiresAt: reading.expiresAt, readAt: reading.readAt, consoleError: null,
    });
    expect(apiSpendLines({ apiSpend })).toEqual([
      "Credit left ≈$101.35 (Console showed $111.35 at 2026-12-27 08:40 UTC, ≈$10.00 spent since)",
      "$200.00 came 2026-12-25 · next credit expected 2027-01-25 (this one expires then)",
      "This month ≈$30.00 at Anthropic's list prices",
    ]);
  });

  it("doesn't take a new credit for granted when this one expires: unknown, expected since the expiry, until the Console shows it", async () => {
    const { apiSpendLines } = await import("../shared/api-spend-lines");
    const { usage } = await store();
    await usage.countMessages("k", "s1", [{ id: "m1", model: "claude-opus-5-5", count: million(0, 0, 0, 1) }], Date.parse("2027-01-26T00:00:00Z"));
    // The last reading predates the expiry, and the Console can't be read since.
    const states = new Map([["k", { reading: { ...reading, remainingUsd: 0 }, error: "not signed in to the Claude Console in that Chrome", attemptedAt: "2027-01-26T01:00:00Z" }]]);
    const spend = accountSpend({ id: "k", label: "k" }, await usage.read(), credits, Date.parse("2027-01-26T02:00:00Z"), states);
    expect(spend.credit).toMatchObject({
      source: "expected", state: "unknown", remainingUsd: null, spentUsd: null, since: reading.expiresAt, nextGrantAt: reading.expiresAt,
      readAt: reading.readAt, consoleError: "not signed in to the Claude Console in that Chrome",
    });
    expect(apiSpendLines({ apiSpend: spend })).toEqual([
      "Credit expired 2027-01-25 14:19 UTC; the next one isn't confirmed yet (nothing counted as left)",
      "Console: not signed in to the Claude Console in that Chrome",
      "This month ≈$20.00 at Anthropic's list prices",
    ]);
  });

  it("takes the new credit once the Console shows it after the expiry", async () => {
    const { usage } = await store();
    const renewed = {
      readAt: "2027-01-25T15:00:00.000Z", remainingUsd: 200, balanceUsd: 200, grantUsd: 200,
      grantedAt: "2027-01-25T14:30:00.000Z", expiresAt: "2027-02-25T14:19:13.000Z", name: "API credit (Ultra)",
    };
    const spend = accountSpend({ id: "k", label: "k" }, await usage.read(), credits, Date.parse("2027-01-25T16:00:00Z"), new Map([["k", { reading: renewed, error: null, attemptedAt: renewed.readAt }]]));
    expect(spend.credit).toMatchObject({ source: "console", state: "available", remainingUsd: 200, nextGrantAt: renewed.expiresAt });
  });

  it("reads as empty when the Console, read after the expiry, shows no new credit", async () => {
    const { usage } = await store();
    const none = { ...reading, readAt: "2027-01-25T15:00:00.000Z", remainingUsd: 0, balanceUsd: 0 };
    const spend = accountSpend({ id: "k", label: "k" }, await usage.read(), credits, Date.parse("2027-01-25T15:30:00Z"), new Map([["k", { reading: none, error: null, attemptedAt: none.readAt }]]));
    expect(spend.credit).toMatchObject({ source: "console", state: "empty", remainingUsd: 0 });
  });

  it("doesn't renew a written credit on its own either", async () => {
    const { usage } = await store();
    const written = parseCredits({ accounts: { t: { usd: 40, since: "2026-12-27T00:00:00Z", grantUsd: 100, expiresAt: "2027-01-04T14:31:00Z" } } });
    const before = accountSpend({ id: "t", label: "t" }, await usage.read(), written, Date.parse("2027-01-01T00:00:00Z"));
    expect(before.credit).toMatchObject({ source: "written", state: "available", usd: 40, nextGrantAt: "2027-01-04T14:31:00Z" });
    const after = accountSpend({ id: "t", label: "t" }, await usage.read(), written, Date.parse("2027-01-05T00:00:00Z"));
    expect(after.credit).toMatchObject({ source: "expected", state: "unknown", remainingUsd: null, nextGrantAt: "2027-01-04T14:31:00Z" });
  });

  it("doesn't take a turn the balance already covers twice: spend before and after a reading in the same hour", async () => {
    const { usage } = await store();
    // $4 at 08:10, the Console reads $100 at 08:46 (it covers those $4), nothing since: $100 left.
    await usage.countMessages("k", "s1", [{ id: "m1", model: "claude-opus-5-5", count: million(1) }], Date.parse("2026-12-27T08:10:00Z"));
    const readAt = "2026-12-27T08:46:00.000Z";
    const atRead = { ...reading, readAt, remainingUsd: 100, hourTokens: hourTokens(await usage.read(), "k", Date.parse(readAt)) };
    const states = new Map([["k", { reading: atRead, error: null, attemptedAt: readAt }]]);
    const now = accountSpend({ id: "k", label: "k" }, await usage.read(), credits, Date.parse("2026-12-27T08:50:00Z"), states);
    expect(now.credit).toMatchObject({ usd: 100, spentUsd: 0, remainingUsd: 100 });
    // $8 more at 08:55, the same hour: only those come off; and $4 at 09:05, the next hour.
    await usage.countMessages("k", "s1", [{ id: "m2", model: "claude-opus-5-5", count: million(2) }], Date.parse("2026-12-27T08:55:00Z"));
    await usage.countMessages("k", "s1", [{ id: "m3", model: "claude-opus-5-5", count: million(1) }], Date.parse("2026-12-27T09:05:00Z"));
    const later = accountSpend({ id: "k", label: "k" }, await usage.read(), credits, Date.parse("2026-12-27T09:10:00Z"), states);
    expect(later.credit).toMatchObject({ spentUsd: 12, remainingUsd: 88 });
    // A reading saved before the fork kept the hour's tokens: up to an hour more, as before.
    const old = new Map([["k", { reading: { ...atRead, hourTokens: undefined }, error: null, attemptedAt: readAt }]]);
    expect(accountSpend({ id: "k", label: "k" }, await usage.read(), credits, Date.parse("2026-12-27T09:10:00Z"), old).credit).toMatchObject({ spentUsd: 16 });
  });

  it("has no credit until the Console is read", async () => {
    const { usage } = await store();
    const spend = accountSpend({ id: "k", label: "k" }, await usage.read(), credits, Date.parse("2026-12-27T09:30:00Z"));
    expect(spend.credit).toBeNull();
  });

  it("counts a ceiling against what was spent of the credit since it came", async () => {
    const { usage } = await store();
    const capped = parseCredits({ accounts: { k: { ...source, ceilingUsd: 80 } } });
    const spend = accountSpend({ id: "k", label: "k" }, await usage.read(), capped, Date.parse("2026-12-27T09:30:00Z"), new Map([["k", { reading, error: null, attemptedAt: reading.readAt }]]));
    expect(ceilingReached(spend.credit)).toBe(true);
  });
});

describe("a key with no credit left", () => {
  const timing = { readMs: 70 * 60_000, retryMs: 15 * 60_000, ceilingMs: 3 * H };
  const source = (org: string) => ({ console: { cdp: "http://127.0.0.1:9224", org } });
  const credits = parseCredits({
    accounts: { n: source("00000000-0000-4000-8000-00000000000a"), t: source("00000000-0000-4000-8000-00000000000b") },
  });
  const readAt = "2026-12-27T08:58:00.000Z";
  const at = Date.parse(readAt);
  // mishonin.t's organization on 2026-12-27: no credit linked; mishonin.n: $109 of its $200.
  const empty = { readAt, remainingUsd: 0, balanceUsd: 0, grantUsd: null, grantedAt: null, expiresAt: null, name: null };
  const some = { readAt, remainingUsd: 109.04, balanceUsd: 109.04, grantUsd: 200, grantedAt: "2026-12-25T15:43:10.094Z", expiresAt: "2027-01-25T14:19:13.000Z", name: "API credit (Ultra)" };
  const consoles = new Map([
    ["t", { reading: empty, error: null, attemptedAt: readAt }],
    ["n", { reading: some, error: null, attemptedAt: readAt }],
  ]);

  it("reads as empty when the Console confirms nothing is left, and sets that key aside — not the one with credit", async () => {
    const { usage } = await store();
    const t = accountSpend({ id: "t", label: "mishonin.t api" }, await usage.read(), credits, at + 60_000, consoles).credit!;
    const n = accountSpend({ id: "n", label: "mishonin.n api" }, await usage.read(), credits, at + 60_000, consoles).credit!;
    expect(t).toMatchObject({ source: "console", state: "empty", remainingUsd: 0, grantUsd: null, nextGrantAt: null, readAt, consoleError: null });
    expect(n).toMatchObject({ state: "available", remainingUsd: 109.04 });
    expect(creditLimitAction(t, {}, at + 60_000, timing)).toEqual({
      kind: "set-aside", until: new Date(at + 70 * 60_000).toISOString(), source: "reading", why: `the Console showed no credit left at ${readAt}`,
    });
    expect(creditLimitAction(n, {}, at + 60_000, timing)).toBeNull();
  });

  it("holds it aside while each reading shows nothing, never past what a reading confirms", async () => {
    const { usage } = await store();
    const t = accountSpend({ id: "t", label: "t" }, await usage.read(), credits, at + 65 * 60_000, consoles).credit!;
    // Already aside to past the next reading: nothing to do.
    expect(creditLimitAction(t, { limitedUntil: new Date(at + 70 * 60_000).toISOString(), limitKind: "budget" }, at + 30 * 60_000, timing)).toBeNull();
    // Late for the hourly reading (Chrome slow): 15 more minutes at a time…
    expect(creditLimitAction(t, {}, at + 65 * 60_000, timing)).toMatchObject({ until: new Date(at + 80 * 60_000).toISOString() });
    // …but a reading older than CONFIRMED_MS confirms nothing: unknown, the API is the judge again.
    const stale = accountSpend({ id: "t", label: "t" }, await usage.read(), credits, at + CONFIRMED_MS + 60_000, consoles).credit!;
    expect(stale.state).toBe("unknown");
    expect(creditLimitAction(stale, {}, at + CONFIRMED_MS + 60_000, timing)).toBeNull();
  });

  it("sets it aside only until the next credit when that comes sooner", async () => {
    const { usage } = await store();
    const ending = { ...empty, grantUsd: 100, grantedAt: "2026-12-04T09:00:00.000Z", expiresAt: "2026-12-27T09:30:00.000Z" };
    const t = accountSpend({ id: "t", label: "t" }, await usage.read(), credits, at + 60_000, new Map([["t", { reading: ending, error: null, attemptedAt: readAt }]])).credit!;
    expect(t.state).toBe("empty");
    expect(creditLimitAction(t, {}, at + 60_000, timing)).toMatchObject({ until: "2026-12-27T09:30:00.000Z" });
  });

  it("doesn't take a spent estimate for an empty credit: the key stays in use until the API or the Console says so", async () => {
    const { usage } = await store();
    await usage.countMessages("n", "s1", [{ id: "m1", model: "claude-opus-5-5", count: million(0, 0, 0, 10) }], at + 30 * 60_000);
    const n = accountSpend({ id: "n", label: "n" }, await usage.read(), credits, at + 40 * 60_000, consoles).credit!;
    expect(n).toMatchObject({ state: "available", spentUsd: 200, remainingUsd: 0 });
    expect(creditLimitAction(n, {}, at + 40 * 60_000, timing)).toBeNull();
  });

  it("tells a failed read from an empty one: no reading yet is no credit view, an old reading with an error stays what it was", async () => {
    const { usage } = await store();
    expect(accountSpend({ id: "t", label: "t" }, await usage.read(), credits, at, new Map([["t", { reading: null, error: "Chrome's DevTools at http://127.0.0.1:9224 didn't answer", attemptedAt: readAt }]])).credit).toBeNull();
    const failed = new Map([["n", { reading: some, error: "not signed in to the Claude Console in that Chrome", attemptedAt: "2026-12-27T10:00:00.000Z" }]]);
    expect(accountSpend({ id: "n", label: "n" }, await usage.read(), credits, at + H, failed).credit).toMatchObject({
      state: "available", readAt, consoleError: "not signed in to the Claude Console in that Chrome",
    });
  });

  it("lifts the credit limit once the Console shows a balance read after it, unless the ceiling holds it", () => {
    const view = (over: Partial<CreditView>): CreditView => ({
      usd: 100, since: "2026-12-27T10:00:00.000Z", source: "console", state: "available", spentUsd: 0, remainingUsd: 100, ceilingUsd: null,
      complete: true, grantUsd: 100, grantedAt: "2026-12-27T09:50:00.000Z", nextGrantAt: null, expiresAt: null,
      readAt: "2026-12-27T10:00:00.000Z", consoleError: null, note: null, ...over,
    });
    const aside = { limitedUntil: "2026-12-27T12:00:00.000Z", limitKind: "budget", limitedAt: "2026-12-27T09:00:00.000Z" };
    const now = Date.parse("2026-12-27T10:01:00Z");
    expect(creditLimitAction(view({}), aside, now, timing)).toMatchObject({ kind: "lift" });
    // A reading from before the mark, a window limit, an estimate: no.
    expect(creditLimitAction(view({ readAt: "2026-12-27T08:00:00.000Z" }), aside, now, timing)).toBeNull();
    expect(creditLimitAction(view({}), { ...aside, limitKind: "window" }, now, timing)).toBeNull();
    expect(creditLimitAction(view({ source: "written" }), aside, now, timing)).toBeNull();
    // The ceiling's own mark stands.
    expect(creditLimitAction(view({ ceilingUsd: 50, grantUsd: 200 }), aside, now, timing)).toBeNull();
  });
});
