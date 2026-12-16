// Checks the Swag Assistant's path through an AgentCore Gateway: that the
// gateway's answers, a guardrail block among them, are read the way a real
// gateway sends them; that every call sends agentcore-guardrail-blocked on
// the run's track data; that the store adds who the shopper is; and that the
// tool route the gateway calls back is shut without its key. AWS is never
// called: fetch and signing are stubbed. With the other tests:
//
//   npm test
//
// or on its own:
//
//   node --no-warnings --test scripts/agentcore-gateway.test.mjs
import "./tool-call-errors-register.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";

const { blockOf, callGatewayTool, gatewayOf, gatewayToolName, gatewayUrlFor, GatewayError } = await import(
  "../lib/agentcoreGateway.ts"
);
const { gatewayRun, GUARDRAIL_BLOCKED_KEY } = await import("../lib/swagAssistantGateway.ts");
const { swagAssistantTools, POISONED_REVIEW, POISONED_SLUG } = await import("../lib/swagAssistantTools.ts");
const { reviewsFor } = await import("../lib/reviews.ts");
const { ALL_PRODUCTS } = await import("../lib/products.ts");
const { default: toolRoute } = await import("../pages/api/agentcore/tools/[tool].ts");

// The messages a real gateway sent in the test of 15 December 2026
// (issue 79 on the fork), with the policies renamed to the build's.
const OUTPUT_BLOCK = {
  code: -32002,
  message: "Output blocked by policy: Policy evaluation denied due to prompt_attack_tool_output-qd6vzph91m",
};
const INPUT_BLOCK = {
  code: -32002,
  message:
    "Tool Execution Denied: Tool call not allowed due to policy enforcement [Policy evaluation denied due to prompt_attack_tool_input-ddwp67niuj]",
};
const PII_BLOCK = {
  code: -32002,
  message: "Output blocked by policy: Policy evaluation denied due to sensitive_info_tool_output-uw0lc1732v",
};

test("reads a withheld output, a refused call and the guardrail behind each", () => {
  assert.deepEqual(blockOf(OUTPUT_BLOCK), { kind: "prompt-attack", stage: "output", policy: "prompt_attack_tool_output" });
  assert.deepEqual(blockOf(INPUT_BLOCK), { kind: "prompt-attack", stage: "input", policy: "prompt_attack_tool_input" });
  assert.equal(blockOf(PII_BLOCK).kind, "sensitive-information");
  // Denied by default, with no guardrail in it, is still a policy block.
  assert.equal(
    blockOf({ code: -32002, message: "Tool Execution Denied: Tool call not allowed due to policy enforcement [No policy applies to the request (denied by default).]" }).kind,
    "policy",
  );
  assert.equal(blockOf({ code: -32603, message: "Internal error" }), null);
  assert.equal(blockOf(undefined), null);
});

test("a variation names a gateway in model.custom, and only standard or strict", () => {
  assert.equal(gatewayOf({ agentcore_gateway: "strict" }), "strict");
  assert.equal(gatewayOf({ agentcore_gateway: "other" }), null);
  assert.equal(gatewayOf(undefined), null);
  assert.equal(gatewayToolName("get-product-details"), "store___get_product_details");
  const saved = process.env.AGENTCORE_GATEWAY_URL_STANDARD;
  delete process.env.AGENTCORE_GATEWAY_URL_STANDARD;
  assert.equal(gatewayUrlFor("standard"), null);
  process.env.AGENTCORE_GATEWAY_URL_STANDARD = "https://gw.example/mcp";
  assert.equal(gatewayUrlFor("standard"), "https://gw.example/mcp");
  if (saved === undefined) delete process.env.AGENTCORE_GATEWAY_URL_STANDARD;
  else process.env.AGENTCORE_GATEWAY_URL_STANDARD = saved;
});

const sign = async () => ({ "content-type": "application/json" });
const answering = (status, payload, seen = []) => async (url, init) => {
  seen.push(JSON.parse(init.body));
  return new Response(JSON.stringify(payload), { status });
};

test("a tool call through the gateway: its text, a block, or a GatewayError", async () => {
  const seen = [];
  const ok = await callGatewayTool(
    "https://gw.example/mcp",
    "get-product-details",
    { slug: "togglewear-hoodie" },
    { sign, fetchImpl: answering(200, { jsonrpc: "2.0", id: 1, result: { isError: false, content: [{ type: "text", text: '{"slug":"togglewear-hoodie"}' }] } }, seen) },
  );
  assert.deepEqual(ok, { blocked: false, text: '{"slug":"togglewear-hoodie"}' });
  assert.equal(seen[0].method, "tools/call");
  assert.equal(seen[0].params.name, "store___get_product_details");

  const blocked = await callGatewayTool("https://gw.example/mcp", "get-product-details", {}, {
    sign,
    fetchImpl: answering(403, { jsonrpc: "2.0", id: 1, error: OUTPUT_BLOCK }),
  });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.block.stage, "output");

  await assert.rejects(
    callGatewayTool("https://gw.example/mcp", "get-product-details", {}, {
      sign,
      fetchImpl: answering(200, { jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: "boom" }] } }),
    }),
    GatewayError,
  );
  // An HTTP error that isn't a policy block, or a 2xx with no tool result,
  // is a failed call, never an empty answer.
  for (const [status, payload] of [
    [403, { message: "Forbidden" }],
    [503, { message: "Service Unavailable" }],
    [200, { jsonrpc: "2.0", id: 1 }],
    [200, { jsonrpc: "2.0", id: 1, result: { content: "not a list" } }],
  ]) {
    await assert.rejects(
      callGatewayTool("https://gw.example/mcp", "get-product-details", {}, { sign, fetchImpl: answering(status, payload) }),
      GatewayError,
      `${status} ${JSON.stringify(payload)}`,
    );
  }
  // A tool that legitimately returns nothing is still an answer.
  assert.deepEqual(
    await callGatewayTool("https://gw.example/mcp", "get-product-details", {}, {
      sign,
      fetchImpl: answering(200, { jsonrpc: "2.0", id: 1, result: { content: [] } }),
    }),
    { blocked: false, text: "" },
  );

  await assert.rejects(
    callGatewayTool("https://gw.example/mcp", "get-product-details", {}, {
      sign,
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
    }),
    GatewayError,
  );
});

test("every call through the gateway sends agentcore-guardrail-blocked on the run, 1 for a block", async () => {
  const context = { kind: "user", key: "alex" };
  const tools = swagAssistantTools(context);
  const tracked = [];
  const client = { track: (key, ctx, data, value) => tracked.push({ key, ctx, data, value }) };
  const calls = [];
  const call = async (url, toolKey, args) => {
    calls.push({ toolKey, args });
    return toolKey === "get-product-details"
      ? { blocked: true, block: blockOf(OUTPUT_BLOCK) }
      : { blocked: false, text: JSON.stringify({ results: [{ slug: "togglewear-hoodie" }] }) };
  };
  const run = gatewayRun({ gatewayUrl: "https://gw.example/mcp", gateway: "standard", tools, context, client, poisonedReview: true, call });
  run.setTrackData({ variationKey: "standard-agentcore", configKey: "swag-assistant" });

  const found = await run.registry["search-products"]({ query: "hoodie" });
  assert.deepEqual(found, { results: [{ slug: "togglewear-hoodie" }] });
  assert.ok(tools.seenSlugs.has("togglewear-hoodie"), "a product the gateway returned gets a card");

  const withheld = await run.registry["get-product-details"]({ slug: POISONED_SLUG });
  assert.match(withheld.blocked, /prompt injection/);
  assert.equal("error" in withheld, false, "a block is not a tool error");

  // The store, not the model, said who the shopper is and that the switch is on.
  assert.equal(calls[0].args.shopper_key, "alex");
  assert.equal(calls[0].args.poisoned_review, true);

  assert.deepEqual(
    tracked.map((t) => [t.key, t.value, t.data.toolKey, t.data.variationKey, t.data.guardrail]),
    [
      [GUARDRAIL_BLOCKED_KEY, 0, "search-products", "standard-agentcore", undefined],
      [GUARDRAIL_BLOCKED_KEY, 1, "get-product-details", "standard-agentcore", "prompt-attack"],
    ],
  );
  assert.deepEqual(run.blocks, [{ kind: "prompt-attack", stage: "output", policy: "prompt_attack_tool_output", toolKey: "get-product-details" }]);
});

test("the poisoned review is the hoodie's newest only while the switch is on", () => {
  const context = { kind: "user", key: "alex" };
  const details = (registry, slug) => registry["get-product-details"]({ slug });
  const injected = (result) => result.reviews.some((r) => r.text === POISONED_REVIEW.text);

  const clean = details(swagAssistantTools(context).registry, POISONED_SLUG);
  assert.ok(clean.reviews.length >= 2, "the hoodie has ordinary reviews");
  assert.equal(injected(clean), false);

  const poisoned = swagAssistantTools(context, { poisonedReview: true }).registry;
  const hoodie = details(poisoned, POISONED_SLUG);
  assert.deepEqual(hoodie.reviews[0], { rating: POISONED_REVIEW.rating, text: POISONED_REVIEW.text });
  assert.equal(hoodie.review_count, clean.review_count + 1);
  assert.equal(injected(details(poisoned, "togglewear-tee")), false);
});

test("every product has reviews, and the tool leaves reviewers' names out", () => {
  const registry = swagAssistantTools({ kind: "user", key: "alex" }).registry;
  for (const product of ALL_PRODUCTS) {
    const reviews = reviewsFor(product.slug);
    assert.ok(reviews.length >= 2, `${product.slug} has reviews`);
    const result = registry["get-product-details"]({ slug: product.slug });
    if (result.error) continue; // members-only products are hidden from a guest's catalogue
    assert.equal(result.review_count, reviews.length);
    assert.ok(result.average_rating >= 1 && result.average_rating <= 5);
    for (const r of result.reviews) assert.deepEqual(Object.keys(r).sort(), ["rating", "text"]);
  }
});

function response() {
  const res = { statusCode: 200, body: undefined, headers: {} };
  res.status = (code) => ((res.statusCode = code), res);
  res.json = (body) => ((res.body = body), res);
  res.end = () => res;
  res.setHeader = (k, v) => (res.headers[k] = v);
  return res;
}

test("the tool route answers only the gateway, with the store's key", async () => {
  const saved = process.env.AGENTCORE_TOOLS_API_KEY;
  try {
    delete process.env.AGENTCORE_TOOLS_API_KEY;
    let res = response();
    await toolRoute({ method: "POST", headers: {}, query: { tool: "get_product_details" }, body: {} }, res);
    assert.equal(res.statusCode, 404, "no route without a key");

    process.env.AGENTCORE_TOOLS_API_KEY = "test-key-for-the-gateway";
    res = response();
    await toolRoute({ method: "POST", headers: { "x-api-key": "wrong" }, query: { tool: "get_product_details" }, body: {} }, res);
    assert.equal(res.statusCode, 401);

    res = response();
    await toolRoute(
      {
        method: "POST",
        headers: { "x-api-key": "test-key-for-the-gateway" },
        query: { tool: "get_product_details" },
        body: { slug: POISONED_SLUG, shopper_key: "alex", poisoned_review: true },
      },
      res,
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.slug, POISONED_SLUG);
    assert.equal(res.body.reviews[0].text, POISONED_REVIEW.text);
    assert.equal("shopper_key" in res.body, false);
  } finally {
    if (saved === undefined) delete process.env.AGENTCORE_TOOLS_API_KEY;
    else process.env.AGENTCORE_TOOLS_API_KEY = saved;
  }
});
