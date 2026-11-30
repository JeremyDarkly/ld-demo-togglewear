// Checks the Swag Assistant's running spend (lib/runningSpend.ts): what a
// reply costs on each of its models, the total each shopper builds up, and
// the context the spend rule reads it from, on the server and in the
// browser. No credentials needed. With the other tests:
//
//   npm test
//
// or on its own:
//
//   node --no-warnings --test scripts/running-spend.test.mjs
import "./tool-call-errors-register.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";

const spend = await import("../lib/runningSpend.ts");
const { contextFor } = await import("../lib/ldContext.ts");
const { shopperById } = await import("../lib/shopper.ts");

const SONNET = "us.anthropic.claude-sonnet-4-6";
const HAIKU = "us.anthropic.claude-haiku-4-5-20251001-v1:0";
const NOVA = "us.amazon.nova-2-lite-v1:0";

test("a reply's cost: US prices per million tokens, in cents", () => {
  const tokens = { input: 10_000, output: 300 };
  // 10,000 x $3.30 + 300 x $16.50, per million: $0.03795.
  assert.equal(spend.roundCents(spend.costCents(SONNET, tokens)), 3.795);
  assert.equal(spend.roundCents(spend.costCents(HAIKU, tokens)), 1.265);
  assert.equal(spend.roundCents(spend.costCents(NOVA, tokens)), 0.4125);
  assert.equal(spend.costCents("some.unpriced-model", tokens), null);
});

test("each shopper's total adds up on its own, and resets to 0", () => {
  spend.resetRunningSpend();
  const heard = [];
  const unsubscribe = spend.subscribeRunningSpend(() => heard.push(true));

  assert.equal(spend.addRunningSpend("alex", 3.795), 3.795);
  assert.equal(spend.roundCents(spend.addRunningSpend("alex", 3.795)), 7.59);
  spend.addRunningSpend("diane", 1);
  assert.equal(spend.roundCents(spend.runningSpend("alex")), 7.59);
  assert.equal(spend.runningSpend("diane"), 1);
  assert.equal(spend.runningSpend("chris"), 0);

  assert.equal(spend.resetRunningSpend(), true);
  assert.equal(spend.runningSpend("alex"), 0);
  assert.equal(spend.resetRunningSpend(), false);
  unsubscribe();
  assert.equal(heard.length, 4);
});

test("the server's context carries its own total, not the browser's, and a guest's none", () => {
  spend.resetRunningSpend();
  spend.addRunningSpend("alex", 12.5);

  const sent = { kind: "user", key: "alex", tier: "gold", running_spend_cents: 0 };
  assert.equal(spend.withRunningSpend(sent).running_spend_cents, 12.5);
  assert.equal(spend.withRunningSpend({ kind: "user", key: "megan" }).running_spend_cents, 0);

  const guest = { kind: "user", key: "server-anonymous", anonymous: true };
  assert.equal(spend.withRunningSpend(guest), guest);
  assert.equal("running_spend_cents" in spend.withRunningSpend(guest), false);
  spend.resetRunningSpend();
});

test("the browser's context: a shopper sends their total, a guest sends nothing", () => {
  const person = shopperById("alex-rivera");
  assert.equal(contextFor(person, person.role).running_spend_cents, 0);
  assert.equal(contextFor(person, person.role, undefined, 10.25).running_spend_cents, 10.25);

  const guest = shopperById("guest");
  assert.deepEqual(contextFor(guest, guest.role, undefined, 10.25), { kind: "user", anonymous: true });
});
