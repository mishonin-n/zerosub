import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { anthropicPrices } from "../shared/anthropic-prices";
import { estimateApiCost, usageMonth } from "../shared/model";
import { currentMonth, tokensSince, type ApiUsageFile } from "./api-usage";
import { ConsoleSourceSchema, type ConsoleReading, type ConsoleState } from "./console-credits";
import { readJson, writeJsonAtomic } from "./json-file";
import { dataDir } from "./paths";

/**
 * Fork (PLG-81): what the Claude accounts on an Anthropic API key spend, and what is left of their
 * credit.
 *
 * What is left comes from one of two places, by account (`$PASEO_HOME/zerosub/api-credits.json`):
 *
 *   { "accounts": {
 *       "main api":       { "console": { "cdp": "http://127.0.0.1:9222", "org": "<Console organization id>" } },
 *       "other api":      { "usd": 100, "since": "2026-12-04T14:31:00Z", "grantUsd": 100, "expiresAt": "2027-01-04T14:31:00Z" } } }
 *
 * - `console`: read from the Claude Console's Billing page through a browser signed in to it (see
 *   console-credits.ts) — the exact balance, when the credit came and when it expires. Read hourly;
 *   between readings, the spend since is estimated.
 * - `usd` at `since`, written by hand: a credit's amount at its grant, or the balance the Console showed
 *   then. Left is `usd` minus the estimate since.
 *
 * The estimate: tokens counted per turn from Claude Code's session files (as for Bedrock), at
 * Anthropic's list prices. A subscription's credit expires at the end of its billing cycle and the next
 * one is expected then — only expected: once `expiresAt` passes, nothing is left until a source (the
 * Console, or a new hand-written entry) shows the new one, so the credit reads as unknown, with the date
 * it was expected.
 *
 * `state` is what routing goes by: `available` (a balance, even if the estimate has spent it — the
 * estimate runs ahead of Anthropic's own count, so a credit isn't given up on an estimate alone),
 * `empty` (the Console confirmed, within the last `CONFIRMED_MS`, that nothing is left: no credit, or it's
 * spent — the account is set aside until the Console shows more), or `unknown` (no fresh confirmation —
 * the API itself is the judge, "Credit balance is too low" sets it aside).
 *
 * `ceilingUsd` (optional): at that much spent of the credit, the account is set aside as at a budget
 * limit, so work goes elsewhere; without one it's used until the API refuses it ("Credit balance is
 * too low", see limits.ts).
 *
 * The result goes to `$PASEO_HOME/zerosub/api-spend.json` after every counted turn and Console reading,
 * for readers outside ZeroSub (the Tasks relay's quota snapshot). No keys, no text.
 */

const dateString = z.string().refine((value) => Number.isFinite(Date.parse(value)), "not a date");
const CreditSchema = z
  .object({
    usd: z.number().nonnegative().nullable().default(null),
    since: dateString.nullable().default(null),
    /** Read the credit from the Claude Console through a browser signed in to it. */
    console: ConsoleSourceSchema.nullable().default(null),
    ceilingUsd: z.number().nonnegative().nullable().default(null),
    /** A credit's amount when it comes: it starts again at this once `expiresAt` passes. */
    grantUsd: z.number().nonnegative().nullable().default(null),
    /** When this credit expires (the next one comes then), and when the next comes if that differs. */
    expiresAt: dateString.nullable().default(null),
    nextGrantAt: dateString.nullable().default(null),
    note: z.string().nullable().default(null),
  })
  .refine((credit) => credit.console !== null || (credit.usd !== null && credit.since !== null), "needs usd and since, or console");
export type Credit = z.infer<typeof CreditSchema>;

const CreditsFileSchema = z.object({ accounts: z.record(z.string(), z.unknown()).default({}) });

export interface CreditView {
  /** What the credit had at `since` (an expected credit: the amount expected). */
  usd: number;
  since: string;
  /**
   * Where `usd` comes from: the Console's Billing page, written by hand, or `expected` — the last one
   * expired and no source has shown the next yet (nothing is known to be left).
   */
  source: "console" | "written" | "expected";
  /** available: there's a balance; empty: the Console confirmed none; unknown: nothing confirms either. */
  state: "available" | "empty" | "unknown";
  /** Estimated spend since `since`, null when no model it used has a price. */
  spentUsd: number | null;
  /** `usd` minus `spentUsd`, at least 0; null when the spend or the balance is unknown. */
  remainingUsd: number | null;
  ceilingUsd: number | null;
  /** The spend counts every model at a price (false: some had none, so it's short). */
  complete: boolean;
  /** The credit's amount when it came, and when that was (known from the Console). */
  grantUsd: number | null;
  grantedAt: string | null;
  /** When the next credit is expected (this one's expiry, or a hand-written date), and when this one expires. */
  nextGrantAt: string | null;
  expiresAt: string | null;
  /** When the Console was last read, and why the last attempt failed (null when it didn't). */
  readAt: string | null;
  consoleError: string | null;
  note: string | null;
}

export interface AccountSpend {
  label: string;
  /** `YYYY-MM`, UTC. */
  month: string;
  /** Estimated spend this calendar month (UTC), null before the first counted turn. */
  monthUsd: number | null;
  monthComplete: boolean;
  /** Turns this month whose tokens couldn't be read. */
  uncounted: number;
  /** When a turn of the account was last counted. */
  countedAt: string | null;
  credit: CreditView | null;
}

export interface SpendFile {
  version: 1;
  updatedAt: string;
  /** How spend is estimated, for a reader that shows it. */
  basis: string;
  accounts: Record<string, AccountSpend>;
}

export const SPEND_BASIS = "tokens from Claude Code's session files at Anthropic's list prices (estimate)";

export function creditsPath(): string {
  return join(dataDir(), "api-credits.json");
}

export function spendPath(): string {
  return join(dataDir(), "api-spend.json");
}

/** The credits as written, by the key they were written under (a label or an id); entries that don't parse are left out. */
export function parseCredits(value: unknown): Map<string, Credit> {
  const credits = new Map<string, Credit>();
  const file = CreditsFileSchema.safeParse(value);
  if (!file.success) return credits;
  for (const [key, entry] of Object.entries(file.data.accounts)) {
    const parsed = CreditSchema.safeParse(entry);
    if (key.trim() && parsed.success) credits.set(key.trim(), parsed.data);
  }
  return credits;
}

export async function readCredits(path = creditsPath()): Promise<Map<string, Credit>> {
  return parseCredits(await readJson(path).catch(() => undefined));
}

/** The credit written for an account: by its id first, else by its label. */
export function creditOf(credits: ReadonlyMap<string, Credit>, account: { id: string; label: string }): Credit | null {
  return credits.get(account.id) ?? credits.get(account.label) ?? null;
}

const cents = (usd: number) => Math.round(usd * 100) / 100;

/** How long a Console reading of nothing left holds: after that, without a newer reading, it's unknown again. */
export const CONFIRMED_MS = 3 * 60 * 60_000;
/** Below this, a balance the Console shows is nothing (it's in cents). */
const NOTHING_USD = 0.01;

interface CreditBase {
  usd: number;
  since: string;
  source: CreditView["source"];
  grantUsd: number | null;
  grantedAt: string | null;
  expiresAt: string | null;
  base?: ConsoleReading["hourTokens"];
}

/** The base an expired credit leaves: nothing known to be left, the next one expected at its expiry. */
function expected(grantUsd: number | null, expiredAt: string): CreditBase {
  return { usd: grantUsd ?? 0, since: expiredAt, source: "expected", grantUsd: null, grantedAt: null, expiresAt: null };
}

function creditBase(credit: Credit | null, reading: ConsoleReading | null, now: number): CreditBase | null {
  if (reading) {
    // Read before the credit expired, and not since: the old balance is gone, the new one unconfirmed.
    if (reading.expiresAt && Date.parse(reading.expiresAt) <= now && Date.parse(reading.readAt) < Date.parse(reading.expiresAt)) {
      return expected(reading.grantUsd, reading.expiresAt);
    }
    return {
      usd: reading.remainingUsd, since: reading.readAt, source: "console",
      grantUsd: reading.grantUsd, grantedAt: reading.grantedAt, expiresAt: reading.expiresAt, base: reading.hourTokens,
    };
  }
  if (!credit || credit.usd === null || credit.since === null) return null;
  if (credit.expiresAt && Date.parse(credit.expiresAt) <= now) return expected(credit.grantUsd, credit.expiresAt);
  return { usd: credit.usd, since: credit.since, source: "written", grantUsd: credit.grantUsd, grantedAt: null, expiresAt: credit.expiresAt };
}

/** The Console's reading says nothing is left (of the whole balance when it gave one, else of the subscription's credit). */
function readsEmpty(reading: ConsoleReading): boolean {
  return (reading.balanceUsd ?? reading.remainingUsd) < NOTHING_USD;
}

export function creditView(
  credit: Credit | null,
  usage: ApiUsageFile,
  accountId: string,
  now = Date.now(),
  console: ConsoleState | null = null,
): CreditView | null {
  const reading = console?.reading ?? null;
  const base = creditBase(credit, reading, now);
  if (!base) return null;
  const consoleError = credit?.console ? (console?.error ?? (console ? null : "not read from the Console yet")) : null;
  const shared = {
    ceilingUsd: credit?.ceilingUsd ?? null,
    readAt: reading?.readAt ?? null,
    consoleError,
    note: credit?.note ?? null,
  };
  if (base.source === "expected") {
    return {
      usd: base.usd, since: base.since, source: "expected", state: "unknown", spentUsd: null, remainingUsd: null, complete: true,
      grantUsd: null, grantedAt: null, nextGrantAt: base.since, expiresAt: null, ...shared,
    };
  }
  const tokens = tokensSince(usage, accountId, Date.parse(base.since), base.base);
  const { usd, complete } = estimateApiCost(tokens, anthropicPrices(Object.keys(tokens.models)));
  const spent = usd ?? (Object.keys(tokens.models).length === 0 ? 0 : null);
  // A hand-written next date holds only for the credit it was written with.
  const nextGrantAt = base.source === "written" && credit?.nextGrantAt ? credit.nextGrantAt : base.expiresAt;
  const fresh = reading !== null && now - Date.parse(reading.readAt) <= CONFIRMED_MS;
  const state: CreditView["state"] =
    base.source === "console" && reading && readsEmpty(reading) ? (fresh ? "empty" : "unknown")
    : spent === null && base.source !== "console" ? "unknown"
    : "available";
  return {
    usd: base.usd,
    since: base.since,
    source: base.source,
    state,
    spentUsd: spent === null ? null : cents(spent),
    remainingUsd: spent === null ? null : cents(Math.max(0, base.usd - spent)),
    complete,
    grantUsd: base.grantUsd,
    grantedAt: base.grantedAt,
    nextGrantAt,
    expiresAt: base.expiresAt,
    ...shared,
  };
}

/** Whether the account has spent its ceiling: of the credit since it came when that's known, else since `since`. */
export function ceilingReached(view: CreditView | null): boolean {
  if (view === null || view.ceilingUsd === null || view.spentUsd === null) return false;
  const spent = view.grantUsd !== null && view.remainingUsd !== null ? view.grantUsd - view.remainingUsd : view.spentUsd;
  return spent >= view.ceilingUsd;
}

export type CreditLimitAction =
  | { kind: "set-aside"; until: string; source: "reading" | "turn"; why: string }
  | { kind: "lift"; why: string };

/**
 * What a key account's credit asks of its limit mark, if anything:
 * - the Console confirmed nothing is left (`empty`): set it aside before agents run into "Credit balance
 *   is too low", until just past the next hourly reading (each reading of nothing again holds it on), or
 *   the next credit if that's sooner, never past the reading's `CONFIRMED_MS`;
 * - the Console shows a balance read after the account was set aside for its credit (a refusal, or an
 *   earlier reading of nothing): lift the mark, unless the ceiling holds it;
 * - it has spent its ceiling: set it aside for `ceilingMs`.
 * An estimate alone never sets a key aside: it runs ahead of Anthropic's own count.
 */
export function creditLimitAction(
  credit: CreditView,
  account: { limitedUntil?: string | null; limitKind?: string | null; limitedAt?: string | null },
  now: number,
  timing: { readMs: number; retryMs: number; ceilingMs: number },
): CreditLimitAction | null {
  const limitedUntil = account.limitedUntil ? Date.parse(account.limitedUntil) : NaN;
  const limited = Number.isFinite(limitedUntil) && limitedUntil > now;
  if (credit.state === "empty" && credit.readAt) {
    const read = Date.parse(credit.readAt);
    const next = credit.nextGrantAt ? Date.parse(credit.nextGrantAt) : NaN;
    let until = Math.min(read + CONFIRMED_MS, Math.max(read + timing.readMs, now + timing.retryMs));
    if (Number.isFinite(next) && next > now) until = Math.min(until, next);
    if (until <= now || (limited && limitedUntil >= until)) return null;
    return { kind: "set-aside", until: new Date(until).toISOString(), source: "reading", why: `the Console showed no credit left at ${credit.readAt}` };
  }
  if (
    limited && account.limitKind === "budget" && credit.source === "console" && credit.state === "available" && credit.usd >= 1 &&
    credit.readAt && account.limitedAt && Date.parse(credit.readAt) > Date.parse(account.limitedAt) && !ceilingReached(credit)
  ) {
    return { kind: "lift", why: `the Console showed $${credit.usd} at ${credit.readAt}` };
  }
  if (limited || !ceilingReached(credit)) return null;
  return {
    kind: "set-aside", until: new Date(now + timing.ceilingMs).toISOString(), source: "turn",
    why: `it has spent its ceiling of $${credit.ceilingUsd} since ${credit.since} (estimate)`,
  };
}

export function accountSpend(
  account: { id: string; label: string },
  usage: ApiUsageFile,
  credits: ReadonlyMap<string, Credit>,
  now: number,
  consoles: ReadonlyMap<string, ConsoleState> = new Map(),
): AccountSpend {
  const month = currentMonth(usage.accounts[account.id], now);
  const estimate = month ? estimateApiCost(month, anthropicPrices(Object.keys(month.models))) : null;
  const credit = creditOf(credits, account);
  return {
    label: account.label,
    month: usageMonth(now),
    monthUsd: estimate?.usd === null || estimate === null ? null : cents(estimate.usd),
    monthComplete: estimate?.complete ?? true,
    uncounted: month?.uncounted ?? 0,
    countedAt: month?.updatedAt ?? null,
    credit: creditView(credit, usage, account.id, now, consoles.get(account.id) ?? null),
  };
}

export function spendFile(
  accounts: ReadonlyArray<{ id: string; label: string }>,
  usage: ApiUsageFile,
  credits: ReadonlyMap<string, Credit>,
  now: number,
  consoles: ReadonlyMap<string, ConsoleState> = new Map(),
): SpendFile {
  return {
    version: 1,
    updatedAt: new Date(now).toISOString(),
    basis: SPEND_BASIS,
    accounts: Object.fromEntries(accounts.map((account) => [account.id, accountSpend(account, usage, credits, now, consoles)])),
  };
}

export async function writeSpendFile(file: SpendFile, path = spendPath()): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeJsonAtomic(path, file, { durable: false });
}
