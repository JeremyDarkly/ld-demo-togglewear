// Checks that a variation on an Azure AI Foundry model config builds
// LangChain's OpenAI model on the resource's v1 route, is traced as Azure
// OpenAI, names the model its deployment runs in the chat header, and that a
// reply Azure's content filter withheld is read as filtered. Azure is never
// called: fetch is stubbed, so placeholder credentials are enough. With the
// other tests:
//
//   npm test
//
// or on its own:
//
//   node --no-warnings --test scripts/azure-foundry.test.mjs
import "./tool-call-errors-register.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { INVALID_SPAN_CONTEXT, trace } from "@opentelemetry/api";

const { azureFoundryBaseUrl, contentFilterOf, isAzureFoundry, langChainModel, langChainProvider, telemetryProvider } =
  await import("../lib/langchainModel.ts");
const { ContentFiltered } = await import("../lib/aiServer.ts");
const { startAgentRun } = await import("../lib/llmTrace.ts");
const { baseModelOf, servedByFor } = await import("../lib/swagAssistant.ts");

// What the AI SDK hands a route for a variation on the project's Foundry
// model config (demo_resources.py): its free-text provider, the deployment's
// name as the model name, and the model the deployment runs as baseModel.
const foundry = {
  provider: { name: "Azure AI Foundry" },
  model: {
    name: "swag-deployment-01",
    parameters: { maxTokens: 300, temperature: 0.2 },
    custom: { baseModel: "gpt-4.1-mini" },
  },
};
const bedrock = { provider: { name: "Bedrock" }, model: { name: "us.amazon.nova-2-lite-v1:0" } };

const ENV = ["AZURE_FOUNDRY_ENDPOINT", "AZURE_FOUNDRY_API_KEY"];

async function withEnv(values, fn) {
  const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) {
    if (values[k] === undefined) delete process.env[k];
    else process.env[k] = values[k];
  }
  try {
    return await fn();
  } finally {
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const credentials = { AZURE_FOUNDRY_ENDPOINT: "https://example.services.ai.azure.com", AZURE_FOUNDRY_API_KEY: "placeholder" };

// initChatModel hands back a wrapper that builds the provider's model when
// first called; this is the model it builds.
async function built(config) {
  return (await langChainModel(config))._getModelInstance();
}

test("every Foundry provider name is reached with LangChain's OpenAI model", () => {
  for (const name of ["Azure AI Foundry", "azure", "Azure OpenAI", "Foundry"]) {
    assert.ok(isAzureFoundry({ provider: { name } }), name);
    assert.equal(langChainProvider({ provider: { name } }), "openai");
  }
  assert.equal(isAzureFoundry(bedrock), false);
  assert.equal(langChainProvider(bedrock), "bedrock");
});

test("the trace names Azure as OpenTelemetry does", () => {
  assert.equal(telemetryProvider(foundry), "azure.ai.openai");
  assert.equal(telemetryProvider(bedrock), "aws.bedrock");
});

test("the v1 base URL, from a bare host or a URL pasted from the portal", () => {
  const v1 = "https://example.services.ai.azure.com/openai/v1/";
  assert.equal(azureFoundryBaseUrl("https://example.services.ai.azure.com"), v1);
  assert.equal(azureFoundryBaseUrl(" https://example.services.ai.azure.com/ "), v1);
  assert.equal(azureFoundryBaseUrl("https://example.services.ai.azure.com/openai/v1/chat/completions"), v1);
  assert.equal(
    azureFoundryBaseUrl("https://example.openai.azure.com/openai/deployments/d/chat/completions?api-version=2025-04-01-preview"),
    "https://example.openai.azure.com/openai/v1/",
  );
  assert.throws(() => azureFoundryBaseUrl("example.services.ai.azure.com"), /AZURE_FOUNDRY_ENDPOINT is not a URL/);
});

test("a Foundry variation builds ChatOpenAI on the v1 route, with the deployment and its parameters", async () => {
  await withEnv(
    { ...credentials, AZURE_FOUNDRY_ENDPOINT: "https://example.services.ai.azure.com/openai/v1/chat/completions" },
    async () => {
      const model = await built(foundry);
      assert.equal(model.constructor.name, "ChatOpenAI");
      assert.equal(model.model, "swag-deployment-01");
      assert.equal(model.maxTokens, 300);
      assert.equal(model.temperature, 0.2);
      assert.equal(model.apiKey, "placeholder");
      assert.equal(model.clientConfig.baseURL, "https://example.services.ai.azure.com/openai/v1/");
      assert.equal(model.useResponsesApi, false);
      assert.equal(typeof model.bindTools, "function");
    },
  );
});

test("without the Azure variables, the error names the missing ones", async () => {
  await withEnv({}, () =>
    assert.rejects(langChainModel(foundry), /and AZURE_FOUNDRY_ENDPOINT and AZURE_FOUNDRY_API_KEY are not set/),
  );
  await withEnv({ AZURE_FOUNDRY_ENDPOINT: credentials.AZURE_FOUNDRY_ENDPOINT }, () =>
    assert.rejects(langChainModel(foundry), (err) => /, and AZURE_FOUNDRY_API_KEY is not set/.test(err.message)),
  );
});

// A chat completion as Azure answers one whose reply its content filter
// withheld: finish_reason content_filter, with the filter's results.
function completion(finishReason, content) {
  return {
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 1765200000,
    model: "gpt-4.1-mini-2025-04-14",
    choices: [{
      index: 0,
      finish_reason: finishReason,
      message: { role: "assistant", content },
      content_filter_results: finishReason === "content_filter" ? { violence: { filtered: true, severity: "high" } } : {},
    }],
    usage: { prompt_tokens: 120, completion_tokens: 4, total_tokens: 124 },
  };
}

async function withFetch(body, fn) {
  const requests = [];
  const saved = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(init?.body ?? "{}") });
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    return await fn(requests);
  } finally {
    globalThis.fetch = saved;
  }
}

test("a reply Azure's content filter withheld reaches the store as content_filter", async () => {
  await withEnv(credentials, () =>
    withFetch(completion("content_filter", null), async (requests) => {
      const response = await (await langChainModel(foundry)).invoke("question");
      assert.equal(contentFilterOf(response), "content_filter");
      assert.equal(requests.length, 1);
      assert.equal(requests[0].url, "https://example.services.ai.azure.com/openai/v1/chat/completions");
      assert.equal(requests[0].headers.get("authorization"), "Bearer placeholder");
      assert.equal(requests[0].body.model, "swag-deployment-01");
      assert.equal(requests[0].body.max_tokens, 300);
    }),
  );
});

test("an answered reply is not read as filtered", async () => {
  await withEnv(credentials, () =>
    withFetch(completion("stop", "Our Toggle hoodie runs true to size."), async () => {
      const response = await (await langChainModel(foundry)).invoke("question");
      assert.equal(contentFilterOf(response), undefined);
    }),
  );
});

test("the trace throws a filtered Azure reply as ContentFiltered", async () => {
  await withEnv(credentials, () =>
    withFetch(completion("content_filter", null), async () => {
      const llm = await langChainModel(foundry);
      const agentRun = startAgentRun(trace.wrapSpanContext(INVALID_SPAN_CONTEXT), "check", "Swag Assistant", "", "question");
      const thrown = await agentRun
        .modelCall(foundry.model.name, ["question"], async () => ({ response: await llm.invoke("question") }),
          telemetryProvider(foundry), baseModelOf(foundry.model))
        .then(() => null, (err) => err);
      assert.ok(thrown instanceof ContentFiltered, String(thrown));
      assert.equal(thrown.reason, "content_filter");
    }),
  );
});

test("the chat header names the model the deployment runs, not the deployment", () => {
  assert.equal(baseModelOf(foundry.model), "gpt-4.1-mini");
  assert.equal(servedByFor("azure-foundry", baseModelOf(foundry.model)).model, "GPT-4.1 Mini");
  assert.equal(servedByFor("azure-foundry", "x").variation, "Azure Foundry");
  // Without baseModel, the deployment's name is all there is.
  assert.equal(baseModelOf({ name: "swag-deployment-01" }), "swag-deployment-01");
  assert.equal(baseModelOf({ name: "swag-deployment-01", custom: { baseModel: " " } }), "swag-deployment-01");
  assert.equal(baseModelOf(bedrock.model), "us.amazon.nova-2-lite-v1:0");
});
