// The AI SDK's LangChain messages handler, which the store runs its judges
// with (lib/aiServer.ts), answering with globalThis.judgeReply instead of
// calling Bedrock: a string is the judge's reply, an Error a failed model
// call. Each call's arguments are pushed onto globalThis.judgeCalls. The span
// active when it was called, which the real handler records
// its invoke_agent span under, is left in globalThis.judgeParentSpan.
import { createHandler } from "@launchdarkly/ai-node";
import { context, trace } from "@opentelemetry/api";

export function createLangChainMessagesHandler() {
  return createHandler(["*", "messages"], async (...args) => {
    (globalThis.judgeCalls ??= []).push(args);
    globalThis.judgeParentSpan = trace.getSpan(context.active()) ?? null;
    const reply = globalThis.judgeReply;
    if (reply instanceof Error) throw reply;
    return { output: reply ?? "", usage: { input: 50, output: 10 } };
  });
}
