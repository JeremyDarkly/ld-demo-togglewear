import type { TokenUsage } from "@launchdarkly/ai-node";

// What a model call cost, from its tokens, so an experiment can weigh what
// an AI Config sells against what it spends. LaunchDarkly's Monitoring tab
// prices tokens from the model configs already, but an experiment metric
// counts events, and tokens are not dollars: a Haiku token and an Opus token
// count the same. ai-cost-cents (METRICS in demo_resources.py) is that cost,
// sent with every model call the store makes through its own handler
// (storeHandlers in lib/aiServer.ts).

// The event key, and the metric's.
export const AI_COST_KEY = "ai-cost-cents";

// US dollars per token, input and output, by the model id a variation
// names, as LaunchDarkly's global model configs price them
// (costPerInputToken and costPerOutputToken, read on 2026-12-22). They are
// copied rather than read at run time because the SDK hands a route the
// model's id and parameters, not its model config. A variation can set
// model.custom.cost_per_input_token and cost_per_output_token to override
// them, as the Jev judge's can (lib/jevJudge.ts), which is also how a model
// missing here gets a price.
export const MODEL_PRICES: Record<string, { input: number; output: number }> = {
  "us.anthropic.claude-haiku-4-5-20251001-v1:0": { input: 1.1e-6, output: 5.5e-6 },
  "us.anthropic.claude-sonnet-4-6": { input: 3.3e-6, output: 1.65e-5 },
  "us.anthropic.claude-opus-5-5": { input: 4.4e-6, output: 2.2e-5 },
  "us.amazon.nova-2-lite-v1:0": { input: 3.3e-7, output: 2.75e-6 },
  "us.meta.llama4-maverick-17b-instruct-v1:0": { input: 2.4e-7, output: 9.7e-7 },
  "accounts/fireworks/models/glm-5p3-flash": { input: 1.5e-7, output: 5e-7 },
  "accounts/fireworks/models/glm-5p3": { input: 1.4e-6, output: 4.4e-6 },
  "accounts/fireworks/models/kimi-k3": { input: 3e-6, output: 1.5e-5 },
  "accounts/fireworks/models/deepseek-v4p1-flash": { input: 2.2e-7, output: 6.6e-7 },
  "accounts/fireworks/models/nemotron-lightning-3p5-30b-a3b": { input: 5e-8, output: 2e-7 },
  // Jev bills input only.
  "jev-1.14.0": { input: 4.2e-8, output: 0 },
};

type PricedModel = { name?: string; custom?: Record<string, unknown> | null } | undefined;

const priceOrUndefined = (value: unknown) => {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

// The cost of one call in US cents, or null for a model with no price,
// which is sent as nothing rather than as a free call. A call with tokens
// but no input/output split is priced as all input, the cheaper side, so a
// missing split never overstates what a variation costs.
export function costCents(
  model: PricedModel,
  usage: TokenUsage | Record<string, unknown> | undefined,
): number | null {
  const count = (key: string) => {
    const n = (usage as Record<string, unknown> | undefined)?.[key];
    return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
  };
  const tokens = { total: count("total"), input: count("input"), output: count("output") };
  if (tokens.total + tokens.input + tokens.output <= 0) return null;
  const listed = MODEL_PRICES[model?.name ?? ""];
  const custom = model?.custom ?? {};
  const input = priceOrUndefined(custom.cost_per_input_token) ?? listed?.input;
  const output = priceOrUndefined(custom.cost_per_output_token) ?? listed?.output;
  if (input === undefined || output === undefined) return null;
  const split = tokens.input + tokens.output > 0;
  const dollars = split ? tokens.input * input + tokens.output * output : tokens.total * input;
  return dollars * 100;
}
