// The demo generator's menu: what each one is for, in the words the Cmd+K
// panel shows a user who has never seen it before. Shared by the panel and the
// server, so the two cannot disagree about what exists.
//
// Every one of these is a backend scenario with no screen in the store. The
// generator plays the part of ToggleWear's services and visitors, and the
// story happens in LaunchDarkly: a rollout advancing or rolling back, an
// experiment's results, a trigger firing.

export type GeneratorId =
  | "inventoryService"
  | "orderPipeline"
  | "stylistUpgrade"
  | "stylistRegression"
  | "swagConciergePro"
  | "swagSupportLookup"
  | "swagPromptV2"
  | "swagPromptV2Regression"
  | "stylistShadowTraffic"
  | "swagAssistantTraffic"
  | "smartSearchTraffic"
  | "cartRecoveryTraffic"
  | "announcementOffer"
  | "upsellPicks"
  | "expressCheckout"
  | "referralOffer"
  | "cardTesting"
  | "recommendationsOutage";

export type GeneratorGroup =
  | "Guarded releases"
  | "Shadow tests"
  | "Steady traffic"
  | "Experiments"
  | "Triggers";

export type GeneratorInfo = {
  id: GeneratorId;
  group: GeneratorGroup;
  flag: string;
  flagKey: string;
  name: string;
  kind: string;
  // How a guarded release ends, shown as a tag beside the name so a user
  // picking between the healthy and failing version of a story cannot pick
  // the wrong one.
  outcome?: "succeeds" | "rollsBack";
  does: string;
  purpose: string;
  before: string;
  stops: string;
};

export const GENERATORS: GeneratorInfo[] = [
  {
    id: "inventoryService",
    group: "Guarded releases",
    flag: "06",
    flagKey: "inventoryServiceV2",
    name: "Live Inventory Service",
    kind: "Guarded release",
    outcome: "succeeds",
    does: "Sends stock lookups where the new live service beats the nightly snapshot on success, speed and errors.",
    purpose: "Shows a guarded rollout walking all the way to 100% with nobody touching it.",
    before: "Start a guarded rollout on flag 06. The generator waits for it.",
    stops: "When the rollout reaches 100%.",
  },
  {
    id: "orderPipeline",
    group: "Guarded releases",
    flag: "07",
    flagKey: "orderPipelineV2",
    name: "Order Pipeline v2",
    kind: "Guarded release",
    outcome: "rollsBack",
    does: "Sends orders through both pipelines. v2 is fine for four minutes, then its orders start failing, with real errors, logs and traces.",
    purpose: "Shows LaunchDarkly catching a regression and rolling the flag back on its own.",
    before: "Start a guarded rollout on flag 07 with automatic rollback. The generator waits for it.",
    stops: "When LaunchDarkly rolls the flag back.",
  },
  // The Personal Stylist is an AI Config rather than a numbered flag, so its
  // badge says AI. One story told two ways: the same upgrade from Claude
  // Sonnet 4.6 to Claude Opus 5.5, going right or going wrong, so a user can
  // pick which one the room sees.
  {
    id: "stylistUpgrade",
    group: "Guarded releases",
    flag: "AI",
    flagKey: "personal-stylist",
    name: "Personal Stylist on Opus 5.5",
    kind: "AI Config guarded release",
    outcome: "succeeds",
    does: "Shoppers open product pages and get stylist notes from Sonnet or Opus. Opus's notes score a little higher with both judges, and shoppers add its suggestions a little more often, at the same speed and error rate.",
    purpose: "Shows a model upgrade guarded by judge scores and shoppers' adds walking all the way to 100%.",
    before: "Set the Personal Stylist's default rule back to Claude Sonnet 4.6, then start a guarded rollout to Claude Opus 5.5 on it with Stylist Suggestion Added among its metrics. The generator waits for it.",
    stops: "When the rollout reaches 100%.",
  },
  {
    id: "stylistRegression",
    group: "Guarded releases",
    flag: "AI",
    flagKey: "personal-stylist",
    name: "Personal Stylist on Opus 5.5",
    kind: "AI Config guarded release",
    outcome: "rollsBack",
    does: "The same notes, but after four minutes Opus's judge scores start slipping and shoppers stop adding its suggestions, while its speed and errors stay normal.",
    purpose: "Shows LaunchDarkly rolling back a model whose answers got worse, which errors and latency alone would never catch.",
    before: "Set the Personal Stylist's default rule back to Claude Sonnet 4.6, then start a guarded rollout to Claude Opus 5.5 on it, with Stylist Suggestion Added among its metrics and automatic rollback. The generator waits for it.",
    stops: "When LaunchDarkly rolls the config back.",
  },
  // The AgentCore demo's guarded rollouts (README, "AgentCore guardrails"):
  // the Swag Assistant from Standard via AgentCore to a worse variation,
  // caught by business metrics in one and by AgentCore's own blocks in the
  // other.
  {
    id: "swagConciergePro",
    group: "Guarded releases",
    flag: "AI",
    flagKey: "swag-assistant",
    name: "Swag Assistant on Concierge Pro",
    kind: "AI Config guarded release",
    outcome: "rollsBack",
    does: "Shoppers chat with Standard via AgentCore or Concierge Pro. After two minutes Concierge Pro's replies get longer, slower and dearer, and shoppers add less to their carts. AgentCore's guardrails block nothing on either.",
    purpose: "Shows a change no guardrail can catch, safe but worse for the business, rolled back by LaunchDarkly on add-to-cart.",
    before: "Point the Swag Assistant's default rule at Standard via AgentCore, then start a guarded rollout to Concierge Pro with Add to Cart and AgentCore Guardrail Blocked among its metrics and automatic rollback. The generator waits for it.",
    stops: "When LaunchDarkly rolls the config back.",
  },
  {
    id: "swagSupportLookup",
    group: "Guarded releases",
    flag: "AI",
    flagKey: "swag-assistant",
    name: "Swag Assistant on Support Lookup",
    kind: "AI Config guarded release",
    outcome: "rollsBack",
    does: "Shoppers chat with Standard via AgentCore or Support Lookup. After two minutes Support Lookup starts looking up other customers' orders, and AgentCore blocks most of what comes back, on that variation alone.",
    purpose: "Shows AgentCore's guardrail blocks becoming a rollout metric: AgentCore stops each leak, LaunchDarkly rolls back the change causing them.",
    before: "Point the Swag Assistant's default rule at Standard via AgentCore, then start a guarded rollout to Support Lookup with AgentCore Guardrail Blocked among its metrics and automatic rollback. The generator waits for it.",
    stops: "When LaunchDarkly rolls the config back.",
  },
  // The one prompt change among the demo's guarded rollouts, every other
  // being a model swap: the Swag Assistant from Standard to Standard (prompt
  // v2), on the same model. One story told two ways, as for the Personal
  // Stylist.
  {
    id: "swagPromptV2",
    group: "Guarded releases",
    flag: "AI",
    flagKey: "swag-assistant",
    name: "Swag Assistant prompt v2",
    kind: "AI Config guarded release",
    outcome: "succeeds",
    does: "Shoppers chat with Standard or Standard (prompt v2), the same model with a new prompt. v2's replies score a little higher on relevance, and shoppers add what it recommends more often, at the same speed, cost and error rate.",
    purpose: "Shows a prompt change, not a model swap, released with a guarded rollout on the judges and on shoppers adding what the chat recommended, walking all the way to 100%.",
    before: "Set the Swag Assistant's default rule to Standard, then start a guarded rollout to Standard (prompt v2) on it with the three AI Judge metrics, AI Completion Errors and Swag Assistant Suggestion Added. The generator waits for it.",
    stops: "When the rollout reaches 100%.",
  },
  {
    id: "swagPromptV2Regression",
    group: "Guarded releases",
    flag: "AI",
    flagKey: "swag-assistant",
    name: "Swag Assistant prompt v2",
    kind: "AI Config guarded release",
    outcome: "rollsBack",
    does: "The same chats, but after four minutes prompt v2 starts asking questions back instead of recommending. Its relevance score falls and shoppers stop adding recommendations, while accuracy, speed, cost and errors stay normal.",
    purpose: "Shows LaunchDarkly rolling back a prompt change that made answers worse for the business, which errors, latency and cost would never catch.",
    before: "Set the Swag Assistant's default rule to Standard, then start a guarded rollout to Standard (prompt v2) on it with the three AI Judge metrics, AI Completion Errors and Swag Assistant Suggestion Added, and automatic rollback. The generator waits for it.",
    stops: "When LaunchDarkly rolls the config back.",
  },
  // Unlike every other generator, this one is not made-up events: it asks
  // the store's own Personal Stylist route for real notes, so the model, the
  // judges and any shadow test on the config really run, and cost what they
  // cost on Bedrock.
  {
    id: "stylistShadowTraffic",
    group: "Shadow tests",
    flag: "AI",
    flagKey: "personal-stylist",
    name: "Personal Stylist shadow traffic",
    kind: "AI Config shadow test",
    does: "Asks the store's Personal Stylist for real notes, about ten a minute, each for a new shopper and a random product. Every note is a real model call and is judged, and a shadow test on the config runs on them.",
    purpose: "Gives a shadow test real requests to run on, so its Monitoring tab compares the candidate with the live model when no one is shopping.",
    before: "Add a shadow test to the Personal Stylist in LaunchDarkly, or start this first to build a baseline. Each note is a real Bedrock call, plus one for each judge and each shadow.",
    stops: "After 30 minutes, or when stopped.",
  },
  // Not a story but an ordinary afternoon in the store, for the two AI
  // Configs whose Monitoring tabs only a presenter's own clicks fill
  // otherwise. Made-up events, as for the guarded releases, on whichever
  // variation targeting serves each shopper.
  {
    id: "swagAssistantTraffic",
    group: "Steady traffic",
    flag: "AI",
    flagKey: "swag-assistant",
    name: "Swag Assistant traffic",
    kind: "AI Config monitoring",
    does: "Shoppers chat with the Swag Assistant, about forty chats a minute, on whatever targeting serves them: Standard for most, Member Concierge for Gold and Platinum members. Each sends what a real reply does: tokens, duration, tool calls, judge scores, the odd thumb, and sometimes the shopper adding what it recommended.",
    purpose: "Fills the Swag Assistant's Monitoring tab with ordinary traffic, so its variations can be compared live without chatting for half an hour first.",
    before: "Nothing. It pauses by itself while a guarded rollout runs on the Swag Assistant, which has generators of its own.",
    stops: "After 30 minutes, or when stopped.",
  },
  {
    id: "smartSearchTraffic",
    group: "Steady traffic",
    flag: "AI",
    flagKey: "smart-search",
    name: "Smart Search traffic",
    kind: "AI Config monitoring",
    does: "Shoppers search the store, about sixty searches a minute, and Smart Search picks for each on whatever model targeting serves: Llama 4 Maverick, or Claude Sonnet 4.6 once the adaptive trigger has switched. Each sends a real search's tokens, duration and success or failure, and shoppers open and add its picks; now and then one fails, never more than one in five minutes.",
    purpose: "Fills Smart Search's Monitoring tab with ordinary traffic, a baseline to set beside the outage demo.",
    before: "Nothing. It never sends more than one Smart Search Failed in five minutes, so it cannot set off the adaptive trigger by itself.",
    stops: "After 30 minutes, or when stopped.",
  },
  // The one experiment on an AI Config, and the one experiment generator
  // that keeps going rather than sending a batch: its results are made at
  // build time, and this adds to them while the room watches.
  {
    id: "cartRecoveryTraffic",
    group: "Experiments",
    flag: "AI",
    flagKey: "cart-recovery-agent",
    name: "Cart Recovery Offer",
    kind: "AI Config experiment",
    does: "Shoppers come back to carts they left, about two a second, and each gets the Cart Recovery arm targeting gives them: a reminder alone, a free sticker pack, 10% off, or the agent's own pick with its reason. Each sends the line's tokens, duration and judge score, and some go on to check out and order.",
    purpose: "Adds new results to the experiment live, so Agent's Choice pulls ahead on revenue, matching 10% off on orders while giving the discount only to large carts.",
    before: "The experiment is running. DemoBuilder starts it.",
    stops: "After 30 minutes, or when stopped.",
  },
  {
    id: "announcementOffer",
    group: "Experiments",
    flag: "08",
    flagKey: "announcementOffer",
    name: "Announcement Banner Offer",
    kind: "Experiment",
    does: "3,000 guests each see one banner offer and some of them go on to order.",
    purpose: "Fills the results so 10% off wins on orders, in a closer race on revenue.",
    before: "The experiment is running. DemoBuilder starts it.",
    stops: "After 3,000 visitors, in about 30 seconds.",
  },
  {
    id: "upsellPicks",
    group: "Experiments",
    flag: "09",
    flagKey: "upsellPicks",
    name: "Complete Your Look Picks",
    kind: "Experiment",
    does: "3,000 shoppers reach the cart, each shown one set of picks.",
    purpose: "Fills the results so premium picks win on revenue, though they are added least.",
    before: "The experiment is running. DemoBuilder starts it.",
    stops: "After 3,000 visitors, in about 30 seconds.",
  },
  {
    id: "expressCheckout",
    group: "Experiments",
    flag: "10",
    flagKey: "expressCheckout",
    name: "Express Checkout",
    kind: "Experiment",
    does: "3,000 shoppers walk the purchase funnel, half of them with express checkout.",
    purpose: "Fills the funnel so express checkout wins at the last step.",
    before: "The experiment is running. DemoBuilder starts it.",
    stops: "After 3,000 visitors, in about 30 seconds.",
  },
  {
    id: "referralOffer",
    group: "Experiments",
    flag: "11",
    flagKey: "referralOffer",
    name: "Referral Offer",
    kind: "Experiment",
    does: "3,000 signed-in shoppers open their account page, each shown one referral offer, and some copy their link.",
    purpose: "Fills the results so the free tee beats $20 credit on links copied.",
    before: "The experiment is running. DemoBuilder starts it.",
    stops: "After 3,000 visitors, in about 30 seconds.",
  },
  {
    id: "cardTesting",
    group: "Triggers",
    flag: "13",
    flagKey: "cardTestingProtection",
    name: "Card Testing Protection",
    kind: "Auto-enable trigger",
    does: "A bot tries stolen cards with $1 charges, two a second, and the payments service declines each one as a CardDeclinedError.",
    purpose: "Your alert on CardDeclinedError calls flag 13's trigger, the flag turns on and the attack is blocked.",
    before: "Flag 13 is off. DemoBuilder already created its alert and trigger.",
    stops: "Shortly after flag 13 turns on, or after 15 minutes.",
  },
  {
    id: "recommendationsOutage",
    group: "Triggers",
    flag: "14",
    flagKey: "recommendationEngine",
    name: "Recommendation Engine",
    kind: "Adaptive trigger",
    does: "Product pages ask the recommendation service for picks and every call times out, sending Recommendations Failed and an error.",
    purpose: "Flag 14's adaptive trigger switches to Best Sellers, and the failures stop.",
    before: "Flag 14 serves Personalized Picks. DemoBuilder already created its adaptive trigger.",
    stops: "Shortly after flag 14 switches to Best Sellers, or after 15 minutes.",
  },
];

export const GENERATOR_GROUPS: GeneratorGroup[] = [
  "Guarded releases",
  "Shadow tests",
  "Steady traffic",
  "Experiments",
  "Triggers",
];

// idle: never started since the server did. waiting: started, but the thing
// it feeds (a guarded rollout) has not begun yet. running: sending. done: it
// stopped itself because the story is over. stopped: a user stopped it.
export type GeneratorState =
  | "idle"
  | "waiting"
  | "running"
  | "done"
  | "stopped"
  | "error";

export type GeneratorStatus = {
  id: GeneratorId;
  state: GeneratorState;
  // One sentence on where it is up to, in the panel's words.
  detail: string;
  // Lookups, orders, visitors or attempts sent so far, and how many it will
  // send in all when that is known in advance.
  sent: number;
  total?: number;
  startedAt?: number;
  endedAt?: number;
};

export function isActive(state: GeneratorState) {
  return state === "waiting" || state === "running";
}

export function isGeneratorId(value: unknown): value is GeneratorId {
  return GENERATORS.some((g) => g.id === value);
}
