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
    modelProvider: langChainProvider(config),
  })) as unknown as BaseChatModel;
}

// LaunchDarkly's model catalog names some providers for people to read, and
// a variation's provider is its model config's: "Fireworks AI", which
// LangChain knows as "fireworks". Bedrock's is already LangChain's id.
const LANGCHAIN_PROVIDERS: Record<string, string> = { "fireworks ai": "fireworks" };

export function langChainProvider(config: Pick<AiConfigRep, "provider">): string {
  const name = (config.provider?.name ?? "").toLowerCase();
  return LANGCHAIN_PROVIDERS[name] ?? name;
}

// Who serves the model, as the OpenTelemetry generative AI conventions name
// it, for the conversation trace (lib/llmTrace.ts). The conventions list
// Bedrock as aws.bedrock and have no name for Fireworks, so it goes by
// LangChain's.
const TELEMETRY_PROVIDERS: Record<string, string> = { bedrock: "aws.bedrock" };

export function telemetryProvider(config: Pick<AiConfigRep, "provider">): string {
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
