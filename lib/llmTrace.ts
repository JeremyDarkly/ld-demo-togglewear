import {
  SpanStatusCode,
  context,
  trace,
  type Span,
  type TimeInput,
} from "@opentelemetry/api";
import { randomUUID } from "crypto";
import { setLdSpanAttributes, type TokenUsage } from "@launchdarkly/ai-node";
import type { AIMessage } from "@langchain/core/messages";
import { recordActivity } from "@/lib/activity";
import { ContentFiltered, addUsage, textOf, type JudgeResult } from "@/lib/aiServer";
import { contentFilterOf } from "@/lib/langchainModel";
import { servedByFor } from "@/lib/swagAssistant";

// The spans that make an agent's run readable as a conversation under
// Monitor > Traces > Conversations in LaunchDarkly, following its
// instrumentation guide (docs/sdk/features/observability-llm-instrumentation):
// the OpenTelemetry generative AI conventions, which the observability
// plugin exports with everything else.
//
// LangChain's Bedrock model is not instrumented for us in Node, so the
// routes record each step themselves. One agent run is an invoke_agent span
// holding what the agent was handed and what it answered; inside it, a chat
// span per model call and an execute_tool span per tool call. Every span
// carries the conversation id, the only thing LaunchDarkly groups on: a
// chat is one conversation, and so is an order's whole review.
//
// The observability plugin registers its tracer through its own bundled
// copy of the API, at 1.9.0, when the LaunchDarkly client starts. Either
// way of missing it gets a tracer that records nothing, without an error:
// a newer minor version of @opentelemetry/api refuses the registration,
// which is why package.json keeps it on 1.9, and a tracer taken before the
// client starts never picks it up, which is why it is taken for each run.
//
// The spans hold only generative AI attributes. LaunchDarkly files a span
// with HTTP attributes as an HTTP span, which drops it from the LLM views,
// so these are children of the route's span rather than that span itself.

// What OpenTelemetry calls Bedrock, which with the model id is what
// LaunchDarkly prices a call from, using the model configs' token costs.
const PROVIDER = "aws.bedrock";

// Judges usually answer in a few seconds. A run still waiting on them after
// this is sent without its scores rather than held open.
const EVALUATION_WAIT_MS = 30_000;

type Part =
  | { type: "text"; content: string }
  | { type: "tool_call"; id: string; name: string; arguments: string };
type Message = { role: "user" | "assistant"; parts: Part[] };

const text = (role: Message["role"], content: string): Message => ({
  role,
  parts: [{ type: "text", content }],
});

// A model's reply as LaunchDarkly reads it: its text, then each tool it
// asked for, with the call id its tool span carries, which is what puts the
// tool after the message that asked for it.
function replyMessage(response: AIMessage): Message {
  const parts: Part[] = [];
  const said = textOf(response);
  if (said) parts.push({ type: "text", content: said });
  for (const call of response.tool_calls ?? []) {
    parts.push({
      type: "tool_call",
      id: call.id ?? "",
      name: call.name,
      arguments: JSON.stringify(call.args),
    });
  }
  return { role: "assistant", parts };
}

export type AgentRun = {
  // One model call. input is what is new to the model on this call; the
  // earlier turns are already in the conversation. provider is who serves
  // the model, as OpenTelemetry names it, when it is not Bedrock. shown is
  // the model the activity feed names, when model is a deployment's name
  // rather than the model's (baseModelOf in lib/swagAssistant.ts). A
  // response a content filter withheld is thrown as ContentFiltered, with
  // the tokens every call in the run has spent so far.
  modelCall: (
    model: string,
    input: string[],
    call: () => Promise<{ response: AIMessage; usage?: TokenUsage; output?: string }>,
    provider?: string,
    shown?: string,
  ) => Promise<AIMessage>;
  tool: (call: { id?: string; name: string; args: unknown }, run: () => Promise<string>) => Promise<string>;
  // The answer, and the end of the run. With judges, their scores can still
  // be added until scored is called, without moving the run's end.
  finish: (output: string, judged?: boolean) => void;
  fail: (err: unknown) => void;
  scored: (results?: JudgeResult[]) => void;
};

// An agent's run within a conversation, under parent (the route's span).
// system is its prompt, shown once per conversation however often it is
// sent; input is what it was handed, which opens its part of the transcript.
export function startAgentRun(
  parent: Span,
  conversationId: string,
  agentName: string,
  system: string,
  input: string,
): AgentRun {
  const tracer = trace.getTracer("togglewear-ai");
  const base = { "gen_ai.conversation.id": conversationId };
  const parentContext = trace.setSpan(context.active(), parent);
  const run = tracer.startSpan(
    `invoke_agent ${agentName}`,
    {
      attributes: {
        ...base,
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": agentName,
        "gen_ai.provider.name": PROVIDER,
        "gen_ai.system_instructions": JSON.stringify([{ type: "text", content: system }]),
        "gen_ai.input.messages": JSON.stringify([text("user", input)]),
      },
    },
    parentContext,
  );
  const runContext = trace.setSpan(parentContext, run);
  let endedAt: TimeInput | undefined;
  let closed = false;
  // Each run is one AI Config run, so this is what a filtered response's
  // run spent, earlier rounds of a tool loop included.
  const spent: TokenUsage = { total: 0, input: 0, output: 0 };
  const close = () => {
    if (closed) return;
    closed = true;
    run.end(endedAt);
  };

  return {
    async modelCall(model, input, call, provider = PROVIDER, shown = model) {
      const span = tracer.startSpan(
        `chat ${model}`,
        {
          attributes: {
            ...base,
            "gen_ai.operation.name": "chat",
            "gen_ai.provider.name": provider,
            "gen_ai.request.model": model,
            ...(input.length && {
              "gen_ai.input.messages": JSON.stringify(input.map((t) => text("user", t))),
            }),
          },
        },
        runContext,
      );
      run.setAttributes({ "gen_ai.provider.name": provider, "gen_ai.request.model": model });
      const startedAt = Date.now();
      try {
        const { response, usage, output } = await call();
        addUsage(spent, usage);
        const filtered = contentFilterOf(response);
        if (filtered) {
          if (usage) {
            span.setAttributes({
              "gen_ai.usage.input_tokens": usage.input,
              "gen_ai.usage.output_tokens": usage.output,
            });
          }
          throw new ContentFiltered(filtered, textOf(response), { ...spent });
        }
        const modelName = servedByFor("", shown).model;
        recordActivity({
          kind: "model",
          title: `${agentName} called ${modelName}`,
          detail: [
            usage && `${usage.input.toLocaleString()} in, ${usage.output.toLocaleString()} out tokens`,
            `${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
          ]
            .filter(Boolean)
            .join(" · "),
          stats: { model: modelName, inputTokens: usage?.input, outputTokens: usage?.output },
        });
        const reply = output !== undefined ? text("assistant", output) : replyMessage(response);
        span.setAttributes({
          "gen_ai.output.messages": JSON.stringify([reply]),
          ...(usage && {
            "gen_ai.usage.input_tokens": usage.input,
            "gen_ai.usage.output_tokens": usage.output,
          }),
        });
        return response;
      } catch (err) {
        span.recordException(err as Error);
        span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
        recordActivity({
          kind: "error",
          title: `${agentName}'s call to ${servedByFor("", shown).model} failed`,
          detail: `${(err as Error).name}: ${(err as Error).message}`.slice(0, 600),
        });
        throw err;
      } finally {
        span.end();
      }
    },

    async tool(call, runTool) {
      recordActivity({ kind: "tool", title: `${agentName} used the ${call.name} tool` });
      const span = tracer.startSpan(
        `execute_tool ${call.name}`,
        {
          attributes: {
            ...base,
            "gen_ai.operation.name": "execute_tool",
            "gen_ai.tool.name": call.name,
            "gen_ai.tool.call.id": call.id ?? "",
            "gen_ai.tool.call.arguments": JSON.stringify(call.args),
          },
        },
        runContext,
      );
      try {
        const result = await runTool();
        span.setAttribute("gen_ai.tool.call.result", result);
        return result;
      } catch (err) {
        span.recordException(err as Error);
        span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
        throw err;
      } finally {
        span.end();
      }
    },

    finish(output, judged = false) {
      run.setAttribute("gen_ai.output.messages", JSON.stringify([text("assistant", output)]));
      endedAt = new Date();
      if (judged) setTimeout(close, EVALUATION_WAIT_MS).unref?.();
      else close();
    },

    fail(err) {
      recordActivity({
        kind: "error",
        title: `${agentName} couldn't answer`,
        detail: (err as Error).message.slice(0, 600),
      });
      run.recordException(err as Error);
      run.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
      close();
    },

    scored(results = []) {
      if (closed) return;
      for (const result of results) {
        if (typeof result.score !== "number") continue;
        const judgeName = (result.metricKey ?? result.judgeConfigKey ?? "A judge").replace(/^\$ld:ai:judge:/, "");
        recordActivity({
          kind: "judge",
          title: `${judgeName} scored ${agentName} ${result.score}`,
          // Whole, because the Live tab clamps it to two lines and opens the
          // rest on a click; capped only so a runaway answer can't bloat the feed.
          detail: result.reasoning?.slice(0, 2000),
          stats: { judge: judgeName, score: result.score },
        });
        run.addEvent(
          "gen_ai.evaluation.result",
          {
            "gen_ai.evaluation.name": (result.metricKey ?? result.judgeConfigKey ?? "judge")
              .replace(/^\$ld:ai:judge:/, ""),
            "gen_ai.evaluation.score.value": result.score,
            ...(result.reasoning && { "gen_ai.evaluation.explanation": result.reasoning }),
          },
          endedAt,
        );
      }
      close();
    },
  };
}

// A shadow test's run of a config, as a trace of its own: the same
// invoke_agent span and chat span an agent run has, marked with the SDK's
// LaunchDarkly attributes (setLdSpanAttributes), which for a shadow include
// launchdarkly.is_shadow, the shadow request's id, the variation it
// shadowed and the served run's id. The SDK's own handler packages open
// this span themselves; the store's handlers are its own, so a shadow's
// span is opened here, and nothing goes on the served note's trace or its
// conversation, which has the shopper's transcript. Its own conversation id
// keeps it out of the served one in Conversations. No activity feed line
// either: the shopper never sees a shadow's answer.
//
// call is the model call and parse turns its response into the answer the
// judges read, throwing an UnusableAnswer when there is none. A response a
// content filter withheld is refused before it is parsed, with
// ContentFiltered, as modelCall refuses one for the served answer, so a
// shadow is not scored on a reply the shopper would never have been shown.
// Unlike modelCall, no ai-content-filtered is sent: the SDK records the
// shadow's failure itself, on its $ld:ai-shadow: keys.
export async function shadowModelCall(
  agentName: string,
  model: string,
  variables: Record<string, unknown> | undefined,
  call: () => Promise<{ response: AIMessage; usage?: TokenUsage }>,
  parse: (response: AIMessage) => string,
): Promise<{ response: AIMessage; usage?: TokenUsage; output: string }> {
  const tracer = trace.getTracer("togglewear-ai");
  const base = { "gen_ai.conversation.id": `shadow-${randomUUID()}` };
  const run = tracer.startSpan(`invoke_agent ${agentName}`, {
    attributes: {
      ...base,
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.agent.name": agentName,
      "gen_ai.provider.name": PROVIDER,
      "gen_ai.request.model": model,
    },
  });
  setLdSpanAttributes(run, variables);
  const span = tracer.startSpan(
    `chat ${model}`,
    {
      attributes: {
        ...base,
        "gen_ai.operation.name": "chat",
        "gen_ai.provider.name": PROVIDER,
        "gen_ai.request.model": model,
      },
    },
    trace.setSpan(context.active(), run),
  );
  try {
    const { response, usage } = await call();
    const tokens = usage && {
      "gen_ai.usage.input_tokens": usage.input,
      "gen_ai.usage.output_tokens": usage.output,
    };
    span.setAttributes({ ...tokens });
    const filtered = contentFilterOf(response);
    if (filtered) throw new ContentFiltered(filtered, textOf(response), usage);
    span.setAttributes({ "gen_ai.output.messages": JSON.stringify([replyMessage(response)]) });
    const output = parse(response);
    run.setAttributes({ "gen_ai.output.messages": JSON.stringify([text("assistant", output)]), ...tokens });
    return { response, usage, output };
  } catch (err) {
    for (const failed of [span, run]) {
      failed.recordException(err as Error);
      failed.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
    }
    throw err;
  } finally {
    span.end();
    run.end();
  }
}
