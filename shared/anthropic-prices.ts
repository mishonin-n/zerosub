import type { ApiPrice } from "./model";

/**
 * Anthropic's list prices for its own API (USD per million tokens), used to estimate what a Claude
 * account on an Anthropic API key spends: such an account has no price form of its own, unlike AWS
 * Bedrock. Cache writes at the 5-minute rate (1.25 × input), the rate Claude Code's requests use by
 * default; cache reads as Anthropic lists them. Matched by model family and version, so a dated or
 * suffixed id ("claude-opus-5-5[1m]", "claude-sonnet-4-5-20250929") finds its row. Cached 2026-12-10.
 */
const LIST: ReadonlyArray<{ model: RegExp; price: ApiPrice }> = [
  { model: /^claude-(?:fable|mythos)-5-2\b/, price: price(8, 40, 0.2) },
  { model: /^claude-(?:fable|mythos)-5-1\b/, price: price(10, 50, 0.25) },
  { model: /^claude-(?:fable|mythos)-5\b/, price: price(10, 50, 1) },
  { model: /^claude-opus-5-[56]\b/, price: price(4, 20, 0.2) },
  { model: /^claude-opus-(?:5|4-[5-8])\b/, price: price(5, 25, 0.5) },
  { model: /^claude-opus-4\b/, price: price(15, 75, 1.5) },
  { model: /^claude-sonnet-5-[56]\b/, price: price(2, 10, 0.1) },
  { model: /^claude-sonnet-5\b/, price: price(2, 10, 0.2) },
  { model: /^claude-sonnet-4-6\b/, price: price(3, 15, 0.3) },
  { model: /^claude-sonnet-4\b/, price: price(3, 15, 0.3) },
  { model: /^claude-haiku-5-5\b/, price: price(0.1, 0.5, 0.01) },
  { model: /^claude-haiku-4-5\b/, price: price(1, 5, 0.1) },
];

function price(input: number, output: number, cacheRead: number): ApiPrice {
  return { input, output, cachedInput: cacheRead, cacheWrite: input * 1.25 };
}

/** A model id as Claude Code writes it, reduced to Anthropic's own form ("us.anthropic.claude-…[1m]" → "claude-…"). */
function plainModel(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/\[[^\]]*\]$/, "")
    .replace(/^(?:[a-z]{2,6}\.)?anthropic\./, "");
}

/** Anthropic's list price for `model`, or null for a model this table doesn't know. */
export function anthropicPrice(model: string): ApiPrice | null {
  const plain = plainModel(model);
  return LIST.find((row) => row.model.test(plain))?.price ?? null;
}

/** List prices for every model in `models`, keyed as given, for `estimateApiCost`. Unknown models are left out. */
export function anthropicPrices(models: Iterable<string>): Record<string, ApiPrice> {
  const prices: Record<string, ApiPrice> = {};
  for (const model of models) {
    const known = anthropicPrice(model);
    if (known) prices[model] = known;
  }
  return prices;
}
