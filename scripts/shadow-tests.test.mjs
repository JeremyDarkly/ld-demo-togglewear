// Runs a shadow test's task through shadowHandlers() and runShadows()
// (lib/aiServer.ts) on the AI SDK's own runShadow(), on a stubbed
// LaunchDarkly client and the scripted judge handler: that the shadow runs
// the route's model call and not its judges, that its judges read the input
// the served reply's judges read, and that nothing it sends lands on the
// served variation's $ld:ai: keys. No LaunchDarkly or AWS credentials
// needed. With the other tests:
//
//   npm test
//
// or on its own:
//
//   node --no-warnings --test scripts/shadow-tests.test.mjs
import "./tool-call-errors-register.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";

const { config: aiConfig, initClient } = await import("@launchdarkly/ai-node");
const { ConfigChanged, runShadows, shadowHandlers, storeHandlers, UnusableAnswer } = await import("../lib/aiServer.ts");

const CONFIG_KEY = "personal-stylist";
const JUDGE_KEY = "togglewear-accuracy-judge";
const context = { kind: "user", key: "shopper-1" };

// The Accuracy judge's variation, as LaunchDarkly serves it.
const judgeValue = {
  _ldMeta: { enabled: true, variationKey: "accuracy-judge", version: 1, mode: "judge" },
  provider: { name: "bedrock" },
  model: { name: "scripted-judge" },
  messages: [{ role: "system", content: "Score the reply." }],
  evaluationMetricKey: "$ld:ai:judge:accuracy",
};

// The Personal Stylist as LaunchDarkly serves it with a shadow test on the
// fallthrough: Opus served, Sonnet shadowed for every request.
const variationValue = (variationKey, model) => ({
  _ldMeta: { enabled: true, variationKey, version: 1, mode: "completion" },
  provider: { name: "bedrock" },
  model: { name: model },
  messages: [{ role: "system", content: "Write a note." }],
});
const stylistValue = {
  ...variationValue("claude-opus-5-5", "claude-opus-5-5"),
  shadowConfiguration: {
    variations: { "claude-sonnet-4-6": variationValue("claude-sonnet-4-6", "claude-sonnet-4-6") },
    shadows: {
      fallthrough: [
        { id: "shadow-1", variationKey: "claude-sonnet-4-6", samplingRate: 1, endsAt: Date.now() + 86_400_000 },
      ],
    },
  },
};

await initClient({
  variation: async (key, _ctx, fallback) =>
    key === JUDGE_KEY ? judgeValue : key === "ai-judge-jev" ? (globalThis.jevValue ?? fallback) : fallback,
  variationDetail: async (key, _ctx, fallback) =>
    key === CONFIG_KEY ? { value: stylistValue, reason: { kind: "FALLTHROUGH" } } : { value: fallback },
  track: (...args) => globalThis.sent.push(args),
  flush: async () => {},
  close: () => {},
});

// One sampled shadow of the Personal Stylist on Claude Haiku 4.5, as
// invoke() with skipShadows hands it back.
function shadowTask() {
  return {
    configKey: CONFIG_KEY,
    shadowRequestId: "shadow-1",
    config: {
      model: { name: "claude-haiku-4-5" },
      provider: { name: "bedrock" },
      messages: [{ role: "system", content: "Write a note for {{shopper_name}}." }],
      judgeConfiguration: { judges: [{ key: JUDGE_KEY, samplingRate: 1 }] },
    },
    meta: { enabled: true, variationKey: "claude-haiku-4-5", version: 1, mode: "completion" },
    userInput: "The prompt the route asked invoke() with",
    history: undefined,
    variables: { shopper_name: "a guest who has not signed in" },
    context,
    timeoutSeconds: 30,
    trackData: {
      runId: "served-run",
      isShadow: true,
      primaryVariationKey: "claude-opus-5-5",
      shadowRequestId: "shadow-1",
      ownerKind: "fallthrough",
      ownerId: "",
    },
    spanAttributes: { "launchdarkly.is_shadow": true },
  };
}

const JUDGE_INPUT = "data: shopper {\"name\":\"a guest\"}\nrequest: The stylist note for the Hoodie";

// Runs one shadow with run as the route's model call, and returns what
// it called and sent.
async function shadowed(run) {
  globalThis.sent = [];
  globalThis.judgeCalls = [];
  globalThis.judgeReply = JSON.stringify({ reasoning: "Right.", score: 0.8 });
  const calls = [];
  const handlers = shadowHandlers(CONFIG_KEY, async (...args) => {
    calls.push(args);
    return run(...args);
  });
  await runShadows([shadowTask()], handlers, JUDGE_INPUT);
  const sent = globalThis.sent.map(([key, , data, value]) => ({ key, data, value }));
  return { calls, sent, judgeCalls: globalThis.judgeCalls };
}

test("the shadow runs the route's model call, and its judge runs on the judges' handler", async () => {
  const { calls, judgeCalls } = await shadowed(async () => ({
    output: "Size: M\nPairing: none\nNote: Warm and easy.",
    usage: { input: 1500, output: 80 },
  }));
  assert.equal(calls.length, 1);
  const [config, , , vars] = calls[0];
  assert.equal(config.model.name, "claude-haiku-4-5");
  assert.equal(vars.shopper_name, "a guest who has not signed in");
  assert.equal(vars.__ld.configKey, CONFIG_KEY);
  assert.equal(judgeCalls.length, 1);
});

test("the shadow's judge reads the served reply's judge input and the shadow's answer", async () => {
  const { judgeCalls } = await shadowed(async () => ({ output: "Size: M\nPairing: none\nNote: Warm and easy." }));
  const asked = JSON.stringify(judgeCalls[0]);
  assert.ok(asked.includes("The stylist note for the Hoodie"), "the judge input is the store's");
  assert.ok(!asked.includes("The prompt the route asked invoke() with"), "not the prompt invoke() was given");
  assert.ok(asked.includes("Warm and easy."), "the shadow's answer");
});

test("everything the shadow sends is on $ld:ai-shadow: keys, marked as a shadow of the served run", async () => {
  const { sent } = await shadowed(async () => ({ output: "Size: M\nPairing: none\nNote: Warm.", usage: { input: 1500, output: 80 } }));
  const shadowRun = sent.filter((s) => s.data?.configKey === CONFIG_KEY);
  assert.ok(shadowRun.length > 0);
  for (const s of shadowRun) {
    assert.ok(s.key.startsWith("$ld:ai-shadow:"), `${s.key} is a shadow key`);
    assert.equal(s.data.isShadow, true);
    assert.equal(s.data.runId, "served-run");
    assert.equal(s.data.variationKey, "claude-haiku-4-5");
  }
  assert.ok(!sent.some((s) => s.key.startsWith("$ld:ai:") && s.data?.configKey === CONFIG_KEY));
  assert.deepEqual(
    sent.filter((s) => s.key === "$ld:ai-shadow:judge:accuracy").map((s) => s.value),
    [0.8],
  );
});

test("an unusable shadow answer is a shadow error, and is not judged", async () => {
  const { sent, judgeCalls } = await shadowed(async () => {
    throw new UnusableAnswer("The shadow stylist returned no usable note", "not json");
  });
  assert.equal(judgeCalls.length, 0);
  assert.ok(sent.some((s) => s.key === "$ld:ai-shadow:generation:error"));
  assert.ok(!sent.some((s) => s.key.startsWith("$ld:ai:") && s.data?.configKey === CONFIG_KEY));
});

// ---- Why the routes ask for skipShadows ----
//
// Without skipShadows, config() runs each sampled shadow itself, on the
// handlers the route gave invoke(), the store's wildcard ones. These run the
// served call through storeHandlers as the Personal Stylist route did before
// shadows, and record what reaches the route's own model call.

// Waits for the SDK's background shadow to send its last event.
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

async function servedWithoutSkip(inspected) {
  globalThis.sent = [];
  globalThis.judgeCalls = [];
  const calls = [];
  const handler = storeHandlers(async (config) => {
    calls.push(config.model.name);
    return { output: `note from ${config.model.name}`, usage: { input: 10, output: 5 } };
  }, inspected);
  const ran = await aiConfig({ key: CONFIG_KEY, handler, skipJudges: true }).invoke("asked", context, {});
  await settle();
  const sent = globalThis.sent.map(([key, , data]) => ({ key, data }));
  return { ran, calls, sent };
}

test("without skipShadows, the shadow runs on the route's own handler, which refuses it", async () => {
  const { ran, calls, sent } = await servedWithoutSkip({ variationKey: "claude-opus-5-5", version: 1 });
  assert.equal(ran.response, "note from claude-opus-5-5");
  // The route's model call ran once, for the served note: the inspected
  // variation check threw ConfigChanged for Sonnet before it could run.
  assert.deepEqual(calls, ["claude-opus-5-5"]);
  const errors = sent.filter((s) => s.key === "$ld:ai-shadow:generation:error");
  assert.equal(errors.length, 1);
  assert.equal(errors[0].data.variationKey, "claude-sonnet-4-6");
  assert.ok(ConfigChanged);
});

test("without skipShadows or the variation check, the route's own model call runs the shadow too", async () => {
  const { calls } = await servedWithoutSkip(undefined);
  // The closure that writes the shopper's note ran a second time, on Sonnet.
  assert.deepEqual(calls, ["claude-opus-5-5", "claude-sonnet-4-6"]);
});

test("with skipShadows, nothing runs in the background and the shadow comes back as a task", async () => {
  globalThis.sent = [];
  const calls = [];
  const handler = storeHandlers(async (config) => {
    calls.push(config.model.name);
    return { output: "note", usage: { input: 10, output: 5 } };
  }, { variationKey: "claude-opus-5-5", version: 1 });
  const ran = await aiConfig({ key: CONFIG_KEY, handler, skipJudges: true, skipShadows: true }).invoke(
    "asked",
    context,
    {},
  );
  await settle();
  assert.deepEqual(calls, ["claude-opus-5-5"]);
  assert.deepEqual(ran.shadowTasks.map((t) => t.meta.variationKey), ["claude-sonnet-4-6"]);
  assert.ok(!globalThis.sent.some(([key]) => key.startsWith("$ld:ai-shadow:")));
});

// ---- The shadow's judges' spans ----

const SPAN_ATTRIBUTES_KEY = Symbol.for("@launchdarkly/ai-server:span-attributes");

test("a shadow's judge is handed the shadow's span attributes, which its handler puts on its span", async () => {
  const { judgeCalls } = await shadowed(async () => ({ output: "Size: M\nPairing: none\nNote: Warm." }));
  const [, , , vars] = judgeCalls[0];
  assert.equal(vars.__ld.configKey, JUDGE_KEY);
  assert.deepEqual(vars[SPAN_ATTRIBUTES_KEY], {
    "launchdarkly.is_shadow": true,
    "launchdarkly.shadow.request.id": "shadow-1",
    "launchdarkly.shadow.primary.variation.key": "claude-opus-5-5",
  });
});

// ---- The environment's id ----

test("the store's flag store keeps the environment's id the data source gives it", async () => {
  const { FlagStore } = await import("../lib/flagStore.ts");
  const store = new FlagStore();
  assert.equal(store.getInitMetaData(), undefined);
  await new Promise((done) => store.init({ features: {} }, done, { environmentId: "env-1" }));
  assert.deepEqual(store.getInitMetaData(), { environmentId: "env-1" });
});

// ai-judge-jev on jev-only, asking the two questions that stand for the
// Accuracy judge.
const jevOnly = {
  _ldMeta: { enabled: true, variationKey: "jev-only", version: 1, mode: "judge" },
  provider: { name: "TypeSafe" },
  model: {
    name: "jev-1.14.0",
    custom: {
      replace_llm_judges: true,
      questions: {
        accuracy: { type: "score", instructions: "Are the facts right?", criteria: ["wrong", "mostly right", "right"], pass_min: 0.7 },
        hallucination: { type: "noul", instructions: "Is anything invented?", invert: true, pass_min: 0.5 },
      },
    },
  },
  messages: [{ role: "system", content: "You are grading a reply from a store's assistant." }],
};

test("on jev-only, Jev answers for the shadow's Accuracy judge, on the shadow's judge metric", async () => {
  const jevCalls = [];
  const [fetchWas, keyWas] = [globalThis.fetch, process.env.TYPESAFE_API_KEY];
  globalThis.fetch = async (_url, init) => {
    jevCalls.push(JSON.parse(init.body));
    return Response.json({
      model: "jev-1.14.0",
      answers: {
        accuracy: { score: 2, confidence: 0.9, probabilities: { "0": 0.05, "1": 0.05, "2": 0.9 } },
        hallucination: { noul: 0.3 },
      },
      usage: { input_tokens: 1000 },
    });
  };
  process.env.TYPESAFE_API_KEY = "test-key";
  globalThis.jevValue = jevOnly;
  try {
    const { sent, judgeCalls } = await shadowed(async () => ({ output: "Size: M\nPairing: none\nNote: Warm and easy." }));
    assert.equal(judgeCalls.length, 0, "the LLM judge does not run");
    assert.equal(jevCalls.length, 1);
    assert.ok(JSON.stringify(jevCalls[0]).includes("The stylist note for the Hoodie"), "Jev reads the judge input");
    assert.ok(JSON.stringify(jevCalls[0]).includes("Warm and easy."), "and the shadow's answer");
    const scores = sent.filter((s) => s.key === "$ld:ai-shadow:judge:accuracy");
    // The lower of accuracy (1) and hallucination-free (0.7).
    assert.deepEqual(scores.map((s) => s.value), [0.7]);
    assert.ok(!sent.some((s) => s.key.startsWith("$ld:ai:judge:")), "nothing on the served judge metric");
  } finally {
    delete globalThis.jevValue;
    globalThis.fetch = fetchWas;
    if (keyWas === undefined) delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY = keyWas;
  }
});

test("a shadow answer a content filter withheld is refused before it is parsed, as a served one is", async () => {
  const { AIMessage } = await import("@langchain/core/messages");
  const { shadowModelCall } = await import("../lib/llmTrace.ts");
  const { ContentFiltered } = await import("../lib/aiServer.ts");
  let parsed = false;
  const filtered = new AIMessage({
    content: "Size: M\nPairing: none\nNote: Warm.",
    response_metadata: { stopReason: "guardrail_intervened" },
  });
  await assert.rejects(
    shadowModelCall("Personal Stylist", "claude-sonnet-4-6", undefined, async () => ({ response: filtered }), () => {
      parsed = true;
      return "Size: M";
    }),
    (err) => err instanceof ContentFiltered && err.reason === "guardrail_intervened",
  );
  assert.equal(parsed, false);
  const fine = new AIMessage({ content: "Size: M", response_metadata: { stopReason: "end_turn" } });
  const done = await shadowModelCall("Personal Stylist", "claude-sonnet-4-6", undefined, async () => ({ response: fine }), () => "parsed");
  assert.equal(done.output, "parsed");
});

test("the shadow traffic generator stops at its 30 minutes, though a note is still being written", async () => {
  const { SCENARIOS } = await import("../lib/generator/scenarios.ts");
  const [fetchWas, timeoutWas] = [globalThis.fetch, AbortSignal.timeout];
  // The 30 minutes, run out at once; the note's request never answers.
  AbortSignal.timeout = () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), 20);
    return controller.signal;
  };
  globalThis.fetch = (_url, init) =>
    new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
  try {
    const stopped = new AbortController();
    const result = await SCENARIOS.stylistShadowTraffic({ client: {}, signal: stopped.signal, port: 1, update: () => {} });
    assert.match(result, /^Stopped after 30 minutes\./);
    // Stopped by the user, it ends as an abort, as every generator does.
    const user = new AbortController();
    const running = SCENARIOS.stylistShadowTraffic({ client: {}, signal: user.signal, port: 1, update: () => {} });
    user.abort(new Error("Stopped"));
    await assert.rejects(running, /Stopped/);
  } finally {
    globalThis.fetch = fetchWas;
    AbortSignal.timeout = timeoutWas;
  }
});
