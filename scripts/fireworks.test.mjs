// Checks that a variation on a Fireworks model config builds a Fireworks
// model, is traced as Fireworks, and is named readably in the chat header.
// Nothing is sent to Fireworks: the model is only built, so a placeholder
// key is enough. With the other tests:
//
//   npm test
//
// or on its own:
//
//   node --no-warnings --test scripts/fireworks.test.mjs
import "./tool-call-errors-register.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";

const { langChainModel, langChainProvider, telemetryProvider } = await import("../lib/langchainModel.ts");
const { servedByFor } = await import("../lib/swagAssistant.ts");

// What the AI SDK hands a route for a variation on LaunchDarkly's Fireworks
// model config: the catalog's provider name, and Fireworks' model id.
const fireworks = {
  provider: { name: "Fireworks AI" },
  model: { name: "accounts/fireworks/models/glm-5p3-flash", parameters: { maxTokens: 300 } },
};
const bedrock = {
  provider: { name: "Bedrock" },
  model: { name: "us.amazon.nova-2-lite-v1:0" },
};

test("the catalog's provider names map to LangChain's", () => {
  assert.equal(langChainProvider(fireworks), "fireworks");
  assert.equal(langChainProvider(bedrock), "bedrock");
});

test("the trace names the provider as OpenTelemetry does", () => {
  assert.equal(telemetryProvider(fireworks), "fireworks");
  assert.equal(telemetryProvider(bedrock), "aws.bedrock");
});

test("a Fireworks variation builds LangChain's Fireworks model, with its parameters", async () => {
  const saved = process.env.FIREWORKS_API_KEY;
  process.env.FIREWORKS_API_KEY = "placeholder";
  try {
    // initChatModel hands back a wrapper that builds the provider's model
    // when first called; this is the model it builds.
    const model = await (await langChainModel(fireworks))._getModelInstance();
    assert.equal(model.constructor.name, "ChatFireworks");
    assert.equal(model.model, "accounts/fireworks/models/glm-5p3-flash");
    assert.equal(model.maxTokens, 300);
    assert.equal(typeof model.bindTools, "function");
  } finally {
    if (saved === undefined) delete process.env.FIREWORKS_API_KEY;
    else process.env.FIREWORKS_API_KEY = saved;
  }
});

test("the chat header names Fireworks models readably", () => {
  assert.equal(servedByFor("fireworks", "accounts/fireworks/models/glm-5p3-flash").model, "GLM 5.3 Flash");
  assert.equal(servedByFor("fireworks", "accounts/fireworks/models/kimi-k2p6").model, "Kimi K2.6");
  assert.equal(servedByFor("fireworks-glm-flash", "x").variation, "Fireworks GLM Flash");
  // A version written -v4 is part of the name, not Bedrock's -v1:0 suffix.
  assert.equal(servedByFor("x", "accounts/fireworks/models/deepseek-v4-pro").model, "DeepSeek V4 Pro");
  assert.equal(servedByFor("fireworks-deepseek-v4-pro", "x").variation, "Fireworks DeepSeek V4 Pro");
  assert.equal(servedByFor("fireworks-kimi-concierge", "x").variation, "Fireworks Kimi Concierge");
  assert.equal(servedByFor("x", "accounts/fireworks/models/deepseek-v4-flash").model, "DeepSeek V4 Flash");
  // OpenAI's open model is written GPT-OSS, and its size is part of its name.
  assert.equal(servedByFor("x", "accounts/fireworks/models/gpt-oss-120b").model, "GPT-OSS 120B");
  assert.equal(servedByFor("fireworks-gpt-oss-concierge", "x").variation, "Fireworks GPT-OSS Concierge");
  // The open models the comparison runs on.
  assert.equal(servedByFor("x", "accounts/fireworks/models/kimi-k3").model, "Kimi K3");
  assert.equal(servedByFor("x", "accounts/fireworks/models/deepseek-v4p1-flash").model, "DeepSeek V4.1 Flash");
  assert.equal(servedByFor("x", "accounts/fireworks/models/glm-5p3").model, "GLM 5.3");
  // A mixture of experts' active size, a3b, is no more its name than 30b.
  assert.equal(servedByFor("x", "accounts/fireworks/models/nemotron-lightning-3p5-30b-a3b").model, "Nemotron Lightning 3.5");
});

test("the Bedrock names the header already showed are unchanged", () => {
  assert.equal(servedByFor("standard", "us.amazon.nova-2-lite-v1:0").model, "Nova 2 Lite");
  assert.equal(servedByFor("x", "us.anthropic.claude-haiku-4-5-20251001-v1:0").model, "Claude Haiku 4.5");
  assert.equal(servedByFor("x", "us.anthropic.claude-sonnet-4-6").model, "Claude Sonnet 4.6");
  assert.equal(servedByFor("x", "us.meta.llama4-maverick-17b-instruct-v1:0").model, "Llama 4 Maverick");
  assert.equal(servedByFor("member-concierge", "x").variation, "Member Concierge");
});
