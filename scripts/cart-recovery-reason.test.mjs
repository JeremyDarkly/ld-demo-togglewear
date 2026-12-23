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

// Each figure has to agree with the fact it names, not just appear among the
// input's numbers (the Tessl finding on PR 100).
const megan = { subtotalUsd: 96, items: 3, pastOrders: 4, tier: "No tier" };
const meganFacts = { text: "$96 cart of 3 items, 4 past orders, no tier", source: "facts" };

test("the cart's item count given as past orders is an invented history", () => {
  assert.deepEqual(reasonFor("3 past orders, so a reminder is enough", megan), meganFacts);
});

test("10 past orders is not allowed just because 10% is", () => {
  assert.deepEqual(reasonFor("10 past orders, so no incentive needed", megan), meganFacts);
  assert.deepEqual(reasonFor("ten past orders, so no incentive needed", megan), meganFacts);
});

test("the order count given as the subtotal or the item count fails", () => {
  assert.deepEqual(reasonFor("$4 cart, so a reminder is enough", megan), meganFacts);
  assert.deepEqual(reasonFor("4 items, so a small gift helps", megan), meganFacts);
  assert.deepEqual(reasonFor("4% off would do", megan), meganFacts);
});

test("a reason whose every figure names its own fact passes", () => {
  for (const text of [
    "4 past orders and a $96 cart, so a small gift tips it",
    "Returning shopper with 4 orders, 3-item cart under $100",
    "three items, four prior orders, so a sticker pack is enough",
    "$96 cart is below $100, so 10% off isn't needed",
  ]) {
    assert.deepEqual(reasonFor(text, megan), { text, source: "agent" }, text);
  }
});

test("a number that names no fact can't be checked, so it fails", () => {
  assert.deepEqual(reasonFor("2 hoodies in the cart, so a sticker pack", megan), meganFacts);
  assert.deepEqual(reasonFor("Back after 3 weeks, small cart", megan), meganFacts);
});

test("$100 only as the line the cart is compared with, not as the subtotal", () => {
  assert.deepEqual(reasonFor("$100 cart, so 10% off", megan), meganFacts);
  assert.equal(reasonFor("Cart over $100, so 10% off", { ...megan, subtotalUsd: 128 }).source, "agent");
});
