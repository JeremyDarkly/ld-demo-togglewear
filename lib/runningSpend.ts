import type { TokenUsage } from "@launchdarkly/ai-node";

// What each signed-in shopper's Swag Assistant replies have cost so far, in
// cents. Sent with their context as running_spend_cents, which the Swag
// Assistant's spend rule matches on: past 10 cents, members move from Member
// Concierge (Sonnet 4.6) to Member Concierge Lite (Haiku 4.5).
//
// The server's copy is the one that counts: pages/api/swag-assistant adds
// each reply's cost to it and evaluates the config with the total, whatever
// the browser sent. The browser keeps the figure the last reply came back
// with, so its own context, and the chat header that reads the config's flag
// with it, see the same total. Both are held in memory: a server restart
// starts everyone at 0, a reloaded tab catches up with its next reply, and
// Reset demo clears both.
//
// Only the Swag Assistant's own model calls count: not its judges, which
// ToggleBank's version left out too, and not the store's other agents, since
// the rule is the Swag Assistant's. A guest sends no key, so has no total and
// never matches the rule: every guest reads as the same anonymous context on
// the server, and one total for all of them would mean nothing.
export const RUNNING_SPEND_ATTRIBUTE = "running_spend_cents";

// US dollars per million tokens, for the US cross-region inference profiles
// the store calls (the us. prefix), on demand. Bedrock charges those 10% more
// than its global profiles: Sonnet 4.6 is $3 and $15 there, Haiku 4.5 $1 and
// $5, Nova 2 Lite $0.30 and $2.50. LaunchDarkly works out the Monitoring
// tab's cost from its own model configs; these are only for the total the
// rule matches on, and results_generator.py uses the same figures.
export const PRICES_PER_MILLION: Record<string, { input: number; output: number }> = {
  "us.amazon.nova-2-lite-v1:0": { input: 0.33, output: 2.75 },
  "us.anthropic.claude-haiku-4-5-20251001-v1:0": { input: 1.1, output: 5.5 },
  "us.anthropic.claude-sonnet-4-6": { input: 3.3, output: 16.5 },
};

// A reply's cost in cents, or null for a model with no price here, which is
// left out of the total rather than guessed at.
export function costCents(modelName: string, tokens: Pick<TokenUsage, "input" | "output">) {
  const price = PRICES_PER_MILLION[modelName];
  if (!price) return null;
  return ((tokens.input * price.input + tokens.output * price.output) / 1_000_000) * 100;
}

const totals = new Map<string, number>();
const listeners = new Set<() => void>();

function changed() {
  listeners.forEach((listener) => listener());
}

export function runningSpend(key: string) {
  return totals.get(key) ?? 0;
}

// Adds cents to key's total and returns the new one.
export function addRunningSpend(key: string, cents: number) {
  const total = runningSpend(key) + cents;
  totals.set(key, total);
  changed();
  return total;
}

// The browser's side: the total the server last answered with.
export function setRunningSpend(key: string, cents: number) {
  if (runningSpend(key) === cents) return;
  totals.set(key, cents);
  changed();
}

export function resetRunningSpend() {
  if (totals.size === 0) return false;
  totals.clear();
  changed();
  return true;
}

// For useSyncExternalStore.
export function subscribeRunningSpend(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// The context with this shopper's total, read now, in place of any the
// browser sent. A guest's is left as it came, without one.
export function withRunningSpend<C extends { key?: string; anonymous?: boolean }>(context: C): C {
  if (context.anonymous || typeof context.key !== "string") return context;
  return { ...context, [RUNNING_SPEND_ATTRIBUTE]: roundCents(runningSpend(context.key)) };
}

// Four places, as ToggleBank sends it: enough for a reply on Nova, which can
// cost under a tenth of a cent.
export function roundCents(cents: number) {
  return Math.round(cents * 10_000) / 10_000;
}
