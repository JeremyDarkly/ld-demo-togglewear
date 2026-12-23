import { randomUUID } from "crypto";
import type { NextApiRequest, NextApiResponse } from "next";
import { LDObserve } from "@launchdarkly/observability-node";
import { config as aiConfig, inspectConfig, parseTemplate } from "@launchdarkly/ai-node";
import { HumanMessage, SystemMessage, type AIMessage } from "@langchain/core/messages";
import { activityGroup } from "@/lib/activity";
import { UnusableAnswer, getAiClient, judge, storeHandlers } from "@/lib/aiServer";
import { langChainModel, usageOf } from "@/lib/langchainModel";
import { resolveLines, type CartLine } from "@/lib/cart";
import {
  CART_RECOVERY_KEY,
  OFFERS,
  OFFER_LINES,
  reasonFor,
  type CartRecoveryReply,
  type Offer,
  type Recovery,
  type RecoveryFacts,
} from "@/lib/cartRecovery";
import { guard, LIMITS } from "@/lib/apiGuard";
import { contextFromRequest } from "@/lib/ldServer";
import { COMEBACK_CODE, STICKERS_CODE, WELCOME_CODE } from "@/lib/products";
import { startAgentRun } from "@/lib/llmTrace";
import { TIER_LABELS, isGuest, shopperById } from "@/lib/shopper";

// The line in the announcement bar for a signed-in shopper who came back to
// a cart they left, written by the Cart Recovery agent.
//
// Flag 08 decides who has an abandoned cart; this decides what they are
// told. The agent writes one sentence about what is in their cart and, where
// its variation allows a choice, picks the offer to go with it. The four
// variations are the arms of an experiment on order revenue: a reminder
// alone, a free sticker pack, 10% off, and the agent's own pick of the three.
//
// Which offers a variation allows is its custom "offers" parameter, and the
// agent answers by filling in a schema whose offer can only be one of them,
// so an arm cannot drift into another arm's strategy. The offer's wording,
// with its code, is the store's (lib/cartRecovery.ts), so the agent cannot
// promise a discount the cart does not give.
//
// Where the variation leaves the offer to the agent (Agent's Choice), the
// schema also asks why it picked the one it did. The reason is checked
// against the figures in the input (reasonFor, lib/cartRecovery.ts), shown
// beside the bar, and set on the trace with the facts it rests on, so the
// arm reads as a decision rather than a coin toss. Only the line is judged.

// Long enough for one sentence about a cart. A longer answer is a model
// ignoring its instructions, and the bar falls back to its own line.
const MAX_MESSAGE_LENGTH = 100;

// The offer is the store's to word, so a line that makes one of its own —
// a gift, a saving, a price or a code — is a line the cart may not honour,
// and is refused like any other the instructions rule out. The codes are
// matched as written in capitals, so "welcome back" is still a fine line.
const OFFER_WORDS =
  /\b(free|gifts?|discounts?|coupons?|promos?|codes?|deals?|sale|savings?|save|percent)\b|[$%]/i;
const CODES = [STICKERS_CODE, COMEBACK_CODE, WELCOME_CODE];

function makesAnOffer(message: string) {
  return OFFER_WORDS.test(message) || CODES.some((code) => message.includes(code));
}

// A line is written once per shopper, cart and variation, then kept: every
// page draws its own bar, and moving between pages should neither cost a
// model call nor change what the bar says.
const MAX_LINES = 500;

const globalStore = globalThis as typeof globalThis & {
  cartRecoveryLines?: Map<string, Recovery>;
};
const kept = (globalStore.cartRecoveryLines ??= new Map());

function remember(key: string, line: Recovery) {
  kept.set(key, line);
  if (kept.size > MAX_LINES) {
    const oldest = kept.keys().next().value;
    if (oldest !== undefined) kept.delete(oldest);
  }
}

function isLines(value: unknown): value is CartLine[] {
  return (
    Array.isArray(value) &&
    value.length <= 50 &&
    value.every(
      (line) =>
        typeof line?.slug === "string" &&
        line.slug.length <= 100 &&
        typeof line?.size === "string" &&
        line.size.length <= 20 &&
        Number.isInteger(line?.quantity) &&
        line.quantity > 0,
    )
  );
}

function offersOf(custom: Record<string, unknown> | undefined): Offer[] {
  const offers = Array.isArray(custom?.offers) ? custom.offers : [];
  const known = offers.filter((o): o is Offer => OFFERS.includes(o as Offer));
  return known.length ? known : ["none"];
}

// The trace's record of an offer and, for Agent's Choice, why: on the
// request's span, cached or not, so a trace explains the bar it drew.
function offerAttributes(recovery: Recovery, offers: Offer[]) {
  return {
    "cart_recovery.offer": recovery.offer,
    "cart_recovery.offers_allowed": offers.join(","),
    "cart_recovery.agent_choice": offers.length > 1,
    ...(recovery.reason && {
      "cart_recovery.reason": recovery.reason.text,
      "cart_recovery.reason_source": recovery.reason.source,
    }),
  };
}

// Next refuses a bigger body with 413 before the handler runs.
export const config = { api: { bodyParser: { sizeLimit: "16kb" } } };

export default activityGroup("Cart Recovery", handler);

async function handler(
  req: NextApiRequest,
  res: NextApiResponse<CartRecoveryReply | { error: string }>,
) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    res.status(405).json({ error: "Method not allowed" });
    return;
  }
  if (!guard(req, res, "cart-recovery", LIMITS.ai)) return;

  const context = contextFromRequest(req.headers);
  const person = shopperById(typeof context.key === "string" ? context.key : "");
  const lines = isLines(req.body?.lines) ? resolveLines(req.body.lines) : [];
  // Guests are flag 08's own experiment and never get the reminder.
  if (isGuest(person) || lines.length === 0) {
    res.status(200).json({ recovery: null });
    return;
  }

  const aiClient = await getAiClient();
  if (!aiClient) {
    res.status(200).json({ recovery: null });
    return;
  }

  await LDObserve.runWithHeaders("cartRecovery.line", req.headers, async (span) => {
    const { secureSessionId, requestId } = LDObserve.parseHeaders(req.headers);
    // invoke() throws for a config that is off, so whether it is on, and
    // which variation and offers this shopper gets, is read first.
    const inspected = await inspectConfig(CART_RECOVERY_KEY, context);
    if (!inspected.enabled || !inspected.config) {
      span.setAttribute("ai.config.enabled", false);
      res.status(200).json({ recovery: null });
      return;
    }

    const variationKey = inspected.meta?.variationKey ?? "";
    const modelName = inspected.config.model.name;
    const offers = offersOf(inspected.config.model.custom);
    const choosing = offers.length > 1;
    const subtotal = lines.reduce((sum, l) => sum + l.product.priceUsd * l.quantity, 0);
    const facts: RecoveryFacts = {
      subtotalUsd: subtotal,
      items: lines.reduce((sum, l) => sum + l.quantity, 0),
      pastOrders: person.orderCount,
      tier: TIER_LABELS[person.tier],
    };
    const attributes = {
      "ai.config.key": CART_RECOVERY_KEY,
      "ai.config.variation": variationKey,
      "ai.model": modelName,
      "cart.lines": lines.length,
      "cart.items": facts.items,
      "cart.subtotal_usd": facts.subtotalUsd,
      "shopper.past_orders": facts.pastOrders,
      "shopper.tier": facts.tier,
    };
    span.setAttributes(attributes);

    const cartKey = lines.map((l) => `${l.slug}:${l.size}:${l.quantity}`).sort().join(",");
    const cacheKey = `${context.key}|${variationKey}|${cartKey}`;
    const known = kept.get(cacheKey);
    if (known) {
      span.setAttribute("ai.line.cached", true);
      span.setAttributes(offerAttributes(known, offers));
      res.status(200).json({ recovery: known });
      return;
    }

    const cart = lines.map((l) => ({
      product: l.product.name,
      size: l.size,
      quantity: l.quantity,
      priceUsd: l.product.priceUsd,
    }));
    const input = [
      `Shopper: ${person.name.split(" ")[0]}, loyalty tier ${facts.tier}, ` +
        `${facts.pastOrders} past orders`,
      `Cart subtotal: $${facts.subtotalUsd} USD`,
      `Cart, as JSON: ${JSON.stringify(cart)}`,
      `Offers you may attach: ${offers.join(", ")}`,
    ].join("\n");

    const schema = {
      type: "object",
      properties: {
        message: {
          type: "string",
          description: "One sentence for the bar, without any offer, code or price.",
        },
        offer: { type: "string", enum: offers },
        // Asked only of a variation that chooses. The other arms' offer is
        // fixed, and their schema is as it was.
        ...(choosing && {
          reason: {
            type: "string",
            description:
              "For the store, not the shopper: why this offer suits this cart and shopper, in " +
              "at most 60 characters, such as \"large cart, so the saving is worth having\". Cite " +
              "only the cart subtotal, item count, past orders or tier you were given.",
          },
        }),
      },
      required: choosing ? ["message", "offer", "reason"] : ["message", "offer"],
    };

    const agentRun = startAgentRun(
      span,
      `cart-recovery-${randomUUID()}`,
      "Cart Recovery",
      parseTemplate(inspected.config.instructions ?? "", { ldContext: context }),
      input,
    );

    // A line that breaks the rules above is thrown, so the SDK records it as
    // a generation error, as the legacy tracker's success: false was. It runs
    // only on the variation inspected above, whose offers the input, the
    // schema and the check list.
    let written: Recovery | undefined;
    const handler = storeHandlers(async (config, _input, _tools, vars = {}) => {
      const instructions = parseTemplate(config.instructions ?? "", vars);
      const llm = await langChainModel(config);
      let parsed: { message?: unknown; offer?: unknown; reason?: unknown } | undefined;
      const raw = await agentRun.modelCall(config.model.name, [input], async () => {
        const result = await llm
          .withStructuredOutput(schema, { name: "write_reminder", includeRaw: true })
          .invoke([new SystemMessage(instructions), new HumanMessage(input)]);
        parsed = result.parsed as typeof parsed;
        const response = result.raw as AIMessage;
        return {
          response,
          usage: usageOf(response),
          output: parsed ? JSON.stringify(parsed) : undefined,
        };
      });
      const message = typeof parsed?.message === "string" ? parsed.message.trim() : "";
      const offer = offers.find((o) => o === parsed?.offer);
      if (
        !offer ||
        message.length === 0 ||
        message.length > MAX_MESSAGE_LENGTH ||
        makesAnOffer(message)
      ) {
        throw new UnusableAnswer(
          `The cart recovery agent wrote no usable line: ${message.slice(0, 200)}`,
          message,
          usageOf(raw),
        );
      }
      // A missing or ungrounded reason doesn't cost the shopper their line:
      // the facts the agent chose from stand in for it.
      written = choosing
        ? { message, offer, reason: reasonFor(parsed?.reason, facts) }
        : { message, offer };
      return { output: JSON.stringify(written), usage: usageOf(raw) };
    }, inspected.meta);

    let ran: Awaited<ReturnType<ReturnType<typeof aiConfig>["invoke"]>>;
    try {
      // skipShadows until this route has a shadow handler of its own
      // (shadowHandlers, lib/aiServer.ts): the SDK would run a shadow test's
      // variation on this route's handler, which writes the shopper's reply.
      ran = await aiConfig({ key: CART_RECOVERY_KEY, handler, skipJudges: true, skipShadows: true }).invoke(input, context);
    } catch (err) {
      agentRun.fail(err);
      if (err instanceof UnusableAnswer) {
        LDObserve.recordLog("Cart recovery agent wrote no usable line", "warn", secureSessionId, requestId, attributes);
      } else {
        LDObserve.recordError(err as Error, secureSessionId, requestId, attributes, { span });
      }
      res.status(200).json({ recovery: null });
      return;
    }
    if (!written) throw new Error("The cart recovery handler returned without a line");

    const recovery = written;
    span.setAttributes(offerAttributes(recovery, offers));
    const output = JSON.stringify(recovery);
    agentRun.finish(output, true);
    remember(cacheKey, recovery);
    res.status(200).json({ recovery });

    // The judges read the cart the line was written from, and the offer the
    // store attached to it, in the "data:" form the stylist's notes take.
    const judgeInput = [
      "request: The cart reminder line for a shopper who came back to their cart",
      `data: cart ${JSON.stringify(cart)}`,
      `data: offer shown after the line "${OFFER_LINES[recovery.offer] || "none"}"`,
    ].join("\n");
    judge(ran.judgeTasks, context, judgeInput, recovery.message, (err) =>
      LDObserve.recordError(err as Error, secureSessionId, requestId, attributes),
    ).then(agentRun.scored, () => agentRun.scored());
  });
}
