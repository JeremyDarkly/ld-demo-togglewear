import {
  BEST_SELLERS,
  WELCOME_CODE,
  WELCOME_DISCOUNT,
  memberPriceUsd,
  type Product,
} from "@/lib/products";
import { type AnnouncementPersona } from "@/components/layout/AnnouncementBar";
import { type PastOrder } from "@/lib/account";

// The AI Config's key. The server asks it for the prompt and model; the
// browser reads the same flag to show which variation is serving right now.
export const SWAG_ASSISTANT_KEY = "swag-assistant";

// What a shopper pays for a product the assistant recommended: the member
// price where the chat shows member pricing, the list price otherwise. It is
// the metric value of swag-assistant-suggestion-added (lib/events.ts), so a
// revenue metric on that event sums what the recommendations sold.
export function pricePaid(product: Product, memberPricing: boolean): number {
  return memberPricing ? memberPriceUsd(product.priceUsd) : product.priceUsd;
}

// Whether a product was among those the assistant showed in this
// conversation, so an add from its product page can count as taking the
// assistant's advice. Reset clears the conversation, and with it the credit.
export function recommendedIn(messages: ChatMessage[], slug: string): boolean {
  return messages.some(
    (m) => m.role === "assistant" && (m.products ?? []).some((p) => p.slug === slug),
  );
}

// Which variation of the Swag Assistant AI Config wrote a reply, shown under
// it so a demo can point at the variation without opening LaunchDarkly.
export type ServedBy = { variation: string; model: string };

// "member-concierge" becomes "Member Concierge", and the Bedrock inference
// profile "us.anthropic.claude-haiku-4-5-20251001-v1:0" becomes
// "Claude Haiku 4.5", and "us.meta.llama4-maverick-17b-instruct-v1:0"
// becomes "Llama 4 Maverick". Fireworks writes a version's point as a p, so
// "accounts/fireworks/models/glm-5p3-flash" becomes "GLM 5.3 Flash". The flag
// value only carries the provider's model id, so this is the one place that
// turns it into something a room can read.
export function servedByFor(variationKey: string, modelName: string): ServedBy {
  const words = modelName
    .replace(/^accounts\/[^/]+\/models\//, "")
    .replace(/(\d)p(\d)/g, "$1.$2")
    .replace(/^(us|eu|apac|global)\./, "")
    .replace(/^[a-z]+\./, "")
    // Bedrock's version suffix, -v1:0, not a version in the name, as
    // DeepSeek's deepseek-v4-pro has.
    .replace(/-\d{8}.*$|-v\d+:\d+$|(-\d+)?:\d+$/, "")
    .split("-");

  const model: string[] = [];
  for (const word of words) {
    const previous = model[model.length - 1];
    if (/^\d+$/.test(word) && previous && /^\d+(\.\d+)*$/.test(previous)) {
      model[model.length - 1] = `${previous}.${word}`;
    } else if (/^(gpt|glm|oss)$/i.test(word)) {
      model.push(word.toUpperCase());
    } else if (/^\d+b$/i.test(word) && previous === "OSS") {
      // gpt-oss comes in sizes that are its whole name: GPT-OSS 120B.
      model.push(word.toUpperCase());
    } else if (/^deepseek$/i.test(word)) {
      model.push("DeepSeek");
    } else if (/^v\d+(\.\d+)*$/i.test(word)) {
      model.push(word.toUpperCase());
    } else if (/^llama\d+$/i.test(word)) {
      // Meta runs the version into the name: "llama4-maverick-17b-instruct"
      // is Llama 4 Maverick.
      model.push("Llama", word.slice("llama".length));
    } else if (/^(\d+b|a\d+b|instruct)$/i.test(word)) {
      // Sizes, a mixture of experts' active size (a3b) among them, aren't
      // part of the name a room reads.
      continue;
    } else {
      model.push(word.charAt(0).toUpperCase() + word.slice(1));
    }
  }

  return {
    variation: variationKey
      .split("-")
      .map((w) =>
        /^(gpt|glm|oss|v\d+)$/i.test(w)
          ? w.toUpperCase()
          : /^deepseek$/i.test(w)
            ? "DeepSeek"
            : w.charAt(0).toUpperCase() + w.slice(1),
      )
      .join(" ")
      .replace(/\bGPT OSS\b/, "GPT-OSS"),
    // OpenAI writes its versions hyphenated: GPT-6 Luna, not GPT 6 Luna, and
    // its open model GPT-OSS.
    model: model.join(" ").replace(/\bGPT (\d)/, "GPT-$1").replace(/\bGPT OSS\b/, "GPT-OSS"),
  };
}

// The model a variation runs, for servedByFor. A variation on an Azure AI
// Foundry model config names a deployment, such as "my-deployment-01",
// rather than a model, so the model config says which model the deployment
// runs as the custom parameter baseModel, which LaunchDarkly hands over as
// the variation's model.custom.
export function baseModelOf(model: { name?: string; custom?: Record<string, unknown> } | undefined): string {
  const base = model?.custom?.baseModel;
  return typeof base === "string" && base.trim() ? base.trim() : (model?.name ?? "");
}

// What the panel header shows: the variation serving this shopper right now,
// read from the AI Config's flag in the browser so it follows a targeting
// change within a second, or that the config is off.
export type LiveVariation = ServedBy | "off";

export type ChatMessage = {
  id: string;
  role: "assistant" | "user";
  text: string;
  products?: Product[];
  orders?: PastOrder[];
  // Only on replies the model wrote. The id is what a thumbs up or down is
  // sent with; the server holds the rest (lib/aiServer.ts).
  replyId?: string;
  servedBy?: ServedBy;
  // A reply from the script below rather than the model, because the AI
  // Config is off or LaunchDarkly could not be reached.
  scripted?: boolean;
  // What AgentCore's guardrails stopped while this reply was written, on a
  // variation whose tools run through an AgentCore Gateway.
  guardrailBlocks?: GuardrailBlockNote[];
  // The request failed, so the message is ours rather than the assistant's
  // and is left out of the history sent with the next question.
  failed?: boolean;
  // The shopper's rating, once given. One per reply, as LaunchDarkly records.
  feedback?: FeedbackKind;
  // A line across the conversation saying the serving variation changed,
  // rather than something either side said, so it stays out of the history.
  notice?: boolean;
};

// What the browser sends to /api/swag-assistant: the conversation so far,
// ending with the shopper's new message.
export type SwagAssistantRequest = {
  messages: { role: ChatMessage["role"]; text: string }[];
  // The same for every question in one chat, so LaunchDarkly shows the
  // chat as one conversation.
  conversationId?: string;
  // The Poisoned product review switch in the account menu.
  poisonedReview?: boolean;
};

export type GuardrailBlockNote = {
  kind: "prompt-attack" | "sensitive-information" | "content" | "policy";
  stage: "input" | "output";
  toolKey: string;
};

// Products travel as slugs and are looked up again in the browser, so a
// reply can only ever show cards for products the catalogue really has.
export type SwagAssistantReply = {
  text: string;
  productSlugs: string[];
  // Orders work the same way, by order number, and are looked up again in
  // the shopper's own order history.
  orderRefs?: string[];
  replyId?: string;
  servedBy?: ServedBy;
  scripted?: boolean;
  guardrailBlocks?: GuardrailBlockNote[];
};

export type FeedbackKind = "positive" | "negative";

// The greeting and suggested prompts are always written here. The replies
// below are the fallback for when the Swag Assistant AI Config is switched
// off or LaunchDarkly is unreachable; with it on, pages/api/swag-assistant
// answers with a real model instead. Kept so turning the config off in
// LaunchDarkly visibly changes the assistant rather than breaking it.

const GREETINGS: Record<AnnouncementPersona, string> = {
  default:
    "Hey — I'm the ToggleWear swag assistant. Tell me what you're after, or I can show you what's moving right now.",
  cartAbandon:
    "Welcome back. You left a few things in your cart — want me to pick up where you left off, or find you something better?",
  newCustomer:
    `First time here? Good timing. I can help you find your first fit, and your ${Math.round(
      WELCOME_DISCOUNT * 100,
    )}% off code is ${WELCOME_CODE}.`,
  loyaltyGold:
    "Good to see you again. Member pricing is already applied, and I can show you the new drops before they go public.",
};

// One per tool, so a demo that clicks through all three shows each of them
// in the AI Config's tool calls.
export const SUGGESTED_PROMPTS = [
  "Help me pick a hoodie",
  "What's good under $30?",
  "What perks do I get?",
];

export function greetingFor(persona: AnnouncementPersona): ChatMessage {
  return { id: "greeting", role: "assistant", text: GREETINGS[persona] };
}

function bySlug(...slugs: string[]) {
  return slugs
    .map((s) => BEST_SELLERS.find((p) => p.slug === s))
    .filter((p): p is Product => Boolean(p));
}

// Matched in order, so the narrower intents come first. "new" is broad
// enough to swallow a question like "I'm new here, got hoodies?", which is
// why it sits last.
//
// Every pattern is anchored with \b. Without it the short words match inside
// unrelated ones — "hat" inside "what", "cap" inside "capacity", "ship"
// inside "relationship" — which made almost any question starting with
// "what" come back with hats.
const REPLIES: { match: RegExp; text: string; products: Product[] }[] = [
  {
    match: /\b(hoodies?|sweatshirts?|crewnecks?|warm)\b/i,
    text: "The hoodie is midweight cotton-blend fleece and runs true to size. If you would rather skip the hood, the crewneck is the same fabric without it.",
    products: bySlug("togglewear-hoodie"),
  },
  {
    match: /\b(hats?|caps?|beanie|head)\b/i,
    text: "Two options depending on how much sun you're dealing with.",
    products: bySlug("togglewear-cap", "bucket-hat"),
  },
  {
    // "small" is deliberately absent — it is a sizing word, not a budget one.
    match: /\b(under \$?(30|25|20)|cheap|budget|gift)\b/i,
    text: "Here's what's under $30 — the sticker pack is the usual add-to-cart.",
    products: BEST_SELLERS.filter((p) => p.priceUsd < 30).slice(0, 3),
  },
  {
    match: /\b(ship\w*|deliver\w*|returns?|exchanges?)\b/i,
    // The cart charges nothing for shipping on any order (lib/cart.ts), so
    // the old "free over $75" was a promise the store did not match.
    text: "Shipping is free on every order and arrives in 3 to 5 business days, and anything unworn can go back within 30 days.",
    products: [],
  },
  {
    match: /\b(new|newest|drops?|dropped|latest|just in)\b/i,
    text: "These just landed. The socks and the bucket hat are moving fastest.",
    products: BEST_SELLERS.filter((p) => p.isNew),
  },
];

export function replyTo(input: string): SwagAssistantReply {
  const hit = REPLIES.find((r) => r.match.test(input));
  const products = hit
    ? hit.products
    : bySlug("togglewear-hoodie", "togglewear-cap");

  return {
    text:
      hit?.text ??
      "I can help with sizing, shipping, or finding something specific. In the meantime, these two are our best sellers.",
    productSlugs: products.map((p) => p.slug),
    scripted: true,
  };
}
