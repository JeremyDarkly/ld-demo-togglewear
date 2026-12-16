import { timingSafeEqual } from "crypto";
import type { NextApiRequest, NextApiResponse } from "next";
import { swagAssistantTools } from "@/lib/swagAssistantTools";

// The Swag Assistant's tools, for the AgentCore Gateway to call. When the
// variation serving a shopper names a gateway (lib/agentcoreGateway.ts), the
// store sends each tool call to the gateway instead of running it, and the
// gateway calls back here for the answer, through the OpenAPI target that
// agentcore_resources.py makes, then runs its guardrails on what comes back.
// So the tools are the same functions either way.
//
// Only the gateway may call it: it sends the store's AGENTCORE_TOOLS_API_KEY
// as x-api-key, from the API key credential provider the build makes. A
// store with no key has no route here.
//
// The store, not the model, adds who the shopper is (shopper_key) and
// whether the Poisoned product review switch is on (poisoned_review) to the
// model's arguments before the call leaves, so the model cannot read
// someone else's orders by naming them.

export const config = { api: { bodyParser: { sizeLimit: "8kb" } } };

const KEY_HEADER = "x-api-key";

function keyMatches(given: unknown, expected: string) {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const expected = process.env.AGENTCORE_TOOLS_API_KEY?.trim();
  if (!expected) {
    res.status(404).end();
    return;
  }
  if (!keyMatches(req.headers[KEY_HEADER], expected)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    res.status(405).end();
    return;
  }

  const toolKey = String(req.query.tool ?? "").replace(/_/g, "-");
  const { shopper_key, poisoned_review, ...args } = (req.body ?? {}) as Record<string, unknown>;
  const context = {
    kind: "user",
    key: typeof shopper_key === "string" && shopper_key ? shopper_key : "server-anonymous",
  };
  const tools = swagAssistantTools(context, { poisonedReview: poisoned_review === true });
  const fn = tools.registry[toolKey];
  if (!fn) {
    res.status(404).json({ error: `No tool named ${toolKey}` });
    return;
  }

  try {
    res.status(200).json(await fn(args));
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
}
