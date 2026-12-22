import type { CartLine } from "@/lib/cart";
import type { FraudAssessment, OrderUnderReview } from "@/lib/fraudAgent";
import type { ShipTo } from "@/lib/order";

// The Order Review agent graph, which reviews every order at checkout. Its
// agents, their instructions and tools, and the graph joining them are all in
// LaunchDarkly (AGENT_CONFIGS and AGENT_GRAPHS in demo_resources.py);
// pages/api/order-review runs it and streams each agent's progress here.
export const ORDER_REVIEW_GRAPH_KEY = "order-review";

// The agents in the order the checkout panel lists them, which is the order
// they run in. The keys have to match the graph's nodes. The names are ours
// rather than read from LaunchDarkly because an agent config evaluated by
// the SDK does not carry its name.
export const ORDER_REVIEW_AGENTS = [
  { key: "order-intake-agent", name: "Order Intake" },
  { key: "payment-risk-agent", name: "Payment Risk" },
  { key: "shipping-check-agent", name: "Shipping Check" },
  { key: "account-history-agent", name: "Account History" },
  { key: "fraud-decision-agent", name: "Order Decision" },
  { key: "case-note-agent", name: "Case Note" },
] as const;

export type OrderReviewAgentKey = (typeof ORDER_REVIEW_AGENTS)[number]["key"];

// What checkout sends: the order as the shopper is about to place it. The
// total is the one the cart showed, discount and tax included.
export type OrderReviewRequest = {
  ref: string;
  lines: CartLine[];
  total: number;
  shipTo: ShipTo;
  payment: string;
};

// The three facts the risk rules in lib/fraudAgent.ts look at.
export function underReview(order: OrderReviewRequest): OrderUnderReview {
  return {
    zip: order.shipTo.zip,
    total: order.total,
    maxLineQuantity: order.lines.reduce((most, line) => Math.max(most, line.quantity), 0),
  };
}

export type AgentStep = {
  key: OrderReviewAgentKey;
  status: "running" | "done" | "failed";
  // What the agent wrote, once it is done.
  text?: string;
  // The model it ran on, as a room would say it: "Claude Haiku 4.5".
  model?: string;
  ms?: number;
};

// The response is newline-delimited JSON, one of these per line: a step each
// time an agent starts or finishes, and the result as soon as the decision
// is made. The Case Note agent's steps come after the result, since its note
// is for the review team and the shopper should not wait for it. A review
// the graph did not run — switched off, or a model failed — is a single
// scripted result.
export type OrderReviewEvent =
  | { type: "step"; step: AgentStep }
  | { type: "result"; assessment: FraudAssessment; scripted?: boolean };

// Asks pages/api/order-review to review an order, handing each event to
// onEvent as it arrives. Resolves once the stream has ended, which for a
// held or declined order is after the case note, well after the result.
export async function streamOrderReview(
  headers: Record<string, string>,
  order: OrderReviewRequest,
  onEvent: (event: OrderReviewEvent) => void,
) {
  const res = await fetch("/api/order-review", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(order),
  });
  if (!res.ok || !res.body) throw new Error(`Order review answered ${res.status}`);

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffered += value;
    // A chunk can end partway through a line, which waits for the next one.
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) onEvent(JSON.parse(line));
  }
  if (buffered.trim()) onEvent(JSON.parse(buffered));
}

// Order Review's business outcome, which the Decision Policy judge's score
// is not: the money each decision stops. A held order is revenue waiting on
// a human, a declined one revenue gone, and a declined order that the risk
// rules would have approved (decisionFor in lib/fraudAgent.ts, the answer
// decision-matches-points checks against) stands in for a false decline,
// a sale lost to a good customer. Each is its own event because a metric
// counts an event key, not what the event's data says, and each carries the
// order's total, discount and tax included, as order-placed does, so a
// numeric metric on it reads in dollars (METRICS in demo_resources.py).
export const ORDER_REVENUE_HELD_KEY = "order-review-revenue-held";
export const ORDER_REVENUE_DECLINED_KEY = "order-review-revenue-declined";
export const ORDER_FALSE_DECLINE_KEY = "order-review-false-decline";

export type RevenueOutcome = { key: string; value: number };

// What to send for one review: the decision the store acts on, what the
// rules call for from the same points, and the order's total. An approved
// order sends nothing here; order-placed counts it once it is charged.
export function revenueOutcomes(
  decision: FraudAssessment["decision"],
  rulesDecision: FraudAssessment["decision"],
  total: number,
): RevenueOutcome[] {
  const value = Math.max(0, Math.round(total * 100) / 100);
  if (decision === "review") return [{ key: ORDER_REVENUE_HELD_KEY, value }];
  if (decision !== "decline") return [];
  const outcomes = [{ key: ORDER_REVENUE_DECLINED_KEY, value }];
  if (rulesDecision === "approve") outcomes.push({ key: ORDER_FALSE_DECLINE_KEY, value });
  return outcomes;
}
