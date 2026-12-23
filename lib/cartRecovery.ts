import type { CartLine } from "@/lib/cart";
import {
  COMEBACK_CODE,
  COMEBACK_DISCOUNT,
  STICKERS_CODE,
  WELCOME_CODE,
} from "@/lib/products";

// The Cart Recovery AI Config's key. The announcement bar asks
// /api/cart-recovery for its line whenever flag 08 serves the cart reminder.
export const CART_RECOVERY_KEY = "cart-recovery-agent";

// What the agent may attach to its line. Which of these a variation offers
// is that variation's custom "offers" parameter in LaunchDarkly, so the
// strategy each arm of the experiment tests lives with the arm.
export const OFFERS = ["none", "sticker-pack", "comeback"] as const;
export type Offer = (typeof OFFERS)[number];

// The offer's half of the bar, written by the store rather than the agent,
// so the code and the rate are always ones the cart honours. Built from the
// constants for the same reason the bar's own lines are.
export const OFFER_LINES: Record<Offer, string> = {
  none: "",
  "sticker-pack": `Use code ${STICKERS_CODE} for a free sticker pack`,
  comeback: `Take ${Math.round(COMEBACK_DISCOUNT * 100)}% off with code ${COMEBACK_CODE}`,
};

// The offers a variation allows: its custom "offers" parameter, keeping only
// those the store knows, or none at all if it names none. Shared by the route
// and the Cmd+K generator, so both read a variation the same way.
export function offersOf(custom: Record<string, unknown> | undefined): Offer[] {
  const offers = Array.isArray(custom?.offers) ? custom.offers : [];
  const known = offers.filter((o): o is Offer => OFFERS.includes(o as Offer));
  return known.length ? known : ["none"];
}

export type CartRecoveryRequest = { lines: CartLine[] };

// What the agent was told about the shopper and the cart, and so all a
// reason may rest on. The route builds the agent's input from these same
// figures, so a reason checked against them is one about what it saw.
export type RecoveryFacts = {
  subtotalUsd: number;
  items: number;
  pastOrders: number;
  tier: string;
};

// Why an Agent's Choice variation picked its offer, for the presenter: the
// agent's own words when they hold up (reasonFor), or else the facts it chose
// from. Only a variation with more than one offer to choose from has one;
// the other arms' offer is fixed, so there is no choice to explain.
//
// source says which: "agent" is the model's reason, "facts" is the store's
// summary of the input standing in for a reason that was missing or cited a
// figure the agent was never given.
export type RecoveryReason = { text: string; source: "agent" | "facts" };

export type Recovery = { message: string; offer: Offer; reason?: RecoveryReason };

// A null line means the config is off, LaunchDarkly is unreachable or the
// agent failed, and the bar shows its own reminder instead.
export type CartRecoveryReply = {
  recovery: Recovery | null;
};

// A reason is one short clause read beside the bar, not a paragraph.
export const MAX_REASON_LENGTH = 90;

// Counts a reason may spell out, as "two past orders".
const NUMBER_WORDS: Record<string, number> = {
  zero: 0, no: 0, one: 1, a: 1, single: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13,
  fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20,
};

// A figure in a reason, read with what it counts: a dollar amount, a
// percentage, a number of past orders or of items in the cart. "other" is a
// number the words around it don't tie to any of those.
type Claim = { kind: "usd" | "percent" | "orders" | "items" | "other"; value: number; at: number };

const UNIT = String.raw`(%|\s*percent\b|[\s-]+(?:(?:past|prior|previous|earlier)\s+)?(?:orders?|purchases?)\b|[\s-]+items?\b)?`;
const DIGIT_CLAIM = new RegExp(String.raw`(\$\s?)?(\d+(?:\.\d+)?)` + UNIT, "gi");
const WORD_CLAIM = new RegExp(
  String.raw`\b(${Object.keys(NUMBER_WORDS).join("|")})` +
    String.raw`[\s-]+((?:(?:past|prior|previous|earlier)\s+)?(?:orders?|purchases?)|items?)\b`,
  "gi",
);

function kindOf(dollar: string | undefined, unit: string | undefined): Claim["kind"] {
  if (dollar) return "usd";
  const u = (unit ?? "").toLowerCase();
  if (u.includes("%") || u.includes("percent")) return "percent";
  if (/order|purchase/.test(u)) return "orders";
  if (/item/.test(u)) return "items";
  return "other";
}

function claimsIn(text: string): Claim[] {
  const plain = text.replace(/(\d),(\d{3})/g, "$1$2");
  const claims: Claim[] = [];
  for (const m of plain.matchAll(DIGIT_CLAIM)) {
    claims.push({ kind: kindOf(m[1], m[3]), value: Number(m[2]), at: m.index ?? 0 });
  }
  for (const m of plain.matchAll(WORD_CLAIM)) {
    const kind = /item/i.test(m[2]) ? "items" : "orders";
    claims.push({ kind, value: NUMBER_WORDS[m[1].toLowerCase()], at: m.index ?? 0 });
  }
  return claims;
}

// $100 is the line the Agent's Choice instructions draw for 10% off, so a
// reason may compare the cart with it ("over $100"), but not call it the
// cart's subtotal.
const COMPARED = /\b(over|above|under|below|about|around|roughly|nearly|near|past|beyond|exceeds?|tops?|than|least|most)\s*$|[<>≥≤~]\s*$/i;

// Whether one figure says what the agent was told about the fact it names.
function holds(claim: Claim, facts: RecoveryFacts, text: string): boolean {
  switch (claim.kind) {
    case "usd": {
      const subtotal = [facts.subtotalUsd, Math.round(facts.subtotalUsd), Math.floor(facts.subtotalUsd)];
      if (subtotal.includes(claim.value)) return true;
      if (claim.value !== 100) return false;
      // claim.at counts in the text with thousands commas taken out.
      const before = text.replace(/(\d),(\d{3})/g, "$1$2").slice(0, claim.at);
      return COMPARED.test(before);
    }
    case "percent":
      return claim.value === Math.round(COMEBACK_DISCOUNT * 100);
    case "orders":
      return claim.value === facts.pastOrders;
    case "items":
      return claim.value === facts.items;
    default:
      return false;
  }
}

// The facts the agent chose from, as a reason when it gave none it could
// stand behind: "$64 cart of 2 items, 3 past orders, Gold tier".
export function factsReason(facts: RecoveryFacts) {
  const items = `${facts.items} item${facts.items === 1 ? "" : "s"}`;
  const orders = `${facts.pastOrders} past order${facts.pastOrders === 1 ? "" : "s"}`;
  // TIER_LABELS calls the lowest tier "No tier", which needs no suffix.
  const tier = /tier/i.test(facts.tier) ? facts.tier.toLowerCase() : `${facts.tier} tier`;
  return `$${facts.subtotalUsd} cart of ${items}, ${orders}, ${tier}`;
}

// The agent's reason, if it is one short line whose every figure agrees with
// the fact it describes; otherwise the facts it chose from. Each number is
// read with its unit: a dollar amount is the subtotal (or the $100 line it is
// compared with), a percentage is the 10% off, "N past orders" is the
// shopper's order count and "N items" the cart's. A number whose unit says
// none of those can't be checked, so it fails too. A reason that gives the
// shopper 3 past orders when they have 4 is an invented history, even though
// 3 is the cart's item count, and is not shown as the agent's.
export function reasonFor(raw: unknown, facts: RecoveryFacts): RecoveryReason {
  const text = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  const fallback = { text: factsReason(facts), source: "facts" as const };
  if (!text || text.length > MAX_REASON_LENGTH) return fallback;
  if ([STICKERS_CODE, COMEBACK_CODE, WELCOME_CODE].some((code) => text.includes(code))) {
    return fallback;
  }
  if (!claimsIn(text).every((claim) => holds(claim, facts, text))) return fallback;
  return { text, source: "agent" };
}

// The agent sometimes ends its line without a full stop, which would run it
// straight into the offer.
export function recoveryText({ message, offer }: Pick<Recovery, "message" | "offer">) {
  const line = message.trim();
  const offerLine = OFFER_LINES[offer];
  if (!offerLine) return line;
  if (!line) return offerLine;
  const ended = /[.!?]["'’”)]*$/.test(line) ? line : `${line}.`;
  return `${ended} ${offerLine}`;
}
