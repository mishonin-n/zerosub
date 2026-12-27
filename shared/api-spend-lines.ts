import type { AccountView } from "./model";

const usd = (value: number) => `$${value.toFixed(2)}`;
const minute = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;
const day = (iso: string) => iso.slice(0, 10);

/**
 * Fork (PLG-81): the lines an Anthropic API key's card shows in place of usage bars — what is left of
 * its credit (read from the Claude Console, or written by hand, plus the spend estimated since), when
 * the next credit comes, and this month's spend. None before the account has a credit or a counted turn.
 */
export function apiSpendLines(account: Pick<AccountView, "apiSpend">): string[] {
  const spend = account.apiSpend ?? null;
  if (!spend) return [];
  const lines: string[] = [];
  const credit = spend.credit;
  if (credit && credit.remainingUsd !== null) {
    const spent = usd(credit.spentUsd ?? 0);
    const from =
      credit.source === "console" ? `Console showed ${usd(credit.usd)} at ${minute(credit.since)}, ≈${spent} spent since`
      : credit.source === "renewed" ? `new ${usd(credit.usd)} credit from ${minute(credit.since)}, ≈${spent} spent since`
      : `${usd(credit.usd)} at ${minute(credit.since)}, ≈${spent} spent since`;
    const ceiling = credit.ceilingUsd !== null ? ` · ceiling ${usd(credit.ceilingUsd)}` : "";
    lines.push(`Credit left ≈${usd(credit.remainingUsd)} (${from})${ceiling}`);
  }
  if (credit && (credit.nextGrantAt || credit.expiresAt)) {
    const granted = credit.grantUsd !== null && credit.grantedAt ? `${usd(credit.grantUsd)} came ${day(credit.grantedAt)}` : null;
    const next = credit.nextGrantAt ? `next credit ${day(credit.nextGrantAt)}` : null;
    const expires = credit.expiresAt && credit.expiresAt !== credit.nextGrantAt ? `this one expires ${day(credit.expiresAt)}` : null;
    const renews = credit.expiresAt && credit.expiresAt === credit.nextGrantAt ? " (this one expires then)" : "";
    lines.push([granted, next ? next + renews : null, expires].filter(Boolean).join(" · "));
  }
  if (credit?.consoleError) lines.push(`Console: ${credit.consoleError}`);
  if (spend.monthUsd !== null) {
    const short = !spend.monthComplete || spend.uncounted > 0 ? " (some turns not counted)" : "";
    lines.push(`This month ≈${usd(spend.monthUsd)} at Anthropic's list prices${short}`);
  } else if (!credit) {
    lines.push("No turns counted yet this month");
  }
  return lines;
}
