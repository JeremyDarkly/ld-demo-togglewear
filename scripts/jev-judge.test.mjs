// Runs the Jev judge (lib/jevJudge.ts) through a scripted fetch: the
// questions it builds from the ai-judge-jev variation, how each answer
// becomes a score, and what judge() (lib/aiServer.ts) runs and sends on each
// of disabled, jev-alongside and jev-only, on a stubbed LaunchDarkly client
// and a scripted LLM judge. No TypeSafe key, network or AWS credentials
// needed. With the other tests:
//
//   npm test
//
// or on its own:
//
//   node --no-warnings --test scripts/jev-judge.test.mjs
import "./tool-call-errors-register.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";

const { initClient } = await import("@launchdarkly/ai-node");
const { askJev, JevError } = await import("../lib/jev.ts");
const { askJevJudge, classify, jevJudgeMode, jevQuestions, jevQuestionsFor, jevDisagreement, JEV_JUDGE_KEY } = await import(
  "../lib/jevJudge.ts"
);
const { judge } = await import("../lib/aiServer.ts");

// The jev-alongside variation as the SDK hands it over: model.custom as
// LaunchDarkly stores it, the tone criteria's keys sorted.
const QUESTIONS = {
  accuracy: {
    type: "score",
    instructions: "Are the facts right?",
    criteria: ["wrong", "mostly right", "right"],
    pass_min: 0.7,
    metric_key: "$ld:ai:judge:jev-accuracy",
  },
  hallucination: {
    type: "noul",
    instructions: "Is anything invented?",
    invert: true,
    pass_min: 0.5,
    metric_key: "$ld:ai:judge:jev-hallucination-free",
  },
  answers_question: {
    type: "noul",
    instructions: "Does it answer?",
    pass_min: 0.5,
    metric_key: "$ld:ai:judge:jev-answers-question",
  },
  coherence: {
    type: "score",
    instructions: "Is it clear?",
    criteria: ["confusing", "cluttered", "clear"],
    pass_min: 0.7,
    metric_key: "$ld:ai:judge:jev-coherence",
  },
  tone: {
    type: "choice",
    instructions: "What is the tone?",
    criteria: { flat: "Mechanical.", inappropriate: "Rude.", warm_friendly: "Friendly." },
    criteria_order: ["warm_friendly", "flat", "inappropriate"],
    pass_label: "warm_friendly",
    metric_key: "$ld:ai:judge:jev-tone-ok",
  },
};

const variation = (custom = {}) => ({
  _ldMeta: { enabled: true, variationKey: custom.replace_llm_judges ? "jev-only" : "jev-alongside", version: 1, mode: "judge" },
  provider: { name: "TypeSafe" },
  model: { name: "jev-1.14.0", custom: { questions: QUESTIONS, ...custom } },
  messages: [{ role: "system", content: "You are grading a reply from a store's assistant." }],
});

const GOOD = {
  model: "jev-1.14.0",
  answers: {
    accuracy: { score: 2, confidence: 0.9, probabilities: { "0": 0.05, "1": 0.05, "2": 0.9 } },
    hallucination: { noul: 0.1 },
    answers_question: { noul: 0.8 },
    coherence: { score: 1, confidence: 0.6, probabilities: { "0": 0.1, "1": 0.6, "2": 0.3 } },
    tone: { choice: "warm_friendly", confidence: 0.7, probabilities: { warm_friendly: 0.7, flat: 0.2, inappropriate: 0.1 } },
  },
  usage: { input_tokens: 1000 },
};

// A fetch that answers with reply (an Error to throw, a number for an HTTP
// status) and records the request bodies.
function scripted(reply) {
  const calls = [];
  const fetchImpl = async (_url, init) => {
    calls.push(JSON.parse(init.body));
    if (reply instanceof Error) throw reply;
    if (typeof reply === "number") return new Response("trouble", { status: reply });
    return Response.json(reply);
  };
  return { calls, fetchImpl, options: { apiKey: "test-key", fetchImpl } };
}

test("only a TypeSafe variation turns Jev on, and replace_llm_judges makes it jev-only", () => {
  assert.equal(jevJudgeMode(false, null), "disabled");
  assert.equal(jevJudgeMode(true, { ...variation(), provider: { name: "bedrock" } }), "disabled");
  assert.equal(jevJudgeMode(true, variation()), "jev-alongside");
  assert.equal(jevJudgeMode(true, variation({ replace_llm_judges: true })), "jev-only");
});

test("each question opens with the variation's instructions, a choice's options in criteria_order", () => {
  const questions = jevQuestions(variation());
  assert.equal(questions.accuracy.instructions, "You are grading a reply from a store's assistant. Are the facts right?");
  assert.deepEqual(questions.accuracy.criteria, ["wrong", "mostly right", "right"]);
  assert.deepEqual(questions.hallucination, { type: "noul", instructions: "You are grading a reply from a store's assistant. Is anything invented?" });
  assert.deepEqual(Object.keys(questions.tone.criteria), ["warm_friendly", "flat", "inappropriate"]);
  assert.throws(() => jevQuestions({ ...variation(), model: { name: "jev-1.14.0", custom: {} } }), JevError);
});

test("one request answers every question, each scored from 0 to 1, with its cost", async () => {
  const { calls, options } = scripted(GOOD);
  const run = await askJevJudge(variation(), "user: do you ship to Canada?", "We do.", options);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].state, { conversation: "user: do you ship to Canada?", reply: "We do." });
  const by = Object.fromEntries(run.classifications.map((c) => [c.question, c]));
  assert.deepEqual([by.accuracy.score, by.accuracy.passed], [1, true]);
  assert.deepEqual([by.hallucination.score, by.hallucination.passed], [0.9, true]);
  assert.deepEqual([by.answers_question.score, by.answers_question.passed], [0.8, true]);
  assert.deepEqual([by.coherence.score, by.coherence.passed], [0.5, false]);
  assert.deepEqual([by.tone.score, by.tone.passed, by.tone.label], [0.7, true, "warm_friendly"]);
  assert.equal(by.tone.metricKey, "$ld:ai:judge:jev-tone-ok");
  assert.deepEqual(run.usage, { total: 1000, input: 1000, output: 0 });
  assert.ok(Math.abs(run.costCents - 1000 * 4.2e-8 * 100) < 1e-12);
});

test("a noul answer needs only its noul, between 0 and 1", async () => {
  const noul = { q: { type: "noul", instructions: "?" } };
  const ok = await askJev("jev-1.14.0", {}, noul, scripted({ model: "m", answers: { q: { noul: 0.3 } }, usage: { input_tokens: 1 } }).options);
  assert.equal(ok.answers.q.noul, 0.3);
  for (const answer of [{}, { noul: 1.5 }, { noul: "0.3" }]) {
    await assert.rejects(
      askJev("jev-1.14.0", {}, noul, scripted({ model: "m", answers: { q: answer }, usage: { input_tokens: 1 } }).options),
      JevError,
    );
  }
  const score = { q: { type: "score", instructions: "?", criteria: ["a", "b"] } };
  await assert.rejects(
    askJev("jev-1.14.0", {}, score, scripted({ model: "m", answers: { q: { confidence: 0.5, probabilities: {} } }, usage: { input_tokens: 1 } }).options),
    JevError,
  );
});

test("a score must be one of its levels, and a choice one of its criteria", async () => {
  const ask = (questions, answer) =>
    askJev("jev-1.14.0", {}, questions, scripted({ model: "m", answers: { q: answer }, usage: { input_tokens: 1 } }).options);
  const score = { q: { type: "score", instructions: "?", criteria: ["a", "b", "c"] } };
  for (const level of [3, -1, 1.5]) {
    await assert.rejects(ask(score, { score: level, confidence: 0.5, probabilities: {} }), JevError);
  }
  assert.equal((await ask(score, { score: 2, confidence: 0.5, probabilities: {} })).answers.q.score, 2);
  const choice = { q: { type: "choice", instructions: "?", criteria: { yes: "Yes.", no: "No." } } };
  await assert.rejects(ask(choice, { choice: "maybe", confidence: 0.5, probabilities: {} }), JevError);
});

test("classify rejects what it cannot score, and passes on the exact value, not the rounded one", () => {
  assert.throws(() => classify("accuracy", QUESTIONS.accuracy, { score: 3, confidence: 0.9, probabilities: {} }), JevError);
  assert.throws(() => classify("tone", QUESTIONS.tone, { choice: "warm_friendly", confidence: 0.7, probabilities: {} }), JevError);
  assert.throws(
    () => classify("tone", QUESTIONS.tone, { choice: "warm_friendly", confidence: 0.7, probabilities: { warm_friendly: 2 } }),
    JevError,
  );
  const near = classify("answers_question", QUESTIONS.answers_question, { noul: 0.49996 });
  assert.deepEqual([near.score, near.passed], [0.5, false]);
  const inverted = classify("hallucination", QUESTIONS.hallucination, { noul: 0.50004 });
  assert.deepEqual([inverted.score, inverted.passed], [0.5, false]);
});

test("only the questions for the attached judges are asked", async () => {
  assert.deepEqual(jevQuestionsFor(["togglewear-accuracy-judge"]), ["accuracy", "hallucination"]);
  assert.deepEqual(jevQuestionsFor(["togglewear-coherence-judge"]), ["coherence", "tone"]);
  const { calls, options } = scripted(GOOD);
  const run = await askJevJudge(variation(), "request: a note", "A note.", options, ["accuracy", "hallucination"]);
  assert.deepEqual(Object.keys(calls[0].questions), ["accuracy", "hallucination"]);
  assert.deepEqual(run.classifications.map((c) => c.question), ["accuracy", "hallucination"]);
});

test("Jev disagrees with a judge when one passes the reply and the other does not", () => {
  const run = { classifications: [
    { question: "accuracy", score: 1, passed: true },
    { question: "hallucination", score: 0.9, passed: true },
    { question: "coherence", score: 0.5, passed: false },
    { question: "tone", score: 0.7, passed: true },
  ] };
  const accuracy = (score) => ({ judgeConfigKey: "togglewear-accuracy-judge", metricKey: "$ld:ai:judge:accuracy", score });
  const coherence = (score) => ({ judgeConfigKey: "togglewear-coherence-judge", metricKey: "$ld:ai:judge:coherence", score });
  assert.equal(jevDisagreement(run, [accuracy(0.9)]), 0);
  assert.equal(jevDisagreement(run, [accuracy(0.3)]), 1);
  assert.equal(jevDisagreement(run, [accuracy(0.9), coherence(0.9)]), 1);
  assert.equal(jevDisagreement(run, [accuracy(0.9), coherence(0.4)]), 0);
  // Tone is no part of Coherence: a flat reply that is clear still agrees.
  const flat = { classifications: [
    { question: "coherence", score: 1, passed: true },
    { question: "tone", score: 0.2, passed: false },
  ] };
  assert.equal(jevDisagreement(flat, [coherence(0.9)]), 0);
  // Nothing to compare: no judge it stands for scored.
  assert.equal(jevDisagreement(run, [{ judgeConfigKey: "togglewear-decision-policy-judge", score: 0.1 }]), undefined);
});

// ---- Through judge() ----

await initClient({
  variation: (...args) => globalThis.stubClient.variation(...args),
  track: (...args) => globalThis.stubClient.track(...args),
  flush: async () => {},
  close: () => {},
});

const context = { kind: "user", key: "shopper" };
const replyTrackData = { runId: "reply-run", configKey: "swag-assistant", variationKey: "standard", version: 1 };

// The reply's attached judge, as invoke() hands it back.
const accuracyTask = {
  configKey: "togglewear-accuracy-judge",
  judgeConfig: {
    model: { name: "scripted-judge" },
    provider: { name: "bedrock" },
    messages: [{ role: "system", content: "Score the reply." }],
    evaluationMetricKey: "$ld:ai:judge:accuracy",
  },
  judgeMeta: { enabled: true, variationKey: "accuracy-judge", version: 1, mode: "judge" },
  actualOutput: "",
  userContext: context,
  judgeProvider: "bedrock",
  judgeMode: "messages",
  collapseMessages: false,
  evaluationMetricKey: "$ld:ai:judge:accuracy",
  parentTrackData: replyTrackData,
};

// Serves jev as ai-judge-jev, answers Jev with jevReply and the LLM judge
// with 0.9, and returns what judge() returned and sent.
async function judged(jev, jevReply = GOOD, tasks = [accuracyTask]) {
  const sent = [];
  globalThis.stubClient = {
    variation: async (key, _ctx, fallback) => (key === JEV_JUDGE_KEY && jev ? jev : fallback),
    track: (key, ctx, data, value) => sent.push({ key, ctx, data, value }),
  };
  globalThis.judgeReply = JSON.stringify({ reasoning: "Right.", score: 0.9 });
  const { calls, fetchImpl } = scripted(jevReply);
  const [fetchWas, keyWas] = [globalThis.fetch, process.env.TYPESAFE_API_KEY];
  globalThis.fetch = fetchImpl;
  process.env.TYPESAFE_API_KEY = "test-key";
  const errors = [];
  try {
    const results = await judge(tasks, context, "user: do you ship to Canada?", "We do.", (err) => errors.push(err));
    return { results, sent, calls, errors, value: (key) => sent.filter((s) => s.key === key).map((s) => s.value) };
  } finally {
    globalThis.fetch = fetchWas;
    if (keyWas === undefined) delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY = keyWas;
  }
}

test("disabled: Jev is not asked, and the LLM judge scores as before", async () => {
  const { results, calls, sent } = await judged(undefined);
  assert.equal(calls.length, 0);
  assert.deepEqual(results.map((r) => r.judgeConfigKey), ["togglewear-accuracy-judge"]);
  assert.ok(!sent.some((s) => s.key.startsWith("jev-")));
});

test("jev-alongside: both judge, Jev's scores land on the reply's run, and agreement is sent", async () => {
  const { results, calls, value, sent } = await judged(variation());
  assert.equal(calls.length, 1);
  assert.deepEqual(value("$ld:ai:judge:accuracy"), [0.9]);
  const jevScores = sent.filter((s) => s.key.startsWith("$ld:ai:judge:jev-"));
  // Only the Accuracy judge is attached, so only its two questions.
  assert.deepEqual(jevScores.map((s) => s.key), ["$ld:ai:judge:jev-accuracy", "$ld:ai:judge:jev-hallucination-free"]);
  for (const s of jevScores) {
    assert.equal(s.data.runId, "reply-run");
    assert.equal(s.data.configKey, "swag-assistant");
    assert.equal(s.data.judgeConfigKey, JEV_JUDGE_KEY);
  }
  assert.deepEqual(value("jev-judge-error"), [0]);
  assert.deepEqual(value("jev-judge-disagreement"), [0]);
  assert.equal(value("jev-judge-cost-cents").length, 1);
  const jevRun = sent.find((s) => s.key === "jev-judge-error").data;
  assert.equal(jevRun.configKey, JEV_JUDGE_KEY);
  assert.equal(jevRun.variationKey, "jev-alongside");
  assert.deepEqual(value("$ld:ai:tokens:input").at(-1), 1000);
  assert.equal(results.filter((r) => r.judgeConfigKey === JEV_JUDGE_KEY).length, 2);
});

test("jev-only: the LLM judges it stands for do not run, and Jev's scores go on their metrics", async () => {
  const task = (configKey, metric) => ({ ...accuracyTask, configKey, evaluationMetricKey: metric });
  const tasks = [
    accuracyTask,
    task("togglewear-relevance-judge", "$ld:ai:judge:relevance"),
    task("togglewear-coherence-judge", "$ld:ai:judge:coherence"),
  ];
  const { results, value, sent, calls } = await judged(variation({ replace_llm_judges: true }), GOOD, tasks);
  assert.deepEqual(Object.keys(calls[0].questions), ["accuracy", "hallucination", "answers_question", "coherence", "tone"]);
  assert.ok(!sent.some((s) => s.key === "judge-parse-error"));
  assert.deepEqual(value("jev-judge-disagreement"), []);
  // The lowest of the questions that stand for each: accuracy 1 and
  // hallucination-free 0.9; answers_question 0.8; coherence 0.5.
  assert.deepEqual(value("$ld:ai:judge:accuracy"), [0.9]);
  assert.deepEqual(value("$ld:ai:judge:relevance"), [0.8]);
  assert.deepEqual(value("$ld:ai:judge:coherence"), [0.5]);
  const standIn = sent.find((s) => s.key === "$ld:ai:judge:accuracy").data;
  assert.equal(standIn.runId, "reply-run");
  assert.equal(standIn.judgeConfigKey, JEV_JUDGE_KEY);
  assert.deepEqual([...new Set(results.map((r) => r.judgeConfigKey))], [JEV_JUDGE_KEY]);
});

test("a Jev failure sends jev-judge-error and leaves the LLM judge's score", async () => {
  const { results, errors, value } = await judged(variation(), 400);
  assert.equal(errors.length, 1);
  assert.ok(errors[0] instanceof JevError);
  assert.deepEqual(value("jev-judge-error"), [1]);
  assert.deepEqual(value("$ld:ai:generation:error"), [1]);
  assert.deepEqual(value("$ld:ai:judge:accuracy"), [0.9]);
  assert.deepEqual(results.map((r) => r.judgeConfigKey), ["togglewear-accuracy-judge"]);
});

test("Jev does not judge where none of the judges it stands for is attached", async () => {
  const policy = { ...accuracyTask, configKey: "togglewear-decision-policy-judge", evaluationMetricKey: "$ld:ai:judge:decision-policy" };
  const { calls, value } = await judged(variation({ replace_llm_judges: true }), GOOD, [policy]);
  assert.equal(calls.length, 0);
  assert.deepEqual(value("$ld:ai:judge:decision-policy"), [0.9]);
});

// ---- Outside the reply's trace ----

// The SDK's judge handler records an invoke_agent span under whatever span is
// active. Under the route's, saving the conversation to a dataset takes a
// judge's span for the agent's, so judge() runs them with none active. A
// context manager on AsyncLocalStorage, as the observability plugin
// registers, so the route's span really is active around judge().
const { AsyncLocalStorage } = await import("node:async_hooks");
const otel = await import("@opentelemetry/api");
const storage = new AsyncLocalStorage();
otel.context.setGlobalContextManager({
  active: () => storage.getStore() ?? otel.ROOT_CONTEXT,
  with: (ctx, fn, thisArg, ...args) => storage.run(ctx, () => fn.apply(thisArg, args)),
  bind: (_ctx, target) => target,
  enable() { return this; },
  disable() { return this; },
});

test("the judges run outside the reply's trace", async () => {
  const routeSpan = otel.trace.wrapSpanContext({
    traceId: "8e31db8153baea001f656726a9e4d04f",
    spanId: "11f3c9711669b5f0",
    traceFlags: otel.TraceFlags.SAMPLED,
  });
  globalThis.judgeParentSpan = undefined;
  const { results, activeAfter } = await otel.context.with(
    otel.trace.setSpan(otel.context.active(), routeSpan),
    async () => {
      const { results } = await judged(undefined);
      return { results, activeAfter: otel.trace.getSpan(otel.context.active()) };
    },
  );
  assert.deepEqual(results.map((r) => r.score), [0.9]);
  assert.equal(globalThis.judgeParentSpan, null);
  // The route's own context is left as it was.
  assert.equal(activeAfter, routeSpan);
});
