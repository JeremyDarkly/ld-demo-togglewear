// Checks the steady-traffic generators' bookkeeping (lib/generator/steady.ts):
// that shoppers targeting leaves out never stop the generator, only a config
// that is off does; that the panel leaves "paused" as soon as traffic
// resumes; and that the five-minute gap between made-up Smart Search
// failures survives the module being loaded again, as a dev-server reload
// loads it.
import "./tool-call-errors-register.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";

const { SteadyRun, OFF_IN_A_ROW_LIMIT, takeFailureSlot } = await import("../lib/generator/steady.ts");

test("shoppers excluded by targeting never stop it, however many in a row", () => {
  const run = new SteadyRun("Swag Assistant", "Chats");
  for (let i = 0; i < OFF_IN_A_ROW_LIMIT * 10; i++) {
    assert.equal(run.record("excluded").stop, undefined);
  }
  run.record({ variation: "standard" });
  assert.equal(run.sent, 1);
});

test("a config that stays off stops it, and a served shopper resets the count", () => {
  const run = new SteadyRun("Smart Search", "Searches");
  for (let i = 0; i < OFF_IN_A_ROW_LIMIT - 1; i++) run.record("off");
  run.record({ variation: "llama-4-maverick" });
  for (let i = 0; i < OFF_IN_A_ROW_LIMIT - 1; i++) {
    assert.equal(run.record("off").stop, undefined);
  }
  assert.match(run.record("off").stop ?? "", /switched off/);
});

test("an exclusion between offs resets the count too, since the config is on", () => {
  const run = new SteadyRun("Smart Search", "Searches");
  for (let i = 0; i < OFF_IN_A_ROW_LIMIT - 1; i++) run.record("off");
  run.record("excluded");
  assert.equal(run.record("off").stop, undefined);
});

test("the first send after a pause sets the panel running again", () => {
  const run = new SteadyRun("Swag Assistant", "Chats");
  for (let i = 0; i < 3; i++) run.record({ variation: "standard" });
  assert.equal(run.pause().state, "waiting");
  const { patch } = run.record({ variation: "standard" });
  assert.equal(patch.state, "running");
  assert.match(patch.detail ?? "", /^Chats: 4 on standard\.$/);
  // And then back to the count alone until the next breakdown.
  assert.deepEqual(run.record({ variation: "standard" }).patch, { sent: 5 });
});

test("the breakdown by variation every ten sends", () => {
  const run = new SteadyRun("Swag Assistant", "Chats");
  for (let i = 0; i < 9; i++) run.record({ variation: i < 7 ? "standard" : "member-concierge" });
  const { patch } = run.record({ variation: "member-concierge" });
  assert.equal(patch.detail, "Chats: 7 on standard, 3 on member-concierge.");
});

test("one failure slot per gap, across a reload of the module", async () => {
  const key = `test-${Math.random()}`;
  const gap = 5 * 60_000;
  assert.equal(takeFailureSlot(key, gap, 1_000), true);
  assert.equal(takeFailureSlot(key, gap, 2_000), false);

  // A fresh copy of the module, as a dev-server reload gives the generator.
  const reloaded = await import(`../lib/generator/steady.ts?reload=${Date.now()}`);
  assert.equal(reloaded.takeFailureSlot(key, gap, 3_000), false);
  assert.equal(reloaded.takeFailureSlot(key, gap, 1_000 + gap), true);
});
