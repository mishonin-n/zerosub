import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { readJson, writeJsonAtomic } from "./json-file";
import { dataDir } from "./paths";

/**
 * Fork (PLG-81): a Claude Console organization's API credit, read the way the Console's Billing page
 * reads it ("Promotional credits"): `GET /api/organizations/<org>/prepaid/credits`.
 *
 * That endpoint takes only a signed-in Console session — not an API key (`account_session_invalid`),
 * not the subscription's OAuth token (`oauth_token_not_accepted`) — and platform.claude.com turns away
 * anything that isn't a browser (Cloudflare 1010). So the request is made from inside a browser that is
 * signed in to the Console: Chrome's DevTools protocol (the "Chrome for agents" on 127.0.0.1:9222)
 * opens a background tab on platform.claude.com, runs `fetch` there with the tab's own cookies, and
 * closes the tab. ZeroSub never sees a cookie; it gets the JSON the page would.
 *
 * A subscription's credit (Max $100, Ultra $200) arrives each billing cycle, shortly after the plan is
 * paid, and expires at the end of the cycle: so this credit's expiry is when the next one comes.
 */

export const ConsoleSourceSchema = z.object({
  /** Chrome's DevTools endpoint, signed in to the Console for this organization. */
  cdp: z.string().url().default("http://127.0.0.1:9222"),
  /** The Console organization's id (`/v1/organizations/me` with the key, or the Console's URL). */
  org: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "not an organization id"),
});
export type ConsoleSource = z.infer<typeof ConsoleSourceSchema>;

export interface ConsoleReading {
  /** When the Console was read. */
  readAt: string;
  /** What is left of the subscription credits that hadn't expired at `readAt`, USD (0: none, or spent). */
  remainingUsd: number;
  /**
   * The organization's whole prepaid balance at `readAt` (every credit the API draws on, the
   * subscription's and any other), USD; null when the answer didn't say. 0 means the API refuses the key.
   */
  balanceUsd?: number | null;
  /**
   * The newest subscription credit, expired or not: its amount, when it came, and when it expires (as
   * the Console shows it). Null when the organization has never had one (the subscription's credit isn't
   * linked to it).
   */
  grantUsd: number | null;
  grantedAt: string | null;
  expiresAt: string | null;
  name: string | null;
  /**
   * The account's tokens already counted in the hour `readAt` falls in, at `readAt` (by model): the
   * balance read covers them, so the spend since the reading leaves them out (see `tokensSince`).
   */
  hourTokens?: Record<string, { input: number; cachedInput: number; cacheWrite: number; output: number }>;
}

export interface ConsoleState {
  /** The last reading that worked. */
  reading: ConsoleReading | null;
  /** Why the last attempt didn't, null when it did. */
  error: string | null;
  attemptedAt: string;
}

const MinorSchema = z.object({ amount_minor: z.number(), exponent: z.number().int().min(0).max(6) });
const TrancheSchema = z.object({
  program_id: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
  granted_at: z.string(),
  expires_at: z.string().nullable().optional(),
  shown_expires_at: z.string().nullable().optional(),
  remaining: z.object({ credits: MinorSchema.nullable().optional(), money: MinorSchema.nullable().optional() }).passthrough(),
  granted: z.object({ credits: MinorSchema.nullable().optional(), money: MinorSchema.nullable().optional() }).passthrough(),
}).passthrough();
const PrepaidSchema = z.object({
  /** The whole balance in the currency's minor units (cents), as the Console's header shows it. */
  amount: z.number().nullable().optional(),
  currency: z.string().nullable().optional(),
  promo_tranches: z.array(z.unknown()).nullable().optional(),
}).passthrough();

const SUBSCRIPTION_PROGRAM = "subscription_api_credit";
const usdOf = (value: { credits?: z.infer<typeof MinorSchema> | null; money?: z.infer<typeof MinorSchema> | null }) => {
  const minor = value.credits ?? value.money;
  return minor ? minor.amount_minor / 10 ** minor.exponent : 0;
};
const dateOk = (value: string | null | undefined): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));

/**
 * The subscription credit in a `prepaid/credits` answer. An answer without one is a reading too — the
 * Console confirms there's nothing (0 left, no grant), which is not the same as a failed read. Null
 * only when the answer isn't the Console's shape at all.
 */
export function parsePrepaidCredits(body: unknown, readAt: string): ConsoleReading | null {
  const prepaid = PrepaidSchema.safeParse(body);
  if (!prepaid.success) return null;
  if (prepaid.data.amount == null && prepaid.data.promo_tranches == null) return null;
  const at = Date.parse(readAt);
  const parsedTranches = (prepaid.data.promo_tranches ?? [])
    .map((entry) => TrancheSchema.safeParse(entry))
    .flatMap((parsed) => (parsed.success ? [parsed.data] : []));
  const expiryOf = (tranche: z.infer<typeof TrancheSchema>) =>
    dateOk(tranche.shown_expires_at) ? tranche.shown_expires_at : dateOk(tranche.expires_at) ? tranche.expires_at : null;
  // A credit counts toward what is left until it expires; Console answers may still list spent or expired ones.
  const current = (tranche: z.infer<typeof TrancheSchema>) => {
    const expiry = expiryOf(tranche);
    return !Number.isFinite(at) || expiry === null || Date.parse(expiry) > at;
  };
  const subscription = parsedTranches.filter((tranche) => tranche.program_id === SUBSCRIPTION_PROGRAM && dateOk(tranche.granted_at));
  const newest = subscription.length > 0
    ? subscription.reduce((a, b) => (Date.parse(b.granted_at) > Date.parse(a.granted_at) ? b : a))
    : null;
  const expiresAt = newest ? expiryOf(newest) : null;
  const cents = (usd: number) => Math.round(usd * 100) / 100;
  const usd = prepaid.data.currency == null || prepaid.data.currency.toUpperCase() === "USD";
  // `amount` is in cents, as `remaining_amount_minor_units` beside it; another currency isn't read.
  const balanceUsd = typeof prepaid.data.amount === "number" && usd ? cents(prepaid.data.amount / 100) : null;
  return {
    readAt,
    remainingUsd: cents(subscription.filter(current).reduce((sum, tranche) => sum + usdOf(tranche.remaining), 0)),
    balanceUsd,
    grantUsd: newest ? cents(usdOf(newest.granted)) : null,
    grantedAt: newest ? new Date(newest.granted_at).toISOString() : null,
    expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
    name: newest ? (newest.name ?? "API credit") : null,
  };
}

const CONSOLE_ORIGIN = "https://platform.claude.com";

type Socket = {
  send(data: string): void;
  close(): void;
  addEventListener(type: "open" | "message" | "error" | "close", listener: (event: { data?: unknown }) => void): void;
};
export interface CdpDeps {
  fetch: (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
  socket: (url: string) => Socket;
  timeoutMs: number;
}

const defaultDeps = (): CdpDeps => ({
  fetch: (url, init) => fetch(url, init),
  socket: (url) => new WebSocket(url) as unknown as Socket,
  timeoutMs: 30_000,
});

/** A minimal DevTools-protocol client: one browser connection, commands answered by id. */
class Cdp {
  private next = 1;
  private waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private constructor(private readonly socket: Socket) {
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message?: string } };
      const pending = message.id === undefined ? undefined : this.waiting.get(message.id);
      if (!pending || message.id === undefined) return;
      this.waiting.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message ?? "DevTools error"));
      else pending.resolve(message.result);
    });
    socket.addEventListener("close", () => {
      for (const pending of this.waiting.values()) pending.reject(new Error("DevTools connection closed"));
      this.waiting.clear();
    });
  }

  static open(url: string, deps: CdpDeps): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const socket = deps.socket(url);
      socket.addEventListener("open", () => resolve(new Cdp(socket)));
      socket.addEventListener("error", () => reject(new Error("could not connect to Chrome's DevTools")));
    });
  }

  send<T>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  close(): void {
    this.socket.close();
  }
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} took over ${Math.round(ms / 1000)} s`)), ms);
    }),
  ]);
}

/**
 * Reads the organization's credit through the browser at `source.cdp`. Throws with a short reason the
 * card can show: Chrome not reachable, not signed in to the Console, an answer it doesn't know. An
 * organization without a credit reads as 0 left and no grant.
 */
export async function readConsoleCredit(source: ConsoleSource, deps: CdpDeps = defaultDeps()): Promise<ConsoleReading> {
  const version = await deps.fetch(`${source.cdp.replace(/\/$/, "")}/json/version`, { signal: AbortSignal.timeout(10_000) })
    .catch(() => null);
  if (!version?.ok) throw new Error(`Chrome's DevTools at ${source.cdp} didn't answer`);
  const { webSocketDebuggerUrl } = (await version.json()) as { webSocketDebuggerUrl?: string };
  if (!webSocketDebuggerUrl) throw new Error(`Chrome's DevTools at ${source.cdp} gave no address`);
  const cdp = await Cdp.open(webSocketDebuggerUrl, deps);
  let targetId: string | null = null;
  try {
    return await withTimeout((async () => {
      // A background tab on the Console's own origin, so `fetch` carries its session like the page does.
      ({ targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: `${CONSOLE_ORIGIN}/robots.txt`, background: true }));
      const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
      const evaluate = async (expression: string) => {
        const { result, exceptionDetails } = await cdp.send<{ result: { value?: unknown }; exceptionDetails?: { text?: string } }>(
          "Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
        if (exceptionDetails) throw new Error(exceptionDetails.text ?? "script failed in the Console tab");
        return result.value;
      };
      for (let tries = 0; ; tries++) {
        const at = await evaluate("location.origin + ' ' + document.readyState").catch(() => "");
        if (at === `${CONSOLE_ORIGIN} complete`) break;
        if (tries > 40) throw new Error("the Console tab didn't load");
        await delay(250);
      }
      const answer = await evaluate(
        `fetch(${JSON.stringify(`/api/organizations/${source.org}/prepaid/credits`)}, { headers: { "content-type": "application/json" } })` +
          ".then(async (r) => ({ status: r.status, body: await r.text() }))",
      ) as { status: number; body: string };
      if (answer.status === 401 || answer.status === 403) throw new Error("not signed in to the Claude Console in that Chrome");
      if (answer.status !== 200) throw new Error(`the Console answered HTTP ${answer.status}`);
      const reading = parsePrepaidCredits(JSON.parse(answer.body), new Date().toISOString());
      // No subscription credit is an answer (a reading of 0), not a failure; only a shape we don't know is.
      if (!reading) throw new Error("the Console answered in a shape ZeroSub doesn't know");
      return reading;
    })(), deps.timeoutMs, "reading the Console");
  } finally {
    if (targetId) await cdp.send("Target.closeTarget", { targetId }).catch(() => undefined);
    cdp.close();
  }
}

export function consolePath(): string {
  return join(dataDir(), "api-credits-console.json");
}

const CountSchema = z.object({ input: z.number(), cachedInput: z.number(), cacheWrite: z.number(), output: z.number() });
const ReadingSchema = z.object({
  readAt: z.string(),
  remainingUsd: z.number(),
  balanceUsd: z.number().nullable().optional(),
  grantUsd: z.number().nullable(),
  grantedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  name: z.string().nullable(),
  hourTokens: z.record(z.string(), CountSchema).optional(),
});
const StateSchema = z.object({ reading: ReadingSchema.nullable(), error: z.string().nullable(), attemptedAt: z.string() });

/** The last Console reading per account id. */
export async function readConsoleStates(path = consolePath()): Promise<Map<string, ConsoleState>> {
  const states = new Map<string, ConsoleState>();
  const file = z.object({ accounts: z.record(z.string(), z.unknown()) }).safeParse(await readJson(path).catch(() => undefined));
  if (!file.success) return states;
  for (const [id, entry] of Object.entries(file.data.accounts)) {
    const parsed = StateSchema.safeParse(entry);
    if (parsed.success) states.set(id, parsed.data);
  }
  return states;
}

export async function writeConsoleStates(states: ReadonlyMap<string, ConsoleState>, path = consolePath()): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeJsonAtomic(path, { version: 1, accounts: Object.fromEntries(states) }, { durable: false });
}
