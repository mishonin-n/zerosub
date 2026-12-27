import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { anthropicPrices } from "../shared/anthropic-prices";
import { estimateApiCost, usageMonth } from "../shared/model";
import { currentMonth, tokensSince, type ApiUsageFile } from "./api-usage";
import { readJson, writeJsonAtomic } from "./json-file";
import { dataDir } from "./paths";

/**
 * Fork (PLG-81): what the Claude accounts on an Anthropic API key spend, and what is left of their
 * credit.
 *
 * Anthropic has no API for a key's balance (the Console shows it), so it's estimated: tokens counted
 * per turn from Claude Code's session files (as for Bedrock), at Anthropic's list prices. The user
 * writes what the account had, and when, in `$PASEO_HOME/zerosub/api-credits.json`:
 *
 *   { "accounts": { "<label or id>": { "usd": 200, "since": "2026-12-25T14:19:00Z", "ceilingUsd": null } } }
 *
 * `usd` at `since`: a credit's amount at its grant, or the balance the Console showed then. Left is
 * `usd` minus the estimate since then. `ceilingUsd` (optional): at that much spent since `since`, the
 * account is set aside as at a budget limit, so work goes elsewhere; without one it's used until the
 * API refuses it ("Credit balance is too low", see limits.ts).
 *
 * The result goes to `$PASEO_HOME/zerosub/api-spend.json` after every counted turn, for readers outside
 * ZeroSub (the Tasks relay's quota snapshot). No keys, no text.
 */

const CreditSchema = z.object({
  usd: z.number().nonnegative(),
  since: z.string().refine((value) => Number.isFinite(Date.parse(value)), "not a date"),
  ceilingUsd: z.number().nonnegative().nullable().default(null),
  note: z.string().nullable().default(null),
});
export type Credit = z.infer<typeof CreditSchema>;

const CreditsFileSchema = z.object({ accounts: z.record(z.string(), z.unknown()).default({}) });

export interface CreditView {
  usd: number;
  since: string;
  /** Estimated spend since `since`, null when no model it used has a price. */
  spentUsd: number | null;
  /** `usd` minus `spentUsd`, at least 0; null when the spend is unknown. */
  remainingUsd: number | null;
  ceilingUsd: number | null;
  /** The spend counts every model at a price (false: some had none, so it's short). */
  complete: boolean;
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

export function creditView(credit: Credit, usage: ApiUsageFile, accountId: string): CreditView {
  const tokens = tokensSince(usage, accountId, Date.parse(credit.since));
  const { usd, complete } = estimateApiCost(tokens, anthropicPrices(Object.keys(tokens.models)));
  const spent = usd ?? (Object.keys(tokens.models).length === 0 ? 0 : null);
  return {
    usd: credit.usd,
    since: credit.since,
    spentUsd: spent === null ? null : cents(spent),
    remainingUsd: spent === null ? null : cents(Math.max(0, credit.usd - spent)),
    ceilingUsd: credit.ceilingUsd,
    complete,
    note: credit.note,
  };
}

/** Whether the account has spent its ceiling since its credit's `since`. */
export function ceilingReached(view: CreditView | null): boolean {
  return view !== null && view.ceilingUsd !== null && view.spentUsd !== null && view.spentUsd >= view.ceilingUsd;
}

export function accountSpend(
  account: { id: string; label: string },
  usage: ApiUsageFile,
  credits: ReadonlyMap<string, Credit>,
  now: number,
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
    credit: credit ? creditView(credit, usage, account.id) : null,
  };
}

export function spendFile(accounts: ReadonlyArray<{ id: string; label: string }>, usage: ApiUsageFile, credits: ReadonlyMap<string, Credit>, now: number): SpendFile {
  return {
    version: 1,
    updatedAt: new Date(now).toISOString(),
    basis: SPEND_BASIS,
    accounts: Object.fromEntries(accounts.map((account) => [account.id, accountSpend(account, usage, credits, now)])),
  };
}

export async function writeSpendFile(file: SpendFile, path = spendPath()): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeJsonAtomic(path, file, { durable: false });
}
