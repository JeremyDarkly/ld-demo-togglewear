import { initChatModel } from "langchain/chat_models/universal";
import { tool, type StructuredToolInterface } from "@langchain/core/tools";
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  type BaseMessage,
} from "@langchain/core/messages";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  parseTemplate,
  type AiConfigRep,
  type ConfigMessage,
  type TokenUsage,
} from "@launchdarkly/ai-node";

// What the legacy LangChain provider (@launchdarkly/server-sdk-ai-langchain)
// did for the store's own model loops, which the 1.0 SDK no longer exports:
// build the variation's model, read a response's token counts, turn the
// variation's tool definitions into LangChain tools, and fill in its prompt.
// The 1.0 LangChain handler does all of this inside its own loop, which
// cannot force a first tool call, ask again for an unsourced price or answer
// in a schema from code, so the routes that need those keep their own loop
// and use these.

// The variation's model, as the legacy createLangChainModel built it: the
// provider's LangChain chat model, given the variation's parameters, less
// any tools, which are bound separately.
export async function langChainModel(config: AiConfigRep): Promise<BaseChatModel> {
  const parameters = { ...(config.model?.parameters ?? {}) };
  delete parameters.tools;
  return (await initChatModel(config.model?.name ?? "", {
    ...parameters,
    ...(isAzureFoundry(config) && azureFoundryClient()),
    modelProvider: langChainProvider(config),
  })) as unknown as BaseChatModel;
}

// Azure AI Foundry is in no catalog, so its model config is the project's
// own, with the free-text provider "Azure AI Foundry" (demo_resources.py);
// the other names are ones a hand-made model config might use. Its model
// name is the Foundry deployment's name, not the model's.
const AZURE_FOUNDRY_PROVIDERS = new Set(["azure ai foundry", "azure", "azure openai", "foundry"]);

export function isAzureFoundry(config: Pick<AiConfigRep, "provider">): boolean {
  return AZURE_FOUNDRY_PROVIDERS.has((config.provider?.name ?? "").toLowerCase());
}

// A Foundry resource serves every deployment, OpenAI's models and others'
// alike, on its OpenAI-compatible v1 route, which needs no api-version, so
// LangChain's OpenAI model reaches it with the resource's key. The endpoint
// can be pasted from the portal as a full request URL, so only its scheme
// and host are kept.
export function azureFoundryBaseUrl(endpoint: string): string {
  let url: URL;
  try {
    url = new URL(endpoint.trim());
  } catch {
    throw new Error(`AZURE_FOUNDRY_ENDPOINT is not a URL: ${JSON.stringify(endpoint)}`);
  }
  return `${url.protocol}//${url.host}/openai/v1/`;
}

function azureFoundryClient() {
  const endpoint = process.env.AZURE_FOUNDRY_ENDPOINT;
  const apiKey = process.env.AZURE_FOUNDRY_API_KEY;
  if (!endpoint || !apiKey) {
    const missing = [!endpoint && "AZURE_FOUNDRY_ENDPOINT", !apiKey && "AZURE_FOUNDRY_API_KEY"].filter(Boolean);
    throw new Error(
      `An Azure AI Foundry variation needs AZURE_FOUNDRY_ENDPOINT and AZURE_FOUNDRY_API_KEY, and ${missing.join(" and ")} ` +
        `${missing.length > 1 ? "are" : "is"} not set`,
    );
  }
  // Chat Completions rather than the Responses API, which only some of the
  // models Foundry serves take.
  return { apiKey, configuration: { baseURL: azureFoundryBaseUrl(endpoint) }, useResponsesApi: false };
}

// LaunchDarkly's model catalog names some providers for people to read, and
// a variation's provider is its model config's: "Fireworks AI", which
// LangChain knows as "fireworks". Bedrock's is already LangChain's id, and
// a Foundry deployment is reached with LangChain's OpenAI model.
const LANGCHAIN_PROVIDERS: Record<string, string> = { "fireworks ai": "fireworks" };

export function langChainProvider(config: Pick<AiConfigRep, "provider">): string {
  if (isAzureFoundry(config)) return "openai";
  const name = (config.provider?.name ?? "").toLowerCase();
  return LANGCHAIN_PROVIDERS[name] ?? name;
}

// Who serves the model, as the OpenTelemetry generative AI conventions name
// it, for the conversation trace (lib/llmTrace.ts). The conventions list
// Bedrock as aws.bedrock and have no name for Fireworks, so it goes by
// LangChain's. A Foundry deployment is called on the Azure OpenAI v1 API,
// which they name azure.ai.openai, whichever company's model it runs.
const TELEMETRY_PROVIDERS: Record<string, string> = { bedrock: "aws.bedrock" };

export function telemetryProvider(config: Pick<AiConfigRep, "provider">): string {
  if (isAzureFoundry(config)) return "azure.ai.openai";
  const provider = langChainProvider(config);
  return TELEMETRY_PROVIDERS[provider] ?? provider;
}

// A response's token counts. Reasoning tokens are billed as output, and
// many providers already count them in output_tokens (OpenAI's reasoning
// models do), so total is input plus output.
// One that reports them outside output_tokens leaves a gap between its
// total_tokens and input plus output; reasoning counts as output only up to
// that gap, so it is never counted twice. total stays the provider's.
export function usageOf(response: AIMessage): TokenUsage | undefined {
  const usage = response?.usage_metadata;
  if (!usage) return undefined;
  const reasoning = usage.output_token_details?.reasoning ?? 0;
  const uncounted = usage.total_tokens - usage.input_tokens - usage.output_tokens;
  const output = usage.output_tokens + (reasoning > 0 && uncounted > 0 ? Math.min(reasoning, uncounted) : 0);
  return { total: usage.total_tokens, input: usage.input_tokens, output };
}

// Why a content filter withheld a response, or undefined when none did.
// Bedrock's Converse API gives its stop reason as stopReason:
// content_filtered for the model's own filter and guardrail_intervened for a
// guardrail. OpenAI and Azure, and LangChain's streamed Bedrock chunks, give
// finish_reason content_filter.
const FILTERED_STOP_REASONS = new Set(["content_filtered", "guardrail_intervened", "content_filter"]);

export function contentFilterOf(response: AIMessage): string | undefined {
  const metadata = (response?.response_metadata ?? {}) as Record<string, unknown>;
  const reason = metadata.stopReason ?? metadata.finish_reason;
  return typeof reason === "string" && FILTERED_STOP_REASONS.has(reason) ? reason : undefined;
}

type ToolDefinition = { name: string; description?: string; parameters?: Record<string, unknown> };

// The tools attached to the variation. 1.0 reads only a top-level tools map;
// the legacy SDK also read model.parameters.tools, which is where the store's
// variations carried them, so both are read here.
export function toolDefinitions(config: AiConfigRep): ToolDefinition[] {
  if (config.tools && Object.keys(config.tools).length) {
    return Object.entries(config.tools).map(([name, t]) => ({ ...t, name }));
  }
  const legacy = config.model?.parameters?.tools;
  if (!Array.isArray(legacy)) return [];
  return legacy.flatMap((t) => {
    const name = t?.name ?? t?.function?.name;
    if (typeof name !== "string") return [];
    return [{
      name,
      description: t.description ?? t.function?.description,
      parameters: t.parameters ?? t.function?.parameters,
    }];
  });
}

// What the store's tools run, by tool key. Each takes the arguments the
// model filled in.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ToolFunctions = Record<string, (args: any) => unknown>;

// LangChain tools for the definitions that have a function behind them.
export function structuredTools(
  definitions: ToolDefinition[],
  functions: ToolFunctions,
): StructuredToolInterface[] {
  return definitions.flatMap((definition) => {
    const fn = functions[definition.name] as ((args: unknown) => unknown) | undefined;
    if (!fn) return [];
    const schema =
      definition.parameters && typeof definition.parameters === "object" && definition.parameters.properties
        ? definition.parameters
        : { type: "object", properties: {}, additionalProperties: true };
    return [
      tool(
        async (args: unknown) => {
          const result = await fn(args ?? {});
          return typeof result === "string" ? result : JSON.stringify(result);
        },
        {
          name: definition.name,
          description: definition.description?.trim() || `Tool ${definition.name}`,
          schema: schema as Record<string, unknown>,
        },
      ),
    ];
  });
}

// The variation's messages with their {{placeholders}} filled in. The SDK
// hands a handler the variables, ldContext included, but leaves the filling
// in to the handler.
export function renderedMessages(
  config: Pick<AiConfigRep, "messages">,
  variables: Record<string, unknown> = {},
): ConfigMessage[] {
  return (config.messages ?? []).map((m) => ({ ...m, content: parseTemplate(m.content, variables) }));
}

export function toLangChain(messages: ConfigMessage[]): BaseMessage[] {
  return messages.map((m) =>
    m.role === "system"
      ? new SystemMessage(m.content)
      : m.role === "user"
        ? new HumanMessage(m.content)
        : new AIMessage(m.content),
  );
}
