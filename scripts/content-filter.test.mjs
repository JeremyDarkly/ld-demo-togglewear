// Checks the token counts the store reads from a model's response, reasoning
// tokens included, and the ai-content-filtered event a filtered response
// sends. The Bedrock responses are run through @langchain/aws's own
// ChatBedrockConverse, on a stub AWS client, so the usage_metadata and
// response_metadata are the ones LangChain builds from Converse. No
// LaunchDarkly or AWS credentials needed. With the other tests:
//
//   npm test
//
// or on its own:
//
//   node --no-warnings --test scripts/content-filter.test.mjs
import "./tool-call-errors-register.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { INVALID_SPAN_CONTEXT, trace } from "@opentelemetry/api";
import { AIMessage } from "@langchain/core/messages";
import { ChatBedrockConverse } from "@langchain/aws";

const { usageOf, contentFilterOf } = await import("../lib/langchainModel.ts");

// What Converse answers, as the AWS SDK hands it back.
function converse({ stopReason = "end_turn", usage, additionalModelResponseFields, content }) {
  return {
    $metadata: { requestId: "request-1" },
    output: { message: { role: "assistant", content: content ?? [{ text: "Here is what I found." }] } },
    stopReason,
    usage,
    ...(additionalModelResponseFields && { additionalModelResponseFields }),
    metrics: { latencyMs: 100 },
  };
}

// The response LangChain makes of it.
async function bedrock(response) {
  const model = new ChatBedrockConverse({
    model: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
    region: "us-east-1",
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
    client: { send: async () => response },
  });
  return model.invoke("question");
}

test("Bedrock, no reasoning: the counts as Converse gives them", async () => {
  const response = await bedrock(converse({ usage: { inputTokens: 30, outputTokens: 628, totalTokens: 658 } }));
  assert.deepEqual(usageOf(response), { total: 658, input: 30, output: 628 });
  assert.equal(contentFilterOf(response), undefined);
});

// A model whose thinking tokens are already in outputTokens, as the total
// shows: not counted again.
test("Bedrock, thinking tokens already in outputTokens: not counted twice", async () => {
  const response = await bedrock(
    converse({
      usage: { inputTokens: 40, outputTokens: 300, totalTokens: 340 },
      additionalModelResponseFields: { usage: { output_tokens_details: { thinking_tokens: 250 } } },
    }),
  );
  assert.deepEqual(response.usage_metadata.output_token_details, { reasoning: 250 });
  assert.deepEqual(usageOf(response), { total: 340, input: 40, output: 300 });
});

// One that reports them outside outputTokens, inside its total.
test("Bedrock, thinking tokens outside outputTokens: counted as output", async () => {
  const response = await bedrock(
    converse({
      usage: { inputTokens: 40, outputTokens: 50, totalTokens: 340 },
      additionalModelResponseFields: { usage: { output_tokens_details: { thinking_tokens: 250 } } },
    }),
  );
  assert.deepEqual(usageOf(response), { total: 340, input: 40, output: 300 });
});

// Prompt caching: LangChain adds the cached tokens to input_tokens. Whether
// or not Converse's totalTokens counts them, no reasoning is invented.
test("Bedrock, cached input and no reasoning: output unchanged", async () => {
  const response = await bedrock(
    converse({ usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30, cacheReadInputTokens: 500 } }),
  );
  assert.deepEqual(usageOf(response), { total: 30, input: 510, output: 20 });
});

// The shapes LangChain's OpenAI-compatible models give, for the providers
// #27 would add.
const usage = (u) => new AIMessage({ content: "ok", usage_metadata: u });

test("reasoning inside output_tokens (OpenAI): not counted twice", () => {
  const response = usage({ input_tokens: 10, output_tokens: 200, total_tokens: 210, output_token_details: { reasoning: 150 } });
  assert.deepEqual(usageOf(response), { total: 210, input: 10, output: 200 });
});

test("reasoning outside output_tokens: counted as output", () => {
  const response = usage({ input_tokens: 11, output_tokens: 1, total_tokens: 109, output_token_details: { reasoning: 97 } });
  assert.deepEqual(usageOf(response), { total: 109, input: 11, output: 98 });
});

test("reasoning larger than the total's gap: capped at the total", () => {
  const response = usage({ input_tokens: 11, output_tokens: 1, total_tokens: 112, output_token_details: { reasoning: 149 } });
  assert.deepEqual(usageOf(response), { total: 112, input: 11, output: 101 });
});

test("no usage: none", () => {
  assert.equal(usageOf(new AIMessage("ok")), undefined);
});

test("Bedrock's filter and guardrail stop reasons are filtered; the others are not", async () => {
  const usage = { inputTokens: 30, outputTokens: 0, totalTokens: 30 };
  for (const stopReason of ["content_filtered", "guardrail_intervened"]) {
    const response = await bedrock(converse({ stopReason, usage, content: [{ text: "" }] }));
    assert.equal(contentFilterOf(response), stopReason);
  }
  for (const stopReason of ["end_turn", "tool_use", "max_tokens", "stop_sequence"]) {
    assert.equal(contentFilterOf(await bedrock(converse({ stopReason, usage }))), undefined, stopReason);
  }
});

test("finish_reason content_filter (OpenAI and Azure) is filtered; stop is not", () => {
  const reply = (finish_reason) => new AIMessage({ content: "", response_metadata: { finish_reason } });
  assert.equal(contentFilterOf(reply("content_filter")), "content_filter");
  assert.equal(contentFilterOf(reply("stop")), undefined);
});

// The Swag Assistant's loop through the AI SDK, on a stub LaunchDarkly
// client, with a model that calls a tool, then has its reply filtered: the
// run is a generation error, sends ai-content-filtered 1, and spends the
// tokens of both calls, all on the same run.
const { initClient, config: aiConfig } = await import("@launchdarkly/ai-node");
const { storeHandlers, runTrackDataOf, toolFunctions, ContentFiltered, UnusableAnswer } = await import("../lib/aiServer.ts");
const { converse: swagConverse } = await import("../pages/api/swag-assistant/index.ts");
const { swagAssistantTools } = await import("../lib/swagAssistantTools.ts");
const { startAgentRun } = await import("../lib/llmTrace.ts");
const { toolCallReporter } = await import("../lib/toolCallErrors.ts");

const context = { kind: "user", key: "guest", anonymous: true };
const sent = [];
const track = (key, ctx, data, value) => sent.push({ key, ctx, data, value });
let served;
await initClient({ variation: async () => served, track, flush: async () => {}, close: () => {} });

test("a filtered reply: ai-content-filtered 1, generation:error, the run's tokens", async () => {
  served = {
    _ldMeta: { enabled: true, variationKey: "standard", version: 3, mode: "completion" },
    provider: { name: "bedrock" },
    model: { name: "scripted" },
    tools: { "search-products": { type: "function", name: "search-products", parameters: { type: "object", properties: {} } } },
    messages: [{ role: "system", content: "Help." }],
  };
  const replies = [
    new AIMessage({
      content: "",
      tool_calls: [{ id: "call-0", type: "tool_call", name: "search-products", args: { query: "cap" } }],
      usage_metadata: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
      response_metadata: { stopReason: "tool_use" },
    }),
    new AIMessage({
      content: "",
      usage_metadata: { input_tokens: 150, output_tokens: 0, total_tokens: 150 },
      response_metadata: { stopReason: "guardrail_intervened" },
    }),
  ];
  const model = { invoke: async () => replies.shift(), bindTools: () => model };
  globalThis.scriptedModel = model;

  const tools = swagAssistantTools(context);
  const agentRun = startAgentRun(trace.wrapSpanContext(INVALID_SPAN_CONTEXT), "check", "Swag Assistant", "", "question");
  const handler = storeHandlers(async (config, _input, toolHandlers = {}, vars) => {
    const trackData = runTrackDataOf(vars);
    const result = await swagConverse(
      config,
      [],
      "question",
      tools,
      agentRun,
      toolCallReporter({ track }, context, trackData),
      toolFunctions(toolHandlers, tools.registry, context, trackData),
    );
    return { output: result.content, usage: result.metrics.tokens };
  });

  sent.length = 0;
  const thrown = await aiConfig({ key: "swag-assistant", handler, toolHandlers: tools.registry, skipJudges: true })
    .invoke("question", context)
    .then(() => null, (err) => err);
  assert.ok(thrown instanceof ContentFiltered, String(thrown));
  assert.ok(thrown instanceof UnusableAnswer);
  assert.equal(thrown.reason, "guardrail_intervened");

  const run = sent.filter((s) => !s.key.startsWith("$ld:ai:sdk:") && s.key !== "$ld:ai:tool_call" && s.key !== "ai-tool-call-error");
  assert.deepEqual(
    run.map((s) => [s.key, s.value]),
    [
      ["ai-content-filtered", 1],
      ["$ld:ai:tokens:total", 270],
      ["$ld:ai:tokens:input", 250],
      ["$ld:ai:tokens:output", 20],
      ["$ld:ai:duration:total", run[4].value],
      ["$ld:ai:generation:error", 1],
    ],
  );
  assert.equal(new Set(sent.filter((s) => !s.key.startsWith("$ld:ai:sdk:")).map((s) => s.data.runId)).size, 1);
  assert.equal(run[0].data.variationKey, "standard");
  assert.equal(run[0].data.configKey, "swag-assistant");
  assert.deepEqual(run[0].ctx, context);
});

test("an unfiltered reply sends no ai-content-filtered", async () => {
  globalThis.scriptedModel = {
    invoke: async () => new AIMessage({ content: "Hello.", response_metadata: { stopReason: "end_turn" } }),
    bindTools() { return this; },
  };
  const tools = swagAssistantTools(context);
  const agentRun = startAgentRun(trace.wrapSpanContext(INVALID_SPAN_CONTEXT), "check", "Swag Assistant", "", "question");
  const handler = storeHandlers(async (config, _input, toolHandlers = {}, vars) => {
    const trackData = runTrackDataOf(vars);
    const result = await swagConverse(
      { ...config, tools: {} },
      [],
      "question",
      tools,
      agentRun,
      toolCallReporter({ track }, context, trackData),
      toolFunctions(toolHandlers, tools.registry, context, trackData),
    );
    return { output: result.content, usage: result.metrics.tokens };
  });
  sent.length = 0;
  await aiConfig({ key: "swag-assistant", handler, skipJudges: true }).invoke("question", context);
  assert.equal(sent.filter((s) => s.key === "ai-content-filtered").length, 0);
  assert.equal(sent.filter((s) => s.key === "$ld:ai:generation:success").length, 1);
});
