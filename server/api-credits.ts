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
 * one comes then, so once `expiresAt` passes, the credit starts again at `grantUsd` on its own: the next
 * credit's date is this one's expiry, a month on after each.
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
  /** What the credit had at `since`. */
  usd: number;
  since: string;
  /** Where `usd` comes from: the Console's Billing page, written by hand, or a new credit started on its own at the last one's expiry. */
  source: "console" | "written" | "renewed";
  /** Estimated spend since `since`, null when no model it used has a price. */
  spentUsd: number | null;
  /** `usd` minus `spentUsd`, at least 0; null when the spend is unknown. */
  remainingUsd: number | null;
  ceilingUsd: number | null;
  /** The spend counts every model at a price (false: some had none, so it's short). */
  complete: boolean;
  /** The credit's amount when it came, and when that was (known from the Console, or a renewal). */
  grantUsd: number | null;
  grantedAt: string | null;
  /** When the next credit comes, and when this one expires. */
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

/** `iso` plus `months` calendar months, UTC, the day kept where the month has it (else its last day). */
export function addMonths(iso: string, months: number): string {
  const date = new Date(iso);
  const day = date.getUTCDate();
  const target = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months, 1, date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, last));
  return target.toISOString();
}

interface CreditBase {
  usd: number;
  since: string;
  source: CreditView["source"];
  grantUsd: number | null;
  grantedAt: string | null;
  expiresAt: string | null;
  readAt: string | null;
}

/** The credit that came when `expiredAt`'s one ran out, and every month since: the one current at `now`. */
function renewed(grantUsd: number, expiredAt: string, now: number): CreditBase {
  let months = 0;
  while (Date.parse(addMonths(expiredAt, months + 1)) <= now) months++;
  const start = addMonths(expiredAt, months);
  return { usd: grantUsd, since: start, source: "renewed", grantUsd, grantedAt: start, expiresAt: addMonths(expiredAt, months + 1), readAt: null };
}

function creditBase(credit: Credit | null, reading: ConsoleReading | null, now: number): CreditBase | null {
  if (reading) {
    if (Date.parse(reading.expiresAt) <= now) return renewed(reading.grantUsd, reading.expiresAt, now);
    return {
      usd: reading.remainingUsd, since: reading.readAt, source: "console",
      grantUsd: reading.grantUsd, grantedAt: reading.grantedAt, expiresAt: reading.expiresAt, readAt: reading.readAt,
    };
  }
  if (!credit || credit.usd === null || credit.since === null) return null;
  if (credit.expiresAt && credit.grantUsd !== null && Date.parse(credit.expiresAt) <= now) return renewed(credit.grantUsd, credit.expiresAt, now);
  return { usd: credit.usd, since: credit.since, source: "written", grantUsd: credit.grantUsd, grantedAt: null, expiresAt: credit.expiresAt, readAt: null };
}

export function creditView(
  credit: Credit | null,
  usage: ApiUsageFile,
  accountId: string,
  now = Date.now(),
  console: ConsoleState | null = null,
): CreditView | null {
  const base = creditBase(credit, console?.reading ?? null, now);
  if (!base) return null;
  const tokens = tokensSince(usage, accountId, Date.parse(base.since));
  const { usd, complete } = estimateApiCost(tokens, anthropicPrices(Object.keys(tokens.models)));
  const spent = usd ?? (Object.keys(tokens.models).length === 0 ? 0 : null);
  // A hand-written next date holds only for the credit it was written with.
  const nextGrantAt = base.source === "written" && credit?.nextGrantAt ? credit.nextGrantAt : base.expiresAt;
  return {
    usd: base.usd,
    since: base.since,
    source: base.source,
    spentUsd: spent === null ? null : cents(spent),
    remainingUsd: spent === null ? null : cents(Math.max(0, base.usd - spent)),
    ceilingUsd: credit?.ceilingUsd ?? null,
    complete,
    grantUsd: base.grantUsd,
    grantedAt: base.grantedAt,
    nextGrantAt,
    expiresAt: base.expiresAt,
    readAt: console?.reading?.readAt ?? null,
    consoleError: credit?.console ? (console?.error ?? (console ? null : "not read from the Console yet")) : null,
    note: credit?.note ?? null,
  };
}

/** Whether the account has spent its ceiling: of the credit since it came when that's known, else since `since`. */
export function ceilingReached(view: CreditView | null): boolean {
  if (view === null || view.ceilingUsd === null || view.spentUsd === null) return false;
  const spent = view.grantUsd !== null && view.remainingUsd !== null ? view.grantUsd - view.remainingUsd : view.spentUsd;
  return spent >= view.ceilingUsd;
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
