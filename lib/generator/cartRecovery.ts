import { cartTotals, GIFT_SLUG, type ResolvedLine } from "@/lib/cart";
import {
  reasonFor,
  type Offer,
  type Recovery,
  type RecoveryFacts,
} from "@/lib/cartRecovery";
import { ALL_PRODUCTS, COMEBACK_CODE, STICKERS_CODE, type Product } from "@/lib/products";
import { TIER_LABELS } from "@/lib/shopper";

// What one made-up returning shopper's visit comes to on the Cart Recovery
// Offer experiment, kept apart from the SDK calls (scenarios.ts) so it can be
// tested on its own: the cart they left, the line and offer the agent's arm
// gives them, and whether they come back and order, for how much.
//
// The numbers are results_generator.py's (cart_recovery_experiment_generator),
// so live traffic agrees with the results DemoBuilder made at build time:
//
// - Odds of ordering: Reminder Only 18%, Free Sticker Pack 23%, 10% Off 28%,
//   and Agent's Choice 28%, as many as 10% off, because it gives each cart
//   the smallest offer likely to bring that shopper back.
// - Tokens: the fixed arms' prompts are the same length, about 450 in and
//   40 out; Agent's Choice reads a longer prompt and writes its reason too,
//   about 560 in and 60 out. The model is the same on every arm, so AI Cost
//   follows tokens.
// - About 1.2 seconds a line, always written, and the accuracy judge
//   scoring it about 0.9 on every arm, since only the offer differs.
//
// Where build time scaled a made-up total by a fixed share per arm (0.9 for
// 10% off, 0.98 for Agent's Choice), this works the total out the way the
// checkout does, from a real cart: cartTotals with the arm's code applied,
// tax included, as order-placed carries it. So 10% off pays 90% on every
// order, and Agent's Choice pays 90% only on the large carts it gives the
// discount to, which is why it comes out ahead on revenue.

export type ArmProfile = {
  orderRate: number;
  input: [number, number];
  output: [number, number];
};

export const ARM_PROFILES = {
  none: { orderRate: 0.18, input: [430, 470], output: [30, 45] },
  "sticker-pack": { orderRate: 0.23, input: [440, 480], output: [30, 45] },
  comeback: { orderRate: 0.28, input: [440, 480], output: [30, 45] },
  choice: { orderRate: 0.28, input: [530, 590], output: [45, 70] },
} as const satisfies Record<Offer | "choice", ArmProfile>;

// Of those who order, how many reached checkout first: a few start it and
// leave again, as on any store.
export const CHECKOUT_TO_ORDER = 0.8;

export const DURATION_MS = { mean: 1200, sd: 250, low: 600, high: 2500 } as const;
export const ACCURACY = { mean: 0.9, sd: 0.06 } as const;

// A variation with more than one offer leaves the choice to the agent, and
// gets Agent's Choice's numbers; any other gets its one offer's. Read from
// the offers rather than the variation key, so a variation added or renamed
// in LaunchDarkly still behaves like the strategy it tests.
export function profileFor(offers: Offer[]): ArmProfile {
  return offers.length > 1 ? ARM_PROFILES.choice : ARM_PROFILES[offers[0]];
}

// What an abandoned cart holds: one to four of the store's everyday swag
// (as the context's cartItemCount, results_generator.py's range), each
// under $100. The tech gadgets, the gift itself and members-only products
// are left out: the first are rarely left in a cart, the second is never in
// one, and the last are not sold to the non-members this experiment is for.
export const CART_PRODUCTS: readonly Product[] = ALL_PRODUCTS.filter(
  (p) => !p.membersOnly && p.slug !== GIFT_SLUG && p.priceUsd < 100,
);

type Random = () => number;

const randint = (low: number, high: number, random: Random) =>
  low + Math.floor(random() * (high - low + 1));

export function abandonedCart(items: number, random: Random = Math.random): ResolvedLine[] {
  const pool = [...CART_PRODUCTS];
  const lines: ResolvedLine[] = [];
  for (let i = 0; i < items && pool.length; i++) {
    const [product] = pool.splice(Math.floor(random() * pool.length), 1);
    lines.push({ slug: product.slug, size: product.defaultSize, quantity: 1, product });
  }
  return lines;
}

// What the route tells the agent, for a non-member: lib/shopper.ts's label
// for no tier.
export function factsFor(lines: ResolvedLine[], pastOrders: number): RecoveryFacts {
  return {
    subtotalUsd: lines.reduce((sum, l) => sum + l.product.priceUsd * l.quantity, 0),
    items: lines.reduce((sum, l) => sum + l.quantity, 0),
    pastOrders,
    tier: TIER_LABELS.none,
  };
}

// Agent's Choice's pick, by the rules its instructions give it
// (demo_resources.py): 10% off for a cart of roughly $100 or more; nothing
// for a small one, or for a shopper with many past orders who will likely
// come back anyway; and a free sticker pack in between.
export const LARGE_CART_USD = 100;
export const SMALL_CART_USD = 40;
export const LOYAL_ORDERS = 5;

export function agentsChoice(facts: RecoveryFacts): Offer {
  if (facts.subtotalUsd >= LARGE_CART_USD) return "comeback";
  if (facts.subtotalUsd < SMALL_CART_USD || facts.pastOrders >= LOYAL_ORDERS) return "none";
  return "sticker-pack";
}

// The reasons a model gives for each pick, each a figure the agent was
// given. Every one passes reasonFor, the route's own check, which the
// tests hold them to.
function agentReasons(offer: Offer, facts: RecoveryFacts): string[] {
  const usd = `$${facts.subtotalUsd}`;
  switch (offer) {
    case "comeback":
      return [`Cart over $${LARGE_CART_USD}, so the saving is worth having`, `${usd} cart, 10% off makes it worth finishing`];
    case "sticker-pack":
      return [`${usd} cart, a small gift should tip it`, "Mid-sized cart, where a little extra tips the decision"];
    default:
      return facts.pastOrders >= LOYAL_ORDERS
        ? [`${facts.pastOrders} past orders, likely to return anyway`, "Regular shopper, no offer needed"]
        : [`Small ${usd} cart, not worth an offer`, "Small cart, no offer needed"];
  }
}

// How often the model's reason cites a figure it was never given, so the
// route shows the facts instead, as it does about that often for real.
export const UNGROUNDED_REASON_RATE = 0.1;

// The line, which the agent writes on every arm: one sentence about the
// cart, with no offer, code or price, which the route would refuse.
function lineFor(lines: ResolvedLine[], random: Random) {
  const first = lines[0]?.product.name ?? "cart";
  const others = lines.length - 1;
  const what = others > 0 ? `Your ${first} and ${others === 1 ? "one more piece" : `${others} more pieces`}` : `Your ${first}`;
  const endings = ["are still in your cart.", "are waiting right where you left them.", "are ready when you are."];
  const singular = ["is still in your cart.", "is waiting right where you left it.", "is ready when you are."];
  const ending = (others > 0 ? endings : singular)[Math.floor(random() * endings.length)];
  return `${what} ${ending}`;
}

// The reply the route sends for this cart: the line, the offer and, where
// the variation lets the agent choose, why, in the shape PR 100 gave it
// ({ message, offer, reason?: { text, source } }).
export function recoveryFor(
  offers: Offer[],
  facts: RecoveryFacts,
  lines: ResolvedLine[],
  random: Random = Math.random,
): Recovery {
  const message = lineFor(lines, random);
  if (offers.length <= 1) return { message, offer: offers[0] ?? "none" };

  const offer = agentsChoice(facts);
  const reasons = agentReasons(offer, facts);
  // An invented history, which reasonFor turns into the facts.
  const raw =
    random() < UNGROUNDED_REASON_RATE
      ? `${facts.pastOrders + 3} past orders, so it suits them`
      : reasons[Math.floor(random() * reasons.length)];
  return { message, offer, reason: reasonFor(raw, facts) };
}

// The code a shopper who orders uses for their offer, as the bar tells them.
export function promoFor(offer: Offer): string | null {
  return offer === "comeback" ? COMEBACK_CODE : offer === "sticker-pack" ? STICKERS_CODE : null;
}

// order-placed's value, as pages/checkout.tsx sends it: the total after the
// offer's discount, with tax, to the cent.
export function orderValue(lines: ResolvedLine[], offer: Offer): number {
  return Math.round(cartTotals(lines, "default", promoFor(offer)).total * 100) / 100;
}

// One visit, without the SDK: who they are, what they left, what the arm
// tells them and what they do about it. The scenario sends the events.
export type CartVisit = {
  lines: ResolvedLine[];
  facts: RecoveryFacts;
  recovery: Recovery;
  profile: ArmProfile;
  tokens: { input: number; output: number };
  durationMs: number;
  accuracy: number;
  checkout: boolean;
  order: number | null;
};

function gauss(mean: number, sd: number, random: Random) {
  const u = 1 - random();
  const v = random();
  return mean + sd * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

export function cartVisit(
  offers: Offer[],
  items: number,
  pastOrders: number,
  random: Random = Math.random,
): CartVisit {
  const lines = abandonedCart(items, random);
  const facts = factsFor(lines, pastOrders);
  const recovery = recoveryFor(offers, facts, lines, random);
  const profile = profileFor(offers);
  const ordered = random() < profile.orderRate;
  // Everyone who orders went through checkout; a few more started it and
  // left, so checkout-started runs a quarter above order-placed.
  const checkout = ordered || random() < (profile.orderRate / CHECKOUT_TO_ORDER - profile.orderRate) / (1 - profile.orderRate);
  return {
    lines,
    facts,
    recovery,
    profile,
    tokens: { input: randint(...profile.input, random), output: randint(...profile.output, random) },
    durationMs: Math.round(clamp(gauss(DURATION_MS.mean, DURATION_MS.sd, random), DURATION_MS.low, DURATION_MS.high)),
    accuracy: clamp(gauss(ACCURACY.mean, ACCURACY.sd, random), 0, 1),
    checkout,
    order: ordered ? orderValue(lines, recovery.offer) : null,
  };
}
