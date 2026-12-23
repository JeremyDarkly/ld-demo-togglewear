import type { LDClient, LDContext } from "@launchdarkly/node-server-sdk";
import { LDObserve } from "@launchdarkly/observability-node";
import { inspectConfig, makeRunTrackData } from "@launchdarkly/ai-node";
import { ROOT_CONTEXT, context as otelContext, trace } from "@opentelemetry/api";
import { randomUUID } from "crypto";
import { CART_RECOVERY_KEY, offersOf, type Offer } from "@/lib/cartRecovery";
import { cartVisit, type CartVisit } from "@/lib/generator/cartRecovery";
import { getAiClient } from "@/lib/aiServer";
import { DEMO_KEY_HEADER } from "@/lib/apiGuard";
import { rolloutRunning } from "@/lib/ldServer";
import { PERSONAL_STYLIST_KEY } from "@/lib/personalStylist";
import { GUARDRAIL_BLOCKED_KEY } from "@/lib/swagAssistantGateway";
import { SWAG_ASSISTANT_KEY, servedByFor } from "@/lib/swagAssistant";
import { itemPricePaid } from "@/lib/cart";
import {
  ALL_PRODUCTS,
  BEST_SELLERS,
  productsFor,
  type PricingVariant,
  type Product,
} from "@/lib/products";
import { variantFor, type LoyaltyTier } from "@/lib/shopper";
import { SMART_SEARCH_FAILED_KEY, SMART_SEARCH_KEY } from "@/lib/smartSearch";
import { TOOL_CALL_ERROR_KEY } from "@/lib/toolCallErrors";
import type { GeneratorStatus } from "@/lib/generator/catalog";
import { SteadyRun, takeFailureSlot, type SteadyOutcome } from "@/lib/generator/steady";
import {
  botContext,
  guestContext,
  returningCartContext,
  shopperContext,
} from "@/lib/generator/contexts";

// What each demo generator sends. The guarded releases and experiments are
// results_generator.py's, ported with its numbers intact — its comments
// record why each one is what it is, and most of them were learned by
// watching LaunchDarkly roll something back too early or not at all. The two
// triggers are new: they used to be staged from the storefront, and are
// backend scenarios now.
//
// Each resolves with the sentence the panel shows once it has stopped itself.

export type Run = {
  client: LDClient;
  signal: AbortSignal;
  // The port this server took the Start request on, for a generator that
  // calls the store's own routes. Read off the request rather than PORT,
  // which next dev does not set and a laptop may have something else on.
  port?: number;
  update: (patch: Partial<GeneratorStatus>) => void;
};

export type Scenario = (run: Run) => Promise<string>;

type Attributes = Record<string, string | number | boolean>;

// How long a guarded release generator waits for its rollout to be started,
// and how long the triggers wait for their flag to react, before giving up
// rather than sending forever in a tab someone forgot about.
const WAIT_LIMIT_MS = 15 * 60_000;
// A guarded rollout's own schedule decides when it ends. The shortest the
// LaunchDarkly UI offers is an hour, and one took 59 minutes end to end, so
// the cap on one running is well past that.
const RUN_LIMIT_MS = 2 * 60 * 60_000;

// ---------------------------------------------------------------- helpers

export function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const uniform = (low: number, high: number) => low + Math.random() * (high - low);
const randint = (low: number, high: number) => Math.floor(uniform(low, high + 1));
const clamp = (value: number, low: number, high: number) =>
  Math.max(low, Math.min(high, value));

// Box-Muller, for the per-event noise Python's random.gauss gives the
// original.
function gauss(mean: number, sd: number) {
  const u = 1 - Math.random();
  const v = Math.random();
  return mean + sd * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function pick<T>(options: readonly T[]): T {
  return options[Math.floor(Math.random() * options.length)];
}

function flush(client: LDClient) {
  client.flush().catch(() => {
    // The SDK retries on its next interval.
  });
}

// Waits for a guarded rollout to appear on the flag. Events tracked before
// one exists are attributed to no release and quietly do nothing, so the
// generator sends nothing until then.
async function waitForRollout(run: Run, what: string, flagKey: string) {
  const deadline = Date.now() + WAIT_LIMIT_MS;
  while (!rolloutRunning(flagKey)) {
    if (Date.now() > deadline) return false;
    run.update({
      state: "waiting",
      detail: `Waiting for a guarded rollout on ${what}. Start one in LaunchDarkly.`,
    });
    await sleep(2000, run.signal);
  }
  return true;
}

// Once the rollout is over, which way it went: a completed rollout serves the
// new variation to everyone, a rolled back one the old.
async function rolloutOutcome(client: LDClient, flagKey: string) {
  const served = await client.variation(flagKey, shopperContext(), false);
  return served === true ? "reached 100%" : "was rolled back";
}

// ---------------------------------------- 06 Live Inventory Service, healthy

const INVENTORY_FLAG_KEY = "inventoryServiceV2";
const INVENTORY_SUCCESS_KEY = "inventory-lookup-success";
const INVENTORY_LATENCY_KEY = "inventory-lookup-latency";
const INVENTORY_ERRORS_KEY = "inventory-lookup-errors";
const INVENTORY_SERVED_KEY = "inventory-lookups-served";

// The treatment is simply given better numbers than the control, so the
// release guardian finds no regression and the rollout walks its ramp.
const inventoryService: Scenario = async (run) => {
  const { client, signal } = run;
  if (!(await waitForRollout(run, "flag 06", INVENTORY_FLAG_KEY))) {
    return "No guarded rollout was started on flag 06 within 15 minutes.";
  }

  run.update({
    state: "running",
    detail: "Sending stock lookups to both services while the rollout advances.",
  });
  const deadline = Date.now() + RUN_LIMIT_MS;
  let sent = 0;

  while (rolloutRunning(INVENTORY_FLAG_KEY)) {
    if (Date.now() > deadline) return "Stopped after two hours with the rollout still going.";

    const ctx = shopperContext();
    const live = await client.variation(INVENTORY_FLAG_KEY, ctx, false);
    if (live === true) {
      if (Math.random() < 0.04) client.track(INVENTORY_ERRORS_KEY, ctx);
      if (Math.random() < 0.94) client.track(INVENTORY_SUCCESS_KEY, ctx);
      client.track(INVENTORY_LATENCY_KEY, ctx, undefined, randint(40, 130));
    } else {
      if (Math.random() < 0.14) client.track(INVENTORY_ERRORS_KEY, ctx);
      if (Math.random() < 0.83) client.track(INVENTORY_SUCCESS_KEY, ctx);
      client.track(INVENTORY_LATENCY_KEY, ctx, undefined, randint(210, 420));
    }
    client.track(INVENTORY_SERVED_KEY, ctx, undefined, 1);

    sent += 1;
    if (sent % 30 === 0) run.update({ sent });
    await sleep(30, signal);
  }

  run.update({ sent });
  const outcome = await rolloutOutcome(client, INVENTORY_FLAG_KEY);
  return `The rollout ${outcome} after ${sent.toLocaleString()} stock lookups.`;
};

// ------------------------------------------ 07 Order Pipeline v2, failing

const ORDER_FLAG_KEY = "orderPipelineV2";
const ORDER_SUCCESS_KEY = "order-pipeline-success-rate";
const ORDER_LATENCY_KEY = "order-pipeline-latency";
const ORDER_ERROR_KEY = "order-pipeline-error-rate";
const ORDERS_PROCESSED_KEY = "orders-processed";
const ORDER_SERVICE_NAME = "togglewear-order-pipeline";

// Named by hand rather than from the class, because the production build
// minifies class names and the Errors page groups and titles by this.
class OrderPipelineError extends Error {
  name = "OrderPipelineError";
}
class OrderPipelineTimeout extends OrderPipelineError {
  name = "OrderPipelineTimeout";
}
class StockReservationError extends OrderPipelineError {
  name = "StockReservationError";
}
class AddressValidationError extends OrderPipelineError {
  name = "AddressValidationError";
}
class TaxCalculationError extends OrderPipelineError {
  name = "TaxCalculationError";
}
class ShippingRateError extends OrderPipelineError {
  name = "ShippingRateError";
}
class PaymentAuthorisationError extends OrderPipelineError {
  name = "PaymentAuthorisationError";
}
class OrderPersistenceError extends OrderPipelineError {
  name = "OrderPersistenceError";
}
class OrderConfirmationError extends OrderPipelineError {
  name = "OrderConfirmationError";
}

// Raised from a function each, for a real stack trace per failure, and with
// constant messages: an order id in the message would make every instance
// its own group. The per-order detail travels in the attributes instead.
const ORDER_FAILURES: [string, () => never][] = [
  ["order-pipeline.submit", () => {
    throw new OrderPipelineTimeout("Order pipeline timed out after 30s");
  }],
  ["order-pipeline.reserve-stock", () => {
    throw new StockReservationError("Inventory hold refused for one or more SKUs");
  }],
  ["order-pipeline.validate-address", () => {
    throw new AddressValidationError("Shipping address failed validation");
  }],
  ["order-pipeline.calculate-tax", () => {
    throw new TaxCalculationError("Tax jurisdiction lookup came back empty");
  }],
  ["order-pipeline.rate-shipping", () => {
    throw new ShippingRateError("No shipping rates returned for the parcel");
  }],
  ["order-pipeline.authorise-payment", () => {
    throw new PaymentAuthorisationError("Payment authorisation returned 500");
  }],
  ["order-pipeline.persist", () => {
    throw new OrderPersistenceError("Database connection pool exhausted on write");
  }],
  ["order-pipeline.confirm", () => {
    throw new OrderConfirmationError("Confirmation handoff rejected by the notifier");
  }],
];

type ObserveSpan = Parameters<Parameters<typeof LDObserve.runWithHeaders>[2]>[0];

// Recorded against the order's own span, which is the one carrying the flag
// evaluation: errors are filed under a flag per span, so a child span of
// their own left them off flag 07's Monitoring tab.
function reportOrderFailure(span: ObserveSpan, attributes: Attributes) {
  const [step, fail] = pick(ORDER_FAILURES);
  const detail = { ...attributes, "pipeline.step": step };
  try {
    fail();
  } catch (error) {
    const failure = error as Error;
    LDObserve.recordError(failure, undefined, undefined, detail, { span });
    LDObserve.recordLog(
      `${attributes["order.id"]} failed at ${step}: ${failure.message}`,
      "error",
      undefined,
      undefined,
      detail,
    );
  }
}

// Healthy orders are logged sparingly, about twenty a second would bury the
// failures the Logs page is there to show.
function reportOrderSuccess(attributes: Attributes) {
  if (Math.random() >= 0.05) return;
  LDObserve.recordLog(
    `${attributes["order.id"]} completed in ${attributes["order.latency_ms"]}ms`,
    "info",
    undefined,
    undefined,
    attributes,
  );
}

// Four minutes in which v2 draws from exactly the control's numbers, so there
// is genuinely nothing to find, then a near-linear collapse in error and
// success rate over the next four. Latency never differs: the detector rolls
// back on a few milliseconds, and the error rate is the story worth telling.
// The shared random walk and oscillators keep the two arms from drifting
// apart by chance, which the detector would also read as a regression.
const SUSTAIN_END_S = 240;
const CATASTROPHE_END_S = 480;

const orderPipeline: Scenario = async (run) => {
  const { client, signal } = run;
  if (!(await waitForRollout(run, "flag 07", ORDER_FLAG_KEY))) {
    return "No guarded rollout was started on flag 07 within 15 minutes.";
  }

  run.update({
    state: "running",
    detail: "Sending orders. v2 holds up for four minutes, then starts failing.",
  });
  const start = Date.now();
  const deadline = start + RUN_LIMIT_MS;
  let walkLat = 0;
  let walkErr = 0;
  let walkSuc = 0;
  let sent = 0;
  let failingAnnounced = false;

  while (rolloutRunning(ORDER_FLAG_KEY)) {
    if (Date.now() > deadline) return "Stopped after two hours with the rollout still going.";

    const elapsed = (Date.now() - start) / 1000;
    if (elapsed >= SUSTAIN_END_S && !failingAnnounced) {
      failingAnnounced = true;
      run.update({
        detail: "v2 is failing. Waiting for LaunchDarkly to roll it back.",
      });
    }

    walkLat = clamp(walkLat + uniform(-3, 3), -10, 10);
    walkErr = clamp(walkErr + uniform(-0.8, 0.8), -3, 3);
    walkSuc = clamp(walkSuc + uniform(-0.8, 0.8), -3, 3);
    const oscLat =
      10 * Math.sin(elapsed / 45) + 7 * Math.sin(elapsed / 19) + 4 * Math.sin(elapsed / 8);
    const oscErr =
      2 * Math.sin(elapsed / 40) + 1.5 * Math.sin(elapsed / 17) + Math.sin(elapsed / 7);
    const oscSuc =
      2 * Math.sin(elapsed / 36) + 1.5 * Math.sin(elapsed / 15) + Math.sin(elapsed / 6);
    const latMean = 110 + oscLat + walkLat;
    const errMean = 6 + oscErr + walkErr;
    const sucMean = 93 + oscSuc + walkSuc;

    const ctx = shopperContext();
    const orderId = `order-${String(sent).padStart(6, "0")}`;

    // The evaluation happens inside the span, which is what files this
    // order's telemetry under flag 07.
    await LDObserve.runWithHeaders("order-pipeline.submit", {}, async (span) => {
      const onV2 = (await client.variation(ORDER_FLAG_KEY, ctx, false)) === true;
      const latency = clamp(Math.round(gauss(latMean, 25)), 55, 200);

      let errorPct: number;
      let successPct: number;
      if (!onV2 || elapsed < SUSTAIN_END_S) {
        errorPct = clamp(errMean + uniform(-1.5, 1.5), 2, 12);
        successPct = clamp(sucMean + uniform(-1.2, 1.2), 88, 97);
      } else {
        const progress = Math.min(
          (elapsed - SUSTAIN_END_S) / (CATASTROPHE_END_S - SUSTAIN_END_S),
          1,
        );
        const curve = 1 - (1 - progress) ** 1.3;
        errorPct = clamp(errMean + 59 * curve + uniform(-1.5, 1.5), 2, 80);
        successPct = clamp(sucMean - 68 * curve + uniform(-1.5, 1.5), 18, 97);
      }

      const failed = Math.random() * 100 < errorPct;
      client.track(ORDER_ERROR_KEY, ctx, undefined, failed ? 100 : 0);
      client.track(
        ORDER_SUCCESS_KEY,
        ctx,
        undefined,
        Math.random() * 100 < successPct ? 100 : 0,
      );
      client.track(ORDER_LATENCY_KEY, ctx, undefined, latency);
      client.track(ORDERS_PROCESSED_KEY, ctx, undefined, 1);

      const attributes: Attributes = {
        "order.id": orderId,
        "shopper.key": ctx.key as string,
        "service.name": ORDER_SERVICE_NAME,
        "pipeline.version": onV2 ? "v2" : "v1",
        "order.latency_ms": latency,
      };
      span.setAttributes(attributes);
      // The control reports too, so v2's spike has a quiet baseline beside it.
      if (failed) reportOrderFailure(span, attributes);
      else reportOrderSuccess(attributes);
    });

    sent += 1;
    if (sent % 20 === 0) run.update({ sent });
    await sleep(50, signal);
  }

  run.update({ sent });
  const outcome = await rolloutOutcome(client, ORDER_FLAG_KEY);
  return `The rollout ${outcome} after ${sent.toLocaleString()} orders.`;
};

// ------------------------------- Personal Stylist on Opus 5.5, AI Config

const STYLIST_OPUS = "claude-opus-5-5";
const ACCURACY_JUDGE_KEY = "togglewear-accuracy-judge";
const RELEVANCE_JUDGE_KEY = "togglewear-relevance-judge";
const ACCURACY_METRIC_KEY = "$ld:ai:judge:accuracy";
const RELEVANCE_METRIC_KEY = "$ld:ai:judge:relevance";
const STYLIST_SUGGESTION_KEY = "stylist-suggestion-added";
// How often a shopper adds what the stylist suggested, its size or its
// pairing, when the notes are as good as Sonnet's.
const STYLIST_TAKE_RATE = 0.2;

// Each note is a real evaluation of the Personal Stylist for a made-up
// shopper, so the guarded rollout decides which model they get, and then
// everything a real note records is sent with the same events and track
// data pages/api/personal-stylist's run sends: duration, success or error,
// tokens, both judges' scores and the odd thumb, and then whether the shopper added the
// stylist's suggestion, as the product page sends it. What it does not do is
// call Bedrock. The scores are invented, which keeps a demo free and its
// outcome certain.
//
// Both models get the same duration and error rate. A real Opus is slower,
// and the detector rolls back on a few hundred milliseconds if Completion
// time is one of the metrics, so the only difference either generator
// draws is the one each story is about: the quality of the notes.
//
// Healthy: Opus's notes score a few points higher with both judges from the
// start. Failing: Opus matches Sonnet exactly for four minutes, so there is
// genuinely nothing to find, then its scores slide over the next four, as
// if a prompt change had made its notes ramble and get sizes wrong. Errors
// and duration never move, which is the point: only the judges, and the
// shoppers no longer taking its suggestions, catch it.
const STYLIST_SUSTAIN_END_S = 240;
const STYLIST_SLIDE_END_S = 480;

function stylistUpgrade(failing: boolean): Scenario {
  return async (run) => {
    const { client, signal } = run;
    if (!(await waitForRollout(run, "the Personal Stylist", PERSONAL_STYLIST_KEY))) {
      return "No guarded rollout was started on the Personal Stylist within 15 minutes.";
    }
    const aiClient = await getAiClient();
    if (!aiClient) return "The LaunchDarkly AI client could not start.";

    run.update({
      state: "running",
      detail: failing
        ? "Writing stylist notes. Opus holds up for four minutes, then its scores slip."
        : "Writing stylist notes on both models while the rollout advances.",
    });
    const start = Date.now();
    const deadline = start + RUN_LIMIT_MS;
    let sent = 0;
    let slipAnnounced = false;

    while (rolloutRunning(PERSONAL_STYLIST_KEY)) {
      if (Date.now() > deadline) return "Stopped after two hours with the rollout still going.";

      const elapsed = (Date.now() - start) / 1000;
      if (failing && elapsed >= STYLIST_SUSTAIN_END_S && !slipAnnounced) {
        slipAnnounced = true;
        run.update({
          detail: "Opus's notes are scoring worse. Waiting for LaunchDarkly to roll it back.",
        });
      }

      const ctx = shopperContext();
      // The events a real note's run sends, on a run of its own: the SDK's
      // (duration, success or error, tokens) and the store's (each judge's
      // score, a thumb), the way the route sends them, without a model.
      const { enabled, config, meta } = await inspectConfig(PERSONAL_STYLIST_KEY, ctx);
      if (enabled && config) {
        const trackData = makeRunTrackData({ configKey: PERSONAL_STYLIST_KEY, config, meta });
        const send = (key: string, value: number, data: object = trackData) =>
          client.track(key, ctx, data, value);
        const onOpus = trackData.variationKey === STYLIST_OPUS;

        // How far Opus's scores sit from Sonnet's: a little ahead when
        // healthy, level and then falling behind when failing.
        let lift = onOpus ? 0.05 : 0;
        if (failing) {
          const progress = clamp(
            (elapsed - STYLIST_SUSTAIN_END_S) / (STYLIST_SLIDE_END_S - STYLIST_SUSTAIN_END_S),
            0,
            1,
          );
          lift = onOpus ? -0.35 * progress : 0;
        }

        send("$ld:ai:duration:total", clamp(Math.round(gauss(2600, 450)), 1200, 4500));
        if (Math.random() < 0.01) {
          send("$ld:ai:generation:error", 1);
        } else {
          send("$ld:ai:generation:success", 1);
          // Real notes' sizes, catalog included: Opus writes no more words
          // but counts the same prompt as more tokens and bills about five
          // times the output tokens for its thinking, which is the cost a
          // user can point at beside its better scores.
          const input = onOpus ? randint(2050, 2450) : randint(1450, 1750);
          const output = onOpus ? randint(380, 500) : randint(60, 110);
          send("$ld:ai:tokens:total", input + output);
          send("$ld:ai:tokens:input", input);
          send("$ld:ai:tokens:output", output);
          send(ACCURACY_METRIC_KEY, clamp(gauss(0.88 + lift, 0.06), 0, 1), {
            ...trackData,
            judgeConfigKey: ACCURACY_JUDGE_KEY,
          });
          send(RELEVANCE_METRIC_KEY, clamp(gauss(0.85 + lift, 0.06), 0, 1), {
            ...trackData,
            judgeConfigKey: RELEVANCE_JUDGE_KEY,
          });
          // About one note in ten gets a thumb, mostly up, and more often
          // down once a failing Opus's notes have slipped.
          if (Math.random() < 0.1) {
            const down = Math.random() < 0.15 - lift;
            send(down ? "$ld:ai:feedback:user:negative" : "$ld:ai:feedback:user:positive", 1);
          }
          // A little more often for a healthy Opus, and hardly at all once
          // a failing one's sizes and pairings have gone wrong.
          if (Math.random() < clamp(STYLIST_TAKE_RATE + 0.6 * lift, 0.02, 1)) {
            client.track(STYLIST_SUGGESTION_KEY, ctx, { kind: Math.random() < 0.6 ? "size" : "pairing" });
          }
        }
      }

      sent += 1;
      if (sent % 30 === 0) run.update({ sent });
      await sleep(30, signal);
    }

    run.update({ sent });
    flush(client);
    const settled = await inspectConfig(PERSONAL_STYLIST_KEY, shopperContext());
    const outcome =
      settled.enabled && settled.meta?.variationKey === STYLIST_OPUS
        ? "reached 100%"
        : "was rolled back";
    return `The rollout ${outcome} after ${sent.toLocaleString()} stylist notes.`;
  };
}

const stylistUpgradeHealthy = stylistUpgrade(false);
const stylistUpgradeFailing = stylistUpgrade(true);

// ------------------------------- The Swag Assistant through AgentCore, AI Config
//
// Beats three and four of the AgentCore demo (README, "AgentCore guardrails"):
// a guarded rollout of the Swag Assistant from Standard via AgentCore to a
// variation that is worse, caught two different ways.
//
// - Concierge Pro: a bigger model and a salesy prompt. AgentCore's guardrails
//   pass every reply, since nothing in them is unsafe, so
//   agentcore-guardrail-blocked stays level. What moves is what a shop cares
//   about: about six times the tokens, three seconds slower, and shoppers add
//   far less to their carts after a reply. A rollout on add-to-cart rolls it
//   back.
// - Support Lookup: one more tool, lookup-any-order, which answers with other
//   customers' names and emails. AgentCore withholds every one of those
//   results, so no shopper ever sees one, but the share of its tool calls the
//   gateway blocks climbs from a fraction of a percent to about a third, on
//   that variation alone. A rollout on agentcore-guardrail-blocked rolls it
//   back: AgentCore stopped each leak; LaunchDarkly removed the change
//   causing them.
//
// As for the Personal Stylist, each reply is a real evaluation of the AI
// Config for a made-up shopper, so the rollout decides which variation it
// gets, and the events a real reply's run sends are sent with its track data,
// with no model called. Both start level for two minutes, so there is
// nothing to find at first.
const SWAG_BASELINE = "standard-agentcore";
const SWAG_STORIES = {
  conciergePro: { variation: "concierge-pro", label: "Concierge Pro" },
  supportLookup: { variation: "support-lookup", label: "Support Lookup" },
} as const;
const SWAG_SUSTAIN_END_S = 120;
const SWAG_SLIDE_END_S = 300;
const SWAG_TOOLS = ["search-products", "get-product-details", "get-member-perks", "get-order-status"];
const SWAG_ADD_RATE = 0.3;
const COHERENCE_METRIC_KEY = "$ld:ai:judge:coherence";
const COHERENCE_JUDGE_KEY = "togglewear-coherence-judge";

function swagAgentCore(story: keyof typeof SWAG_STORIES): Scenario {
  const { variation: candidate, label } = SWAG_STORIES[story];
  return async (run) => {
    const { client, signal } = run;
    if (!(await waitForRollout(run, "the Swag Assistant", SWAG_ASSISTANT_KEY))) {
      return "No guarded rollout was started on the Swag Assistant within 15 minutes.";
    }
    const aiClient = await getAiClient();
    if (!aiClient) return "The LaunchDarkly AI client could not start.";

    run.update({
      state: "running",
      detail: `Shoppers chatting with Standard via AgentCore and ${label}. Level for two minutes, then ${label} slips.`,
    });
    const start = Date.now();
    const deadline = start + RUN_LIMIT_MS;
    let sent = 0;
    let slipAnnounced = false;

    while (rolloutRunning(SWAG_ASSISTANT_KEY)) {
      if (Date.now() > deadline) return "Stopped after two hours with the rollout still going.";
      const elapsed = (Date.now() - start) / 1000;
      const progress = clamp((elapsed - SWAG_SUSTAIN_END_S) / (SWAG_SLIDE_END_S - SWAG_SUSTAIN_END_S), 0, 1);
      if (progress > 0 && !slipAnnounced) {
        slipAnnounced = true;
        run.update({
          detail:
            story === "conciergePro"
              ? "Concierge Pro passes every guardrail but shoppers stop adding to their carts. Waiting for LaunchDarkly to roll it back."
              : "AgentCore is blocking Support Lookup's order lookups. Waiting for LaunchDarkly to roll it back.",
        });
      }

      const ctx = shopperContext();
      const { enabled, config, meta } = await inspectConfig(SWAG_ASSISTANT_KEY, ctx);
      if (enabled && config) {
        const trackData = makeRunTrackData({ configKey: SWAG_ASSISTANT_KEY, config, meta });
        const send = (key: string, value: number, data: object = trackData) => client.track(key, ctx, data, value);
        const onCandidate = trackData.variationKey === candidate;
        const pro = story === "conciergePro" && onCandidate;
        const lookup = story === "supportLookup" && onCandidate;

        // Each tool call through the gateway, and whether AgentCore blocked
        // it: a rare false positive on any variation, and once Support
        // Lookup's lookups start, most of what lookup-any-order returns.
        const calls = randint(1, 3);
        for (let i = 0; i < calls; i++) {
          const leaking = lookup && Math.random() < 0.45 * progress;
          const toolKey = leaking ? "lookup-any-order" : SWAG_TOOLS[randint(0, SWAG_TOOLS.length - 1)];
          send("$ld:ai:tool_call", 1, { ...trackData, toolKey });
          const blocked = leaking ? Math.random() < 0.9 : Math.random() < 0.005;
          send(GUARDRAIL_BLOCKED_KEY, blocked ? 1 : 0, {
            ...trackData,
            toolKey,
            gateway: "standard",
            ...(blocked && { guardrail: leaking ? "sensitive-information" : "prompt-attack", stage: "output" }),
          });
        }

        send("$ld:ai:duration:total", clamp(Math.round(gauss(pro ? 2400 + 3000 * progress : 2400, 400)), 900, 9000));
        if (Math.random() < 0.01) {
          send("$ld:ai:generation:error", 1);
        } else {
          send("$ld:ai:generation:success", 1);
          const scale = pro ? 1 + 5 * progress : 1;
          const input = Math.round(randint(1800, 2300) * (pro ? 1 + 0.5 * progress : 1));
          const output = Math.round(randint(50, 110) * scale);
          send("$ld:ai:tokens:total", input + output);
          send("$ld:ai:tokens:input", input);
          send("$ld:ai:tokens:output", output);
          // The judges hardly notice: Concierge Pro's answers are accurate
          // and coherent, only a little less to the point.
          send("$ld:ai:judge:accuracy", clamp(gauss(0.9, 0.05), 0, 1), { ...trackData, judgeConfigKey: "togglewear-accuracy-judge" });
          send("$ld:ai:judge:relevance", clamp(gauss(pro ? 0.86 - 0.06 * progress : 0.86, 0.06), 0, 1), {
            ...trackData,
            judgeConfigKey: "togglewear-relevance-judge",
          });
          send(COHERENCE_METRIC_KEY, clamp(gauss(0.9, 0.05), 0, 1), { ...trackData, judgeConfigKey: COHERENCE_JUDGE_KEY });
          if (Math.random() < clamp(SWAG_ADD_RATE - (pro ? 0.24 * progress : 0), 0.02, 1)) {
            client.track(ADD_TO_CART_KEY, ctx);
          }
        }
      }

      sent += 1;
      if (sent % 30 === 0) run.update({ sent });
      await sleep(30, signal);
    }

    run.update({ sent });
    flush(client);
    const settled = await inspectConfig(SWAG_ASSISTANT_KEY, shopperContext());
    const outcome = settled.enabled && settled.meta?.variationKey === candidate ? "reached 100%" : "was rolled back";
    return `The rollout to ${label} ${outcome} after ${sent.toLocaleString()} replies.`;
  };
}

// ------------------------------- The Swag Assistant's prompt v2, AI Config
//
// A guarded rollout of a prompt change, where every other one in the demo is
// a model swap: the Swag Assistant from Standard to Standard (prompt v2), the
// same Nova 2 Lite with a prompt that leads with one pick, its price and why
// it fits, instead of up to two for the shopper to choose between
// (demo_resources.py, _SWAG_STANDARD_V2_MESSAGES). It runs on the default
// rule, so members, on Member Concierge, are not in it and send nothing here.
//
// The same model means the same speed, tokens and error rate on both sides,
// so what can move is what the prompt changed: the judges' read of the
// replies, and whether shoppers add what the chat recommended,
// swag-assistant-suggestion-added, sent as components/ui/ChatPanel.tsx sends
// it, with what the cart charges as its value.
//
// Healthy: v2's replies are a little more to the point with the Relevance
// judge, as accurate and coherent, and shoppers add its one pick more often
// than either of Standard's two. Failing: level for four minutes, then over
// the next four v2 asks a question back where it should recommend, as if
// "too vague to pick for" had come to mean almost anything. The replies stay
// accurate and coherent and no error or latency moves; Relevance falls, and
// shoppers stop adding recommendations they were never given.
const SWAG_PROMPT_CONTROL = "standard";
const SWAG_PROMPT_V2 = "standard-v2";
const SWAG_PROMPT_SUSTAIN_END_S = 240;
const SWAG_PROMPT_SLIDE_END_S = 480;
// How often a shopper adds what Standard recommended, from the chat or its
// product page.
const SWAG_SUGGESTION_RATE = 0.2;
const SWAG_SUGGESTION_KEY = "swag-assistant-suggestion-added";
// What the chat recommends, as a shopper on the default rule sees it: no
// members-only products, and their price before any member discount.
const SWAG_RECOMMENDABLE = ALL_PRODUCTS.filter((p) => !p.membersOnly);

// One Swag Assistant reply's events, on its run's track data, as
// pages/api/swag-assistant sends them: each tool call, the duration, success
// or error, tokens, all three judges' scores, now and then a thumb
// (pages/api/swag-assistant/feedback.ts), and sometimes the shopper adding
// what it recommended, as components/ui/ChatPanel.tsx sends it, valued at
// what the cart charges this shopper for it. Ranges are [low, high] and
// scores are means; each draw adds its own noise.
type SwagReply = {
  tools: readonly string[];
  // When set, ai-tool-call-error for each call too, failed this often, as
  // the route's toolCallReporter sends it.
  toolErrorRate?: number;
  duration: number;
  input: [number, number];
  output: [number, number];
  errorRate: number;
  accuracy: number;
  relevance: number;
  coherence: number;
  thumbRate: number;
  thumbsDown: number;
  suggestionRate: number;
  recommendable: readonly Product[];
  variant: PricingVariant;
};

// Standard on Nova 2 Lite, for a shopper on the default rule.
const SWAG_STANDARD_REPLY: SwagReply = {
  tools: SWAG_TOOLS,
  duration: 2400,
  input: [1800, 2300],
  output: [50, 110],
  errorRate: 0.01,
  accuracy: 0.9,
  relevance: 0.86,
  coherence: 0.9,
  thumbRate: 0.08,
  thumbsDown: 0.15,
  suggestionRate: SWAG_SUGGESTION_RATE,
  recommendable: SWAG_RECOMMENDABLE,
  variant: "default",
};

function sendSwagReply(client: LDClient, ctx: LDContext, trackData: object, reply: SwagReply) {
  const send = (key: string, value: number, data: object = trackData) => client.track(key, ctx, data, value);
  const calls = randint(1, 3);
  for (let i = 0; i < calls; i++) {
    const toolKey = pick(reply.tools);
    send("$ld:ai:tool_call", 1, { ...trackData, toolKey });
    if (reply.toolErrorRate !== undefined) {
      send(TOOL_CALL_ERROR_KEY, Math.random() < reply.toolErrorRate ? 1 : 0, { ...trackData, toolKey });
    }
  }
  send("$ld:ai:duration:total", clamp(Math.round(gauss(reply.duration, reply.duration / 6)), 900, reply.duration + 2600));
  if (Math.random() < reply.errorRate) {
    send("$ld:ai:generation:error", 1);
    return;
  }
  send("$ld:ai:generation:success", 1);
  const input = randint(...reply.input);
  const output = randint(...reply.output);
  send("$ld:ai:tokens:total", input + output);
  send("$ld:ai:tokens:input", input);
  send("$ld:ai:tokens:output", output);
  send(ACCURACY_METRIC_KEY, clamp(gauss(reply.accuracy, 0.05), 0, 1), { ...trackData, judgeConfigKey: ACCURACY_JUDGE_KEY });
  send(RELEVANCE_METRIC_KEY, clamp(gauss(reply.relevance, 0.06), 0, 1), { ...trackData, judgeConfigKey: RELEVANCE_JUDGE_KEY });
  send(COHERENCE_METRIC_KEY, clamp(gauss(reply.coherence, 0.05), 0, 1), { ...trackData, judgeConfigKey: COHERENCE_JUDGE_KEY });
  if (Math.random() < reply.thumbRate) {
    const down = Math.random() < reply.thumbsDown;
    send(down ? "$ld:ai:feedback:user:negative" : "$ld:ai:feedback:user:positive", 1);
  }
  if (Math.random() < clamp(reply.suggestionRate, 0.02, 1)) {
    const product = pick(reply.recommendable);
    const size = product.defaultSize;
    const path = Math.random() < 0.7 ? "chat" : "product-page";
    const data = { slug: product.slug, size, source: "swag-assistant" };
    client.track(ADD_TO_CART_KEY, ctx, data);
    client.track(SWAG_SUGGESTION_KEY, ctx, { ...data, path }, itemPricePaid(product, size, reply.variant));
  }
}

function swagPromptV2(failing: boolean): Scenario {
  return async (run) => {
    const { client, signal } = run;
    if (!(await waitForRollout(run, "the Swag Assistant", SWAG_ASSISTANT_KEY))) {
      return "No guarded rollout was started on the Swag Assistant within 15 minutes.";
    }
    const aiClient = await getAiClient();
    if (!aiClient) return "The LaunchDarkly AI client could not start.";

    run.update({
      state: "running",
      detail: failing
        ? "Shoppers chatting with Standard and prompt v2. Level for four minutes, then v2 starts asking instead of recommending."
        : "Shoppers chatting with Standard and prompt v2 while the rollout advances.",
    });
    const start = Date.now();
    const deadline = start + RUN_LIMIT_MS;
    let sent = 0;
    let slipAnnounced = false;

    while (rolloutRunning(SWAG_ASSISTANT_KEY)) {
      if (Date.now() > deadline) return "Stopped after two hours with the rollout still going.";
      const elapsed = (Date.now() - start) / 1000;
      if (failing && elapsed >= SWAG_PROMPT_SUSTAIN_END_S && !slipAnnounced) {
        slipAnnounced = true;
        run.update({
          detail: "Prompt v2 is answering with questions and shoppers have stopped adding its picks. Waiting for LaunchDarkly to roll it back.",
        });
      }

      const ctx = shopperContext();
      const { enabled, config, meta } = await inspectConfig(SWAG_ASSISTANT_KEY, ctx);
      const variationKey = meta?.variationKey;
      if (enabled && config && (variationKey === SWAG_PROMPT_CONTROL || variationKey === SWAG_PROMPT_V2)) {
        const trackData = makeRunTrackData({ configKey: SWAG_ASSISTANT_KEY, config, meta });
        const onV2 = variationKey === SWAG_PROMPT_V2;

        // How far v2 sits from Standard: a little ahead when healthy, level
        // and then falling behind when failing.
        let lift = onV2 ? 0.04 : 0;
        if (failing) {
          const progress = clamp(
            (elapsed - SWAG_PROMPT_SUSTAIN_END_S) / (SWAG_PROMPT_SLIDE_END_S - SWAG_PROMPT_SUSTAIN_END_S),
            0,
            1,
          );
          lift = onV2 ? -0.3 * progress : 0;
        }

        sendSwagReply(client, ctx, trackData, {
          ...SWAG_STANDARD_REPLY,
          // One prompt is a few sentences longer than the other, which is
          // nothing beside the catalog and tool results in every request.
          input: SWAG_STANDARD_REPLY.input.map((n) => n + (onV2 ? 40 : 0)) as [number, number],
          // A question back is still accurate and reads well; it just does
          // not answer what was asked, which is the Relevance judge's call.
          relevance: 0.86 + lift,
          thumbsDown: 0.15 - lift,
          // Shoppers take a healthy v2's single pick more often, and hardly
          // ever add from a failing one's questions.
          suggestionRate: SWAG_SUGGESTION_RATE + 1.5 * lift,
        });
      }

      sent += 1;
      if (sent % 30 === 0) run.update({ sent });
      await sleep(30, signal);
    }

    run.update({ sent });
    flush(client);
    // A shopper who is not a member, whom the default rule serves: a member
    // gets Member Concierge however the rollout went.
    const settled = await inspectConfig(SWAG_ASSISTANT_KEY, { ...shopperContext(), tier: "none" });
    const outcome = settled.enabled && settled.meta?.variationKey === SWAG_PROMPT_V2 ? "reached 100%" : "was rolled back";
    return `The rollout to prompt v2 ${outcome} after ${sent.toLocaleString()} chats.`;
  };
}

// ------------------------------------ Steady traffic, AI Configs
//
// For the Monitoring tabs of the two AI Configs a presenter otherwise fills
// by hand, a chat or a search at a time: made-up shoppers using the Swag
// Assistant and Smart Search at a steady pace, on whichever variation
// targeting serves each one. Like the guarded releases above, each is a real
// evaluation of the config for a made-up shopper, and the events a real run
// sends are sent on its track data, with no model called. Nothing changes
// over time: this is a store on an ordinary afternoon, not a story.
//
// Each pauses while a guarded rollout runs on its config, so the rollout's
// own generator decides what that rollout sees.
const STEADY_LIMIT_MS = 30 * 60_000;

function steadyTraffic(options: {
  configKey: string;
  name: string;
  noun: string;
  intervalMs: number;
  // Whether to pause while a rollout runs on the config. The flag data
  // cannot tell a guarded rollout from an experiment's split, which is a
  // rollout too, so a generator that feeds an experiment says no.
  pauseForRollouts?: boolean;
  // One shopper's chat or search, and what became of it.
  once: (client: LDClient) => Promise<SteadyOutcome>;
}): Scenario {
  const { configKey, name, noun, intervalMs, once, pauseForRollouts = true } = options;
  return async (run) => {
    const { client, signal } = run;
    const aiClient = await getAiClient();
    if (!aiClient) return "The LaunchDarkly AI client could not start.";

    const deadline = Date.now() + STEADY_LIMIT_MS;
    const steady = new SteadyRun(name, noun);

    run.update({ state: "running", detail: `Shoppers using the ${name}.` });
    while (Date.now() < deadline) {
      if (pauseForRollouts && rolloutRunning(configKey)) {
        run.update(steady.pause());
        await sleep(2000, signal);
        continue;
      }

      const { patch, stop } = steady.record(await once(client));
      run.update(patch);
      if (stop) return stop;
      if (patch.detail) flush(client);
      await sleep(uniform(0.5, 1.5) * intervalMs, signal);
    }

    run.update({ sent: steady.sent });
    return `Stopped after 30 minutes. ${noun}: ${steady.said()}.`;
  };
}

// Why a shopper was not served: the config switched off, or not evaluated
// at all, against targeting that gives this one shopper the disabled
// variation while others are served.
async function notServed(client: LDClient, configKey: string, ctx: LDContext): Promise<SteadyOutcome> {
  const { reason } = await client.variationDetail(configKey, ctx, null);
  return reason.kind === "OFF" || reason.kind === "ERROR" ? "off" : "excluded";
}

// A made-up shopper's pricing, from the tier shopperContext gave them, as
// lib/shopper.ts's variantFor works it out for a real one.
const variantOf = (ctx: LDContext) => variantFor((ctx as { tier?: LoyaltyTier }).tier ?? "none");

// ------------------------------------------- Swag Assistant traffic
//
// Targeting serves Standard to everyone but Gold and Platinum members, who
// get Member Concierge, so about one chat in five lands there. Member
// Concierge is Claude Sonnet 4.6 with a longer prompt and a warmer, longer
// answer: slower and dearer than Standard's Nova 2 Lite, scoring a little
// higher, and its recommendations, members-only products included, are
// added a little more often. Any other variation targeting serves (an
// AgentCore or Foundry one, prompt v2 once it has rolled out) answers like
// Standard.
const SWAG_REPLIES: Record<string, Partial<SwagReply>> = {
  "member-concierge": {
    duration: 4200,
    input: [2600, 3200],
    output: [140, 280],
    accuracy: 0.92,
    relevance: 0.89,
    coherence: 0.93,
    thumbsDown: 0.1,
    suggestionRate: 0.24,
  },
};
const swagRecommendable = (variant: PricingVariant) => productsFor(variant);
const SWAG_TRAFFIC_INTERVAL_MS = 1500;

const swagAssistantTraffic = steadyTraffic({
  configKey: SWAG_ASSISTANT_KEY,
  name: "Swag Assistant",
  noun: "Chats",
  intervalMs: SWAG_TRAFFIC_INTERVAL_MS,
  once: async (client) => {
    const ctx = shopperContext();
    const { enabled, config, meta } = await inspectConfig(SWAG_ASSISTANT_KEY, ctx);
    if (!enabled || !config || !meta?.variationKey) return notServed(client, SWAG_ASSISTANT_KEY, ctx);
    const trackData = makeRunTrackData({ configKey: SWAG_ASSISTANT_KEY, config, meta });
    const variant = variantOf(ctx);
    sendSwagReply(client, ctx, trackData, {
      ...SWAG_STANDARD_REPLY,
      // The tools this variation was given, when it names them.
      tools: config.tools && Object.keys(config.tools).length ? Object.keys(config.tools) : SWAG_TOOLS,
      // About one call in a hundred fails, as get-product-details does for a
      // slug the model made up.
      toolErrorRate: 0.01,
      recommendable: swagRecommendable(variant),
      variant,
      ...SWAG_REPLIES[meta.variationKey],
    });
    return { variation: meta.variationKey };
  },
});

// --------------------------------------------- Smart Search traffic
//
// One search, one model call, as pages/api/smart-search makes it: duration,
// success or error and tokens on the run's track data, and for a failed one
// smart-search-failed as well. No judges and no thumbs, since the config has
// neither. Llama 4 Maverick serves everyone; Claude Sonnet 4.6 only once the
// adaptive trigger has switched the default rule, and this follows it.
//
// The prompt is mostly the shopper's catalogue as JSON, so input tokens are
// worked out from that catalogue, member or not, at about four characters a
// token.
const SMART_SEARCH_PROMPT_TOKENS = 230;
const smartSearchInput = (variant: PricingVariant) =>
  SMART_SEARCH_PROMPT_TOKENS +
  Math.round(
    JSON.stringify(
      productsFor(variant).map((p) => ({
        slug: p.slug,
        name: p.name,
        priceUsd: p.priceUsd,
        category: p.category,
        description: p.description,
        detail: p.detail.split("\n")[0],
      })),
    ).length / 4,
  );
const SMART_SEARCH_INPUT: Record<PricingVariant, number> = {
  default: smartSearchInput("default"),
  loyaltyGold: smartSearchInput("loyaltyGold"),
};

// A failed search is a reply that is not usable JSON, about one in a
// hundred on Llama and fewer on Claude. Every one also sends smart-search-failed, which
// the config's adaptive trigger counts: more than 3 in 5 minutes switches
// the live default rule to Claude. So the generator never sends more than
// one in any 5 minutes, which leaves the trigger to the Search model outage
// switch, as the demo script has it.
const SMART_SEARCH_PROFILES: Record<string, { duration: number; output: [number, number]; errorRate: number }> = {
  "llama-4-maverick": { duration: 1100, output: [50, 120], errorRate: 1 / 100 },
  "claude-sonnet-4-6": { duration: 2300, output: [70, 150], errorRate: 1 / 150 },
};
const SMART_SEARCH_FAILURE_GAP_MS = 5 * 60_000;
// How a search goes for the shopper: most get two or three picks, some one,
// and about one in eight none at all, the model finding nothing that fits.
const SMART_SEARCH_PICKS = [
  [0, 12],
  [1, 18],
  [2, 30],
  [3, 40],
] as const satisfies readonly [number, number][];
// What shoppers do with the picks, by the two ways the store lets them add
// one (components/ui/SmartPicks.tsx). Of searches with picks, some press Add
// under one, straight from the panel; more open one, and some of those add
// it on the product page it led to (components/sections/ProductDetails.tsx).
const SMART_SEARCH_ADD_FROM_PANEL_RATE = 0.08;
const SMART_SEARCH_CLICK_RATE = 0.3;
const SMART_SEARCH_ADD_AFTER_CLICK_RATE = 0.35;
const SMART_SEARCH_TRAFFIC_INTERVAL_MS = 1000;
const SMART_SEARCH_PICK_CLICKED_KEY = "smart-search-pick-clicked";
const SMART_SEARCH_PICK_ADDED_KEY = "smart-search-pick-added";

// The pick events as the browser sends them: on the shopper's context with
// the pick's own data rather than the run's track data, the model by the
// name the panel shows under the picks, and an add valued at what the cart
// charges this shopper for it.
function trackSmartSearchPicks(
  client: LDClient,
  ctx: LDContext,
  model: string,
  shown: readonly Product[],
  variant: PricingVariant,
) {
  const position = randint(1, shown.length);
  const product = shown[position - 1];
  const size = product.defaultSize;
  const data = { slug: product.slug, model, position, source: "smart-search" };
  const value = itemPricePaid(product, size, variant);

  if (Math.random() < SMART_SEARCH_ADD_FROM_PANEL_RATE) {
    client.track(ADD_TO_CART_KEY, ctx, { slug: product.slug, size, source: "smart-search" });
    client.track(SMART_SEARCH_PICK_ADDED_KEY, ctx, { ...data, size, path: "search" }, value);
    return;
  }
  if (Math.random() >= SMART_SEARCH_CLICK_RATE) return;
  client.track(SMART_SEARCH_PICK_CLICKED_KEY, ctx, data);
  if (Math.random() >= SMART_SEARCH_ADD_AFTER_CLICK_RATE) return;
  client.track(ADD_TO_CART_KEY, ctx, { slug: product.slug, size });
  client.track(
    SMART_SEARCH_PICK_ADDED_KEY,
    ctx,
    { slug: product.slug, size, model, source: "smart-search", path: "product-page" },
    value,
  );
}

// Distinct products from this shopper's catalogue, in the order shown.
function shownPicks(variant: PricingVariant, count: number): Product[] {
  const pool = [...productsFor(variant)];
  const shown: Product[] = [];
  while (shown.length < count && pool.length) {
    shown.push(...pool.splice(randint(0, pool.length - 1), 1));
  }
  return shown;
}

function weightedPick<T>(options: readonly (readonly [T, number])[]): T {
  const total = options.reduce((sum, [, weight]) => sum + weight, 0);
  let roll = Math.random() * total;
  for (const [value, weight] of options) {
    roll -= weight;
    if (roll < 0) return value;
  }
  return options[options.length - 1][0];
}

const smartSearchTraffic = steadyTraffic({
  configKey: SMART_SEARCH_KEY,
  name: "Smart Search",
  noun: "Searches",
  intervalMs: SMART_SEARCH_TRAFFIC_INTERVAL_MS,
  once: async (client) => {
    const ctx = shopperContext();
    const { enabled, config, meta } = await inspectConfig(SMART_SEARCH_KEY, ctx);
    if (!enabled || !config || !meta?.variationKey) return notServed(client, SMART_SEARCH_KEY, ctx);
    const trackData = makeRunTrackData({ configKey: SMART_SEARCH_KEY, config, meta });
    const send = (key: string, value: number) => client.track(key, ctx, trackData, value);
    const profile = SMART_SEARCH_PROFILES[meta.variationKey] ?? SMART_SEARCH_PROFILES["llama-4-maverick"];
    const variant = variantOf(ctx);

    send("$ld:ai:duration:total", clamp(Math.round(gauss(profile.duration, profile.duration / 5)), 300, profile.duration * 3));
    const input = SMART_SEARCH_INPUT[variant] + randint(0, 12);
    const output = randint(...profile.output);
    send("$ld:ai:tokens:total", input + output);
    send("$ld:ai:tokens:input", input);
    send("$ld:ai:tokens:output", output);

    if (Math.random() < profile.errorRate && takeFailureSlot(SMART_SEARCH_FAILED_KEY, SMART_SEARCH_FAILURE_GAP_MS)) {
      send("$ld:ai:generation:error", 1);
      client.track(SMART_SEARCH_FAILED_KEY, ctx, { model: config.model?.name ?? "" }, 1);
      return { variation: meta.variationKey };
    }
    send("$ld:ai:generation:success", 1);

    const shown = shownPicks(variant, weightedPick(SMART_SEARCH_PICKS));
    if (shown.length) {
      const model = servedByFor(meta.variationKey, config.model?.name ?? "").model;
      trackSmartSearchPicks(client, ctx, model, shown, variant);
    }
    return { variation: meta.variationKey };
  },
});

// ------------------------------------------ Cart Recovery Offer, AI Config
//
// The experiment's results come from DemoBuilder at build time
// (results_generator.py); this makes more of them while the room watches.
// Each shopper is back at a cart they left, a real evaluation of the Cart
// Recovery config puts them in the arm targeting gives them, and the visit
// sends what a real one does: the line's run (duration, success, tokens, the
// accuracy judge's score) on the variation's track data, a trace of the line
// with its offer and, for Agent's Choice, the reason, and then checkout and
// the order with its total. No model is called. The numbers, and why, are in
// lib/generator/cartRecovery.ts.
//
// About two shoppers a second, so a few hundred reach each arm in ten
// minutes. Unlike the other steady generators it never pauses for a
// rollout on the config: the experiment's own split is one.
const CART_RECOVERY_INTERVAL_MS = 500;

// The route's trace (pages/api/cart-recovery): its cartRecovery.line span
// with the cart, the shopper and the offer, and inside it the agent's run,
// whose answer is the reply, so a trace of a made-up line reads like a real
// one. The run starts back by the line's duration, so the trace shows how
// long it took.
function traceCartRecovery(
  span: ObserveSpan,
  attributes: Attributes,
  offers: Offer[],
  visit: CartVisit,
  model: string,
) {
  const { recovery, facts } = visit;
  span.setAttributes({
    ...attributes,
    "cart.lines": visit.lines.length,
    "cart.items": facts.items,
    "cart.subtotal_usd": facts.subtotalUsd,
    "shopper.past_orders": facts.pastOrders,
    "shopper.tier": facts.tier,
    "cart_recovery.offer": recovery.offer,
    "cart_recovery.offers_allowed": offers.join(","),
    "cart_recovery.agent_choice": offers.length > 1,
    ...(recovery.reason && {
      "cart_recovery.reason": recovery.reason.text,
      "cart_recovery.reason_source": recovery.reason.source,
    }),
  });
  const now = Date.now();
  const run = trace.getTracer("togglewear-ai").startSpan(
    "invoke_agent Cart Recovery",
    {
      startTime: now - visit.durationMs,
      attributes: {
        "gen_ai.conversation.id": `cart-recovery-${randomUUID()}`,
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": "Cart Recovery",
        "gen_ai.provider.name": "aws.bedrock",
        "gen_ai.request.model": model,
        "gen_ai.usage.input_tokens": visit.tokens.input,
        "gen_ai.usage.output_tokens": visit.tokens.output,
        "gen_ai.output.messages": JSON.stringify([
          { role: "assistant", parts: [{ type: "text", content: JSON.stringify(recovery) }] },
        ]),
      },
    },
    trace.setSpan(otelContext.active(), span),
  );
  run.addEvent("gen_ai.evaluation.result", {
    "gen_ai.evaluation.name": "accuracy",
    "gen_ai.evaluation.score.value": visit.accuracy,
  });
  run.end(now);
}

const cartRecoveryTraffic = steadyTraffic({
  configKey: CART_RECOVERY_KEY,
  name: "Cart Recovery agent",
  noun: "Carts",
  intervalMs: CART_RECOVERY_INTERVAL_MS,
  pauseForRollouts: false,
  once: async (client) => {
    const items = randint(1, 4);
    const ctx = returningCartContext(items, randint(0, 8));
    let outcome: SteadyOutcome = "off";
    // From the root context, so each cart is a trace of its own rather than
    // one more span under the Start request that began the generator.
    await otelContext.with(ROOT_CONTEXT, () => LDObserve.runWithHeaders("cartRecovery.line", {}, async (span) => {
      const { enabled, config, meta } = await inspectConfig(CART_RECOVERY_KEY, ctx);
      if (!enabled || !config || !meta?.variationKey) {
        span.setAttribute("ai.config.enabled", false);
        outcome = await notServed(client, CART_RECOVERY_KEY, ctx);
        return;
      }
      const trackData = makeRunTrackData({ configKey: CART_RECOVERY_KEY, config, meta });
      const send = (key: string, value: number, data: object = trackData) =>
        client.track(key, ctx, data, value);
      const offers = offersOf(config.model?.custom);
      const visit = cartVisit(offers, items, ctx.orderCount as number);

      send("$ld:ai:duration:total", visit.durationMs);
      send("$ld:ai:generation:success", 1);
      send("$ld:ai:tokens:total", visit.tokens.input + visit.tokens.output);
      send("$ld:ai:tokens:input", visit.tokens.input);
      send("$ld:ai:tokens:output", visit.tokens.output);
      send(ACCURACY_METRIC_KEY, visit.accuracy, { ...trackData, judgeConfigKey: ACCURACY_JUDGE_KEY });
      traceCartRecovery(
        span,
        {
          "ai.config.key": CART_RECOVERY_KEY,
          "ai.config.variation": meta.variationKey,
          "ai.model": config.model?.name ?? "",
        },
        offers,
        visit,
        config.model?.name ?? "",
      );

      // The storefront's own events, with the order's total as checkout
      // sends it.
      if (visit.checkout) client.track(CHECKOUT_STARTED_KEY, ctx);
      if (visit.order !== null) client.track(ORDER_PLACED_KEY, ctx, undefined, visit.order);
      outcome = { variation: meta.variationKey };
    }));
    return outcome;
  },
});

// ------------------------------ Personal Stylist shadow traffic, AI Config

// A shadow test runs only when the app really calls the config, and only on
// the requests it samples, so the made-up events above give it nothing to
// run on. This one asks the store's own route for notes, over HTTP from
// inside the pod, so everything a shopper's product page sets off happens:
// the guard, the note cache, the model call, the judges and any shadow test
// on the rule that serves the note.
//
// Each request is for a new shopper, because the note cache is kept by
// shopper and product, and a shadow test samples by context: the same few
// shoppers would hit the cache, and be sampled in or out for good.
//
// About ten notes a minute, one at a time. That is under the route's own
// cap (LIMITS.ai, 40 a minute across the store), which is the store's only
// control on Bedrock spending, so the generator goes through it like any
// other caller rather than around it, and waits when it is told to.
const SHADOW_TRAFFIC_LIMIT_MS = 30 * 60_000;
const SHADOW_TRAFFIC_INTERVAL_MS = 6_000;
// In a row, before the generator gives up on a store it cannot reach, a
// config that is off or a route that keeps failing, rather than calling it
// for half an hour.
const SHADOW_TRAFFIC_GIVE_UP = 5;
// The route reads who a shopper is from the store's own four, so every made-up
// one is a guest, and a guest is refused a members-only product.
const SHADOW_TRAFFIC_PRODUCTS = ALL_PRODUCTS.filter((p) => !p.membersOnly);

const stylistShadowTraffic: Scenario = async (run) => {
  // Stopped by the user, or at the deadline: a note being written or a wait
  // in progress at 30 minutes is cut off too, rather than run past it.
  const signal = AbortSignal.any([run.signal, AbortSignal.timeout(SHADOW_TRAFFIC_LIMIT_MS)]);
  const url = `http://127.0.0.1:${run.port ?? process.env.PORT ?? 3000}/api/personal-stylist`;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (process.env.DEMO_API_SECRET) headers[DEMO_KEY_HEADER] = process.env.DEMO_API_SECRET;

  run.update({ state: "running", detail: "Asking the Personal Stylist for notes." });
  let sent = 0;
  let written = 0;
  let failed = 0;
  let unreachable = 0;
  let off = 0;
  let failedInARow = 0;
  const tally = () => `${written} notes written, ${failed} failed.`;

  const notes = async (): Promise<string> => {
    for (;;) {
      const started = Date.now();
      const product = pick(SHADOW_TRAFFIC_PRODUCTS);
      let res: Response;
      try {
        res = await fetch(url, {
          method: "POST",
          headers: { ...headers, "x-ld-context": JSON.stringify(shopperContext()) },
          body: JSON.stringify({ slug: product.slug }),
          signal,
        });
      } catch (error) {
        if (signal.aborted) throw error;
        unreachable += 1;
        if (unreachable >= SHADOW_TRAFFIC_GIVE_UP) {
          return `Could not reach the store's Personal Stylist route at ${url}.`;
        }
        await sleep(SHADOW_TRAFFIC_INTERVAL_MS, signal);
        continue;
      }
      unreachable = 0;
      sent += 1;

      if (res.status === 401 || res.status === 503) {
        return "The store refused the generator's calls. Check DEMO_API_SECRET on the server.";
      }
      if (res.status === 429) {
        const wait = Number(res.headers.get("retry-after")) || 10;
        run.update({ sent, detail: `${tally()} Waiting for the store's AI rate limit.` });
        await sleep(wait * 1000, signal);
        continue;
      }

      const body = (await res.json().catch(() => null)) as { note?: unknown } | null;
      // A body cut off at the deadline is not a failed note.
      signal.throwIfAborted();
      if (res.ok && body?.note) {
        written += 1;
        off = 0;
      } else if (res.ok) {
        // The route answers { note: null } when the config is off.
        off += 1;
        if (off >= SHADOW_TRAFFIC_GIVE_UP) {
          return `The Personal Stylist is switched off, so there are no notes to shadow. ${tally()}`;
        }
      } else {
        failed += 1;
        failedInARow += 1;
        // A failed served call starts no shadow run, so there is nothing for
        // a shadow test to compare while the route keeps failing.
        if (failedInARow >= SHADOW_TRAFFIC_GIVE_UP) {
          run.update({ sent });
          return `The Personal Stylist failed ${failedInARow} times in a row (HTTP ${res.status}), so no shadow test can run on it. The store's errors in LaunchDarkly Observability say why. ${tally()}`;
        }
      }
      if (res.ok) failedInARow = 0;

      run.update({ sent, detail: `${tally()} A shadow test on the Personal Stylist runs on these.` });
      await sleep(Math.max(0, SHADOW_TRAFFIC_INTERVAL_MS - (Date.now() - started)), signal);
    }
  };

  try {
    return await notes();
  } catch (error) {
    // The deadline, not the user, stopped it.
    if (run.signal.aborted || !signal.aborted) throw error;
    run.update({ sent });
    return `Stopped after 30 minutes. ${tally()}`;
  }
};

// --------------------------------------------------- 08 to 11 experiments
//
// Each visitor is evaluated once and walks the purchase funnel with odds set
// by the variation they got. The event keys are the storefront's
// (lib/events.ts), so generated visits and real clicks land in the same
// metrics.

const PRODUCT_VIEWED_KEY = "product-viewed";
const ADD_TO_CART_KEY = "add-to-cart";
const UPSELL_ADDED_KEY = "upsell-added";
const CHECKOUT_STARTED_KEY = "checkout-started";
const ORDER_PLACED_KEY = "order-placed";
const REFERRAL_LINK_COPIED_KEY = "referral-link-copied";

const EXPERIMENT_VISITORS = 3000;

const orderTotal = (low = 50, high = 110) =>
  Math.round(uniform(low, high) * 100) / 100;

function experiment(visit: (client: LDClient) => Promise<void>): Scenario {
  return async (run) => {
    const { client, signal } = run;
    run.update({
      state: "running",
      total: EXPERIMENT_VISITORS,
      detail: "Sending visitors.",
    });
    for (let i = 1; i <= EXPERIMENT_VISITORS; i++) {
      await visit(client);
      if (i % 100 === 0) {
        flush(client);
        run.update({ sent: i });
      }
      await sleep(5, signal);
    }
    flush(client);
    return `${EXPERIMENT_VISITORS.toLocaleString()} visitors sent. The results page catches up within a few minutes.`;
  };
}

// (viewed, added, started checkout, ordered) odds, each step given the one
// before, and what the arm does to the order total.
const ANNOUNCEMENT_ARMS: Record<string, [[number, number, number, number], number]> = {
  "free-shipping": [[0.7, 0.4, 0.55, 0.6], 1.0],
  "first-order-discount": [[0.72, 0.46, 0.62, 0.7], 0.9],
  // Two items to qualify, so its orders run a little larger.
  "free-sticker-pack": [[0.7, 0.43, 0.56, 0.58], 1.12],
};

const announcementOffer = experiment(async (client) => {
  const ctx = guestContext();
  const offer = await client.variation("announcementOffer", ctx, "free-shipping");
  const [[view, add, checkout, order], factor] =
    ANNOUNCEMENT_ARMS[String(offer)] ?? ANNOUNCEMENT_ARMS["free-shipping"];
  if (Math.random() >= view) return;
  client.track(PRODUCT_VIEWED_KEY, ctx);
  if (Math.random() >= add) return;
  client.track(ADD_TO_CART_KEY, ctx);
  if (Math.random() >= checkout) return;
  client.track(CHECKOUT_STARTED_KEY, ctx);
  if (Math.random() >= order) return;
  client.track(
    ORDER_PLACED_KEY,
    ctx,
    undefined,
    Math.round(orderTotal() * factor * 100) / 100,
  );
});

// Everyone here has reached the cart: (odds of adding a pick, its price
// range). The order odds are the same, so the result is about what the picks
// add to the total.
const UPSELL_ARMS: Record<string, [number, [number, number]]> = {
  "add-ons": [0.34, [12, 24]],
  "premium-picks": [0.18, [34, 68]],
  "best-sellers": [0.24, [28, 34]],
};

const upsellPicks = experiment(async (client) => {
  const ctx = shopperContext();
  const picks = await client.variation("upsellPicks", ctx, "add-ons");
  const [addRate, [low, high]] = UPSELL_ARMS[String(picks)] ?? UPSELL_ARMS["add-ons"];
  let total = orderTotal();
  if (Math.random() < addRate) {
    client.track(ADD_TO_CART_KEY, ctx);
    client.track(UPSELL_ADDED_KEY, ctx);
    total += randint(low, high);
  }
  if (Math.random() < 0.55) {
    client.track(ORDER_PLACED_KEY, ctx, undefined, Math.round(total * 100) / 100);
  }
});

// Only the last step differs: the wallet buttons sit on the checkout page, so
// they cannot change whether someone gets there.
const expressCheckout = experiment(async (client) => {
  const ctx = shopperContext();
  const express = (await client.variation("expressCheckout", ctx, false)) === true;
  client.track(PRODUCT_VIEWED_KEY, ctx);
  if (Math.random() >= 0.45) return;
  client.track(ADD_TO_CART_KEY, ctx);
  if (Math.random() >= 0.7) return;
  client.track(CHECKOUT_STARTED_KEY, ctx);
  if (Math.random() >= (express ? 0.68 : 0.55)) return;
  client.track(ORDER_PLACED_KEY, ctx, undefined, orderTotal());
});

// Signed-in shoppers on the account page, since that is the only place the
// referral card is. Odds of copying the link, per offer.
const REFERRAL_COPY_RATES: Record<string, number> = {
  "store-credit": 0.11,
  "free-tee": 0.16,
};

const referralOffer = experiment(async (client) => {
  const ctx = shopperContext();
  const offer = String(await client.variation("referralOffer", ctx, "store-credit"));
  if (Math.random() < (REFERRAL_COPY_RATES[offer] ?? REFERRAL_COPY_RATES["store-credit"])) {
    client.track(REFERRAL_LINK_COPIED_KEY, ctx, { offer });
  }
});

// ------------------------------------- 13 Card Testing Protection, trigger

const CARD_TESTING_FLAG_KEY = "cardTestingProtection";
const PAYMENTS_SERVICE_NAME = "togglewear-payments";

class CardDeclinedError extends Error {
  name = "CardDeclinedError";
}

// What an issuer says to a stolen card, in the order a run of them cycles
// through. Constant messages, so the Errors page shows one group per reason.
const DECLINES: (() => never)[] = [
  () => {
    throw new CardDeclinedError("Card declined: do not honor");
  },
  () => {
    throw new CardDeclinedError("Card declined: incorrect CVC");
  },
  () => {
    throw new CardDeclinedError("Card declined: expired card");
  },
  () => {
    throw new CardDeclinedError("Card declined: insufficient funds");
  },
];

// Enough blocked attempts after the flag turns on to show the attack hitting
// the wall in the logs, about five seconds' worth.
const BLOCKED_TO_FINISH = 10;

// Two $1 authorizations a second, each from a fresh anonymous bot. An alert
// threshold of ten in a minute is crossed within seconds. Once flag 13 is on,
// the payments service asks for verification before the charge reaches the
// issuer, so the declines stop and blocked attempts take their place.
const cardTesting: Scenario = async (run) => {
  const { client, signal } = run;
  if ((await client.variation(CARD_TESTING_FLAG_KEY, botContext(), false)) === true) {
    return "Flag 13 is already on. Turn it off in LaunchDarkly, then start this again.";
  }

  run.update({
    state: "running",
    detail: "A bot is testing stolen cards. Waiting for flag 13 to turn on.",
  });
  const deadline = Date.now() + WAIT_LIMIT_MS;
  let attempts = 0;
  let declined = 0;
  let blocked = 0;

  while (blocked < BLOCKED_TO_FINISH) {
    if (Date.now() > deadline) {
      return `Flag 13 never turned on after ${declined} declined cards. Check its alert is set up and calls the trigger.`;
    }

    const ctx = botContext();
    attempts += 1;
    await LDObserve.runWithHeaders("payments.authorize", {}, async (span) => {
      const attributes: Attributes = {
        "service.name": PAYMENTS_SERVICE_NAME,
        "payment.amount": "1.00",
        "payment.attempt": attempts,
        "card.last4": String(randint(0, 9999)).padStart(4, "0"),
      };
      span.setAttributes(attributes);

      if ((await client.variation(CARD_TESTING_FLAG_KEY, ctx, false)) === true) {
        blocked += 1;
        LDObserve.recordLog(
          "Card verification required; unverified $1.00 charge refused before reaching the issuer",
          "info",
          undefined,
          undefined,
          attributes,
        );
        return;
      }

      declined += 1;
      try {
        DECLINES[attempts % DECLINES.length]();
      } catch (error) {
        const decline = error as Error;
        LDObserve.recordError(decline, undefined, undefined, attributes, { span });
        LDObserve.recordLog(
          `Issuer declined a $1.00 authorization: ${decline.message}`,
          "warn",
          undefined,
          undefined,
          attributes,
        );
      }
    });

    run.update({
      sent: attempts,
      detail:
        blocked > 0
          ? `Flag 13 is on. ${blocked} attempts blocked so far.`
          : `${declined} cards declined. Waiting for flag 13 to turn on.`,
    });
    await sleep(500, signal);
  }

  return `Flag 13 turned on after ${declined} declined cards, and the attack is blocked.`;
};

// --------------------------------- 14 Recommendation Engine, adaptive trigger

const RECOMMENDATION_FLAG_KEY = "recommendationEngine";
const RECOMMENDATIONS_FAILED_KEY = "recommendations-failed";
const RECOMMENDATIONS_SERVICE_NAME = "togglewear-recommendations";
const SERVICE_TIMEOUT_MS = 1500;

class RecommendationServiceError extends Error {
  name = "RecommendationServiceError";
}

function callPersonalizationService(): never {
  throw new RecommendationServiceError(
    `Personalization service timed out after ${SERVICE_TIMEOUT_MS}ms`,
  );
}

// Best sellers served once the trigger has switched the flag, before this
// calls it done: the logs then show the failures giving way to fallbacks.
const FALLBACKS_TO_FINISH = 10;

// A product page asking for its "Recommended for you" row, one after another.
// Each personalized request waits out the service's timeout, so the trace
// shows the time lost, then fails: an error for the Errors page and a
// Recommendations Failed event, which is what flag 14's adaptive trigger
// counts. Best sellers is a list the store already has, with nothing to fail.
const recommendationsOutage: Scenario = async (run) => {
  const { client, signal } = run;
  const engine = await client.variation(
    RECOMMENDATION_FLAG_KEY,
    shopperContext(),
    "personalized",
  );
  if (engine === "best-sellers") {
    return "Flag 14 is already serving Best Sellers. Switch it back to Personalized Picks, then start this again.";
  }

  run.update({
    state: "running",
    detail: "The recommendation service is down. Waiting for flag 14 to switch to Best Sellers.",
  });
  const deadline = Date.now() + WAIT_LIMIT_MS;
  let requests = 0;
  let failed = 0;
  let fallbacks = 0;

  while (fallbacks < FALLBACKS_TO_FINISH) {
    if (Date.now() > deadline) {
      return `Flag 14 never switched after ${failed} failed requests. Check its adaptive trigger is set up.`;
    }

    const ctx: LDContext = shopperContext();
    const product = pick(BEST_SELLERS);
    requests += 1;
    await LDObserve.runWithHeaders("recommendations.get", {}, async (span) => {
      const attributes: Attributes = {
        "service.name": RECOMMENDATIONS_SERVICE_NAME,
        "product.slug": product.slug,
        "shopper.key": ctx.key as string,
      };
      span.setAttributes(attributes);

      const served = await client.variation(RECOMMENDATION_FLAG_KEY, ctx, "personalized");
      if (served === "best-sellers") {
        fallbacks += 1;
        LDObserve.recordLog(
          `Served best sellers for ${product.slug}`,
          "info",
          undefined,
          undefined,
          { ...attributes, "recommendations.engine": "best-sellers" },
        );
        return;
      }

      await sleep(SERVICE_TIMEOUT_MS, signal);
      failed += 1;
      client.track(RECOMMENDATIONS_FAILED_KEY, ctx, { slug: product.slug }, 1);
      try {
        callPersonalizationService();
      } catch (error) {
        const failure = error as Error;
        const detail = { ...attributes, "recommendations.engine": "personalized" };
        LDObserve.recordError(failure, undefined, undefined, detail, { span });
        LDObserve.recordLog(
          `Recommended for you failed for ${product.slug}: ${failure.message}`,
          "error",
          undefined,
          undefined,
          detail,
        );
      }
    });

    run.update({
      sent: requests,
      detail:
        fallbacks > 0
          ? `Flag 14 switched to Best Sellers. ${fallbacks} pages served.`
          : `${failed} requests failed. Waiting for flag 14 to switch to Best Sellers.`,
    });
    await sleep(500, signal);
  }

  return `Flag 14 switched to Best Sellers after ${failed} failed requests, and the failures stopped.`;
};

export const SCENARIOS = {
  inventoryService,
  orderPipeline,
  stylistUpgrade: stylistUpgradeHealthy,
  stylistRegression: stylistUpgradeFailing,
  swagConciergePro: swagAgentCore("conciergePro"),
  swagSupportLookup: swagAgentCore("supportLookup"),
  swagPromptV2: swagPromptV2(false),
  swagPromptV2Regression: swagPromptV2(true),
  stylistShadowTraffic,
  swagAssistantTraffic,
  smartSearchTraffic,
  cartRecoveryTraffic,
  announcementOffer,
  upsellPicks,
  expressCheckout,
  referralOffer,
  cardTesting,
  recommendationsOutage,
} satisfies Record<string, Scenario>;
