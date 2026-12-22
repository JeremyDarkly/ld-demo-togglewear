// Checks lib/cart.ts's itemPricePaid, the value swag-assistant-suggestion-added
// carries: it has to be what the cart charges for one of the product, so the
// revenue metric on that event agrees with the cart rather than with the
// rounded member price a product page shows.
import "./tool-call-errors-register.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";

const { itemPricePaid, cartTotals } = await import("../lib/cart.ts");
const { productBySlug, memberPriceUsd } = await import("../lib/products.ts");

const hat = productBySlug("bucket-hat");
const price = (variant, promo) => itemPricePaid(hat, hat.defaultSize, variant, promo);

test("a non-member with no code pays the list price", () => {
  assert.equal(price("default", null), hat.priceUsd);
});

test("a member pays the cart's unrounded loyalty rate, not the rounded page price", () => {
  assert.equal(price("loyaltyGold", null), 28.9);
  assert.notEqual(price("loyaltyGold", null), memberPriceUsd(hat.priceUsd));
});

test("an applied WELCOME or COMEBACK code counts for a non-member", () => {
  assert.equal(price("default", "WELCOME"), 30.6);
  assert.ok(price("default", "COMEBACK") < hat.priceUsd);
});

test("a member's code is ignored, as the cart ignores it", () => {
  assert.equal(price("loyaltyGold", "WELCOME"), price("loyaltyGold", null));
});

test("it agrees with cartTotals for a one-line cart", () => {
  for (const [variant, promo] of [["default", null], ["default", "WELCOME"], ["default", "COMEBACK"], ["loyaltyGold", null]]) {
    const t = cartTotals([{ slug: hat.slug, size: hat.defaultSize, quantity: 1, product: hat }], variant, promo);
    assert.equal(price(variant, promo), Math.round((t.subtotal - t.discount) * 100) / 100);
  }
});
