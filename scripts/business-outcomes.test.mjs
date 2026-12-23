// Checks the business-outcome logic: what an Order Review decision stopped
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

const {
  ORDER_FALSE_DECLINE_KEY,
  ORDER_REVENUE_DECLINED_KEY,
  ORDER_REVENUE_HELD_KEY,
  revenueOutcomes,
} = await import("../lib/orderReview.ts");
const { decisionFor } = await import("../lib/fraudAgent.ts");
const { rememberPickOpened, takeOpenedPick } = await import("../lib/smartSearch.ts");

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
