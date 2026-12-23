// Checks the Cart Recovery Offer generator's visits (lib/generator/cartRecovery.ts):
// that each arm is told apart by its offers, as the route tells them apart;
// that Agent's Choice picks by its instructions' rules and every reason it
// gives passes the route's own check; that order totals are what the
// checkout charges; and that over many visits the arms come out as
// results_generator.py has them, with Agent's Choice ahead on revenue.
import "./tool-call-errors-register.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";

const gen = await import("../lib/generator/cartRecovery.ts");
const { factsReason, offersOf, reasonFor } = await import("../lib/cartRecovery.ts");
const { cartTotals } = await import("../lib/cart.ts");

const ARMS = {
  "reminder-only": ["none"],
  "sticker-pack": ["sticker-pack"],
  "ten-percent-off": ["comeback"],
  "agent-choice": ["none", "sticker-pack", "comeback"],
};

// A seeded generator, so a statistical check cannot fail by bad luck.
function seeded(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("a variation's offers pick its numbers, whatever its key", () => {
  assert.deepEqual(offersOf({ offers: ["comeback"] }), ["comeback"]);
  assert.deepEqual(offersOf({ offers: ["bogus"] }), ["none"]);
  assert.deepEqual(offersOf(undefined), ["none"]);
  assert.equal(gen.profileFor(["none"]).orderRate, 0.18);
  assert.equal(gen.profileFor(["sticker-pack"]).orderRate, 0.23);
  assert.equal(gen.profileFor(["comeback"]).orderRate, 0.28);
  assert.equal(gen.profileFor(ARMS["agent-choice"]), gen.ARM_PROFILES.choice);
});

test("Agent's Choice picks by its instructions' rules", () => {
  const facts = (subtotalUsd, pastOrders = 1) => ({ subtotalUsd, items: 2, pastOrders, tier: "No tier" });
  assert.equal(gen.agentsChoice(facts(100)), "comeback");
  assert.equal(gen.agentsChoice(facts(140, 8)), "comeback");
  assert.equal(gen.agentsChoice(facts(30)), "none");
  assert.equal(gen.agentsChoice(facts(70, 6)), "none");
  assert.equal(gen.agentsChoice(facts(70)), "sticker-pack");
});

test("only Agent's Choice gives a reason, and the route would show it", () => {
  const random = seeded(1);
  let fromAgent = 0;
  let fromFacts = 0;
  for (let i = 0; i < 2000; i++) {
    const items = 1 + Math.floor(random() * 4);
    for (const [arm, offers] of Object.entries(ARMS)) {
      const visit = gen.cartVisit(offers, items, Math.floor(random() * 9), random);
      const { recovery, facts } = visit;
      assert.ok(offers.includes(recovery.offer), `${arm} attached ${recovery.offer}`);
      // The route refuses a line that makes an offer of its own.
      assert.doesNotMatch(recovery.message, /free|discount|code|save|[$%]/i);
      assert.ok(recovery.message.length <= 100);
      if (offers.length === 1) {
        assert.equal(recovery.reason, undefined);
        continue;
      }
      assert.equal(recovery.offer, gen.agentsChoice(facts));
      assert.ok(recovery.reason);
      // An agent's reason is one the route's check lets through as it is;
      // any other is the facts the agent chose from, as the route shows it.
      if (recovery.reason.source === "agent") {
        assert.deepEqual(reasonFor(recovery.reason.text, facts), recovery.reason);
        fromAgent += 1;
      } else {
        assert.equal(recovery.reason.text, factsReason(facts));
        fromFacts += 1;
      }
    }
  }
  // Every made-up reason but the deliberately ungrounded ones holds up.
  const share = fromFacts / (fromAgent + fromFacts);
  assert.ok(Math.abs(share - gen.UNGROUNDED_REASON_RATE) < 0.02, `facts share ${share}`);
});

test("an order is valued as the checkout charges it, with the arm's code and tax", () => {
  const lines = gen.abandonedCart(3, seeded(2));
  assert.equal(lines.length, 3);
  const plain = cartTotals(lines, "default", null).total;
  assert.equal(gen.orderValue(lines, "none"), Math.round(plain * 100) / 100);
  assert.equal(gen.orderValue(lines, "sticker-pack"), Math.round(plain * 100) / 100);
  assert.equal(gen.orderValue(lines, "comeback"), Math.round(plain * 0.9 * 100) / 100);
  for (const line of gen.CART_PRODUCTS) {
    assert.ok(!line.membersOnly && line.priceUsd < 100);
  }
});

test("over many visits the arms agree with the build-time results", () => {
  const random = seeded(3);
  const n = 40000;
  const results = {};
  for (const [arm, offers] of Object.entries(ARMS)) {
    let orders = 0;
    let checkouts = 0;
    let revenue = 0;
    for (let i = 0; i < n; i++) {
      const visit = gen.cartVisit(offers, 1 + Math.floor(random() * 4), Math.floor(random() * 9), random);
      if (visit.checkout) checkouts += 1;
      if (visit.order !== null) {
        assert.ok(visit.checkout, "an order went through checkout");
        orders += 1;
        revenue += visit.order;
      }
      const { input, output } = visit.tokens;
      assert.ok(input >= visit.profile.input[0] && input <= visit.profile.input[1]);
      assert.ok(output >= visit.profile.output[0] && output <= visit.profile.output[1]);
      assert.ok(visit.durationMs >= 600 && visit.durationMs <= 2500);
      assert.ok(visit.accuracy >= 0 && visit.accuracy <= 1);
    }
    results[arm] = { orders: orders / n, checkouts: checkouts / n, revenue: revenue / n };
  }
  for (const [arm, rate] of Object.entries({
    "reminder-only": 0.18,
    "sticker-pack": 0.23,
    "ten-percent-off": 0.28,
    "agent-choice": 0.28,
  })) {
    assert.ok(Math.abs(results[arm].orders - rate) < 0.01, `${arm} orders ${results[arm].orders}`);
    assert.ok(
      Math.abs(results[arm].checkouts - rate / gen.CHECKOUT_TO_ORDER) < 0.01,
      `${arm} checkouts ${results[arm].checkouts}`,
    );
  }
  // The experiment's story: as many orders as 10% off, more revenue.
  assert.ok(results["agent-choice"].revenue > results["ten-percent-off"].revenue);
  assert.ok(results["ten-percent-off"].revenue > results["sticker-pack"].revenue);
  assert.ok(results["sticker-pack"].revenue > results["reminder-only"].revenue);
});
