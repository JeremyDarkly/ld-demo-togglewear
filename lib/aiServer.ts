import type { LDClient } from "@launchdarkly/node-server-sdk";
import {
  createHandler,
  getClient,
  initClient,
  makeRunTrackData,
  runJudge,
  runShadow,
  type AiConfigRep,
  type JudgeTask,
  type LDContext,
  type ProviderHandler,
  type ShadowTask,
  type TokenUsage,
  type TrackData,
} from "@launchdarkly/ai-node";
import { createLangChainMessagesHandler } from "@launchdarkly/ai-langchain-messages";
import { ROOT_CONTEXT, context as otelContext } from "@opentelemetry/api";
import type { AIMessage } from "@langchain/core/messages";
// LangChain loads its Bedrock model with import() on a package name held in
// a variable, which the build cannot follow, so the standalone server would
// ship without it and every model build would fail in production. Importing
// it here is what tells the build to bring it, and its AWS SDK, along.
import "@langchain/aws";
// The same for Fireworks, which a variation on a Fireworks model config
// runs on. It reads its key from FIREWORKS_API_KEY.
import "@langchain/fireworks";
// And for LangChain's OpenAI model, which a variation on an Azure AI Foundry
// model config runs on (lib/langchainModel.ts).
import "@langchain/openai";
import { AI_COST_KEY, costCents } from "@/lib/aiCost";
import { askJevJudge, JEV_STANDS_FOR, jevJudgeFor, jevQuestionsFor, jevStandIn, sendJevJudge } from "@/lib/jevJudge";
import type { ToolFunctions } from "@/lib/langchainModel";
import { getServerClient } from "@/lib/ldServer";

// The LaunchDarkly AI SDK, for the routes that answer with an AI Config. The
// 1.0 SDK keeps one LaunchDarkly client for the whole process, and builds a
// second one from LD_SDK_KEY the first time any of its calls runs without
// one. So the store's own server client, the one the flags and the
// observability plugin use, is handed to it before any AI call, and only
// when there is one: with no client, every route falls back as it did
// before. The SDK keeps the first client it is given for good; the store
// never calls its shutdown(), which would close the shared client.
//
// LangChain's Bedrock model reads its region from AWS_DEFAULT_REGION and
// throws without it. That includes the judges, which the AI SDK runs with
// its own LangChain handler from their AI Configs, so the region cannot
// simply be passed in where a route builds its own model. The deploy writes
// the variable into .env.production; a laptop usually only has the region
// in ~/.aws/config, which LangChain does not read.
process.env.AWS_DEFAULT_REGION ??= process.env.AWS_REGION ?? "us-east-1";

let aiClientPromise: Promise<LDClient | null> | null = null;

export function getAiClient(): Promise<LDClient | null> {
  if (!aiClientPromise) {
    aiClientPromise = getServerClient().then(async (client) => {
      // Not cached on failure, so the next request tries again once the
      // server client has recovered.
      if (!client) {
        aiClientPromise = null;
        return null;
      }
      await initClient(client);
      return client;
    });
  }
  return aiClientPromise;
}

// Thrown by a route's handler when the model answered but the answer cannot
// be used. The SDK records generation:success whenever a handler returns,
// so a handler throws to have an unusable answer recorded as
// generation:error, as the legacy tracker's success: false was. It carries
// what the model wrote, for the error the route logs, and the tokens it
// spent, which the SDK sends only when a handler returns, so storeHandlers
// sends them instead.
export class UnusableAnswer extends Error {
  readonly answer: string;
  readonly usage?: TokenUsage;

  constructor(message: string, answer: string, usage?: TokenUsage) {
    super(message);
    this.name = "UnusableAnswer";
    this.answer = answer;
    this.usage = usage;
  }
}

// Thrown for a response a content filter withheld (contentFilterOf in
// lib/langchainModel.ts), by the trace's modelCall (lib/llmTrace.ts), which
// every model call in the store goes through. An unusable answer like any
// other, so it is recorded as generation:error with the tokens the run
// spent; storeHandlers also sends ai-content-filtered for it.
export class ContentFiltered extends UnusableAnswer {
  readonly reason: string;

  constructor(reason: string, answer: string, usage?: TokenUsage) {
    super(`The response was withheld by a content filter (${reason})`, answer, usage);
    this.name = "ContentFiltered";
    this.reason = reason;
  }
}

// Thrown by a handler when invoke() served a different variation, or
// version, than the inspectConfig() the route read first, because targeting
// changed in between. The route built its input, cache key and checks for
// the variation it inspected, so the answer is not written at all, and the
// route falls back as it does for any failed run.
export class ConfigChanged extends Error {
  constructor(inspected: string, served: string) {
    super(`The variation changed between inspectConfig() (${inspected}) and invoke() (${served})`);
    this.name = "ConfigChanged";
  }
}

type HandlerFn = Parameters<typeof createHandler>[1];

// The variation a route read with inspectConfig().
export type Inspected = { variationKey?: string; version?: number };

// The store's own model loop as the SDK's handler, for either mode, since
// the Swag Assistant, the Personal Stylist and Smart Search are completion
// configs and Cart Recovery and the Order Review agents are agent ones.
// Given the variation the route inspected, it runs only on that one (see
// ConfigChanged). An unusable answer's tokens are sent here, on the run's
// track data, the way the SDK sends them for an answer it returns, and so is
// ai-content-filtered for a filtered one.
export function storeHandlers(run: HandlerFn, inspected?: Inspected | null): ProviderHandler[] {
  const guarded: HandlerFn = async (config, input, toolHandlers, vars, history) => {
    const trackData = runTrackDataOf(vars);
    if (inspected !== undefined) {
      const expected = `${inspected?.variationKey ?? ""} v${inspected?.version ?? 1}`;
      const served = `${trackData.variationKey} v${trackData.version}`;
      if (expected !== served) throw new ConfigChanged(expected, served);
    }
    try {
      const result = await run(config, input, toolHandlers, vars, history);
      trackCost(vars?.ldContext as LDContext, trackData, config.model, result?.usage);
      return result;
    } catch (err) {
      if (err instanceof ContentFiltered) {
        trackContentFiltered(vars?.ldContext as LDContext, trackData);
      }
      if (err instanceof UnusableAnswer && err.usage) {
        trackTokens(vars?.ldContext as LDContext, trackData, err.usage);
        // An unusable answer was still paid for.
        trackCost(vars?.ldContext as LDContext, trackData, config.model, err.usage);
      }
      throw err;
    }
  };
  return [createHandler(["*", "messages"], guarded), createHandler(["*", "agent"], guarded)];
}

function trackTokens(context: LDContext, trackData: TrackData, usage: TokenUsage) {
  try {
    if (usage.total > 0) getClient().track("$ld:ai:tokens:total", context, trackData, usage.total);
    if (usage.input > 0) getClient().track("$ld:ai:tokens:input", context, trackData, usage.input);
    if (usage.output > 0) getClient().track("$ld:ai:tokens:output", context, trackData, usage.output);
  } catch (err) {
    console.warn("$ld:ai:tokens could not be sent:", err);
  }
}

// ai-cost-cents, what the call cost in US cents from its tokens and its
// model's price (lib/aiCost.ts), on the run's track data so it lands on the
// variation that spent it. A model with no price sends nothing, and a failed
// send is only logged.
function trackCost(
  context: LDContext,
  trackData: TrackData,
  model: Parameters<typeof costCents>[0],
  usage: Parameters<typeof costCents>[1],
) {
  const cents = costCents(model, usage);
  if (cents === null) return;
  try {
    getClient().track(AI_COST_KEY, context, { ...trackData, modelName: model?.name }, cents);
  } catch (err) {
    console.warn(`${AI_COST_KEY} could not be sent:`, err);
  }
}

// ai-content-filtered, 1 for each run whose response a content filter
// withheld, on the run's track data so it lands on the variation that wrote
// it (METRICS in demo_resources.py). A failed send is only logged.
export const CONTENT_FILTERED_KEY = "ai-content-filtered";

function trackContentFiltered(context: LDContext, trackData: TrackData) {
  try {
    getClient().track(CONTENT_FILTERED_KEY, context, trackData, 1);
  } catch (err) {
    console.warn(`${CONTENT_FILTERED_KEY} could not be sent:`, err);
  }
}

// The run's track data, inside a handler. The SDK hands it over among the
// variables, under __ld, which its own handlers read and its types do not
// declare; it is what a handler needs to send the store's own events
// (ai-tool-call-error) on the same run the SDK's land on.
export function runTrackDataOf(variables: Record<string, unknown> | undefined): TrackData {
  return (variables?.__ld ?? {}) as TrackData;
}

// A tool call the SDK did not count itself, because the variation carries
// the tool only in model.parameters.tools (lib/langchainModel.ts), sent the
// way the SDK sends its own.
export function trackToolCall(context: LDContext, trackData: TrackData, toolKey: string) {
  try {
    getClient().track("$ld:ai:tool_call", context, { ...trackData, toolKey }, 1);
  } catch (err) {
    console.warn("$ld:ai:tool_call could not be sent:", err);
  }
}

// What each of the store's tools runs inside a handler: the SDK's wrapped
// tool where it handed one over, which sends $ld:ai:tool_call as it runs,
// and otherwise the store's own, sending the same event itself.
export function toolFunctions(
  sdkTools: Record<string, unknown>,
  registry: ToolFunctions,
  context: LDContext,
  trackData: TrackData,
): ToolFunctions {
  return Object.fromEntries(
    Object.entries(registry).map(([key, fn]) => {
      const wrapped = sdkTools[key];
      if (typeof wrapped === "function") return [key, wrapped as ToolFunctions[string]];
      return [
        key,
        (args: unknown) => {
          trackToolCall(context, trackData, key);
          return fn(args);
        },
      ];
    }),
  );
}

// One judge's score on a reply, for the conversation's trace
// (lib/llmTrace.ts) and the judge-disagreement check (lib/codeChecks.ts).
export type JudgeResult = {
  judgeConfigKey: string;
  metricKey?: string;
  score: number;
  reasoning?: string;
};

let judgeHandlers: ProviderHandler[] | null = null;

// The judges attached to the variation that answered, as the SDK handed
// them back from invoke() with skipJudges, run without anything waiting on
// them: the shopper has their answer before the judges have read it. Each
// judge is its own AI Config, run by the SDK's LangChain handler, which
// records the judge's own duration, success and tokens; its score is sent
// here on the reply's track data, which runJudge leaves to its caller. The
// judges read input as the reply's input rather than what invoke() was
// given, since that is the store's own transcript, tool results included.
// Any config with judges attached will do, which includes the Order
// Review's agents. A judge whose model call fails is reported through
// onError and sends nothing; the others still score.
//
// Where the Accuracy, Relevance or Coherence judge is attached, the
// ai-judge-jev config decides whether Jev judges the reply too, or instead
// of those three (lib/jevJudge.ts), asking only the questions for the ones
// attached. Jev is asked while the LLM judges run, and failing is reported
// through onError like them. On jev-only, Jev's stand-in scores go on the
// judges' own metrics.
//
// The judges run outside the route's trace. The SDK's handler records each
// judge as an invoke_agent span of its own, handed the reply as its input
// and answering with its score, under whatever span is active. Inside the
// route's trace, saving the conversation to a dataset takes one of those in
// place of the agent's (it ignores the span asked for, and takes the judge
// that finished last), so the row's input is the reply and its expected
// output a judge's score. Each judge is its own trace instead, and the scores
// stay on the agent's span as evaluation events (scored, lib/llmTrace.ts).
export function judge(
  tasks: JudgeTask[] | undefined,
  context: LDContext,
  input: string,
  output: string,
  onError: (err: unknown) => void = () => {},
): Promise<JudgeResult[]> {
  return otelContext.with(ROOT_CONTEXT, () => judgeReply(tasks, context, input, output, onError));
}

async function judgeReply(
  tasks: JudgeTask[] | undefined,
  context: LDContext,
  input: string,
  output: string,
  onError: (err: unknown) => void,
): Promise<JudgeResult[]> {
  judgeHandlers ??= [createLangChainMessagesHandler()];
  const handlers = judgeHandlers;
  const jev = tasks?.some((t) => t.configKey in JEV_STANDS_FOR) ? await jevJudgeFor(context) : null;
  const replaced = (tasks ?? []).filter((t) => jev?.mode === "jev-only" && t.configKey in JEV_STANDS_FOR);
  const llmTasks = (tasks ?? []).filter((t) => !replaced.includes(t));
  const asked = jevQuestionsFor((tasks ?? []).map((t) => t.configKey));
  const started = Date.now();
  const jevAsked = jev
    ? askJevJudge(jev.config, input, output, undefined, asked).then(
        (run) => ({ run, durationMs: Date.now() - started }),
        (err) => {
          onError(err);
          return { run: undefined, durationMs: Date.now() - started };
        },
      )
    : undefined;
  const results = await Promise.all(
    llmTasks.map(async (task): Promise<JudgeResult[]> => {
      let result: Awaited<ReturnType<typeof runJudge>>;
      try {
        result = await runJudge(
          { ...task, userInput: input, actualOutput: output, trajectory: undefined },
          handlers,
        );
      } catch (err) {
        onError(err);
        return [];
      }
      trackParseResult(task, context, result === null);
      if (!result) return [];

      const scores = result.metrics?.length
        ? result.metrics.map((m) => ({ ...m, metricKey: m.eventKey }))
        : task.evaluationMetricKey && typeof result.score === "number"
          ? [{ metricKey: task.evaluationMetricKey, score: result.score, judgeConfigKey: task.configKey }]
          : [];
      // result.trackData is the reply's, with judgeConfigKey merged in by
      // runJudge; each of several metrics carries its own judgeConfigKey.
      for (const { metricKey, score, judgeConfigKey } of scores) {
        try {
          getClient().track(metricKey, context, { ...result.trackData, judgeConfigKey }, score);
        } catch (err) {
          console.warn(`${metricKey} could not be sent:`, err);
        }
      }
      return scores.map((s) => ({ ...s, reasoning: result.response }));
    }),
  );
  const llm = results.flat();
  if (!jev || !jevAsked) return llm;
  // The reply's track data, which every task carries, for Jev's scores.
  const replyTrackData = tasks![0].parentTrackData;
  return llm.concat(sendJevJudge(getClient(), context, jev, replyTrackData, await jevAsked, llm, replaced));
}

// The handlers a shadow run of a route's config gets, for runShadow(). A
// shadow test sends a share of the requests a rule serves to a second
// variation as well, in the background, scores its answer with its own
// judges and throws the answer away. The SDK would run it on the handlers
// the route gave invoke(), and those cannot take it: storeHandlers refuses
// any variation but the one the route inspected, and each route's handler
// writes the answer, the trace and the store's own events for the reply
// the shopper sees. So a route asks invoke() for its shadows with
// skipShadows, and runs them here on a handler of their own: just the
// model call and the parsing, with nothing written anywhere but what the
// SDK sends itself, under $ld:ai-shadow: keys.
//
// runShadow() picks the judges' handlers from the same list, so any config
// other than the route's own, which is a judge, goes to the LangChain
// handler judge() runs them on. The shadow's own call is told apart by the
// track data the SDK hands every handler, whose configKey is the config
// being run.
//
// Tokens an unusable shadow answer spent are not sent: the SDK sends a
// shadow's own events, and does not take them from a handler that throws.
export function shadowHandlers(configKey: string, run: HandlerFn): ProviderHandler[] {
  judgeHandlers ??= [createLangChainMessagesHandler()];
  const forJudges = judgeHandlers;
  const shadow: HandlerFn = (config, input, toolHandlers, vars, history) =>
    runTrackDataOf(vars).configKey === configKey
      ? run(config, input, toolHandlers, vars, history)
      : forJudges[0](config, input, toolHandlers, shadowJudgeVariables(vars), history);
  return [createHandler(["*", "messages"], shadow), ...forJudges];
}

// The extra attributes the SDK's handler packages copy onto the span they
// open (setLdSpanAttributes), under the symbol the SDK keeps them on.
const SPAN_ATTRIBUTES_KEY = Symbol.for("@launchdarkly/ai-server:span-attributes");

type ShadowTrackData = TrackData & { isShadow?: boolean; shadowRequestId?: string; primaryVariationKey?: string };

// A shadow's judge as the LangChain handler gets it, with the shadow's
// attributes for its invoke_agent span. The SDK marks the shadow's own span
// launchdarkly.is_shadow, and tells each of its judges it is judging a
// shadow in their track data, but gives the judges' spans none of the
// shadow's attributes, so on a trace they read as the served note's judges.
// The symbol is the SDK's own, not a documented option, so a release that
// renames it only loses the marking: the judge still runs and scores.
function shadowJudgeVariables(vars: Record<string, unknown> | undefined) {
  const ld = runTrackDataOf(vars) as ShadowTrackData;
  if (!vars || !ld.isShadow) return vars;
  return {
    ...vars,
    [SPAN_ATTRIBUTES_KEY]: {
      "launchdarkly.is_shadow": true,
      "launchdarkly.shadow.request.id": ld.shadowRequestId ?? "",
      "launchdarkly.shadow.primary.variation.key": ld.primaryVariationKey ?? "",
    },
  } as Record<string, unknown>;
}

// Runs the shadows a route's invoke() handed back, for the route not to wait
// on (it resolves once all have finished, for the tests): the shopper has their answer first, and a shadow's never reaches
// them. Each shadow's judges read judgeInput, the same input judge() gives
// the served reply's, so the two variations' scores come from the same
// rubric on the same data. The SDK gives judges the shadow's userInput,
// which is the prompt the route asked invoke() with; the routes' handlers
// build their messages from the variables instead, so swapping it changes
// only what the judges read.
//
// Like the judges, outside the route's trace: saving a conversation to a
// dataset takes the invoke_agent span that finished last, which would be
// the shadow's. The shadow's spans carry the served run's ID, and are
// marked launchdarkly.is_shadow. A shadow that fails is the SDK's to
// record, as a shadow error, and is only logged here.
//
// The ai-judge-jev config's policy holds for a shadow's judges as for the
// served reply's (judge()): on jev-only, Jev answers for the Accuracy,
// Relevance and Coherence judges (jevShadowJudges), so the two variations
// are scored the same way. On jev-alongside the LLM judges score the shadow
// and Jev is not asked: its own jev-* metrics have no shadow keys.
export function runShadows(
  tasks: ShadowTask[] | undefined,
  handlers: ProviderHandler[],
  judgeInput: string,
): Promise<void> {
  return Promise.all(
    (tasks ?? []).map(async (task) => {
      const judgeKeys = (task.config.judgeConfiguration?.judges ?? []).map((j) => j.key);
      const jev = judgeKeys.some((k) => k in JEV_STANDS_FOR) ? await jevJudgeFor(task.context).catch(() => null) : null;
      const shadowHandlers =
        jev?.mode === "jev-only" ? [jevShadowJudges(jev.config, judgeKeys, judgeInput, handlers[0]), ...handlers] : handlers;
      const result = await otelContext.with(ROOT_CONTEXT, () =>
        runShadow({ ...task, userInput: judgeInput }, shadowHandlers),
      );
      if (result.error) {
        console.warn(`Shadow ${task.meta.variationKey ?? "?"} of ${task.configKey} failed: ${result.error}`);
      }
    }),
  ).then(() => {});
}

// A shadow's handler, on jev-only, that answers each judge Jev stands for
// with Jev's stand-in score (jevStandIn) as the judge's own reply, so the SDK
// sends it under that judge's shadow metric, as judge() sends the served
// reply's on the judge's metric. Jev is asked once per shadow, about the
// questions of every judge attached, and a Jev that cannot answer fails
// those judges, which the SDK logs. Any other call goes on to next.
function jevShadowJudges(
  jevConfig: AiConfigRep,
  judgeKeys: string[],
  judgeInput: string,
  next: ProviderHandler,
): ProviderHandler {
  let asked: ReturnType<typeof askJevJudge> | undefined;
  return createHandler(["*", "messages"], async (config, input, toolHandlers, vars, history) => {
    const judgeKey = runTrackDataOf(vars).configKey;
    if (!judgeKey || !(judgeKey in JEV_STANDS_FOR)) return next(config, input, toolHandlers, vars, history);
    asked ??= askJevJudge(jevConfig, judgeInput, String(vars?.response_to_evaluate ?? ""), undefined, jevQuestionsFor(judgeKeys));
    const standIn = jevStandIn(await asked, judgeKey);
    if (!standIn) throw new Error(`Jev was not asked the questions for ${judgeKey}`);
    return { output: JSON.stringify({ score: standIn.score, reasoning: `Jev's stand-in for ${judgeKey}` }) };
  });
}

// The shopper as a "data:" line, for the judges: the prompt is told their
// name and tier, so a reply that rightly names the tier needs the judges told
// too. Built from the variables the prompt was filled from, so a guest reads
// as one who has not signed in. .github/workflows/demo_provisioning_scripts/
// ci_eval.py writes the same line for the offline evals.
export function shopperLine(variables: { shopper_name: string; loyalty_tier: string }): string {
  return `data: shopper ${JSON.stringify({ name: variables.shopper_name, loyalty_tier: variables.loyalty_tier })}`;
}

// Whether a judge's reply parsed, recorded on the judge's own config and
// variation: 1 when it did not, 0 when it did. runJudge returns null for a
// reply it cannot parse, without an error, so this is the only sign of a
// judge model that keeps breaking. A judge that was not sampled has no task,
// and one whose model call failed threw, so neither had a reply to parse. A
// failed send is only logged.
function trackParseResult(task: JudgeTask, context: LDContext, failed: boolean) {
  try {
    getClient().track(
      "judge-parse-error",
      context,
      makeRunTrackData({ configKey: task.configKey, config: task.judgeConfig, meta: task.judgeMeta }),
      failed ? 1 : 0,
    );
  } catch (err) {
    console.warn("judge-parse-error could not be sent:", err);
  }
}

// Thumbs up and down arrive in a later request than the reply they rate, and
// LaunchDarkly needs them recorded against the same run so the feedback
// lands on the variation that wrote the reply. That is the run's track
// data, which stays on the server, so the browser only ever sees the reply's
// id.
//
// Kept on globalThis so a dev server's hot reload does not forget replies a
// shopper can still see, and capped because nothing else ever clears it.
const MAX_REPLIES = 500;

const globalStore = globalThis as typeof globalThis & {
  swagAssistantReplies?: Map<string, TrackData>;
};
const replies = (globalStore.swagAssistantReplies ??= new Map());

export function rememberReply(replyId: string, trackData: TrackData) {
  replies.set(replyId, trackData);
  if (replies.size > MAX_REPLIES) {
    const oldest = replies.keys().next().value;
    if (oldest !== undefined) replies.delete(oldest);
  }
}

// Each reply takes one rating, which is also all LaunchDarkly will record
// against a run, so the track data is handed out once.
export function takeReply(replyId: string): TrackData | undefined {
  const trackData = replies.get(replyId);
  replies.delete(replyId);
  return trackData;
}

// A reply with a tool call in it comes back as content blocks rather than a
// plain string; the text blocks are the agent's answer.
export function textOf(message: AIMessage): string {
  if (typeof message.content === "string") return message.content.trim();
  return message.content
    .map((block) =>
      typeof block === "string"
        ? block
        : block.type === "text" && typeof block.text === "string"
          ? block.text
          : "",
    )
    .join("")
    .trim();
}

export function addUsage(total: TokenUsage, usage?: TokenUsage) {
  if (!usage) return;
  total.total += usage.total;
  total.input += usage.input;
  total.output += usage.output;
}
