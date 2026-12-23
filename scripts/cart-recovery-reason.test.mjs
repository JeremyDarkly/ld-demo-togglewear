// Checks lib/cartRecovery.ts's reasonFor, which decides whether the Cart
// Recovery agent's reason for its Agent's Choice offer is shown as its own:
// only a short line whose every figure is one the agent was given. Anything
// else gives way to the facts it chose from, so the bar never shows a cart
// total or an order history the agent made up. With the other tests:
//
//   npm test
//
// or on its own:
//
//   node --no-warnings --test scripts/cart-recovery-reason.test.mjs
import "./tool-call-errors-register.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";

const { reasonFor, factsReason, MAX_REASON_LENGTH } = await import("../lib/cartRecovery.ts");

const facts = { subtotalUsd: 128, items: 3, pastOrders: 2, tier: "Gold" };
const fromFacts = { text: "$128 cart of 3 items, 2 past orders, Gold tier", source: "facts" };

test("a reason that quotes only the input is the agent's", () => {
  const text = "$128 cart of 3 items, over $100, so 10% off is worth it";
  assert.deepEqual(reasonFor(text, facts), { text, source: "agent" });
});

test("a reason with no figures at all is the agent's", () => {
  const text = "Large cart from a repeat shopper";
  assert.deepEqual(reasonFor(text, facts), { text, source: "agent" });
});

test("whitespace is collapsed and trimmed", () => {
  assert.deepEqual(reasonFor("  Large cart,\n  new-ish shopper ", facts), {
    text: "Large cart, new-ish shopper",
    source: "agent",
  });
});

test("a figure the agent was never given is an invented history", () => {
  assert.deepEqual(reasonFor("Shopper has 14 past orders", facts), fromFacts);
  assert.deepEqual(reasonFor("$250 cart", facts), fromFacts);
});

test("a subtotal with cents or a thousands comma still matches", () => {
  const cents = { ...facts, subtotalUsd: 1064.5 };
  assert.equal(reasonFor("$1,064.50 cart", cents).source, "agent");
  assert.equal(reasonFor("$1064 cart", cents).source, "agent");
});

test("a missing, empty, non-string or overlong reason falls back to the facts", () => {
  assert.deepEqual(reasonFor(undefined, facts), fromFacts);
  assert.deepEqual(reasonFor("   ", facts), fromFacts);
  assert.deepEqual(reasonFor(42, facts), fromFacts);
  assert.deepEqual(reasonFor("x".repeat(MAX_REASON_LENGTH + 1), facts), fromFacts);
});

test("a reason that names a store code falls back to the facts", () => {
  assert.deepEqual(reasonFor("Big cart, so COMEBACK", facts), fromFacts);
});

test("the facts read in the singular for one item and one order", () => {
  assert.equal(
    factsReason({ subtotalUsd: 18, items: 1, pastOrders: 1, tier: "Platinum" }),
    "$18 cart of 1 item, 1 past order, Platinum tier",
  );
});

test("a shopper with no tier is not given a \"No tier tier\"", () => {
  assert.equal(
    factsReason({ subtotalUsd: 96, items: 2, pastOrders: 3, tier: "No tier" }),
    "$96 cart of 2 items, 3 past orders, no tier",
  );
});
