# Fork notes

This fork (`mishonin-n/zerosub`) adds the spend and credit of Claude accounts on an Anthropic API key
(task PLG-81 of the owner's board). Branch `feat/api-key-spend`, cut from the release installed here
(`v1.41.0`), so the install changes nothing but these additions. Upstream: `kapybara-org/zerosub`; a
pull request there only on the owner's decision.

## What the fork adds

- `shared/anthropic-prices.ts`: Anthropic's list prices by model family and version (cache writes at
  the 5-minute rate), for accounts that have no price form of their own.
- `server/api-usage.ts`: tokens are also kept by account and UTC hour (`hours`), so the spend since any
  time (a credit's grant, a balance read in the Console) can be told across months.
- `server/console-credits.ts`: the credit as the Claude Console's Billing page gets it
  (`GET /api/organizations/<org>/prepaid/credits`: balance, grant, expiry). That endpoint takes only a
  signed-in Console session (not a key, not OAuth) and platform.claude.com refuses non-browsers, so the
  request runs inside the "Chrome for agents" over the DevTools protocol: a background tab on the
  Console's origin, `fetch`, tab closed. Hourly (15 min after a failure); last readings in
  `$PASEO_HOME/zerosub/api-credits-console.json`. Needs Node 22+ (global `WebSocket`); Paseo has 24.
- `server/api-credits.ts`: per key account in `$PASEO_HOME/zerosub/api-credits.json`, either
  `{ "console": { "cdp": "http://127.0.0.1:9222", "org": "<Console organization id>" } }` or a credit
  written by hand (`usd` at `since`, optional `grantUsd`, `expiresAt`, `nextGrantAt`, `ceilingUsd`).
  What is left = that balance minus the spend estimated since. A subscription's credit expires at the
  end of its billing cycle and the next comes then, so the next credit's date is the expiry, and once it
  passes the credit starts again at the grant amount on its own. Writes
  `$PASEO_HOME/zerosub/api-spend.json` — month spend and credit per key account, after every counted
  turn and Console reading, read by the Tasks relay's quota snapshot.
- `shared/api-spend-lines.ts`, `client/accounts-surface.tsx`, `shared/model.ts` (`apiSpend`): the key
  account's card shows what is left, when the next credit comes and this month's spend.
- `server/service.ts`: a turn on a Claude account whose key goes to Anthropic's own API is counted as a
  Bedrock turn is (`countBedrockTurn`), then `noteApiSpend` writes `api-spend.json` and, with a
  `ceilingUsd` reached, sets the account aside as at a budget limit for `BUDGET_LIMIT_MS`.
- `server/limits.ts`: "Credit balance is too low" (Claude Code's own notice, and the API's 400 it
  passes through) is a budget limit, so the account is marked and work moves on.
- Tests: `server/api-credits.test.ts`, `server/console-credits.test.ts`; upstream test files are untouched.

Known on this machine: `server/main-proxy.test.ts` "starts the CLI login with all four proxy
variables…" fails on plain `v1.41.0` as well (the host's environment leaks into it).

## Install

`paseo plugin` from git: `https://github.com/mishonin-n/zerosub.git`, ref `feat/api-key-spend`.
Back up `$PASEO_HOME/zerosub` and `$PASEO_HOME/plugin-settings/zerosub` first.
