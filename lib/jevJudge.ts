import {
  inspectConfig,
  makeRunTrackData,
  type AiConfigRep,
  type LDContext,
  type TokenUsage,
  type TrackData,
} from "@launchdarkly/ai-node";
import type { JudgeResult } from "@/lib/aiServer";
import { JUDGE_PASSES_AT } from "@/lib/codeChecks";
import { askJev, isJevConfig, isUnit, JevError, type ChoiceAnswer, type JevQuestion, type ScoreAnswer } from "@/lib/jev";

// Jev, TypeSafe's decision model, as a judge of the store's replies: one
// request asks it five questions about a reply, and each answer is a metric
// of its own. The ai-judge-jev AI Config (judge mode, demo_resources.py)
// holds the questions in its variation's model.custom.questions, and the
// variation served decides what runs, with no redeploy:
//
//   disabled       the default: Jev is not asked, and the LLM judges run
//                  as before. So is any variation not on a TypeSafe model.
//   jev-alongside  Jev and the LLM judges both run, and
//                  jev-judge-disagreement says whether they agreed.
//   jev-only       model.custom.replace_llm_judges: Jev runs in place of
//                  the LLM judges it stands for, and sends each one's score
//                  on that judge's own metric, so the guarded rollouts those
//                  metrics guard keep their data.
//
// Jev only judges where the Accuracy, Relevance or Coherence judge is
// attached, since its questions are about a reply to a shopper; the Order
// Review's own judges score a decision. Without TYPESAFE_API_KEY every
// request fails, which jev-judge-error records, and the LLM judges still run
// unless jev-only is served, so a build without the key behaves as before
// until someone targets Jev.
//
// Each question names how its answer becomes a value from 0 to 1, higher
// being better, and whether it passes:
//
//   score   value = the level / (levels - 1); passes at pass_min
//   noul    value = noul, or 1 - noul with invert; passes at pass_min
//   choice  value = the probability of pass_label; passes when Jev chose it

export const JEV_JUDGE_KEY = "ai-judge-jev";

export type JevJudgeMode = "disabled" | "jev-alongside" | "jev-only";

// The LLM judges Jev stands for, each with the questions that cover what it
// scores: on jev-only these judges are not run, and Jev passes one when each
// of its questions passes, which is what jev-judge-disagreement compares on
// jev-alongside.
export const JEV_STANDS_FOR: Record<string, string[]> = {
  "togglewear-accuracy-judge": ["accuracy", "hallucination"],
  "togglewear-relevance-judge": ["answers_question"],
  "togglewear-coherence-judge": ["coherence"],
};

// Questions asked where a judge is attached that are no part of whether Jev
// passes it. The Coherence judge's rubric does not score warmth, and the Swag
// Assistant is told to be brief, so tone is its own metric only.
const JEV_ALSO_ASKS: Record<string, string[]> = {
  "togglewear-coherence-judge": ["tone"],
};

// The questions Jev is asked about a reply with these judges attached: only
// theirs, so Cart Recovery, which has only the Accuracy judge, gets only
// Jev's accuracy and hallucination scores.
export function jevQuestionsFor(judgeKeys: string[]): string[] {
  return [...new Set(judgeKeys.flatMap((k) => [...(JEV_STANDS_FOR[k] ?? []), ...(JEV_ALSO_ASKS[k] ?? [])]))];
}

// What Jev costs, in US dollars per token, unless the variation sets
// model.custom.cost_per_input_token or cost_per_output_token. A fixed
// default, not read at run time: it is the price on LaunchDarkly's global
// TypeSafe.jev-1.14.0 model config (costPerInputToken 4.2e-8,
// costPerOutputToken 0, so output is not billed), as policy_agent's
// brand_voice_agent.py also prices Jev.
const DEFAULT_COST_PER_INPUT_TOKEN = 4.2e-8;

type StoredQuestion = {
  type: JevQuestion["type"];
  instructions?: string;
  criteria?: Record<string, string> | string[];
  // LaunchDarkly stores an object's keys sorted, and Jev leans towards the
  // first option it is shown, so a choice question keeps its order here.
  criteria_order?: string[];
  pass_min?: number;
  invert?: boolean;
  pass_label?: string;
  metric_key?: string;
};

export type JevClassification = {
  question: string;
  metricKey?: string;
  score: number;
  passed: boolean;
  // A choice question's choice.
  label?: string;
  confidence?: number;
};

export type JevJudgeRun = {
  classifications: JevClassification[];
  model: string;
  usage: TokenUsage;
  costCents: number;
};

export type JevJudge = { mode: JevJudgeMode; config: AiConfigRep; trackData: TrackData };

const customOf = (config: AiConfigRep) => (config.model?.custom ?? {}) as Record<string, unknown>;

export function jevJudgeMode(enabled: boolean, config: AiConfigRep | null): JevJudgeMode {
  if (!enabled || !config || !isJevConfig(config)) return "disabled";
  return customOf(config).replace_llm_judges === true ? "jev-only" : "jev-alongside";
}

// The ai-judge-jev variation served to this context, or null when it is
// disabled or cannot be read. inspectConfig never throws.
export async function jevJudgeFor(context: LDContext): Promise<JevJudge | null> {
  const { enabled, config, meta } = await inspectConfig(JEV_JUDGE_KEY, context);
  const mode = jevJudgeMode(enabled, config);
  if (mode === "disabled" || !config) return null;
  return { mode, config, trackData: makeRunTrackData({ configKey: JEV_JUDGE_KEY, config, meta: meta ?? {} }) };
}

function storedQuestions(config: AiConfigRep): Record<string, StoredQuestion> {
  const stored = customOf(config).questions;
  if (!stored || typeof stored !== "object" || !Object.keys(stored).length) {
    throw new JevError(`The ${JEV_JUDGE_KEY} variation has no model.custom.questions`);
  }
  return stored as Record<string, StoredQuestion>;
}

// The variation's own instructions, which open every question.
function instructionsOf(config: AiConfigRep): string {
  if (config.instructions) return config.instructions.trim();
  return (config.messages ?? [])
    .filter((m) => m.role === "system" && typeof m.content === "string")
    .map((m) => (m.content as string).trim())
    .join(" ");
}

export function jevQuestions(config: AiConfigRep): Record<string, JevQuestion> {
  const opening = instructionsOf(config);
  return Object.fromEntries(
    Object.entries(storedQuestions(config)).map(([name, q]): [string, JevQuestion] => {
      const instructions = `${opening} ${q.instructions ?? ""}`.trim();
      if (q.type === "noul") return [name, { type: "noul", instructions }];
      if (q.type === "score") {
        if (!Array.isArray(q.criteria)) throw new JevError(`Jev question ${name} has no levels`);
        return [name, { type: "score", instructions, criteria: q.criteria }];
      }
      if (q.type === "choice" && q.criteria && !Array.isArray(q.criteria)) {
        const criteria = q.criteria;
        const keys = [...(q.criteria_order ?? []).filter((k) => k in criteria), ...Object.keys(criteria)];
        return [name, { type: "choice", instructions, criteria: Object.fromEntries([...new Set(keys)].map((k) => [k, criteria[k]])) }];
      }
      throw new JevError(`Jev question ${name} is not a score, noul or choice question with criteria`);
    }),
  );
}

// Throws JevError on an answer that is not one to this question: a score
// that is not one of its levels, a noul outside 0 to 1, or a choice question
// whose passing option has no probability from 0 to 1. askJev checks these
// too, bar the last, as it does not know the passing option. Whether it
// passes is decided on the exact value; only the score sent is rounded.
export function classify(
  name: string,
  question: StoredQuestion,
  answer: Partial<ChoiceAnswer & ScoreAnswer & { noul: number }>,
): JevClassification {
  const passMin = Number(question.pass_min ?? 0.5);
  const round = (n: number) => Math.round(n * 10_000) / 10_000;
  if (question.type === "score") {
    const top = Array.isArray(question.criteria) ? question.criteria.length - 1 : 0;
    const level = answer.score;
    if (top < 1 || !Number.isInteger(level) || level! < 0 || level! > top) {
      throw new JevError(`Jev scored ${name} ${level}, which is not a level from 0 to ${top}`);
    }
    const value = level! / top;
    return { question: name, metricKey: question.metric_key, score: round(value), passed: value >= passMin, confidence: answer.confidence };
  }
  if (question.type === "noul") {
    if (!isUnit(answer.noul)) throw new JevError(`Jev's ${name} noul is ${answer.noul}, not a number from 0 to 1`);
    const value = question.invert ? 1 - answer.noul : answer.noul;
    return { question: name, metricKey: question.metric_key, score: round(value), passed: value >= passMin };
  }
  const label = answer.choice!;
  const passLabel = question.pass_label ?? "";
  const probability = answer.probabilities?.[passLabel];
  if (!isUnit(probability)) {
    throw new JevError(`Jev's ${name} answer has no probability from 0 to 1 for ${passLabel || "its passing option"}`);
  }
  return {
    question: name,
    metricKey: question.metric_key,
    score: round(probability),
    passed: label === passLabel,
    label,
    confidence: answer.confidence,
  };
}

// Asks Jev about one reply, in one request: the questions named in asked
// (jevQuestionsFor), or every question when asked is not given. input is
// what the LLM judges are given as the reply's input: the shopper, the
// conversation or request and the tool results. Throws JevError when Jev
// cannot answer.
export async function askJevJudge(
  config: AiConfigRep,
  input: string,
  output: string,
  options?: Parameters<typeof askJev>[3],
  asked?: string[],
): Promise<JevJudgeRun> {
  const all = jevQuestions(config);
  const questions = asked ? Object.fromEntries(Object.entries(all).filter(([name]) => asked.includes(name))) : all;
  if (!Object.keys(questions).length) throw new JevError(`The ${JEV_JUDGE_KEY} variation asks none of ${asked?.join(", ")}`);
  const stored = storedQuestions(config);
  const response = await askJev(config.model?.name ?? "", { conversation: input, reply: output }, questions, options);
  const custom = customOf(config);
  const tokensIn = response.usage.input_tokens;
  const tokensOut = response.usage.output_tokens ?? 0;
  const perInput = Number(custom.cost_per_input_token ?? DEFAULT_COST_PER_INPUT_TOKEN);
  const perOutput = Number(custom.cost_per_output_token ?? 0);
  return {
    classifications: Object.keys(questions).map((name) => classify(name, stored[name], response.answers[name])),
    model: response.model,
    usage: { total: tokensIn + tokensOut, input: tokensIn, output: tokensOut },
    costCents: (tokensIn * perInput + tokensOut * perOutput) * 100,
  };
}

// 1 when Jev and an LLM judge it stands for disagree on whether a reply
// passes, the judge passing at JUDGE_PASSES_AT as in ci_eval.py; 0 when every
// one compared agrees; undefined when none can be compared, because none of
// those judges scored.
export function jevDisagreement(run: JevJudgeRun, llm: JudgeResult[]): 0 | 1 | undefined {
  const byQuestion = new Map(run.classifications.map((c) => [c.question, c]));
  let compared = false;
  for (const [judgeKey, questions] of Object.entries(JEV_STANDS_FOR)) {
    const judged = llm.find((r) => r.judgeConfigKey === judgeKey);
    const jev = questions.map((q) => byQuestion.get(q));
    if (typeof judged?.score !== "number" || jev.some((c) => !c)) continue;
    compared = true;
    if (judged.score >= JUDGE_PASSES_AT !== jev.every((c) => c!.passed)) return 1;
  }
  return compared ? 0 : undefined;
}

type Track = { track: (key: string, context: LDContext, data?: unknown, value?: number) => void };

// Jev's stand-in for an LLM judge it replaces on jev-only: the lowest score
// of the questions that stand for that judge, so a reply Jev fails on either
// accuracy question cannot read as a good one. undefined when Jev was not
// asked one of them.
export function jevStandIn(run: JevJudgeRun, judgeKey: string): { score: number; passed: boolean } | undefined {
  const byQuestion = new Map(run.classifications.map((c) => [c.question, c]));
  const covering = (JEV_STANDS_FOR[judgeKey] ?? []).map((q) => byQuestion.get(q));
  if (!covering.length || covering.some((c) => !c)) return undefined;
  return { score: Math.min(...covering.map((c) => c!.score)), passed: covering.every((c) => c!.passed) };
}

// Sends what one Jev judging recorded. On the ai-judge-jev config's own run:
// its duration, success or error and tokens, as the AI SDK sends them for
// the LLM judges, and jev-judge-error, jev-judge-cost-cents and, on
// jev-alongside, jev-judge-disagreement. On the reply's run, as the LLM
// judges' scores are: each classification under its own metric key, with
// ai-judge-jev as the judge, and on jev-only each replaced judge's stand-in
// score (jevStandIn) under that judge's metric key, such as
// $ld:ai:judge:accuracy, which the Personal Stylist's guarded rollout
// watches. Returns those as judge results, for the trace. A failed send is
// only logged.
export function sendJevJudge(
  client: Track,
  context: LDContext,
  jev: JevJudge,
  replyTrackData: TrackData,
  outcome: { run?: JevJudgeRun; durationMs: number },
  llm: JudgeResult[],
  replaced: { configKey: string; evaluationMetricKey?: string }[] = [],
): JudgeResult[] {
  const send = (key: string, data: unknown, value: number) => {
    try {
      client.track(key, context, data, value);
    } catch (err) {
      console.warn(`${key} could not be sent:`, err);
    }
  };
  const { run, durationMs } = outcome;
  send("$ld:ai:duration:total", jev.trackData, durationMs);
  send(run ? "$ld:ai:generation:success" : "$ld:ai:generation:error", jev.trackData, 1);
  send("jev-judge-error", jev.trackData, run ? 0 : 1);
  if (!run) return [];

  if (run.usage.total > 0) send("$ld:ai:tokens:total", jev.trackData, run.usage.total);
  if (run.usage.input > 0) send("$ld:ai:tokens:input", jev.trackData, run.usage.input);
  if (run.usage.output > 0) send("$ld:ai:tokens:output", jev.trackData, run.usage.output);
  send("jev-judge-cost-cents", jev.trackData, run.costCents);
  if (jev.mode === "jev-alongside") {
    const disagreed = jevDisagreement(run, llm);
    if (disagreed !== undefined) send("jev-judge-disagreement", jev.trackData, disagreed);
  }

  const results: JudgeResult[] = [];
  for (const c of run.classifications) {
    if (!c.metricKey) continue;
    send(c.metricKey, { ...replyTrackData, judgeConfigKey: JEV_JUDGE_KEY }, c.score);
    results.push({
      judgeConfigKey: JEV_JUDGE_KEY,
      metricKey: c.metricKey,
      score: c.score,
      reasoning:
        `${run.model}: ${c.question} ${c.passed ? "passed" : "failed"}` +
        (c.label ? `, chose ${c.label}` : "") +
        (c.confidence !== undefined ? `, confidence ${c.confidence.toFixed(2)}` : ""),
    });
  }
  for (const task of jev.mode === "jev-only" ? replaced : []) {
    const standIn = jevStandIn(run, task.configKey);
    if (!standIn || !task.evaluationMetricKey) continue;
    send(task.evaluationMetricKey, { ...replyTrackData, judgeConfigKey: JEV_JUDGE_KEY }, standIn.score);
    results.push({
      judgeConfigKey: JEV_JUDGE_KEY,
      metricKey: task.evaluationMetricKey,
      score: standIn.score,
      reasoning: `${run.model}, in place of ${task.configKey}: ${JEV_STANDS_FOR[task.configKey].join(" and ")} ${standIn.passed ? "passed" : "failed"}`,
    });
  }
  return results;
}
