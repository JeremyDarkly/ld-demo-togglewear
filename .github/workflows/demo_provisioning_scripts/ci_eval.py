"""Evaluate the store's AI Configs offline, as demo_resources.py defines them.

    python ci_eval.py [--config fraud-decision-agent] [--variation claude-sonnet-4-6] [--inline]
    python ci_eval.py --config swag-assistant --variation fireworks-glm-flash --dataset swag-assistant

For each entry in CI_EVALS, and each variation its config's targeting serves
and any in the entry's also, the AI SDK generates an answer for every row of
its dataset in the project's Library, on Bedrock with your AWS credentials,
then runs the entry's scorers and the
judges attached to the variation, and any of the entry's own, each judge
followed by its companions in JUDGE_COMPANIONS. An entry with tools gives the
model stand-ins to call (swag_tools.py), and the judges see the calls the SDK
recorded. A variation on a TypeSafe model config is Jev, which is asked
through the store's own client instead of Bedrock (jev_handler), with
TYPESAFE_API_KEY; without the key it is skipped, and the summary says so.
A variation on a Fireworks model config runs on Fireworks (chat_model), with
FIREWORKS_API_KEY, and is skipped the same way without it. One on an Azure AI
Foundry model config, the Swag Assistant's azure-foundry, runs on Azure with
AZURE_FOUNDRY_ENDPOINT and AZURE_FOUNDRY_API_KEY, and is skipped without
them or without AZURE_FOUNDRY_DEPLOYMENT, which demo_resources.py defines it
by. --dataset runs on
another dataset in the Library, by its key, in place of the one DATASETS
gives the targets it belongs to, such as one made of promoted traces.
The variation's model, parameters and prompt come from
demo_resources.py rather than from LaunchDarkly, so a commit is evaluated
before any project has it. The judges come from the project in .env, the demo
project demo_resources.py builds, and the evaluations land there. A judge the
project doesn't have yet, such as one a branch adds or renames, is left out of
its target, which runs on without it; the summary names it and says the
project needs the change applied, and the script exits non-zero.

The Library's copy is the dataset: the file in datasets/ named by the entry
only seeded it (DATASETS in demo_resources.py gives the key), and rows saved
there from traces or edited there are evaluated with the rest. --inline runs
the file's rows instead, to try a change to a file before its rows are added
to the Library. A code scorer leaves a row without the metadata or variables
it reads, such as one saved from a trace, to the judges: it scores 1, so it
fails nothing in LaunchDarkly, and the summary counts the row as not graded.

The judge alone decides a row. A companion, the same rubric on another model,
is there to compare with: the summary counts the rows each passed and how
often the two agree, but a companion's low scores aren't listed as misses.

Before any model call, each seed file is checked: a duplicate row or a line
outside ASCII stops the run, and a row too long for LaunchDarkly's upload
screen is a warning in the summary.

Results are advisory: a failed verdict is reported, not raised. The script
exits non-zero only when a run can't be completed or a judge was missing. It
writes a Markdown summary to --summary-file, $GITHUB_STEP_SUMMARY in GitHub
Actions.

Needs requirements-ci-eval.txt, LD_API_KEY, LD_PROJECT_KEY and LD_SDK_KEY in
.env or the environment, AWS credentials with Bedrock, and Node 22.18 or later
for the stand-in tools and Jev, which also needs TYPESAFE_API_KEY.
"""

import argparse
import asyncio
import contextvars
import hashlib
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request
from urllib.parse import urlsplit
from dataclasses import dataclass, field
from datetime import UTC, datetime
from math import isfinite

from dotenv import load_dotenv

# Before demo_resources.py is imported, which reads AZURE_FOUNDRY_DEPLOYMENT
# when it builds its tables.
HERE = os.path.dirname(os.path.abspath(__file__))
load_dotenv(os.path.join(HERE, "..", "..", "..", ".env"))

from langchain_aws import ChatBedrockConverse
from launchdarkly_ai_langchain_agents import create_langchain_agents_handler
from launchdarkly_ai_langchain_messages import create_langchain_messages_handler
from launchdarkly_ai_server import (AIConfig, EvaluationsError, Judge, ProviderHandler, Scorer, init_evaluations,
                                   parse_json_with_possible_fences, shutdown)

from code_checks import (SIGNAL_POINTS, answer_of, case_note_covers_the_case, decision_matches_points,
                         demo_summary_names_decision, stylist_reply, stylist_reply_usable)

from langchain_core.messages import HumanMessage, SystemMessage

import swag_tools
from demo_resources import (AGENT_CONFIGS, AZURE_FOUNDRY_VARIATION, AGENT_OPTIMIZATIONS, AI_CONFIGS, CI_EVALS, DATASETS, JUDGE_COMPANIONS,
                            PROMPT_SNIPPETS)

# LaunchDarkly fills {{snippet.<key>#<version>}} in when it serves a config,
# but the SDK's own templates don't match a key with a dash or a version, so a
# prompt taken from demo_resources.py has them filled in here.
SNIPPET = re.compile(r"\{\{snippet\.([a-z0-9-]+)#\d+\}\}")
SNIPPETS = {spec["key"]: spec["text"] for spec in PROMPT_SNIPPETS}


def fill_snippets(text):
    return SNIPPET.sub(lambda m: SNIPPETS[m.group(1)], text)


@dataclass
class Miss:
    row: str
    expected: str
    actual: str
    # In --json-out only: the answer the row was judged on, and the judge's
    # whole reasoning.
    answer: str = ""
    reasoning: str = ""


@dataclass
class Result:
    config: str
    variation: str
    dataset: str
    rows: int = 0
    # The Library dataset's key the run read, or empty for --inline, and the
    # rows' hash: a run is only compared row by row with a baseline run over
    # the same rows.
    dataset_key: str = ""
    dataset_sha: str = ""
    # scorer -> labels of the rows it left to the judges, for lacking what it
    # reads (ungraded).
    ungraded: dict = field(default_factory=dict)
    key: str = ""
    passed: bool | None = None
    url: str = ""
    summary: dict = field(default_factory=dict)
    misses: list = field(default_factory=list)
    error: str = ""
    # The first few distinct errors rows raised. The SDK counts those rows as
    # errors but doesn't say why.
    row_errors: list = field(default_factory=list)
    # judge key -> every score it gave, for the summary's mean and lowest.
    judge_scores: dict = field(default_factory=dict)
    # judge key -> {row index: score}, for the rows each judge passed and
    # whether a judge and its companion agree.
    judge_rows: dict = field(default_factory=dict)
    # row label -> {criterion: passed}, from each scorer, each judge but the
    # companions at its threshold and each acceptance statement at its own,
    # for the rows each passed and whether a scorer agrees with what checks
    # what it does.
    verdicts: dict = field(default_factory=dict)
    # criterion -> scorer, judge or statement, for each that gave a verdict.
    kinds: dict = field(default_factory=dict)
    # (judge key, companion key, threshold) for each companion that ran.
    companions: list = field(default_factory=list)
    # Judges and companions the project doesn't have, so they were left out.
    missing_judges: list = field(default_factory=list)
    missing_companions: list = field(default_factory=list)
    # Companions of a missing judge, left out since there's nothing to compare
    # them with.
    skipped_companions: list = field(default_factory=list)
    # What serves the variation, from served_variations: empty when only a
    # variations override or --variation picked it.
    served_by: list = field(default_factory=list)
    # The stand-in tools the model was given, by key: empty for an entry
    # without tools.
    tools: list = field(default_factory=list)
    # Why the variation wasn't run, such as Jev without TYPESAFE_API_KEY:
    # neither an error nor a result.
    skipped: str = ""


# ---- Scorers ----
#
# Each records its misses on the Result being run, since LaunchDarkly's run
# summary only counts rows. Which Result that is is a context variable, not a
# global, so runs going at once (--parallel) each record on their own:
# run_target sets it in its own task, and the SDK calls the scorers in tasks
# and threads it starts from there (asyncio.gather, asyncio.to_thread), which
# carry it with them.

_current = contextvars.ContextVar("current_result", default=None)


def current_result():
    """The Result of the run this scorer is scoring a row for, or None outside one."""
    return _current.get()


def row_label(metadata, row_input):
    """How a row is named in the summary: its scenario, or who and what it is about.

    A row with none of those, such as one saved from a trace, is named by a
    hash of its input: the summary is public, and the row's text may not be.
    Every seed file's row has one of them."""
    metadata = metadata or {}
    if metadata.get("scenario"):
        return metadata["scenario"]
    named = [metadata[k] for k in ("shopper", "product") if metadata.get(k)]
    if not named:
        return "row " + hashlib.sha256(str(row_input).encode()).hexdigest()[:8]
    question = " ".join(str(row_input).split())[:60]
    # A row about a product is named by it; otherwise its question says which it is.
    if "product" in metadata:
        return " / ".join(named)
    return f"{' / '.join(named)}: {question}" if named else question


def record_verdict(result, name, kind, metadata, row_input, passed):
    """Record whether the row passed a criterion, under the row's label."""
    if result is not None:
        result.kinds.setdefault(name, kind)
        result.verdicts.setdefault(row_label(metadata, row_input), {})[name] = bool(passed)


def ungraded(name, row):
    """A row a code scorer can't grade, such as one saved from a trace: it
    scores 1, so LaunchDarkly fails nothing on it, and the judges decide it."""
    if current_result() is not None:
        current_result().ungraded.setdefault(name, []).append(row_label(row.metadata, row.input))
    return 1.0


# The specialists whose tools find risk signals, and the thresholds the
# points are held to (REVIEW_AT and DECLINE_AT in lib/fraudAgent.ts).
SIGNAL_TOOLS = ("check-payment-risk", "check-shipping-address")
REVIEW_AT, DECLINE_AT = 40, 70


def risk_points(metadata):
    """A row's total risk points: its risk_points, as every seed row has, or
    else the signals its saved tool calls found, as a row saved from a trace
    has them (metadata.tool_calls). Added up as riskScore in lib/fraudAgent.ts
    does, at most 100, from each tool's last successful call, as the store
    keeps them (lib/orderReviewTools.ts). None when the row has neither, or
    its metadata, tool calls or a call's output isn't what the store saves.
    It never raises: Jev's handler reads every row's points before any row
    runs, so one malformed row must leave only itself without points.
    """
    if not isinstance(metadata, dict):
        return None
    if metadata.get("risk_points") is not None:
        return metadata["risk_points"]
    calls = metadata.get("tool_calls")
    if not isinstance(calls, list):
        return None
    found = {}
    for call in calls:
        if not isinstance(call, dict) or call.get("name") not in SIGNAL_TOOLS or call.get("status") != "success":
            continue
        try:
            output = json.loads(call.get("output") or "")
        except (TypeError, ValueError):
            return None
        signals = output.get("signals") if isinstance(output, dict) else None
        if not isinstance(signals, list) or not all(
                isinstance(s, dict) and isinstance(s.get("points"), (int, float))
                and not isinstance(s.get("points"), bool) and isfinite(s["points"]) for s in signals):
            return None
        found[call["name"]] = signals
    if len(found) < len(SIGNAL_TOOLS):
        return None
    return min(100, sum(s["points"] for signals in found.values() for s in signals))


def decision_for(points):
    """The decision the points call for, as decisionFor in lib/fraudAgent.ts."""
    return "decline" if points >= DECLINE_AT else "review" if points >= REVIEW_AT else "approve"


def score_decision(row, output):
    """decision_matches_points (code_checks.py) on a dataset row, with the
    miss listed when the decision or the total is wrong. A row saved from a
    trace has no expected_decision: it is the one its points call for."""
    metadata = row.metadata or {}
    points = risk_points(metadata)
    expected = metadata.get("expected_decision") or (None if points is None else decision_for(points))
    if expected is None or points is None:
        return ungraded("decision-matches-points", row)
    result = decision_matches_points(output, expected, points)
    record_verdict(current_result(), "decision-matches-points", "scorer", metadata, row.input, result.passed)
    if current_result() is not None and result.reasons:
        answer = answer_of(output) or {}
        current_result().misses.append(Miss(row_label(metadata, row.input), f"{expected}, {points} points",
                                   f"{answer.get('decision')}, {answer.get('score')} points" if answer
                                   else f"no decision: {str(output)[:120]}"))
    return result.score


def score_stylist_reply(row, output):
    """stylist_reply_usable (code_checks.py) on a dataset row, with the
    sizes and catalog its variables gave the stylist."""
    variables = row.variables or {}
    if not variables.get("product_facts") or not variables.get("catalog"):
        return ungraded("stylist-reply-usable", row)
    sizes = json.loads(variables.get("product_facts") or "{}").get("sizes") or []
    catalog = [p["slug"] for p in json.loads(variables.get("catalog") or "[]")]
    result = stylist_reply_usable(output, sizes, catalog)
    record_verdict(current_result(), "stylist-reply-usable", "scorer", row.metadata, row.input, result.passed)
    if result.reasons and current_result() is not None:
        current_result().misses.append(Miss(row_label(row.metadata, row.input), "a reply the page can use",
                                   "; ".join(result.reasons), answer=str(output)))
    return result.score


def score_case_note(row, output):
    """case_note_covers_the_case (code_checks.py) on a dataset row, with each
    signal's points read from the row's input."""
    metadata = row.metadata or {}
    if metadata.get("expected_decision") is None:
        return ungraded("case-note-covers-the-case", row)
    result = case_note_covers_the_case(output, metadata.get("expected_decision"),
                                       SIGNAL_POINTS.findall(row.input or ""))
    record_verdict(current_result(), "case-note-covers-the-case", "scorer", metadata, row.input, result.passed)
    if result.reasons and current_result() is not None:
        current_result().misses.append(Miss(row_label(metadata, row.input), "the note the prompt asks for",
                                   "; ".join(result.reasons),
                                   answer=output if isinstance(output, str) else json.dumps(output)))
    return result.score


def score_summary_names_decision(row, output):
    """demo_summary_names_decision (code_checks.py) on a dataset row. It's
    comparison only, so its failures aren't listed as misses."""
    result = demo_summary_names_decision(output)
    record_verdict(current_result(), "demo-summary-names-decision", "scorer", row.metadata, row.input, result.passed)
    return result.score


SCORERS = {"decision-matches-points": score_decision, "stylist-reply-usable": score_stylist_reply,
           "case-note-covers-the-case": score_case_note,
           "demo-summary-names-decision": score_summary_names_decision}

# Scorers there only to compare with the others: deliberately weak checks,
# held to 0 in LaunchDarkly so they never fail a row, kept out of the misses,
# and shown in the summary's own "Comparison only" table.
COMPARISON_ONLY = {"demo-summary-names-decision"}

# The share of a run's rows each judge and scorer must pass for LaunchDarkly
# to pass it on the run, unless the CI_EVALS entry's pass_rate says
# otherwise. Without one LaunchDarkly holds each to its own default of 95%,
# which one miss in an 18-row dataset fails. 0.8 allows three misses there,
# and two of the tool-calling dataset's 13. A companion or comparison-only
# scorer, held to 0 on each row, can't fail a run whatever its pass rate.
# It doesn't change the summary's passed or failed, which, as the SDK has it
# (EvalRunResult.passed), is no row failed, errored or pending.
DEFAULT_PASS_RATE = 0.8

# Scorer -> the criteria that check what it does, for the summary's "Same
# verdict as". The case note's scorer checks its structure, as the first
# acceptance statement does; the second, that every fact is grounded, is a
# different requirement. The stylist's judges ask about the note, which its
# scorer doesn't check.
AGREES_WITH = {
    "decision-matches-points": ["togglewear-decision-policy-judge"],
    "case-note-covers-the-case": ["case-note-quality-1"],
    "stylist-reply-usable": [],
    "demo-summary-names-decision": ["decision-matches-points", "togglewear-decision-policy-judge"],
}


# ---- Acceptance statements ----
#
# An agent optimization's acceptance statements, each judged as a scorer of
# its own, by the optimization's judge model at its threshold. For a config
# with no judges attached, they say what a good answer is without CI having
# a judge config of its own in LaunchDarkly, which only has what
# demo_resources.py builds.
STATEMENT_JUDGE = (
    "You judge whether a response from an AI agent meets one statement. The message history "
    "is what the agent was handed, and the response is what it wrote.\n\n"
    "Statement: {statement}\n\n"
    "Score from 0 to 1 how fully the response meets the statement: 1.0 when it fully does, "
    "0.0 when it clearly doesn't. Explain your score in one or two sentences, naming what is "
    "missing or wrong."
)


def statement_scorers(optimization_key, pass_rate=DEFAULT_PASS_RATE):
    optimization = next(o for o in AGENT_OPTIMIZATIONS if o["key"] == optimization_key)
    judge = bedrock_model({"model": {"name": optimization["judge_model"],
                                     "parameters": {"maxTokens": 500, "temperature": 0}}})
    judge = judge.with_structured_output(JUDGE_SCHEMA)

    def scorer(index, spec):
        name = f"{optimization_key}-{index}"

        async def fn(row, output):
            verdict = await judge.ainvoke([
                SystemMessage(STATEMENT_JUDGE.format(statement=spec["statement"])),
                HumanMessage(judge_request(row.input or "", output)),
            ])
            score = numeric_score(verdict.get("score"))
            if score is None:
                raise ValueError(f"{name} gave no score: {verdict}")
            record_verdict(current_result(), name, "statement", row.metadata, row.input, score >= spec["threshold"])
            if score < spec["threshold"] and current_result() is not None:
                current_result().misses.append(Miss(
                    row_label(row.metadata, row.input), f"{name} ≥ {spec['threshold']}",
                    f"{score:.2f}: {' '.join(str(verdict.get('reasoning')).split())[:200]}",
                    answer=str(output), reasoning=str(verdict.get("reasoning"))))
            if current_result() is not None:
                current_result().judge_scores.setdefault(name, []).append(score)
            return score

        return Scorer(name=name, fn=fn, threshold=spec["threshold"], pass_rate_threshold=pass_rate)

    return [scorer(i, spec) for i, spec in enumerate(optimization["acceptance_statements"], 1)]


# ---- What the judges see ----
#
# Each route in the store hands its judges its own input and response, which
# the SDK puts in their {{message_history}}, and their rubrics rely on it.
# Keyed by config: a function of the dataset row and the answer that returns
# (input, response), as that route builds them. A config with none gets the
# row's input and the answer.

def _order_decision_view(row, answer, **_):
    # pages/api/order-review/index.ts adds the total, which the Decision
    # Policy judge reads from the last line.
    points = risk_points(row["metadata"])
    if points is None:
        raise KeyError("risk_points")  # recording_handler gives the judges the row's input as it is
    return f"{row['input']}\n\nRisk points the specialists' tools found: {points}.", answer


def shopper_line(variables):
    # The store's shopperLine in lib/aiServer.ts: who the prompt was told the
    # shopper is, so a reply that rightly names their tier is not scored as
    # having invented it.
    shopper = {"name": variables["shopper_name"], "loyalty_tier": variables["loyalty_tier"]}
    return "data: shopper " + json.dumps(shopper, separators=(",", ":"), ensure_ascii=False)


def _stylist_view(row, answer, **_):
    # pages/api/personal-stylist/index.ts gives the judges the shopper and the
    # facts in the chat's "data:" form, and the reply as the page shows it.
    v = row["variables"]
    product = json.loads(v["product_facts"])
    history = "\n".join([shopper_line(v),
                         f"request: The stylist note for {product['name']}",
                         f"data: product {v['product_facts']}",
                         f"data: orders {v['order_history']}",
                         f"data: catalog {v['catalog']}"])
    reply = stylist_reply(answer) or {}
    names = {p["slug"]: p["name"] for p in json.loads(v["catalog"])}
    size = reply.get("size") if len(product.get("sizes") or []) > 1 else None
    response = "\n".join([f"Size: {size or 'one size'}",
                          f"Pairing: {names.get(reply.get('pairing'), 'none')}",
                          f"Note: {reply.get('note', '')}"])
    return history, response


# One call in the trajectory the SDK puts in a judge's message_history
# (render_trajectory in launchdarkly_ai_server/trajectory.py).
TRAJECTORY_CALL = re.compile(r"^\d+\. (\S+)\n   arguments: (.*?)\n   (result|error): (.*?)"
                             r"(?=\n\d+\. |\n\(\d+ further|\Z)", re.M | re.S)
TRUNCATED = "… (truncated)"


def tool_lines(message_history, calls=None):
    """The row's tool calls as "tool:" lines, from the trajectory the SDK
    recorded, with the tools it listed as available or its note that none was
    called.

    The SDK cuts a result over 2,000 characters short, which would hide most
    of a browse of the catalogue from the judges, so a cut result is filled in
    from calls, the stand-ins' own record of the row's calls in order.
    """
    block = next((part for part in message_history.split("\n\n")
                  if part.startswith(("Tools available: ", "Tool calls made ", "No tool calls "))), "")
    lines = [line for line in block.split("\n")
             if line.startswith(("Tools available: ", "No tool calls ", "("))]
    for position, (name, arguments, kind, value) in enumerate(TRAJECTORY_CALL.findall(block)):
        full = calls[position] if calls and position < len(calls) else None
        if kind == "result" and value.endswith(TRUNCATED) and full and full[0] == name:
            value = json.dumps(full[2], separators=(",", ":"), ensure_ascii=False)
        lines.append(f"tool: {name}({arguments}) -> " + (f"error: {value}" if kind == "error" else value))
    return "\n".join(lines)


def _swag_view(row, answer, variables=None, calls=None):
    # pages/api/swag-assistant/index.ts: the shopper, the conversation, then
    # each tool call and what it returned, as "tool:" lines. A row with
    # tool_results has them already; with stand-in tools they come from the
    # SDK's trajectory.
    if "tool_results" in row["variables"]:
        tools = row["variables"]["tool_results"]
    else:
        tools = tool_lines((variables or {}).get("message_history", ""), calls)
    return "\n".join([shopper_line(row["variables"]), f"user: {row['input']}"]
                     + ([tools] if tools else [])), answer


JUDGE_VIEWS = {
    "fraud-decision-agent": _order_decision_view,
    "personal-stylist": _stylist_view,
    "swag-assistant": _swag_view,
}

# The answer an acceptance statement's judge (statement_scorers) fills in,
# with the conversation and the response in one user message
# (judge_request). The judge configs in LaunchDarkly are asked the SDK's way
# instead, through {{message_history}} (recording_handler). LangChain needs
# the title for Bedrock.
JUDGE_SCHEMA = {
    "title": "evaluation",
    "description": "The score and the reasoning behind it.",
    "type": "object",
    "properties": {"score": {"type": "number", "minimum": 0, "maximum": 1,
                             "description": "Score between 0.0 and 1.0."},
                   "reasoning": {"type": "string", "description": "Reasoning behind the score."}},
    "required": ["score", "reasoning"],
}


def numeric_score(score):
    """The score as a float, or None when it isn't a finite number. A bool isn't one."""
    if isinstance(score, bool) or not isinstance(score, (int, float)):
        return None
    return float(score) if isfinite(score) else None


def parse_judge_response(raw):
    """(score, reasoning) from a judge's answer, as the SDK reads it.

    The SDK's own parser is in an internal module, so this does what it does
    with the JSON parser it exports. Raises ValueError when the answer isn't a
    JSON object.
    """
    parsed = raw if isinstance(raw, dict) else parse_json_with_possible_fences(raw) if isinstance(raw, str) else None
    if not isinstance(parsed, dict) or not parsed:
        raise ValueError("Invalid JSON from judge")
    return parsed.get("score"), parsed.get("reasoning") or parsed.get("reason") or ""


def judge_request(history, response):
    return f"MESSAGE HISTORY:\n{history}\n\nRESPONSE TO EVALUATE:\n{response}"


def row_key(row_input, variables, names):
    """Which row a judge call is for. Inputs repeat (four rows are the stylist
    note for the hoodie), so the row's own variables are part of it."""
    return json.dumps([row_input, {k: (variables or {}).get(k) for k in sorted(names)}])


def message_history(variables, history, response):
    """A judge's {{message_history}} as the SDK builds it, from the store's
    input and response in place of the row's: the parts, then the formatting
    instructions the SDK hands the judge (build_message_history in
    launchdarkly_ai_server/judge_scoring.py, which is internal)."""
    parts = [history, response, variables.get("formatting_instructions", "")]
    return "\n\n".join(part for part in parts if part)


def recording_handler(inner, result, rows, judge_view, thresholds):
    """Wrap the handler to show judges what the store shows them, and record judge scores.

    A judge is asked the SDK's way, as the store asks it: its prompt's
    {{message_history}} and the response as its user message. Only what goes
    in them changes, to the input and response the store's route builds.

    thresholds is judge_thresholds'. Every judge's score is recorded against
    its row, and a judge's low score is listed as a miss; a companion's isn't,
    since the judge decides the row.
    """
    names = {k for r in rows for k in r["variables"]}
    by_key = {row_key(r["input"], r["variables"], names): r for r in rows}
    index_of = {id(r): i for i, r in enumerate(rows)}
    # Row id -> the stand-in tools' calls for it, for the judges.
    tool_calls = {}

    async def recorded(config, user_input=None, tool_handlers=None, variables=None, history=None):
        judging = bool(variables) and "formatting_instructions" in variables
        row = by_key.get(row_key(variables.get("input", ""), variables, names)) if judging else None
        if judging:
            if row is None:
                raise RuntimeError("judge call for a row ci_eval.py can't find")
            plain = lambda r, answer, **_: (r["input"], answer)  # noqa: E731
            # Not history: that is the SDK's list of chat turns, passed on to
            # the handler below, and a string there breaks every judge call.
            try:
                judged, user_input = (judge_view or plain)(row, user_input, variables=variables,
                                                           calls=tool_calls.get(id(row)))
            except KeyError:
                # A row without what the store's view is built from, such as
                # one saved from a trace: the judges get its input as it is.
                judged, user_input = plain(row, user_input)
            variables = {**variables, "message_history": message_history(variables, judged, user_input),
                         "response_to_evaluate": user_input}
        elif tool_handlers:
            # The stand-ins answer as the row's shopper. Set here, in the
            # row's own task, so the tool calls the handler makes see it.
            generating = by_key.get(row_key(user_input or "", variables, names))
            swag_tools.SHOPPER.set(((generating or {}).get("metadata") or {}).get("shopper"))
            if generating is not None:
                tool_calls[id(generating)] = []
                swag_tools.CALLS.set(tool_calls[id(generating)])
        try:
            output = await inner(config, user_input, tool_handlers, variables, history)
        except Exception as error:
            message = f"{type(error).__name__}: {error}"[:300]
            if message not in result.row_errors and len(result.row_errors) < 3:
                result.row_errors.append(message)
            raise
        # An output_format answer comes back as a dict, which the SDK hands
        # the judges as their user message, and LangChain refuses. The store
        # has it as JSON text, so the judges get that.
        if not judging and isinstance(output.get("output"), dict):
            output = {**output, "output": json.dumps(output["output"])}
        threshold = thresholds.get(config.get("evaluationMetricKey", ""))
        if judging and threshold is not None:
            try:
                raw, reason = parse_judge_response(output.get("output", output.get("response")))
            except ValueError:
                return output  # the SDK reports it as an invalid judge output
            score = numeric_score(raw)
            if score is not None:
                result.judge_scores.setdefault(threshold[0], []).append(score)
                result.judge_rows.setdefault(threshold[0], {})[index_of[id(row)]] = score
            if score is not None and not threshold[2]:
                record_verdict(result, threshold[0], "judge", row.get("metadata"), row["input"],
                               score >= threshold[1])
            if score is not None and score < threshold[1] and not threshold[2]:
                result.misses.append(Miss(row_label(row.get("metadata"), row["input"]), f"{threshold[0]} ≥ {threshold[1]}",
                                          f"{score:.2f}: {' '.join(str(reason).split())[:200]}",
                                          answer=str(user_input),
                                          reasoning=str(reason)))
        return output

    return ProviderHandler(recorded, provides_for=inner.provides_for, capture_content=inner.capture_content,
                           providers=inner.providers)


# ---- Running ----

# LaunchDarkly's parameter names, as LangChain's Bedrock model takes them. The
# handler would pass maxTokens on as an extra field in the request to Bedrock,
# for the config under test and for every judge.
BEDROCK_PARAMETERS = {"maxTokens": "max_tokens", "temperature": "temperature", "topP": "top_p"}


def bedrock_model(invocation):
    """The LangChain model for a call, for the handler to use in place of its own."""
    model = invocation.get("model") or {}
    parameters = model.get("parameters") or {}
    return ChatBedrockConverse(
        model=model["name"], region_name=os.getenv("AWS_REGION", "us-east-1"),
        **{BEDROCK_PARAMETERS[k]: v for k, v in parameters.items() if k in BEDROCK_PARAMETERS and v is not None})


# A variation on one of LaunchDarkly's Fireworks model configs, such as the
# Swag Assistant's fireworks-glm-flash, runs on Fireworks with
# FIREWORKS_API_KEY, as it does in the store (lib/langchainModel.ts). The
# catalog names the provider "Fireworks AI". Everything else, the judges
# included, runs on Bedrock. LangChain's Fireworks model takes the same
# parameter names as its Bedrock one.
FIREWORKS_PROVIDERS = {"fireworks ai", "fireworks"}


def is_fireworks(spec):
    """Whether demo_resources.py's variation is on a Fireworks model config."""
    return bool(spec) and spec.get("ai_model_config_key", "").startswith("Fireworks")


# A variation on the project's Azure AI Foundry model config runs on the
# Foundry resource's OpenAI-compatible v1 route, as in the store
# (lib/langchainModel.ts): LangChain's OpenAI model, with the deployment's
# name as the model, which takes the same parameter names again. The
# endpoint can be a request URL pasted from the portal, so only its scheme
# and host are kept.
AZURE_FOUNDRY_PROVIDERS = {"azure ai foundry", "azure", "azure openai", "foundry"}
AZURE_FOUNDRY_ENV = ("AZURE_FOUNDRY_ENDPOINT", "AZURE_FOUNDRY_API_KEY", "AZURE_FOUNDRY_DEPLOYMENT")


def is_azure_foundry(variation_key, spec):
    """Whether the variation is on an Azure AI Foundry model config. Without
    AZURE_FOUNDRY_DEPLOYMENT, demo_resources.py has no such variation, so
    the key says so."""
    return variation_key == AZURE_FOUNDRY_VARIATION or (
        bool(spec) and spec.get("ai_model_config_key", "").startswith("Azure-AI-Foundry."))


def azure_foundry_base_url(endpoint):
    """The Foundry resource's v1 route, from its endpoint or any URL on it."""
    parts = urlsplit(endpoint.strip())
    if not parts.scheme or not parts.netloc:
        # Not SystemExit, so the target fails on its own and the others still run.
        raise ValueError(f"AZURE_FOUNDRY_ENDPOINT is not a URL: {endpoint!r}")
    return f"{parts.scheme}://{parts.netloc}/openai/v1/"


def chat_model(invocation):
    """bedrock_model, or the model for a variation LaunchDarkly serves from Fireworks or Azure AI Foundry."""
    provider = ((invocation.get("provider") or {}).get("name") or "").lower()
    model = invocation.get("model") or {}
    parameters = {BEDROCK_PARAMETERS[k]: v for k, v in (model.get("parameters") or {}).items()
                  if k in BEDROCK_PARAMETERS and v is not None}
    if provider in AZURE_FOUNDRY_PROVIDERS:
        from langchain_openai import ChatOpenAI
        return ChatOpenAI(model=model["name"], base_url=azure_foundry_base_url(os.environ["AZURE_FOUNDRY_ENDPOINT"]),
                          api_key=os.environ["AZURE_FOUNDRY_API_KEY"], use_responses_api=False, **parameters)
    if provider not in FIREWORKS_PROVIDERS:
        return bedrock_model(invocation)
    from langchain_fireworks import ChatFireworks
    return ChatFireworks(model=model["name"], **parameters)


def agent_handler(llm):
    """The handler for agent-mode configs, which binds their output_format.

    The agents handler only asks for output_format in the system prompt and
    returns the model's text, so fraud-decision-agent wrote its decision
    freehand and got the threshold wrong. A config with output_format goes to
    the messages handler instead, which fills it in with structured output, as
    the store's order review does. The CI runs pass no tools, so these configs
    need no tool loop. case-note-agent, which has no output_format, stays on
    the agents handler.
    """
    agents = create_langchain_agents_handler(llm)
    structured = create_langchain_messages_handler(llm)

    async def call(config, user_input=None, tool_handlers=None, variables=None, history=None):
        inner = structured if config.get("outputFormat") else agents
        return await inner(config, user_input, tool_handlers, variables, history)

    return ProviderHandler(call, provides_for=agents.provides_for, capture_content=agents.capture_content,
                           providers=agents.providers)


# ---- Jev ----
#
# A variation on a TypeSafe model config is Jev, TypeSafe's decision model,
# which picks one of the options it is given instead of writing (lib/jev.ts).
# It is asked through the store's own client, which Node runs as TypeScript
# with no npm install (scripts/jev-decision.mjs), and its answer is the JSON
# the store's route fills in, so the scorers and judges see what the store
# would show.
JEV_NODE = ["node", "--no-warnings", "--import", "./scripts/tool-call-errors-register.mjs",
            "scripts/jev-decision.mjs"]

# The bridge and the store code Jev's answer comes from, so --changed reruns a
# Jev variation when any of them change.
JEV_SOURCES = ["scripts/jev-decision.mjs", "lib/jev.ts", "lib/fraudAgent.ts"]


def is_jev(variation):
    """Whether the variation is on a TypeSafe model config, as lib/jev.ts's isJevConfig asks."""
    return (variation or {}).get("ai_model_config_key", "").split(".")[0].lower() == "typesafe"


def jev_handler(variation, rows):
    """The handler for a Jev variation, in place of agent_handler.

    The SDK hands the handler the variation's model and instructions but not
    model.custom, which holds Jev's options and threshold, so those come from
    demo_resources.py, as the rest of the variation does. The total points
    are the row's risk_points (risk_points, from its saved tool calls for a
    row saved from a trace), which the store's route adds up from the
    specialists' tools and the Decision Policy judge is shown too. Jev
    failing raises, which errors the row.
    """
    points = {r["input"]: risk_points(r.get("metadata")) for r in rows}

    async def call(config, user_input=None, tool_handlers=None, variables=None, history=None):
        if points.get(user_input) is None:
            raise RuntimeError("a row with no risk_points and no saved check-payment-risk and "
                               "check-shipping-address calls to add them up from, which Jev is asked with")
        request = {"config": {"provider": {"name": "TypeSafe"},
                              "model": {"name": config["model"]["name"],
                                        "custom": variation["model"].get("custom", {})},
                              "instructions": config.get("instructions", "")},
                   "order": user_input, "points": points[user_input]}
        try:
            process = await asyncio.create_subprocess_exec(
                *JEV_NODE, cwd=swag_tools.ROOT, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE)
            stdout, stderr = await process.communicate(json.dumps(request).encode())
            reply = json.loads(stdout.decode() or "null")
        except (OSError, ValueError) as error:
            raise RuntimeError(f"Jev bridge failed: {type(error).__name__}: {error}") from error
        if process.returncode or not isinstance(reply, dict) or not ("answer" in reply or "error" in reply):
            raise RuntimeError(f"Jev bridge failed: scripts/jev-decision.mjs exited {process.returncode}: "
                               f"{(stderr or stdout).decode()[-300:]}")
        if "error" in reply:
            raise RuntimeError(reply["error"])
        usage = reply.get("usage") or {}
        return {"output": reply["answer"],
                "usage": {"input_tokens": usage.get("input", 0), "output_tokens": usage.get("output", 0)}}

    return ProviderHandler(call, provides_for=("*", "agent"))


def ld_get(path):
    """GET from the LaunchDarkly REST API, for the judge configs the SDK doesn't read for us.

    The SDK's own API client is internal, so this sends the same request it would.
    """
    base = (os.getenv("LD_API_BASE_URI") or "https://app.launchdarkly.com").strip().rstrip("/")
    request = urllib.request.Request(f"{base}/api/v2/{path.lstrip('/')}", headers={
        "Authorization": os.environ["LD_API_KEY"], "Accept": "application/json", "LD-API-Version": "20240415"})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        body = error.read().decode(errors="replace")[:300]
        raise EvaluationsError(f"LaunchDarkly API GET {path} failed with {error.code}: {body}") from None


def spec_for(config_key):
    return next(s for s in AI_CONFIGS + AGENT_CONFIGS if s["config"]["config_key"] == config_key)


def clause_label(clause):
    """A targeting clause as the summary names it, such as "segments gold-members"."""
    values = ", ".join(str(v).lower() if isinstance(v, bool) else str(v) for v in clause.get("values", []))
    if clause.get("op") == "segmentMatch":
        label = f"segments {values}"
    else:
        label = f"{clause.get('attribute')} {clause.get('op')} {values}"
    return f"not {label}" if clause.get("negate") else label


def served_variations(spec):
    """Variation key -> what serves it, in the order DemoBuilder.py's targeting
    lists them: the fallthrough first, then each rule, the guarded rollout's
    two sides and the adaptive trigger's serve, in the order the spec has them.
    """
    served = {spec["fallthrough"]: ["fallthrough"]}
    for name, value in spec.items():
        if name == "rules":
            for number, (variation, clauses) in enumerate(value, start=1):
                served.setdefault(variation, []).append(
                    f"rule {number} ({' and '.join(clause_label(c) for c in clauses)})")
        elif name == "guarded_rollout":
            for side in ("control", "target"):
                served.setdefault(value[side], []).append(f"guarded rollout {side}")
        elif name == "adaptive_trigger":
            served.setdefault(value["serve"], []).append("adaptive trigger")
    return served


def generation_for(target, variation, replace=()):
    """The variation as demo_resources.py defines it, over what LaunchDarkly has.

    replace is (old, new) pairs applied to its prompt, to try a change, such as
    a negative control, without editing demo_resources.py.
    """
    model = variation["model"]
    generation = {"model": model["modelName"], "parameters": dict(model.get("parameters", {}))}
    if "instructions" in variation:
        generation["instructions"] = fill_snippets(variation["instructions"])
    else:
        generation["messages"] = [{**m, "content": fill_snippets(m["content"])} for m in variation["messages"]]
    # A prompt with no user message of its own, which the store fills in
    # with the conversation, gets the entry's user_message for the row.
    if "user_message" in target:
        generation["messages"] = generation["messages"] + [{"role": "user", "content": target["user_message"]}]
    for old, new in replace:
        prompt = json.dumps(generation.get("instructions", generation.get("messages")))
        if json.dumps(old)[1:-1] not in prompt:
            raise SystemExit(f"error: --replace {old!r} is not in {target['config']}'s prompt")
        if "instructions" in generation:
            generation["instructions"] = generation["instructions"].replace(old, new)
        else:
            generation["messages"] = [{**m, "content": m["content"].replace(old, new)} for m in generation["messages"]]
    if "output_format" in target:
        generation["output_format"] = target["output_format"]
    return generation


def library_key(dataset):
    """The Library key of the dataset a seed file in datasets/ seeded."""
    spec = next((d for d in DATASETS if d["file"] == dataset), None)
    if spec is None:
        raise SystemExit(f"error: datasets/{dataset} isn't in DATASETS, so it has no dataset in the Library")
    return spec["key"]


def library_rows(key):
    """Every row of the Library dataset, in the order the SDK runs them.

    The SDK reads them itself to run them, by key. These are for what it
    doesn't hand on: matching a judge call to its row, Jev's points and the
    rows' hash."""
    project, rows, offset = os.environ["LD_PROJECT_KEY"], [], 0
    while True:
        page = ld_get(f"projects/{project}/datasets/{key}/rows?mode=all&limit=200&offset={offset}")
        rows += page.get("items") or []
        offset = len(rows)
        if not page.get("items") or offset >= page.get("totalCount", 0):
            break
    rows.sort(key=lambda r: r["rowIndex"])
    return [{"input": r.get("input") or "", "expectedOutput": r.get("expectedOutput") or "",
             "variables": r.get("variables") or {}, "metadata": r.get("metadata") or {}} for r in rows]


def file_rows(dataset):
    """The seed file's rows, in the shape run() takes, for --inline."""
    with open(os.path.join(HERE, "datasets", dataset), encoding="utf-8") as f:
        rows = [json.loads(line) for line in f if line.strip()]
    return [{"input": r["input"], "expectedOutput": r.get("expected_output", ""),
             "variables": r.get("variables", {}), "metadata": r.get("metadata", {})} for r in rows]


def rows_sha(rows):
    return hashlib.sha256(json.dumps(rows, sort_keys=True).encode()).hexdigest()[:12]


def check_rows(rows, label):
    """Stop the target on two rows with the same input and variables, as
    check_dataset does for a file. LaunchDarkly takes them, from a trace
    promoted twice say, but recording_handler matches judge calls to rows by
    input and variables, so their scores would land on one row."""
    seen = {}
    for number, row in enumerate(rows, start=1):
        key = json.dumps([row.get("input"), row.get("variables", {})], sort_keys=True)
        if key in seen:
            raise ValueError(f"{label} rows {seen[key]} and {number} have the same input and variables, "
                             "so their judge scores couldn't be told apart; remove one in LaunchDarkly")
        seen[key] = number


# --dataset KEY runs on another dataset in the Library in place of the one
# DATASETS gives a target, such as one made of promoted traces. It runs the
# CI_EVALS entries whose seed file has that key, or the dataset's name in
# DATASETS, and the run is linked to the dataset in LaunchDarkly.

def dataset_file(key):
    """The seed file of the DATASETS entry a Library dataset belongs to, by
    its key or its name, and the dataset's name."""
    spec = next((d for d in DATASETS if d["key"] == key), None)
    if spec is not None:
        return spec["file"], spec["name"]
    name = ld_get(f"projects/{os.environ['LD_PROJECT_KEY']}/datasets/{key}").get("name")
    return next((d["file"] for d in DATASETS if d["name"] == name), None), name


# LaunchDarkly's dataset upload screen showed a file with rows over about
# 4,096 characters as empty, so a row this long is warned about.
MAX_ROW_CHARS = 4000


def check_dataset(name):
    """Stop on rows that would spoil a run, before any model call; return the
    rows too long to show in LaunchDarkly's upload screen, as (line, length).

    Two rows with the same input and variables would count twice in pass
    rates, and their tool calls couldn't be told apart. Anything outside
    ASCII is written as a JSON escape, to be safe with the upload screen.
    """
    seen, long_rows = {}, []
    with open(os.path.join(HERE, "datasets", name), encoding="utf-8") as f:
        lines = f.read().splitlines()
    for number, line in enumerate(lines, start=1):
        if not line.strip():
            continue
        if not line.isascii():
            raise SystemExit(f"error: datasets/{name} line {number} has a character outside ASCII; "
                             "write it as a JSON escape, as json.dumps does by default")
        if len(line) >= MAX_ROW_CHARS:
            long_rows.append((number, len(line)))
        row = json.loads(line)
        key = json.dumps([row.get("input"), row.get("variables", {})], sort_keys=True)
        if key in seen:
            raise SystemExit(f"error: datasets/{name} lines {seen[key]} and {number} have the same input "
                             "and variables, so they'd count twice and their tool calls couldn't be told apart")
        seen[key] = number
    return long_rows


def long_rows_warning(long_rows):
    """The summary's warning for check_dataset's long rows: dataset name -> [(line, length)]."""
    if not any(long_rows.values()):
        return ""
    lines = ["", f"### Warning: rows of {MAX_ROW_CHARS:,} characters or more", "",
             "LaunchDarkly's dataset upload screen may show a file with rows this long as empty.", ""]
    for name, rows in long_rows.items():
        lines += [f"- `datasets/{name}` line {number}: {length:,} characters" for number, length in rows]
    return "\n".join(lines) + "\n"


def judges_for(target, spec):
    """(judge, threshold, the judge key it's a companion of or None) for each
    judge an entry runs: the ones attached to its config, then its own, each
    followed by its companions, which share its threshold. A companion's judge
    is {"judgeConfigKey": its key}."""
    judges = []
    for judge in spec.get("judges", []) + target.get("judges", []):
        key, threshold = judge["judgeConfigKey"], judge.get("threshold", 0.7)
        judges.append((judge, threshold, None))
        judges += [({"judgeConfigKey": companion}, threshold, key) for companion in JUDGE_COMPANIONS.get(key, [])]
    return judges


async def judge_thresholds(evals, judges, result):
    """evaluationMetricKey -> (judge key, threshold, the judge it's a companion
    of or None), for judges_for's judges, since a judge call carries only the
    metric key.

    A judge or companion the project doesn't have yet, such as one built
    before it was added, is left out and listed on result, rather than failing
    the run. A missing companion's judge still runs. A missing judge's
    companions are left out too, since there's nothing to compare them with.
    """
    thresholds = {}
    for judge, threshold, companion_of in judges:
        key = judge["judgeConfigKey"]
        if companion_of in result.missing_judges:
            result.skipped_companions.append(key)
            continue
        try:
            config = await asyncio.to_thread(ld_get, f"projects/{evals.project_key}/ai-configs/{key}")
        except EvaluationsError as error:
            if " failed with 404:" not in str(error):
                raise
            (result.missing_judges if companion_of is None else result.missing_companions).append(key)
            continue
        if config["evaluationMetricKey"] in thresholds:
            raise EvaluationsError(f"{key} has the same evaluationMetricKey as "
                                   f"{thresholds[config['evaluationMetricKey']][0]}, so their scores can't be told apart")
        thresholds[config["evaluationMetricKey"]] = (key, threshold, companion_of)
        if companion_of is not None:
            result.companions.append((companion_of, key, threshold))
    return thresholds


async def run_target(evals, target, variation_key, args):
    spec = spec_for(target["config"])
    variation = next(v for v in spec["variations"] if v["ai_config_version_key"] == variation_key)
    key = args.dataset or (None if args.inline else library_key(target["dataset"]))
    # Another Library dataset than the target's own is told apart from it
    # in the summary and the baseline.
    label = f"{key} (LaunchDarkly)" if args.dataset else target["dataset"]
    try:
        # On a thread, as the reread after run() is: up to --parallel targets
        # share this event loop, and a slow page of the Library's rows would
        # otherwise hold up the others' model and judge calls while it waits.
        rows = file_rows(target["dataset"]) if key is None else await asyncio.to_thread(library_rows, key)
        if key is not None:
            check_rows(rows, f"dataset {key!r}")
    except Exception as error:  # a timeout or bad JSON too: report it, run the other targets
        return Result(target["config"], variation_key, label, dataset_key=key or "",
                      error=f"couldn't read the dataset {key or target['dataset']}: "
                            f"{type(error).__name__}: {error}")
    result = Result(target["config"], variation_key, label, rows=len(rows),
                    dataset_key=key or "", dataset_sha=rows_sha(rows))
    stamp = datetime.now(UTC).strftime("%Y%m%d-%H%M%S")
    # The dataset is in the key too: with --parallel, one variation can start
    # on two of its config's datasets in the same second.
    dataset_part = key or target["dataset"].removesuffix(".jsonl").replace("_", "-")
    result.key = f"ci-{args.label}-{target['config']}-{variation_key}-{dataset_part}-{stamp}"
    tools = swag_tools.eval_tools() if target.get("tools") == "swag-assistant" else []
    result.tools = [t.key for t in tools]
    judges = judges_for(target, spec)
    pass_rate = target.get("pass_rate", DEFAULT_PASS_RATE)
    print(f"running {target['config']}/{variation_key} on {len(rows)} rows of "
          + (f"the Library's {key}" if key else f"datasets/{target['dataset']}, inline")
          + (f" with tools {', '.join(result.tools)}" if tools else ""), flush=True)
    token = _current.set(result)
    try:
        thresholds = await judge_thresholds(evals, judges, result)
        run = await evals.run(
            key=result.key,
            # By key, so LaunchDarkly records the run against the Library
            # dataset, at the version it has now.
            dataset=key or rows,
            ai_config=AIConfig(key=target["config"], variation=variation_key),
            generation=generation_for(target, variation, args.replace or ()),
            # The SDK picks the handler by the config's mode: agent_handler
            # for AGENT_CONFIGS, the messages handler for the rest and for
            # every judge.
            # A Jev variation gets jev_handler in agent_handler's place.
            handlers=[recording_handler(inner, result, rows, JUDGE_VIEWS.get(target["config"]), thresholds)
                      for inner in (create_langchain_messages_handler(chat_model),
                                    jev_handler(variation, rows) if is_jev(variation)
                                    else agent_handler(chat_model))],
            # These replace the variation's tools. Without an entry's tools
            # there are none: the store's Order Review agents call theirs
            # before they're handed on, and the other datasets carry what the
            # tools found.
            tools=tools,
            criteria=[Scorer(name=name, fn=SCORERS[name], pass_rate_threshold=pass_rate)
                      if name not in COMPARISON_ONLY
                      else Scorer(name=name, fn=SCORERS[name], threshold=0.0)
                      for name in target.get("scorers", [])]
            + (statement_scorers(target["statements"], pass_rate) if "statements" in target else [])
            # A companion is held to 0 here, so LaunchDarkly never fails a
            # row on it; its own threshold applies in the summary alone.
            + [Judge(key=j["judgeConfigKey"], ground_truth_context=j.get("ground_truth"),
                     pass_rate_threshold=pass_rate,
                     **({"threshold": j["threshold"]} if "threshold" in j else {}))
               if companion_of is None else Judge(key=j["judgeConfigKey"], threshold=0.0)
               for j, _, companion_of in judges
               if j["judgeConfigKey"] not in
               result.missing_judges + result.missing_companions + result.skipped_companions],
            concurrency=args.concurrency,
            poll_timeout_seconds=600,
        )
    except Exception as error:  # report every target, then exit non-zero
        result.error = f"{type(error).__name__}: {error}"
        return result
    finally:
        _current.reset(token)
    if key is not None:
        # run() read the dataset again itself, by key, with no version to
        # pin, so a row added or edited in LaunchDarkly since run_target read
        # it would have run without its shopper context, and the judge
        # scores and the fingerprint would describe other rows.
        try:
            now = await asyncio.to_thread(library_rows, key)
        except Exception as error:  # noqa: BLE001 - say so rather than trust it
            now = f"{type(error).__name__}: {error}"
        if now != rows:
            result.url = run.url
            result.error = (f"{key} changed in LaunchDarkly during the run, or couldn't be read again, so its "
                            "results can't be matched to the rows read before it; run it again")
            return result
    result.passed, result.url = run.passed, run.url
    s = run.summary
    result.summary = {"total": s.total_rows, "passed": s.passed_rows, "failed": s.failed_rows,
                      "errors": s.error_rows}
    return result


# ---- What changed ----
#
# --changed BASE evaluates only what a change could affect: each target
# whose definition differs from the one in demo_resources.py at BASE. A
# target's definition is everything that decides its result: its CI_EVALS
# entry, the variation, its judges' configs and their companions', the prompt
# snippets, the optimization its statements come from, its dataset file and,
# for an entry with tools, the stand-ins, the loader they run under, the store
# code they answer from and the tools' AI_TOOLS entries.

def git(*args):
    return subprocess.run(["git", *args], cwd=HERE, capture_output=True, text=True)


def repo_path(name):
    top = git("rev-parse", "--show-toplevel").stdout.strip()
    return os.path.relpath(os.path.join(HERE, name), top)


def definition(resources, config, dataset, variation_key, dataset_text, sources=None):
    configs = resources.get("AI_CONFIGS", []) + resources.get("AGENT_CONFIGS", [])
    spec = next((s for s in configs if s["config"]["config_key"] == config), None)
    target = next((t for t in resources.get("CI_EVALS", [])
                   if (t["config"], t["dataset"]) == (config, dataset)), None)
    if spec is None or target is None:
        return None
    # What serves the variation is part of it, so a variation that targeting
    # starts to serve is evaluated, though its own definition is unchanged.
    served_by = served_variations(spec).get(variation_key, [])
    companions = resources.get("JUDGE_COMPANIONS", {})
    own = spec.get("judges", []) + target.get("judges", [])
    judges = [next((s for s in configs if s["config"]["config_key"] == key), None)
              for j in own
              for key in [j["judgeConfigKey"], *companions.get(j["judgeConfigKey"], [])]]
    optimization = next((o for o in resources.get("AGENT_OPTIMIZATIONS", [])
                         if o["key"] == target.get("statements")), None)
    return json.dumps({
        "target": target, "served_by": served_by,
        "variation": next((v for v in spec["variations"] if v["ai_config_version_key"] == variation_key), None),
        "judges": judges, "attached": spec.get("judges", []),
        "companions": {j["judgeConfigKey"]: companions.get(j["judgeConfigKey"], []) for j in own},
        "snippets": resources.get("PROMPT_SNIPPETS", []),
        "optimization": optimization, "dataset": dataset_text,
        "tool_sources": {p: (sources or {}).get(p) for p in swag_tools.SOURCES}
        if target.get("tools") else None,
        "jev_sources": {p: (sources or {}).get(p) for p in JEV_SOURCES}
        if is_jev(next((v for v in spec["variations"] if v["ai_config_version_key"] == variation_key), None))
        else None,
        # The schemas and descriptions eval_tools() hands the model.
        "tool_specs": [t for t in resources.get("AI_TOOLS", []) if t["tool_key"] in swag_tools.TOOL_KEYS]
        if target.get("tools") else None,
    }, sort_keys=True, default=str)


def changed_since(base, pairs):
    """The (target, variation) pairs whose definition differs at base, and
    whether the runner itself changed, in which case every pair is."""
    if git("cat-file", "-e", f"{base}^{{commit}}").returncode != 0:
        return pairs, True  # an unknown base, such as the first push of a branch
    # :(top) because git reads a path argument from the directory it runs in.
    code = git("diff", "--name-only", base, "HEAD", "--",
               *(f":(top){repo_path(name)}" for name in ("ci_eval.py", "requirements-ci-eval.txt"))).stdout.strip()
    if code:
        return pairs, True
    shown = git("show", f"{base}:{repo_path('demo_resources.py')}")
    base_resources = {}
    if shown.returncode == 0:
        exec(compile(shown.stdout, "demo_resources.py@base", "exec"), base_resources)
    import demo_resources
    top = git("rev-parse", "--show-toplevel").stdout.strip()
    sources_now, sources_then = {}, {}
    for path in swag_tools.SOURCES + JEV_SOURCES:
        with open(os.path.join(top, path), encoding="utf-8") as f:
            sources_now[path] = f.read()
        shown = git("show", f"{base}:{path}")
        sources_then[path] = shown.stdout if shown.returncode == 0 else None
    changed = []
    for target, variation in pairs:
        name = os.path.join("datasets", target["dataset"])
        with open(os.path.join(HERE, name), encoding="utf-8") as f:
            now_text = f.read()
        then = git("show", f"{base}:{repo_path(name)}")
        now = definition(vars(demo_resources), target["config"], target["dataset"], variation, now_text,
                         sources_now)
        before = definition(base_resources, target["config"], target["dataset"], variation,
                            then.stdout if then.returncode == 0 else None, sources_then)
        if now != before:
            changed.append((target, variation))
    return changed, False


# ---- Compared with a baseline ----

def miss_key(miss):
    return (miss["row"], miss["expected"]) if isinstance(miss, dict) else (miss.row, miss.expected)


def baseline_for(r, baseline):
    """The baseline run of the result's config, variation and dataset, if any."""
    return next((b for b in baseline or [] if (b["config"], b["variation"], b.get("dataset"))
                 == (r.config, r.variation, r.dataset) and not b.get("error")), None)


def comparison(results, baseline):
    """Markdown comparing each result with the baseline run of the same
    config, variation and dataset, or None with no baseline at all."""
    if baseline is None:
        return None
    lines = ["", "### Compared with `main`", ""]
    for r in results:
        if r.error or r.skipped:
            continue
        then = baseline_for(r, baseline)
        name = f"`{r.config}/{r.variation}`" + (" with tools" if r.tools else "")
        if then is None:
            lines.append(f"- {name}: no result on `main` to compare with yet.")
            continue
        passed = f"{then['summary'].get('passed')}/{then['summary'].get('total')} → " \
                 f"{r.summary.get('passed')}/{r.summary.get('total')}"
        means = []
        for judge, scores in sorted(r.judge_scores.items()):
            before = then.get("judge_scores", {}).get(judge)
            if before:
                delta = sum(scores) / len(scores) - sum(before) / len(before)
                means.append(f"{judge} {sum(before) / len(before):.2f} → {sum(scores) / len(scores):.2f}"
                             + (f" ({delta:+.2f})" if abs(delta) >= 0.005 else ""))
        lines.append(f"- {name}: rows passed {passed}" + (f"; {'; '.join(means)}" if means else ""))
        if then.get("dataset_sha") != r.dataset_sha:
            lines.append("  - The dataset changed, so rows aren't compared one by one.")
            continue
        listed_then = {miss_key(m) for m in then.get("misses", [])}
        listed_now = {miss_key(m) for m in r.misses}
        for row, expected in sorted(listed_now - listed_then):
            lines.append(f"  - Newly listed: {row}, {expected}")
        for row, expected in sorted(listed_then - listed_now):
            lines.append(f"  - No longer listed: {row}, {expected}")
    return "\n".join(lines) + "\n"


def unevaluated_note(unevaluated):
    """The summary's list of variations targeting serves that a variations
    override left out: config -> {variation: what serves it}."""
    if not any(unevaluated.values()):
        return ""
    lines = ["", "### Served but not evaluated", "",
             "Targeting serves these, but the config's `variations` in `CI_EVALS` leaves them out.", ""]
    for config, served in unevaluated.items():
        lines += [f"- `{config}/{variation}`: {', '.join(by)}" for variation, by in served.items()]
    return "\n".join(lines) + "\n"


def rows_passed(verdicts, name):
    """(rows passed, rows given a verdict) for a criterion."""
    given = [v[name] for v in verdicts.values() if name in v]
    return sum(given), len(given)


def agreement(r, scorer, other):
    """`other` same/both: the rows the scorer and the other criterion gave
    the same verdict, of the rows both did; empty when none did."""
    both = [v for v in r.verdicts.values() if scorer in v and other in v]
    if not both:
        return ""
    return f"`{other}` {sum(v[scorer] == v[other] for v in both)}/{len(both)}"


KINDS = ("scorer", "judge", "statement")


def criteria_tables(results, baseline=None):
    """The summary's "Rows each scorer and judge passed" table, and the
    "Comparison only" table for COMPARISON_ONLY's scorers. Each count says how
    it changed from the baseline run of the same config, variation and dataset,
    when that run has the criterion."""
    rows, compared = [], []
    for r in results:
        if r.error:
            continue
        then = (baseline_for(r, baseline) or {}).get("verdicts") or {}
        for name, kind in sorted(r.kinds.items(), key=lambda item: (KINDS.index(item[1]), item[0])):
            passed, given = rows_passed(r.verdicts, name)
            counts = f"{passed}/{given}"
            before, before_given = rows_passed(then, name)
            if before_given:
                change = passed - before
                counts += " (no change)" if change == 0 else f" ({change:+d}, was {before}/{before_given})"
            same = " · ".join(a for a in (agreement(r, name, other) for other in AGREES_WITH.get(name, []))
                              if a) or "–"
            line = f"| `{r.config}` | `{r.variation}` | `{r.dataset}` | `{name}` | {kind} | {counts} | {same} |"
            (compared if name in COMPARISON_ONLY else rows).append(line)
    header = ["| AI Config | Variation | Dataset | Criterion | Kind | Rows passed | Same verdict as |",
              "|---|---|---|---|---|---|---|"]
    lines = []
    if rows:
        lines += ["", "**Rows each scorer and judge passed**", "", *header, *rows, "",
                  "A scorer is a code check in `code_checks.py`, a judge passes a row at its threshold, and a "
                  "statement is one of an agent optimization's acceptance statements, at its own threshold. "
                  "Companions are compared with their judges under *Rows each judge passed*. *Same verdict "
                  "as*: the rows where a scorer and a criterion that checks what it does gave the same "
                  "verdict, of the rows both scored."]
    if compared:
        lines += ["", "**Comparison only**", "", *header, *compared, "",
                  "Deliberately weak checks, kept to compare with the ones that check the same thing properly. "
                  "LaunchDarkly holds them to 0, so they never fail a row, and their failures aren't listed "
                  "as misses."]
    return lines


def companion_table(results):
    """The summary's lines comparing each judge with its companions, row by
    row: the rows each passed, at the judge's threshold, out of those it
    scored, and the rows both passed or both failed, out of those both scored."""
    lines = []
    for r in results:
        if r.error:
            continue
        for judge, companion, threshold in r.companions:
            ours, theirs = r.judge_rows.get(judge, {}), r.judge_rows.get(companion, {})
            both = ours.keys() & theirs.keys()
            same = sum((ours[i] >= threshold) == (theirs[i] >= threshold) for i in both)
            lines.append(f"| `{r.config}` | `{r.variation}` | `{r.dataset}` | `{judge}` "
                         f"| {sum(s >= threshold for s in ours.values())}/{len(ours)} | `{companion}` "
                         f"| {sum(s >= threshold for s in theirs.values())}/{len(theirs)} | {same}/{len(both)} |")
    if lines:
        lines = ["", "**Rows each judge passed**", "",
                 "| AI Config | Variation | Dataset | Judge | Rows passed | Companion | Rows passed | Same verdict |",
                 "|---|---|---|---|---|---|---|---|"] + lines
    missing = sorted({key for r in results for key in r.missing_companions})
    if missing:
        lines += ["", f"Not in the project, so not run: {', '.join(f'`{key}`' for key in missing)}. "
                      "Add them to the project as `demo_resources.py` defines them to compare the judges "
                      "with them."]
    return lines


def missing_judges_note(results):
    """The summary's warning about judges the project doesn't have, which
    their targets ran without."""
    missing, skipped = {}, {key for r in results for key in r.skipped_companions}
    for r in results:
        for key in r.missing_judges:
            missing.setdefault(key, []).append(f"`{r.config}/{r.variation}`" + (" with tools" if r.tools else ""))
    if not missing:
        return []
    lines = ["", "**Judges missing from the project**", ""]
    for key, names in sorted(missing.items()):
        companions = [c for c in JUDGE_COMPANIONS.get(key, []) if c in skipped]
        lines.append(f"- `{key}`, so {', '.join(names)} ran without it"
                     + (f" and without its companions, which had nothing to compare with: "
                        f"{', '.join(f'`{c}`' for c in companions)}." if companions else "."))
    lines += ["", "The project doesn't have these judges as `demo_resources.py` defines them. Add or update "
                  "each one in the project as `demo_resources.py` defines it before these evals can use it."]
    return lines


def markdown(results, baseline=None):
    lines = ["## Offline evals", "",
             "| Config | Variation | Served by | Tools | Dataset | Rows passed | Verdict | Run |",
             "|---|---|---|---|---|---|---|---|"]
    for r in results:
        if r.error:
            verdict, passed = f"error: {r.error[:150]}", "–"
        elif r.skipped:
            verdict, passed = f"skipped: {r.skipped}", "–"
        else:
            verdict = "passed" if r.passed else "failed"
            if r.missing_judges:
                verdict += ", without " + ", ".join(f"`{key}`" for key in r.missing_judges)
            passed = f"{r.summary.get('passed', 0)}/{r.summary.get('total', r.rows)}"
            if r.summary.get("errors"):
                passed += f" ({r.summary['errors']} errors)"
        run = f"[{r.key}]({r.url})" if r.url else r.key
        served_by = ", ".join(r.served_by) or "not served by targeting"
        tools = ", ".join(f"`{t}`" for t in r.tools) or "none"
        dataset = f"`{r.dataset_key}`" if r.dataset_key else f"`datasets/{r.dataset}`, inline"
        lines.append(f"| `{r.config}` | `{r.variation}` | {served_by} | {tools} | {dataset} | {passed} | {verdict} "
                     f"| {run} |")
    lines += missing_judges_note(results)
    lines += criteria_tables(results, baseline)
    lines += companion_table(results)
    for r in results:
        # A config can be run with tools and without, on different datasets.
        name = f"{r.config}/{r.variation}" + (" with tools" if r.tools else "")
        for judge, scores in r.judge_scores.items():
            lines.append(f"\n`{name}` {judge}: mean {sum(scores) / len(scores):.2f}, "
                         f"lowest {min(scores):.2f}, over {len(scores)} rows")
        for scorer, labels in sorted(r.ungraded.items()):
            lines.append(f"\n`{name}` {scorer}: {len(labels)} rows not graded, left to the judges for lacking "
                         f"what it reads: {', '.join(labels)}")
        if r.row_errors:
            lines += ["", f"**{name} row errors:**", ""]
            lines += [f"- `{e}`" for e in r.row_errors]
        if r.misses:
            lines += ["", f"<details><summary>{name}: {len(r.misses)} to look at</summary>", "",
                      "| Row | Expected | Actual |", "|---|---|---|"]
            lines += [f"| {m.row} | {m.expected} | {m.actual.replace('|', '/')} |" for m in r.misses]
            lines += ["", "</details>"]
    return "\n".join(lines) + "\n"


def seed_note(args, pairs):
    """The summary's note on seed files a change touched: the runs read the
    Library's datasets, which a change to a file doesn't reach."""
    if args.inline:
        return ("\nThese runs read the seed files in `datasets/`, inline, not the Library's datasets, "
                "so they're kept out of `--baseline-out`.\n")
    if not args.changed or git("cat-file", "-e", f"{args.changed}^{{commit}}").returncode != 0:
        return ""
    files = dict.fromkeys(t["dataset"] for t, _ in pairs)
    changed = [f for f in files if git("diff", "--quiet", args.changed, "HEAD", "--",
                                       f":(top){repo_path(os.path.join('datasets', f))}").returncode]
    if not changed:
        return ""
    lines = ["", "### Seed files changed", "",
             "These runs read the Library's datasets, so a change to a seed file isn't evaluated until "
             "its rows are added to the dataset in the project too. `ci_eval.py --inline` runs the file's.", ""]
    lines += [f"- `datasets/{f}`: the Library's `{library_key(f)}`" for f in changed]
    return "\n".join(lines) + "\n"


def load_baseline(path):
    if not path or not os.path.exists(path):
        return None
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def write_summary(text, args):
    print(text)
    if args.summary_file:
        with open(args.summary_file, "a", encoding="utf-8") as f:
            f.write(text)


async def main(args):
    targets = [t for t in CI_EVALS if not args.config or t["config"] in args.config]
    if not targets:
        sys.exit(f"error: no CI_EVALS entry for {', '.join(args.config)}")
    if args.dataset:
        if args.inline or args.changed:
            sys.exit("error: --dataset runs a Library dataset in place of the targets' own, so it takes no "
                     "--inline or --changed")
        file, name = dataset_file(args.dataset)
        targets = [t for t in targets if t["dataset"] == file]
        if not targets:
            sys.exit(f"error: no CI_EVALS entry runs on {args.dataset!r} ({name}): DATASETS uploads "
                     + (f"it from {file}" if file else "nothing under that name"))
    # What targeting serves and the entry's also, unless the entry's
    # variations or --variation says otherwise. --variation runs one whether
    # targeting serves it or not.
    served = {t["config"]: served_variations(spec_for(t["config"])) for t in targets}
    pairs = [(t, v) for t in targets
             for v in ([args.variation] if args.variation else t.get(
                 "variations", list(dict.fromkeys([*served[t["config"]], *t.get("also", [])]))))]
    unevaluated = {}
    for t in targets:
        if "variations" in t and not args.variation:
            unevaluated[t["config"]] = {v: by for v, by in served[t["config"]].items() if v not in t["variations"]}
    note = unevaluated_note(unevaluated)
    if args.changed:
        pairs, _ = changed_since(args.changed, pairs)
        if not pairs:
            write_summary("## Offline evals\n\nNo AI Config, judge, prompt snippet or dataset that CI "
                          f"evaluates changed since `{args.changed[:7]}`, so nothing was evaluated.\n" + note, args)
            for out in (args.json_out, args.baseline_out):
                if out:
                    with open(out, "w", encoding="utf-8") as f:
                        json.dump([] if out == args.json_out else load_baseline(args.baseline) or [], f)
            return 0
    # The seed files. A Library dataset's rows are checked for duplicates as
    # each target reads them; their length was checked as LaunchDarkly took them.
    long_rows = {} if args.dataset else {
        name: check_dataset(name) for name in dict.fromkeys(t["dataset"] for t, _ in pairs)}
    warning = long_rows_warning(long_rows)
    if warning:
        print(warning, flush=True)
    baseline = load_baseline(args.baseline)
    evals = init_evaluations(project_key=os.environ["LD_PROJECT_KEY"], api_key=os.environ["LD_API_KEY"],
                             sdk_key=os.environ["LD_SDK_KEY"])
    # Up to --parallel pairs at once, each its own run in LaunchDarkly, and
    # --concurrency rows at once within each. The results keep the pairs'
    # order, so the summary reads the same however they finished.
    limit = asyncio.Semaphore(max(1, args.parallel))

    async def evaluate(target, variation):
        async with limit:
            spec = next((v for v in spec_for(target["config"])["variations"]
                         if v["ai_config_version_key"] == variation), None)
            if is_jev(spec) and not os.getenv("TYPESAFE_API_KEY"):
                # Advisory, like the rest: the other targets run on.
                result = Result(target["config"], variation, target["dataset"],
                                skipped="TYPESAFE_API_KEY is empty, so Jev can't be called. Set the secret "
                                        "in the evals environment to evaluate it.")
                print(f"skipping {target['config']}/{variation}: {result.skipped}", flush=True)
            elif is_fireworks(spec) and not os.getenv("FIREWORKS_API_KEY"):
                result = Result(target["config"], variation, target["dataset"],
                                skipped="FIREWORKS_API_KEY is empty, so Fireworks can't be called. Set it "
                                        "to evaluate this variation.")
                print(f"skipping {target['config']}/{variation}: {result.skipped}", flush=True)
            elif is_azure_foundry(variation, spec) and not all(os.getenv(k) for k in AZURE_FOUNDRY_ENV):
                missing = ", ".join(k for k in AZURE_FOUNDRY_ENV if not os.getenv(k))
                result = Result(target["config"], variation, target["dataset"],
                                skipped=f"{missing} {'is' if ',' not in missing else 'are'} empty, so Azure AI "
                                        "Foundry can't be called. Set them to evaluate this variation.")
                print(f"skipping {target['config']}/{variation}: {result.skipped}", flush=True)
            else:
                result = await run_target(evals, target, variation, args)
            result.served_by = served[target["config"]].get(variation, [])
            return result

    try:
        results = list(await asyncio.gather(*(evaluate(t, v) for t, v in pairs)))
    finally:
        await shutdown()
    text = markdown(results, baseline) + note + warning + seed_note(args, pairs)
    if args.baseline:
        text += comparison(results, baseline) or (
            "\n### Compared with `main`\n\nNo result from `main` to compare with yet.\n")
    write_summary(text, args)
    saved = [r.__dict__ | {"misses": [m.__dict__ for m in r.misses]} for r in results]
    if args.json_out:
        with open(args.json_out, "w", encoding="utf-8") as f:
            json.dump(saved, f, indent=2)
    if args.baseline_out:
        # A run on main may evaluate only what changed, so the baseline keeps
        # every other target's latest result and replaces this run's. A result
        # that errored or ran without a judge keeps the previous one.
        complete = [r for r in saved if not r["error"] and not r["skipped"] and not r["missing_judges"]
                    and r["dataset_key"]]
        ran = {(r["config"], r["variation"], r["dataset"]) for r in complete}
        kept = [b for b in baseline or []
                if (b["config"], b["variation"], b.get("dataset")) not in ran]
        with open(args.baseline_out, "w", encoding="utf-8") as f:
            json.dump(kept + complete, f, indent=2)
    return 1 if any(r.error or r.missing_judges for r in results) else 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--config", action="append", help="only this config; repeat for more")
    parser.add_argument("--variation", help="this variation instead of the ones targeting serves")
    parser.add_argument("--inline", action="store_true",
                        help="the seed files' rows from datasets/ instead of the Library's datasets")
    parser.add_argument("--dataset", metavar="KEY",
                        help="another Library dataset's key, such as one of promoted traces, in place of "
                             "the one DATASETS gives each target it belongs to")
    parser.add_argument("--replace", nargs=2, action="append", metavar=("OLD", "NEW"),
                        help="replace OLD with NEW in the prompt; repeat for more")
    parser.add_argument("--label", default="local", help="goes in each run's key, such as pr-12")
    parser.add_argument("--concurrency", type=int, default=4, help="rows at once within each run")
    parser.add_argument("--parallel", type=int, default=4,
                        help="runs at once, each a config's variation on one dataset; 1 runs them in turn")
    parser.add_argument("--summary-file", default=os.getenv("GITHUB_STEP_SUMMARY"))
    parser.add_argument("--json-out")
    parser.add_argument("--changed", metavar="BASE",
                        help="only what changed since this commit; everything, if ci_eval.py did")
    parser.add_argument("--baseline", metavar="FILE",
                        help="a --baseline-out from main to compare with; a missing file is noted, not an error")
    parser.add_argument("--baseline-out", metavar="FILE",
                        help="write the baseline with this run's results in place of their earlier ones")
    sys.exit(asyncio.run(main(parser.parse_args())))
