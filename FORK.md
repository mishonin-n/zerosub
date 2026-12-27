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
- `server/api-credits.ts`: the credits the user writes in `$PASEO_HOME/zerosub/api-credits.json`
  (`{ "accounts": { "<label or id>": { "usd": 200, "since": "<ISO time>", "ceilingUsd": null } } }`),
  the estimate of what is left, and `$PASEO_HOME/zerosub/api-spend.json` — month spend and credit per
  key account, written after every counted turn, read by the Tasks relay's quota snapshot.
- `server/service.ts`: a turn on a Claude account whose key goes to Anthropic's own API is counted as a
  Bedrock turn is (`countBedrockTurn`), then `noteApiSpend` writes `api-spend.json` and, with a
  `ceilingUsd` reached, sets the account aside as at a budget limit for `BUDGET_LIMIT_MS`.
- `server/limits.ts`: "Credit balance is too low" (Claude Code's own notice, and the API's 400 it
  passes through) is a budget limit, so the account is marked and work moves on.
- Tests: `server/api-credits.test.ts` only; upstream test files are untouched.

Known on this machine: `server/main-proxy.test.ts` "starts the CLI login with all four proxy
variables…" fails on plain `v1.41.0` as well (the host's environment leaks into it).

## Install

`paseo plugin` from git: `https://github.com/mishonin-n/zerosub.git`, ref `feat/api-key-spend`.
Back up `$PASEO_HOME/zerosub` and `$PASEO_HOME/plugin-settings/zerosub` first.
