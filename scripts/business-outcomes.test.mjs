// Checks the business-outcome events: what a model call cost
// (lib/aiCost.ts, sent as ai-cost-cents by storeHandlers in
// lib/aiServer.ts), what an Order Review decision stopped
// (revenueOutcomes in lib/orderReview.ts), and the product-page credit for
// a Smart Search pick (lib/smartSearch.ts). No LaunchDarkly or AWS
// credentials needed. With the other tests:
//
//   npm test
//
// or on its own:
//
//   node --no-warnings --test scripts/business-outcomes.test.mjs
import "./tool-call-errors-register.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";

const { AI_COST_KEY, MODEL_PRICES, costCents } = await import("../lib/aiCost.ts");
const {
  ORDER_FALSE_DECLINE_KEY,
  ORDER_REVENUE_DECLINED_KEY,
  ORDER_REVENUE_HELD_KEY,
  revenueOutcomes,
} = await import("../lib/orderReview.ts");
const { decisionFor } = await import("../lib/fraudAgent.ts");
const { rememberPickOpened, takeOpenedPick } = await import("../lib/smartSearch.ts");
const { UnusableAnswer, storeHandlers } = await import("../lib/aiServer.ts");
const { initClient, config: aiConfig } = await import("@launchdarkly/ai-node");

const HAIKU = "us.anthropic.claude-haiku-4-5-20251001-v1:0";
const close = (actual, expected) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

// ---- What a model call cost

test("a call is priced from its input and output tokens, in cents", () => {
  // 1,000 in and 100 out on Haiku: $0.0011 + $0.00055.
  close(costCents({ name: HAIKU }, { total: 1100, input: 1000, output: 100 }), 0.165);
});

test("every model the demo's variations run on has a price", () => {
  for (const id of [
    HAIKU,
    "us.anthropic.claude-sonnet-4-6",
    "us.anthropic.claude-opus-5-5",
    "us.amazon.nova-2-lite-v1:0",
    "us.meta.llama4-maverick-17b-instruct-v1:0",
    "jev-1.14.0",
  ]) {
    assert.ok(MODEL_PRICES[id], id);
  }
});

test("a variation's own price wins over the listed one", () => {
  const model = { name: HAIKU, custom: { cost_per_input_token: 1e-6, cost_per_output_token: 0 } };
  close(costCents(model, { total: 1100, input: 1000, output: 100 }), 0.1);
});

test("a model with no price, or a call with no tokens, costs nothing to send", () => {
  assert.equal(costCents({ name: "scripted" }, { total: 150, input: 120, output: 30 }), null);
  assert.equal(costCents({ name: HAIKU }, { total: 0, input: 0, output: 0 }), null);
  assert.equal(costCents({ name: HAIKU }, undefined), null);
});

test("tokens with no input/output split are priced as input", () => {
  close(costCents({ name: HAIKU }, { total: 1000, input: 0, output: 0 }), 0.11);
});

// ---- Sent with each run, on the run's track data

const context = { kind: "user", key: "guest", anonymous: true };
const sent = [];
let served;
await initClient({
  variation: async () => served,
  track: (key, ctx, data, value) => sent.push({ key, ctx, data, value }),
  flush: async () => {},
  close: () => {},
});
const serve = (model) => {
  served = {
    _ldMeta: { enabled: true, variationKey: "standard", version: 3, mode: "completion" },
    provider: { name: "bedrock" },
    model: { name: model },
    messages: [{ role: "system", content: "Help." }],
  };
  sent.length = 0;
};
const costEvents = () => sent.filter((s) => s.key === AI_COST_KEY);

test("a returned answer sends its cost on the run that spent it", async () => {
  serve(HAIKU);
  const handler = storeHandlers(async () => ({ output: "Hi.", usage: { total: 1100, input: 1000, output: 100 } }));
  const ran = await aiConfig({ key: "swag-assistant", handler, skipJudges: true }).invoke("question", context);
  const [cost, ...more] = costEvents();
  assert.equal(more.length, 0);
  close(cost.value, 0.165);
  assert.equal(cost.data.runId, ran.trackData.runId);
  assert.equal(cost.data.variationKey, "standard");
  assert.equal(cost.data.modelName, HAIKU);
  assert.deepEqual(cost.ctx, context);
});

test("an unusable answer was still paid for", async () => {
  serve(HAIKU);
  const handler = storeHandlers(async () => {
    throw new UnusableAnswer("empty", "", { total: 1100, input: 1000, output: 100 });
  });
  await assert.rejects(
    aiConfig({ key: "swag-assistant", handler, skipJudges: true }).invoke("question", context),
    UnusableAnswer,
  );
  close(costEvents()[0].value, 0.165);
});

test("a model with no price sends no cost", async () => {
  serve("scripted");
  const handler = storeHandlers(async () => ({ output: "Hi.", usage: { total: 150, input: 120, output: 30 } }));
  await aiConfig({ key: "swag-assistant", handler, skipJudges: true }).invoke("question", context);
  assert.equal(costEvents().length, 0);
});

// ---- What an Order Review decision stopped

test("an approved order stops nothing", () => {
  assert.deepEqual(revenueOutcomes("approve", "approve", 120), []);
  assert.deepEqual(revenueOutcomes("approve", "decline", 120), []);
});

test("a held order holds its total", () => {
  assert.deepEqual(revenueOutcomes("review", "approve", 912.4), [{ key: ORDER_REVENUE_HELD_KEY, value: 912.4 }]);
});

test("a decline the rules also call for is declined revenue, not a false decline", () => {
  assert.deepEqual(revenueOutcomes("decline", "decline", 64.5), [
    { key: ORDER_REVENUE_DECLINED_KEY, value: 64.5 },
  ]);
  assert.deepEqual(revenueOutcomes("decline", "review", 64.5), [
    { key: ORDER_REVENUE_DECLINED_KEY, value: 64.5 },
  ]);
});

test("a decline the rules would have approved is also a false decline", () => {
  assert.deepEqual(revenueOutcomes("decline", decisionFor(0), 88.333), [
    { key: ORDER_REVENUE_DECLINED_KEY, value: 88.33 },
    { key: ORDER_FALSE_DECLINE_KEY, value: 88.33 },
  ]);
});

test("the rules' answer is decisionFor's, at its thresholds", () => {
  assert.equal(decisionFor(39), "approve");
  assert.equal(decisionFor(40), "review");
  assert.equal(decisionFor(70), "decline");
});

// ---- The product-page credit for a Smart Search pick

test("an opened pick is credited once, to the model that picked it", () => {
  const store = new Map();
  globalThis.window = {
    sessionStorage: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, String(v)),
    },
  };
  try {
    assert.equal(takeOpenedPick("bucket-hat"), null);
    rememberPickOpened("bucket-hat", "Llama 4 Maverick");
    rememberPickOpened("togglewear-cap", "Llama 4 Maverick");
    // Opened again after the fallback took over: the later model gets it.
    rememberPickOpened("bucket-hat", "Claude Sonnet 4.6");
    assert.deepEqual(takeOpenedPick("bucket-hat"), { slug: "bucket-hat", model: "Claude Sonnet 4.6" });
    assert.equal(takeOpenedPick("bucket-hat"), null);
    assert.deepEqual(takeOpenedPick("togglewear-cap"), { slug: "togglewear-cap", model: "Llama 4 Maverick" });
  } finally {
    delete globalThis.window;
  }
});
