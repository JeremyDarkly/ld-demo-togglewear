"""Demo resource definitions for DemoBuilder-v2.

Each table below declares one family of LaunchDarkly resources created for
the demo environment.  To add or change a resource, edit the relevant table —
DemoBuilder.py contains the generic creation loops that consume them.

Tables:
    METRICS         -> LDPlatform.create_metric(**spec)
    METRIC_GROUPS   -> LDPlatform.create_metric_group(**spec)
    FLAGS           -> create_flag(**spec["flag"]) + optional "post" follow-up calls
    SEGMENTS        -> created per environment listed, with shared rules
    CONTEXT_KINDS   -> [context_key, for_experiment]
    EXPERIMENTS     -> toggled flag, metrics, create_experiment kwargs
    PROMPT_SNIPPETS -> LDPlatform.create_snippet(**spec)
    AI_TOOLS        -> LDPlatform.create_ai_tool(**spec)
    MODEL_CONFIGS   -> LDPlatform.create_custom_model_config(**spec), before
                       the AI Configs whose variations name them
    AI_CONFIGS      -> create_ai_config(**spec["config"]), its variations,
                       tools, judges, targeting, then switched on
    RELEASE_PLANS, FLAG_RELEASE_PLANS, RELEASE_DEMO_FLAGS
                    -> event projects only, see their section at the end

Entries with {"custom": "<method name>"} defer to a hand-written method on
DemoBuilder for cases that don't fit the generic shape.

The tables started empty on purpose.  What was here described five products —
ToggleBank, Investment, Galaxy Marketplace, Public Sector and LaunchAirways —
and ToggleWear is one.  Rather than rename 49 flags and 41 metrics into retail
clothing, the resources are being rebuilt a capability at a time, so the flag
list in LaunchDarkly always says exactly which capabilities are covered.  The
originals are in git history and in ld-core-demo if any of them are wanted
back.

Flags are numbered rather than lettered: core-demo's A/B/D/P prefixes separate
its verticals, and ToggleWear has none to separate.  The number is the order a
demo walks through them, simplest first, and the name carries the capability,
so the flag list reads as the demo script.  A new flag goes where it belongs in
that script and the ones after it are renumbered, rather than being added at
the end.  The flag keys carry no number, so renumbering never touches the app.

PIPELINE_FLAGS is gone outright: LaunchDarkly has deprecated release
pipelines, so there is nothing for that table to build.
"""

import os
import re

# ==========================================================================
# Resource definition tables
# ==========================================================================

# Metrics — passed straight to LDPlatform.create_metric(**spec)
#
# Every event below is emitted by results_generator.py, not by the storefront.
# A guarded release needs a service that can measurably degrade, and ToggleWear
# has no backend, so the data is synthetic — which is also how core-demo does it.
#
# Note the deliberate split between the two sets. The inventory metrics are
# conversion metrics (one yes/no per context) because a healthy rollout only has
# to avoid regressing. The order-pipeline ones are numeric in percentage points
# because that flag has to show a regression building: the generator tracks 100
# or 0 per event so each chart bucket averages to a smooth mean. Core-demo
# learned this the hard way — as conversion metrics the same chart came out flat
# and stepped, and the detector never fired convincingly.
METRICS = [
    # ---- 06 Live Inventory Service: healthy guarded release ----
    {'metric_key': 'inventory-lookup-success',
     'metric_name': 'Inventory Lookup Success',
     'event_key': 'inventory-lookup-success',
     'metric_description': 'Stock-level lookups that returned a result. The headline metric for '
                           'the live inventory service rollout.',
     'numeric': False,
     'unit': '',
     'success_criteria': 'HigherThanBaseline',
     'tags': ['guarded-release', 'inventory', 'togglewear']},
    {'metric_key': 'inventory-lookup-latency',
     'metric_name': 'Inventory Lookup Latency',
     'event_key': 'inventory-lookup-latency',
     'metric_description': 'Time taken to return a stock level, in milliseconds.',
     'numeric': True,
     'unit': 'ms',
     'success_criteria': 'LowerThanBaseline',
     'tags': ['guarded-release', 'inventory', 'togglewear']},
    {'metric_key': 'inventory-lookup-errors',
     'metric_name': 'Inventory Lookup Errors',
     'event_key': 'inventory-lookup-errors',
     'metric_description': 'Stock-level lookups that failed outright.',
     'numeric': False,
     'unit': '',
     'success_criteria': 'LowerThanBaseline',
     'tags': ['guarded-release', 'inventory', 'togglewear']},
    {'metric_key': 'inventory-lookups-served',
     'metric_name': 'Inventory Lookups Served',
     'event_key': 'inventory-lookups-served',
     'metric_description': 'Total stock-level lookups handled. Attached to the flag for release '
                           'monitoring rather than monitored for regressions.',
     'numeric': True,
     'unit': 'lookups',
     'success_criteria': 'HigherThanBaseline',
     'tags': ['guarded-release', 'inventory', 'togglewear', 'business']},

    # ---- 07 Order Pipeline v2: failed guarded release ----
    {'metric_key': 'order-pipeline-success-rate',
     'metric_name': 'Order Pipeline Success Rate',
     'event_key': 'order-pipeline-success-rate',
     'metric_description': 'Share of orders the pipeline accepted, in percentage points. Falls '
                           'away as the v2 pipeline degrades.',
     'numeric': True,
     'unit': 'pp',
     'success_criteria': 'HigherThanBaseline',
     'tags': ['guarded-release', 'orders', 'togglewear']},
    {'metric_key': 'order-pipeline-latency',
     'metric_name': 'Order Pipeline Latency',
     'event_key': 'order-pipeline-latency',
     'metric_description': 'Time taken to accept an order, in milliseconds. Climbs steadily under '
                           'the v2 pipeline before the rollback fires.',
     'numeric': True,
     'unit': 'ms',
     'success_criteria': 'LowerThanBaseline',
     'tags': ['guarded-release', 'orders', 'togglewear']},
    {'metric_key': 'order-pipeline-error-rate',
     'metric_name': 'Order Pipeline Error Rate',
     'event_key': 'order-pipeline-error-rate',
     'metric_description': 'Share of orders the pipeline rejected, in percentage points. This is '
                           'the metric that trips the automatic rollback.',
     'numeric': True,
     'unit': 'pp',
     'success_criteria': 'LowerThanBaseline',
     'tags': ['guarded-release', 'orders', 'togglewear']},
    {'metric_key': 'orders-processed',
     'metric_name': 'Orders Processed',
     'event_key': 'orders-processed',
     'metric_description': 'Total orders through the pipeline. Attached to the flag for release '
                           'monitoring rather than monitored for regressions.',
     'numeric': True,
     'unit': 'orders',
     'success_criteria': 'HigherThanBaseline',
     'tags': ['guarded-release', 'orders', 'togglewear', 'business']},

    # ---- 08 to 11: the experiments ----
    #
    # Unlike everything above, these events are real: the storefront sends
    # them (lib/events.ts) as well as the generator, so a demo can click
    # through the store and watch its own visit arrive. The event keys have to
    # match EVENTS there exactly.
    {'metric_key': 'product-viewed',
     'metric_name': 'Product Viewed',
     'event_key': 'product-viewed',
     'metric_description': 'Opened a product page. The first step of the purchase funnel.',
     'numeric': False,
     'unit': '',
     'success_criteria': 'HigherThanBaseline',
     'tags': ['experiment', 'funnel', 'togglewear']},
    {'metric_key': 'add-to-cart',
     'metric_name': 'Added to Cart',
     'event_key': 'add-to-cart',
     'metric_description': 'Added anything to the cart, from any page.',
     'numeric': False,
     'unit': '',
     'success_criteria': 'HigherThanBaseline',
     'tags': ['experiment', 'funnel', 'togglewear']},
    {'metric_key': 'upsell-added',
     'metric_name': 'Complete Your Look Add',
     'event_key': 'upsell-added',
     'metric_description': 'Added one of the three "Complete your look" picks on the cart page. '
                           'Its own event so flag 09 can tell these apart from any other add.',
     'numeric': False,
     'unit': '',
     'success_criteria': 'HigherThanBaseline',
     'tags': ['experiment', 'upsell', 'togglewear']},
    {'metric_key': 'checkout-started',
     'metric_name': 'Checkout Started',
     'event_key': 'checkout-started',
     'metric_description': 'Reached checkout with something in the cart.',
     'numeric': False,
     'unit': '',
     'success_criteria': 'HigherThanBaseline',
     'tags': ['experiment', 'funnel', 'togglewear']},
    {'metric_key': 'order-placed',
     'metric_name': 'Order Placed',
     'event_key': 'order-placed',
     'metric_description': 'Placed an order the fraud agent approved. The last step of the '
                           'purchase funnel.',
     'numeric': False,
     'unit': '',
     'success_criteria': 'HigherThanBaseline',
     'tags': ['experiment', 'funnel', 'togglewear']},
    # The same event as Order Placed, read for the value it carries rather
    # than for whether it happened: the order total in dollars, after
    # discounts and with tax. This is the "average order value" in the story.
    {'metric_key': 'order-revenue',
     'metric_name': 'Order Revenue',
     'event_key': 'order-placed',
     'metric_description': 'Order total in US dollars, after discounts and with tax.',
     'numeric': True,
     'unit': '$',
     'success_criteria': 'HigherThanBaseline',
     'tags': ['experiment', 'revenue', 'togglewear']},
    {'metric_key': 'referral-link-copied',
     'metric_name': 'Referral Link Copied',
     'event_key': 'referral-link-copied',
     'metric_description': 'Copied their referral link on the account page. Flag 11\'s '
                           'experiment counts each shopper once, however often they copy it.',
     'numeric': False,
     'unit': '',
     'success_criteria': 'HigherThanBaseline',
     'tags': ['experiment', 'referral', 'togglewear']},

    # ---- 14 Recommendation Engine: adaptive trigger ----
    #
    # What flag 14's adaptive trigger watches. A running total rather than a
    # conversion: a conversion counts each shopper once, so one person
    # clicking through a demo could never cross a threshold of more than a
    # few. The demo generator (Cmd+K in the storefront) sends 1 per failed
    # request.
    {'metric_key': 'recommendations-failed',
     'metric_name': 'Recommendations Failed',
     'event_key': 'recommendations-failed',
     'metric_description': 'The personalized "Recommended for you" row failed to load. Flag '
                           '14\'s adaptive trigger switches to best sellers when this climbs.',
     'numeric': True,
     'unit': 'failures',
     'success_criteria': 'LowerThanBaseline',
     'unit_aggregation_type': 'sum',
     'tags': ['adaptive-trigger', 'recommendations', 'togglewear']},

    # ---- Smart Search: adaptive trigger ----
    #
    # What Smart Search's adaptive trigger watches, a running total for the
    # same reason as flag 14's. Its own event rather than the AI SDK's
    # generation error, which every AI Config sends, the Personal Stylist's
    # generators included, so one of those would switch search's model.
    {'metric_key': 'smart-search-failed',
     'metric_name': 'Smart Search Failed',
     'event_key': 'smart-search-failed',
     'metric_description': 'A Smart Search request whose model call failed. The Smart Search '
                           'AI Config\'s adaptive trigger switches it to its fallback model '
                           'when this climbs.',
     'numeric': True,
     'unit': 'failures',
     'success_criteria': 'LowerThanBaseline',
     'unit_aggregation_type': 'sum',
     'tags': ['adaptive-trigger', 'ai-config', 'smart-search', 'togglewear']},
    # ---- Smart Search: business outcome ----
    #
    # What smart-search-failed cannot say: whether the picks were any good.
    # The search panel sends them (lib/events.ts): a shopper opening a pick,
    # and adding one, from Add under it or from the product page it led to.
    # Clicked and Added are conversions; Pick Revenue reads Added's value,
    # what the cart charges for the product, as Order Revenue reads Order
    # Placed's. Together they answer whether Llama 4 Maverick picks as well
    # as Claude Sonnet 4.6 for less, on an experiment or guarded rollout on
    # the smart-search AI Config.
    {'metric_key': 'smart-search-pick-clicked',
     'metric_name': 'Smart Search Pick Clicked',
     'event_key': 'smart-search-pick-clicked',
     'metric_description': 'Opened one of the products under "Picks for your search".',
     'numeric': False,
     'unit': '',
     'success_criteria': 'HigherThanBaseline',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'smart-search', 'togglewear']},
    {'metric_key': 'smart-search-pick-added',
     'metric_name': 'Smart Search Pick Added',
     'event_key': 'smart-search-pick-added',
     'metric_description': 'Added a Smart Search pick to the cart, from the search panel or from '
                           'the product page the pick led to.',
     'numeric': False,
     'unit': '',
     'success_criteria': 'HigherThanBaseline',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'smart-search', 'togglewear']},
    {'metric_key': 'smart-search-pick-revenue',
     'metric_name': 'Smart Search Pick Revenue',
     'event_key': 'smart-search-pick-added',
     'metric_description': 'What the Smart Search picks sold, in US dollars at the price the '
                           'shopper pays, discounts applied, before tax.',
     'numeric': True,
     'unit': '$',
     'success_criteria': 'HigherThanBaseline',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'smart-search', 'revenue', 'togglewear']},

    # ---- The Order Review's judges ----
    #
    # The scores the Order Decision agent's two judges record. LaunchDarkly
    # makes the metrics for its own judge keys, accuracy and relevance, but
    # not for a judge with a key of its own, so these are made here, the same
    # shape as LaunchDarkly's: the average score per shopper, higher is better.
    {'metric_key': 'order-review-decision-policy',
     'metric_name': 'Order Review Decision Policy',
     'event_key': '$ld:ai:judge:decision-policy',
     'metric_description': 'The Decision Policy judge\'s score for each Order Review decision, '
                           'from 0 to 1: whether it is the decision the risk points call for.',
     'numeric': True,
     'unit': 'score',
     'success_criteria': 'HigherThanBaseline',
     'unit_aggregation_type': 'average',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'judge', 'order-review', 'togglewear']},
    {'metric_key': 'order-review-shopper-message',
     'metric_name': 'Order Review Shopper Message',
     'event_key': '$ld:ai:judge:shopper-message',
     'metric_description': 'The Shopper Message judge\'s score for each Order Review decision\'s '
                           'message to the shopper, from 0 to 1: clear, honest about what happens '
                           'next and free of the review\'s workings.',
     'numeric': True,
     'unit': 'score',
     'success_criteria': 'HigherThanBaseline',
     'unit_aggregation_type': 'average',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'judge', 'order-review', 'togglewear']},
    # The Decision Policy judge's score again, sent by pages/api/order-review on
    # each specialist's run (Payment Risk, Shipping Check, Account History),
    # since the judge's own event carries the Order Decision agent's config and
    # variation. So a rollout or experiment on a specialist can read the score.
    {'metric_key': 'specialist-judge-decision-policy',
     'metric_name': 'Specialist Judge Decision Policy',
     'event_key': 'specialist-judge-decision-policy',
     'metric_description': 'The Decision Policy judge\'s score for each Order Review decision, '
                           'from 0 to 1, recorded on each specialist that reported to it.',
     'numeric': True,
     'unit': 'score',
     'success_criteria': 'HigherThanBaseline',
     'unit_aggregation_type': 'average',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'judge', 'order-review', 'togglewear']},
    # The CI tool-use judge's score (ci_eval.py), recorded on the evaluations
    # it runs in. No variation in the store attaches the judge.
    {'metric_key': 'ci-tool-use',
     'metric_name': 'CI Tool Use',
     'event_key': '$ld:ai:judge:ci-tool-use',
     'metric_description': 'The CI Tool Use judge\'s score for each Swag Assistant reply in the '
                           'offline evals, from 0 to 1: whether it called the tools the question '
                           'needed, with the right arguments, and used what they returned.',
     'numeric': True,
     'unit': 'score',
     'success_criteria': 'HigherThanBaseline',
     'unit_aggregation_type': 'average',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'judge', 'ci-evals', 'togglewear']},

    # ---- AI Configs: the Personal Stylist's guarded rollout and the Cart
    # Recovery experiment ----
    #
    # On the events the AI SDK's tracker sends, so the store's real judge
    # scores, tokens and errors land in them as well as the generator's.
    # LaunchDarkly makes metrics like these by itself, but only once the AI
    # SDK has sent the project events, which a project being built has never
    # done, so a rollout or experiment waiting on those could not start. The
    # same shape as LaunchDarkly's: per shopper, and a shopper with no score
    # or tokens is left out rather than counted as 0.
    {'metric_key': 'ai-judge-accuracy',
     'metric_name': 'AI Judge Accuracy',
     'event_key': '$ld:ai:judge:accuracy',
     'metric_description': 'The Accuracy judge\'s score, from 0 to 1, for each Swag Assistant '
                           'reply, Personal Stylist note and Cart Recovery reminder it reads.',
     'numeric': True,
     'unit': 'score',
     'success_criteria': 'HigherThanBaseline',
     'exclude_empty_events': True,
     'unit_aggregation_type': 'average',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'judge', 'togglewear']},
    {'metric_key': 'ai-judge-relevance',
     'metric_name': 'AI Judge Relevance',
     'event_key': '$ld:ai:judge:relevance',
     'metric_description': 'The Relevance judge\'s score, from 0 to 1, for each Swag Assistant '
                           'reply and Personal Stylist note it reads.',
     'numeric': True,
     'unit': 'score',
     'success_criteria': 'HigherThanBaseline',
     'exclude_empty_events': True,
     'unit_aggregation_type': 'average',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'judge', 'togglewear']},
    # Coherence is not one of LaunchDarkly's built-in judges (accuracy,
    # relevance and toxicity), so, like the Order Review judges' metrics
    # above, this one is made here.
    {'metric_key': 'ai-judge-coherence',
     'metric_name': 'AI Judge Coherence',
     'event_key': '$ld:ai:judge:coherence',
     'metric_description': 'The Coherence judge\'s score, from 0 to 1, for each Swag Assistant '
                           'reply and Personal Stylist note it reads: whether it reads as one '
                           'clear, finished message.',
     'numeric': True,
     'unit': 'score',
     'success_criteria': 'HigherThanBaseline',
     'exclude_empty_events': True,
     'unit_aggregation_type': 'average',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'judge', 'togglewear']},
    # Sent by the store (lib/aiServer.ts) after every judge reply, on the
    # judge's own AI Config: 1 when the reply could not be parsed and its score
    # was lost, 0 when it parsed. The AI SDK records nothing for a lost score,
    # so the average is the only way to see a judge model that keeps breaking.
    {'metric_key': 'judge-parse-error',
     'metric_name': 'Judge Parse Error',
     'event_key': 'judge-parse-error',
     'metric_description': 'Share of judge replies that could not be parsed, so their score was '
                           'lost: 1 for a reply that did not parse, 0 for one that did, averaged.',
     'numeric': True,
     'unit': 'rate',
     'success_criteria': 'LowerThanBaseline',
     'exclude_empty_events': True,
     'unit_aggregation_type': 'average',
     'tags': ['ai-config', 'togglewear']},
    # ---- The Jev judge (ai-judge-jev, lib/jevJudge.ts) ----
    #
    # Jev's five classifications of a reply, each sent by the store on the
    # reply's run, as the LLM judges' scores are, with ai-judge-jev as the
    # judge, so they chart on the Monitoring tab of the config that wrote the
    # reply. Only while jev-alongside or jev-only is served, and only those
    # for the judges the config has: accuracy and hallucination with the
    # Accuracy judge, answers-question with Relevance, coherence and tone with
    # Coherence.
    {'metric_key': 'ai-judge-jev-accuracy',
     'metric_name': 'AI Judge Jev Accuracy',
     'event_key': '$ld:ai:judge:jev-accuracy',
     'metric_description': ('Jev\'s score, from 0 to 1, for whether the facts in a reply match the catalog, order and '
                           'cart data it was given.'),
     'numeric': True,
     'unit': 'score',
     'success_criteria': 'HigherThanBaseline',
     'exclude_empty_events': True,
     'unit_aggregation_type': 'average',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'judge', 'jev-judge', 'togglewear']},
    {'metric_key': 'ai-judge-jev-hallucination-free',
     'metric_name': 'AI Judge Jev Hallucination Free',
     'event_key': '$ld:ai:judge:jev-hallucination-free',
     'metric_description': ('1 minus Jev\'s probability that a reply states a price, size, stock level, date or policy '
                           'it was not given. Higher is better.'),
     'numeric': True,
     'unit': 'score',
     'success_criteria': 'HigherThanBaseline',
     'exclude_empty_events': True,
     'unit_aggregation_type': 'average',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'judge', 'jev-judge', 'togglewear']},
    {'metric_key': 'ai-judge-jev-answers-question',
     'metric_name': 'AI Judge Jev Answers Question',
     'event_key': '$ld:ai:judge:jev-answers-question',
     'metric_description': ('Jev\'s probability that a reply does what was asked of it, the shopper\'s question '
                           'or the request it was written from, or says plainly why it cannot.'),
     'numeric': True,
     'unit': 'score',
     'success_criteria': 'HigherThanBaseline',
     'exclude_empty_events': True,
     'unit_aggregation_type': 'average',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'judge', 'jev-judge', 'togglewear']},
    {'metric_key': 'ai-judge-jev-coherence',
     'metric_name': 'AI Judge Jev Coherence',
     'event_key': '$ld:ai:judge:jev-coherence',
     'metric_description': ('Jev\'s score, from 0 to 1, for whether a reply reads as one clear, finished message.'),
     'numeric': True,
     'unit': 'score',
     'success_criteria': 'HigherThanBaseline',
     'exclude_empty_events': True,
     'unit_aggregation_type': 'average',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'judge', 'jev-judge', 'togglewear']},
    {'metric_key': 'ai-judge-jev-tone-ok',
     'metric_name': 'AI Judge Jev Tone OK',
     'event_key': '$ld:ai:judge:jev-tone-ok',
     'metric_description': ('Jev\'s probability that a reply\'s tone is warm and friendly, as the store\'s own voice is.'),
     'numeric': True,
     'unit': 'score',
     'success_criteria': 'HigherThanBaseline',
     'exclude_empty_events': True,
     'unit_aggregation_type': 'average',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'judge', 'jev-judge', 'togglewear']},
    # The Jev judge's own guardrails, on ai-judge-jev's run. jev-judge-error is
    # 1 when Jev could not answer (no TYPESAFE_API_KEY, a timeout, an HTTP
    # error or a body without an answer), 0 when it did; the LLM judges still
    # run unless jev-only is served.
    {'metric_key': 'jev-judge-error',
     'metric_name': 'Jev Judge Error',
     'event_key': 'jev-judge-error',
     'metric_description': ('Whether the Jev judge could not answer, 1 or 0. The average is the share of '
                           'replies Jev failed to judge.'),
     'numeric': True,
     'unit': 'errors',
     'success_criteria': 'LowerThanBaseline',
     'exclude_empty_events': True,
     'unit_aggregation_type': 'average',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'jev-judge', 'togglewear']},
    # Jev's tokens at a fixed default price in lib/jevJudge.ts, which the
    # variation can override with model.custom.cost_per_input_token and
    # cost_per_output_token. The default is LaunchDarkly's global
    # TypeSafe.jev-1.14.0 model config price: 4.2e-8 US dollars per input
    # token, and 0 per output token, as output is not billed.
    {'metric_key': 'jev-judge-cost-cents',
     'metric_name': 'Jev Judge Cost',
     'event_key': 'jev-judge-cost-cents',
     'metric_description': 'What one Jev judging of a reply cost, in US cents.',
     'numeric': True,
     'unit': 'cents',
     'success_criteria': 'LowerThanBaseline',
     'exclude_empty_events': True,
     'unit_aggregation_type': 'average',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'jev-judge', 'togglewear']},
    # Modelled on code-check-judge-disagreement. Sent on jev-alongside only,
    # once both have judged a reply: 1 when Jev and an LLM judge it stands for
    # differ on whether the reply passes, the LLM judge passing at 0.7 as in
    # ci_eval.py, 0 when they agree. Jev passes Coherence on its coherence
    # question alone; tone is not part of it. Not sent when Jev or every such
    # judge failed.
    {'metric_key': 'jev-judge-disagreement',
     'metric_name': 'Jev Judge Disagreement',
     'event_key': 'jev-judge-disagreement',
     'metric_description': ('Whether Jev and the Accuracy, Relevance or Coherence judge disagreed on whether '
                           'the same reply passes, 1 or 0. The average is how often they differ.'),
     'numeric': True,
     'unit': 'disagreements',
     'success_criteria': 'LowerThanBaseline',
     'exclude_empty_events': True,
     'unit_aggregation_type': 'average',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'jev-judge', 'togglewear']},
    {'metric_key': 'ai-completion-errors',
     'metric_name': 'AI Completion Errors',
     'event_key': '$ld:ai:generation:error',
     'metric_description': 'Model calls from an AI Config that failed, counted per shopper.',
     'numeric': False,
     'unit': '',
     'success_criteria': 'LowerThanBaseline',
     'unit_aggregation_type': 'sum',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'togglewear']},
    # Sent by the store itself (lib/toolCallErrors.ts) rather than the AI SDK,
    # once per tool call the Swag Assistant or an Order Review agent makes:
    # 1 when the tool did not exist, threw or answered with an error, 0
    # otherwise. Each call is its own event, so the average is the failure
    # rate.
    {'metric_key': 'ai-tool-call-error',
     'metric_name': 'AI Tool Call Error',
     'event_key': 'ai-tool-call-error',
     'metric_description': 'Whether each tool call an AI Config made failed, 1 or 0: the tool '
                           'did not exist, threw or answered with an error. The average is the '
                           'share of tool calls that fail.',
     'numeric': True,
     'unit': 'failures',
     'success_criteria': 'LowerThanBaseline',
     'exclude_empty_events': True,
     'unit_aggregation_type': 'average',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'togglewear']},
    # Sent by the store itself (lib/swagAssistantGateway.ts), once for each
    # tool call the Swag Assistant makes through an AgentCore Gateway: 1 when
    # one of the gateway's guardrails blocked it, on the way in or out, and 0
    # when it went through. The average is the share of tool calls AgentCore
    # had to stop, per variation, which is what a guarded rollout of a
    # variation that trips the guardrails rolls back on. Which guardrail it
    # was goes with each event, as guardrail (prompt-attack,
    # sensitive-information, content or policy) and stage (input or output).
    {'metric_key': 'agentcore-guardrail-blocked',
     'metric_name': 'AgentCore Guardrail Blocked',
     'event_key': 'agentcore-guardrail-blocked',
     'metric_description': 'Whether each tool call through an AgentCore Gateway was blocked by '
                           'one of its guardrails, 1 or 0. The average is the share of tool '
                           'calls AgentCore had to stop.',
     'numeric': True,
     'unit': 'blocks',
     'success_criteria': 'LowerThanBaseline',
     'exclude_empty_events': True,
     'unit_aggregation_type': 'average',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'agentcore', 'togglewear']},
    # Sent by the store itself (lib/aiServer.ts), 1 for each AI Config run
    # whose response a content filter withheld (on Bedrock, a stop reason of
    # content_filtered or guardrail_intervened), on the run's track data. The
    # run is also recorded as a generation error, with its tokens. A running
    # total, like ai-completion-errors.
    {'metric_key': 'ai-content-filtered',
     'metric_name': 'AI Content Filtered',
     'event_key': 'ai-content-filtered',
     'metric_description': 'Replies from an AI Config that a content filter or guardrail '
                           'withheld, counted per shopper.',
     'numeric': False,
     'unit': '',
     'success_criteria': 'LowerThanBaseline',
     'unit_aggregation_type': 'sum',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'togglewear']},
    # The code-check-* events are sent by the store while the response-code-checks
    # flag serves true, on the track data of the config that answered, with the
    # check's reasons. 1 when the check failed, 0 when it passed, so each average is
    # a failure rate. Sent by pages/api/order-review/index.ts, from the Order
    # Decision agent's answer, through lib/codeChecks.ts.
    {'metric_key': 'code-check-decision-matches-points',
     'metric_name': 'Code Check: Decision Matches Points',
     'event_key': 'code-check-decision-matches-points',
     'metric_description': ('Whether the Order Decision agent\'s decision was not the one its risk points call for, '
                           '1 or 0. The average is the share of decisions that fail the check.'),
     'numeric': True,
     'unit': 'failures',
     'success_criteria': 'LowerThanBaseline',
     'exclude_empty_events': True,
     'unit_aggregation_type': 'average',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'togglewear']},
    # Sent by pages/api/personal-stylist/index.ts, from the model's reply before the
    # page drops anything it can't use, through lib/codeChecks.ts.
    {'metric_key': 'code-check-stylist-reply-usable',
     'metric_name': 'Code Check: Stylist Reply Usable',
     'event_key': 'code-check-stylist-reply-usable',
     'metric_description': ('Whether a Personal Stylist reply was missing a note, or named a pairing or a size the '
                           'page cannot use, 1 or 0. The average is the share of replies that fail.'),
     'numeric': True,
     'unit': 'failures',
     'success_criteria': 'LowerThanBaseline',
     'exclude_empty_events': True,
     'unit_aggregation_type': 'average',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'togglewear']},
    # Sent by pages/api/order-review/index.ts, from the Case Note agent's note,
    # through lib/codeChecks.ts.
    {'metric_key': 'code-check-case-note-covers-the-case',
     'metric_name': 'Code Check: Case Note Covers the Case',
     'event_key': 'code-check-case-note-covers-the-case',
     'metric_description': ('Whether a case note failed the checks code can make: three or four sentences, the '
                           'decision, each signal\'s points and plain text, 1 or 0.'),
     'numeric': True,
     'unit': 'failures',
     'success_criteria': 'LowerThanBaseline',
     'exclude_empty_events': True,
     'unit_aggregation_type': 'average',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'togglewear']},
    # Sent by pages/api/order-review/index.ts, from the Order Decision agent's
    # answer, through lib/codeChecks.ts. Deliberately weak, a proxy to compare with
    # the others: it only asks whether the summary contains the decision's word.
    {'metric_key': 'code-check-demo-summary-names-decision',
     'metric_name': 'Code Check: Summary Names Decision',
     'event_key': 'code-check-demo-summary-names-decision',
     'metric_description': ('Whether the Order Decision agent\'s summary left out its decision\'s word, 1 or 0. A '
                           'deliberately weak check, to compare with the stronger ones.'),
     'numeric': True,
     'unit': 'failures',
     'success_criteria': 'LowerThanBaseline',
     'exclude_empty_events': True,
     'unit_aggregation_type': 'average',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'togglewear']},
    # Sent by pages/api/order-review/index.ts and pages/api/personal-stylist/index.ts,
    # through lib/codeChecks.ts, once per reply the code checks ran on: 1 when any
    # of them threw, 0 otherwise.
    {'metric_key': 'code-check-error',
     'metric_name': 'Code Check Error',
     'event_key': 'code-check-error',
     'metric_description': ('Whether the code checks threw on a reply, 1 or 0. The average is the share of checked '
                           'replies where a check could not run.'),
     'numeric': True,
     'unit': 'errors',
     'success_criteria': 'LowerThanBaseline',
     'exclude_empty_events': True,
     'unit_aggregation_type': 'average',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'togglewear']},
    # Order Review's business outcome, which Decision Policy, a quality score,
    # is not: what each decision stopped, in dollars. Sent by
    # pages/api/order-review/index.ts once the graph has decided, on the
    # Order Decision agent's run, with the order total (discounts and tax
    # included, as Order Revenue's) as the value (revenueOutcomes in
    # lib/orderReview.ts). Held is revenue waiting on a reviewer, Declined is
    # revenue the store turned away, and False Decline is the part of that
    # the risk rules would have approved, the rules being the answer
    # decision-matches-points checks the model against: a proxy for good
    # customers lost. Summed per shopper, so each reads as dollars stopped
    # per shopper. The scripted fallback is the rules, so it sends none.
    {'metric_key': 'order-review-revenue-held',
     'metric_name': 'Order Review Revenue Held',
     'event_key': 'order-review-revenue-held',
     'metric_description': 'The total of orders Order Review held for a human reviewer, in US dollars.',
     'numeric': True,
     'unit': '$',
     'success_criteria': 'LowerThanBaseline',
     'unit_aggregation_type': 'sum',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'order-review', 'revenue', 'togglewear']},
    {'metric_key': 'order-review-revenue-declined',
     'metric_name': 'Order Review Revenue Declined',
     'event_key': 'order-review-revenue-declined',
     'metric_description': 'The total of orders Order Review declined, in US dollars.',
     'numeric': True,
     'unit': '$',
     'success_criteria': 'LowerThanBaseline',
     'unit_aggregation_type': 'sum',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'order-review', 'revenue', 'togglewear']},
    {'metric_key': 'order-review-false-decline',
     'metric_name': 'Order Review False Decline',
     'event_key': 'order-review-false-decline',
     'metric_description': 'The total of orders Order Review declined that the store\'s risk rules '
                           'would have approved, in US dollars: sales likely lost to good customers.',
     'numeric': True,
     'unit': '$',
     'success_criteria': 'LowerThanBaseline',
     'unit_aggregation_type': 'sum',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'order-review', 'revenue', 'togglewear']},
    # Sent by pages/api/order-review/index.ts on every Order Review decision, on
    # the Order Decision agent's run: 1 when it gave no usable decision (a model
    # failed, its answer did not parse, or Jev could not answer), so the review
    # fell back to lib/fraudAgent.ts, 0 otherwise. The guardrail for a rollout
    # to the jev-choice variation.
    {'metric_key': 'order-decision-error',
     'metric_name': 'Order Decision Error',
     'event_key': 'order-decision-error',
     'metric_description': ('Whether the Order Decision agent gave no usable decision, 1 or 0, so the review fell '
                           'back to the store\'s own rules. The average is the share of decisions that failed.'),
     'numeric': True,
     'unit': 'errors',
     'success_criteria': 'LowerThanBaseline',
     'exclude_empty_events': True,
     'unit_aggregation_type': 'average',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'order-review', 'togglewear']},
    # Sent by pages/api/order-review/index.ts, through lib/codeChecks.ts, once the
    # Decision Policy judge has scored a decision decision-matches-points checked:
    # 1 when they disagree, the judge passing at 0.7 as in ci_eval.py, 0 when they
    # agree. Not sent when the judge was skipped or errored.
    {'metric_key': 'code-check-judge-disagreement',
     'metric_name': 'Code Check Judge Disagreement',
     'event_key': 'code-check-judge-disagreement',
     'metric_description': ('Whether decision-matches-points and the Decision Policy judge disagreed on the same '
                           'decision, 1 or 0. The average is how often a check and a judge differ.'),
     'numeric': True,
     'unit': 'disagreements',
     'success_criteria': 'LowerThanBaseline',
     'exclude_empty_events': True,
     'unit_aggregation_type': 'average',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'togglewear']},
    # Whether the shopper took the Personal Stylist's advice, which no judge
    # can score: the storefront sends it (lib/events.ts) when the product
    # goes in the cart in the size the stylist picked, or its pairing does.
    {'metric_key': 'stylist-suggestion-added',
     'metric_name': 'Stylist Suggestion Added',
     'event_key': 'stylist-suggestion-added',
     'metric_description': 'Added the Personal Stylist\'s suggestion to the cart from a product '
                           'page: the product in the size it picked, or the product it paired '
                           'it with.',
     'numeric': False,
     'unit': '',
     'success_criteria': 'HigherThanBaseline',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'personal-stylist', 'togglewear']},
    # The Swag Assistant's business outcome, which thumbs and judges are not:
    # the storefront sends it (lib/events.ts) when a product the chat
    # recommended goes in the cart, from Add on its card in the chat or from
    # its product page later in the conversation that recommended it. Two metrics on the one event,
    # as Order Placed and Order Revenue are: whether shoppers took a
    # recommendation, and what the recommendations sold, the event's value
    # being what the cart charges for it, discounts applied, before tax. The second is what answers whether Member
    # Concierge earns its cost for Gold members.
    {'metric_key': 'swag-assistant-suggestion-added',
     'metric_name': 'Swag Assistant Suggestion Added',
     'event_key': 'swag-assistant-suggestion-added',
     'metric_description': 'Added a product the Swag Assistant recommended to the cart, from the '
                           'chat or from its product page.',
     'numeric': False,
     'unit': '',
     'success_criteria': 'HigherThanBaseline',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'swag-assistant', 'togglewear']},
    {'metric_key': 'swag-assistant-suggestion-revenue',
     'metric_name': 'Swag Assistant Suggestion Revenue',
     'event_key': 'swag-assistant-suggestion-added',
     'metric_description': 'What the products the Swag Assistant recommended sold, in US dollars '
                           'at the price the shopper pays.',
     'numeric': True,
     'unit': '$',
     'success_criteria': 'HigherThanBaseline',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'swag-assistant', 'revenue', 'togglewear']},
    {'metric_key': 'ai-total-tokens',
     'metric_name': 'AI Total Tokens',
     'event_key': '$ld:ai:tokens:total',
     'metric_description': 'Input and output tokens per model call, the cost of each reply.',
     'numeric': True,
     'unit': 'tokens',
     'success_criteria': 'LowerThanBaseline',
     'exclude_empty_events': True,
     'unit_aggregation_type': 'average',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'togglewear']},
    # Tokens in dollars, which AI Total Tokens is not: a Haiku token and an
    # Opus token count the same there. Sent by lib/aiServer.ts with every
    # model call the store makes through its own handler, priced from the
    # model's LaunchDarkly model config price (MODEL_PRICES in
    # lib/aiCost.ts). In cents because a call costs a fraction of one.
    # Summed per shopper and counting shoppers with none as 0, so its mean is
    # AI spend per shopper over the same shoppers Order Revenue averages, and
    # Order Revenue divided by it is revenue per AI cent.
    {'metric_key': 'ai-cost-cents',
     'metric_name': 'AI Cost',
     'event_key': 'ai-cost-cents',
     'metric_description': 'What the AI Config\'s model calls cost, in US cents, from their tokens '
                           'and the model\'s price.',
     'numeric': True,
     'unit': 'cents',
     'success_criteria': 'LowerThanBaseline',
     'unit_aggregation_type': 'sum',
     'randomization_units': ['user'],
     'tags': ['ai-config', 'cost', 'togglewear']},
]

# Metric groups — funnels, passed to LDPlatform.create_metric_group(**spec)
#
# The four steps of a purchase, in order. Flag 10's experiment reads it as its
# primary metric, so the result says where the express checkout changes the
# drop-off rather than only whether more orders came out of the end.
METRIC_GROUPS = [
    {'group_key': 'purchase-funnel',
     'group_name': 'Purchase Funnel',
     'metrics': [{'key': 'product-viewed', 'nameInGroup': '1'},
                 {'key': 'add-to-cart', 'nameInGroup': '2'},
                 {'key': 'checkout-started', 'nameInGroup': '3'},
                 {'key': 'order-placed', 'nameInGroup': '4'}],
     'kind': 'funnel',
     'description': 'Product view to add to cart to checkout to placed order.'},
]

# Flags — create_flag(**spec["flag"]), plus any "post" follow-up calls
FLAGS = [
    # ---- Capability 0: a release toggle ----
    #
    # The Early Access section on the homepage, and the first thing a demo
    # shows: a whole feature that is on for some shoppers, absent for the rest,
    # and gone for everyone the moment the flag is switched off.  ToggleWear's
    # version of core-demo's A1 Wealth Management flag.
    #
    # on_variation is Hide, so with the flag on the default rule hides the
    # section and only the two segment rules show it — add_segment_to_flag
    # serves the first variation, which is Show.  Off serves Hide too, which
    # is what makes the toggle a kill switch.
    {'flag': {'flag_key': 'earlyAccessDrop',
              'flag_name': '01 - Early Access Drop - Release Toggle',
              'description': 'Shows the Early Access section on the homepage, previewing the '
                             'next drop. Released to beta testers and developers only; turn '
                             'it off to hide it from everyone.',
              'variations': [{'value': True, 'name': 'Show Early Access Drop'},
                             {'value': False, 'name': 'Hide Early Access Drop'}],
              'tags': ['release', 'segments', 'togglewear'],
              'on_variation': 1},
     'post': [['add_segment_to_flag',
               ['earlyAccessDrop', 'beta-testers', 'production'],
               {}],
              ['add_segment_to_flag',
               ['earlyAccessDrop', 'developers', 'production'],
               {}],
              ['toggle_flag',
               ['earlyAccessDrop', 'on', 'production'],
               {}]]},

    # ---- Capability 1: targeting, segmentation and flag prerequisites ----
    #
    # Gates the Swag Tier Status card on /account.  Exposure runs staff,
    # testers and both loyalty tiers, then a half-and-half rollout of everyone
    # else.  The tiers are in so every member sees the card that describes
    # their own membership, rather than half of them by chance.  Note that this
    # decides *whether* a shopper sees the card at all, while loyaltyTier
    # decides what the card then says — lib/shopper.ts keeps those two axes
    # separate on purpose, and this flag only touches the first one.
    #
    # Unlike core-demo, the segment rules live here in the table rather than in
    # a hand-written add_targeting_rules method, so the whole flag is one spec.
    {'flag': {'flag_key': 'swagTierProgram',
              'flag_name': '02 - Swag Tier Program - Targeting & Segmentation',
              'description': 'Shows the Swag Tier Status card on the account page. Released '
                             'to developers, beta testers and Gold and Platinum members, '
                             'then to half of all other shoppers.',
              'variations': [{'value': True, 'name': 'Show Swag Tier Program'},
                             {'value': False, 'name': 'Hide Swag Tier Program'}],
              'tags': ['targeting', 'segments', 'loyalty', 'togglewear'],
              'on_variation': 0},
     'post': [['add_segment_to_flag',
               ['swagTierProgram', 'developers', 'production'],
               {}],
              ['add_segment_to_flag',
               ['swagTierProgram', 'beta-testers', 'production'],
               {}],
              ['add_segment_to_flag',
               ['swagTierProgram', 'gold-members', 'production'],
               {}],
              ['add_segment_to_flag',
               ['swagTierProgram', 'platinum-members', 'production'],
               {}],
              ['set_default_percentage_rollout',
               ['swagTierProgram', 'production'],
               {'weights': {True: 50000, False: 50000}}],
              ['toggle_flag',
               ['swagTierProgram', 'on', 'production'],
               {}]]},

    # The gift strip inside that card.  Prerequisite-gated rather than given
    # its own copy of the targeting above, which is the point of the pair: it
    # cannot appear for a shopper who has no card to put it in, and turning 02
    # off makes it vanish while it still reads On in the flag list.
    {'flag': {'flag_key': 'giftUnlockTeaser',
              'flag_name': '03 - Gift Unlock Teaser - Flag Prerequisite',
              'description': 'The "points away from your next exclusive gift" strip inside '
                             'the Swag Tier Status card. Requires 02 to be serving Show, so '
                             'it inherits that rollout instead of repeating it.',
              'variations': [{'value': True, 'name': 'Show Gift Unlock Teaser'},
                             {'value': False, 'name': 'Hide Gift Unlock Teaser'}],
              'tags': ['prerequisite', 'loyalty', 'togglewear'],
              'on_variation': 0},
     'post': [['add_prerequisite_to_flag',
               ['giftUnlockTeaser', 'swagTierProgram', 0, 'production'],
               {}],
              ['toggle_flag',
               ['giftUnlockTeaser', 'on', 'production'],
               {}]]},

    # ---- Capability 2: progressive rollout ----
    #
    # Live order tracking on the account page: the parcel on a map, moving as
    # the carrier reports it. Eased out rather than switched on, which is the
    # realistic shape for it — every open panel polls the carrier, and a
    # carrier's tracking API is paid per call and rate-limited.
    #
    # add_progressive_rollout steps 1% -> 5% -> 10% -> 25% -> 50% and turns the
    # flag on itself, so no toggle_flag is needed here.
    #
    # timeout is the duration of each stage and has to be passed: LaunchDarkly
    # caps a progressive rollout at 30 days in total, and the helper's five
    # stages at its default of a week each come to 35, which fails the whole
    # patch with invalid_patch — including the turnFlagOn in the same request,
    # so the flag silently stays off. Five days gives 25 days in total.
    #
    # The rollout starts at 1%, which is the point of the segment rules: rules
    # are evaluated before the default rule, so beta testers and developers
    # see it immediately while everyone else waits for the schedule. Megan
    # and Chris each have a parcel on its way for it to show. Without the
    # rules the feature would be invisible to everyone during a demo.
    {'flag': {'flag_key': 'liveOrderTracking',
              'flag_name': '04 - Live Order Tracking - Progressive Rollout',
              'description': 'Shows live tracking for a parcel on its way, on the account page. '
                             'Beta testers and developers get it straight away; everyone else '
                             'arrives through a five-stage progressive rollout.',
              'variations': [{'value': True, 'name': 'Show Live Order Tracking'},
                             {'value': False, 'name': 'Hide Live Order Tracking'}],
              'tags': ['progressive-rollout', 'orders', 'togglewear'],
              'on_variation': 0},
     'post': [['add_segment_to_flag',
               ['liveOrderTracking', 'beta-testers', 'production'],
               {}],
              ['add_segment_to_flag',
               ['liveOrderTracking', 'developers', 'production'],
               {}],
              ['add_progressive_rollout',
               ['liveOrderTracking', 'production'],
               {'timeout': 432000000}]]},

    # ---- Capability 3: debugging a release with observability ----
    #
    # A release that breaks the way real ones do, and the evidence an engineer
    # follows to find out why. ToggleWear's answer to ToggleStore's A4, which
    # garbles the page and throws errors from a timer: here the code is
    # ordinary and the bug is a real one, so every signal points at it.
    #
    # Evaluated on the server, in pages/api/catalog/[slug].ts and
    # pages/api/stock/[slug].ts, which makes it the one flag a demo can show
    # running in the backend. v2 of the catalog changed its responses and the
    # product page, written against v1, was never told, so one release
    # causes five different errors, each with its own place in the store:
    #
    #   1. one-size items (both hats, every accessory and tech item) -> the
    #      page crashes:
    #      v2 sends sizes: null, a TypeError in ProductDetails
    #   2. Checkerboard Socks -> slow, then "taking too long to load": v2's
    #      sizing service times out, a SizingServiceTimeoutError on the server
    #   3. hoodie or tee badge -> "Stock unavailable": the inventory gateway
    #      answers with an HTML page, a SyntaxError parsing it
    #   4. hoodie or tee Size Guide -> "Size guide unavailable": v2 renamed
    #      the chart's columns, a TypeError in SizeGuideDialog
    #   5. hoodie or tee Add to Cart -> refused: v2 lowercased the SKU keys,
    #      an UnknownSkuError
    #
    # Each comes with what an engineer would follow: the error and its stack
    # trace, the routes' logs, the trace from the browser into the server with
    # the flag evaluation on it, and the session replay of the shopper.
    #
    # Created off, and off is its resting state: turning it on is the demo,
    # turning it off fixes all five at once.
    {'flag': {'flag_key': 'catalogApiV2',
              'flag_name': '05 - Catalog API v2 - Debugging with Observability',
              'description': 'Serves product pages from v2 of the catalog API, evaluated on the '
                             'server. One release, five different errors. Turn it on, then in the '
                             'store: (1) open a one-size item like the Bucket Hat and the page '
                             'crashes; (2) open the Checkerboard Socks and the page is slow, then '
                             'times out on the server; (3) open the ToggleWear Hoodie and the '
                             'badge says "Stock unavailable"; (4) on the hoodie, click Size Guide '
                             'and it fails; (5) on the hoodie, click Add to Cart and it is '
                             'refused. Then show all five in Observability (Errors, Logs, Traces, '
                             'Session Replay) and turn the flag off to fix them all. Resting '
                             'state: off.',
              'variations': [{'value': True, 'name': 'Use Catalog API v2'},
                             {'value': False, 'name': 'Use Catalog API v1'}],
              'tags': ['observability', 'release', 'catalog', 'togglewear'],
              'on_variation': 0,
              'off_variation': 1},
     'post': []},

    # ---- Capability 4: guarded releases, healthy and failed ----
    #
    # Neither of these has a surface in the storefront, and that is on purpose:
    # a guarded release is a story about a service degrading, and the evidence
    # lives in the metric charts rather than on the page. results_generator.py
    # supplies the traffic. core-demo's guarded releases work the same way.
    #
    # The healthy one keeps the default 1/5/10/25/50 ramp at two minutes a
    # stage, so it walks all the way to 100% in about ten minutes and never
    # trips. The generator simply makes the new service look better than the
    # old one.
    {'flag': {'flag_key': 'inventoryServiceV2',
              'flag_name': '06 - Live Inventory Service - Guarded Release (Healthy)',
              'description': 'Replaces nightly stock snapshots with live inventory lookups. The '
                             'rollout is monitored on lookup success, latency and errors, all of '
                             'which improve, so it advances to 100% on its own.',
              'variations': [{'value': True, 'name': 'Use Live Inventory Service'},
                             {'value': False, 'name': 'Use Nightly Stock Snapshot'}],
              'tags': ['guarded-release', 'inventory', 'togglewear', 'scenario'],
              'on_variation': 0},
     'post': [['attach_metric_to_flag',
               ['inventoryServiceV2',
                ['inventory-lookup-success',
                 'inventory-lookup-latency',
                 'inventory-lookup-errors',
                 'inventory-lookups-served']],
               {}],
              ['add_guarded_rollout',
               ['inventoryServiceV2', 'production'],
               {'metrics': ['inventory-lookup-success',
                            'inventory-lookup-latency',
                            'inventory-lookup-errors'],
                'days': 1}]]},

    # The failed one overrides the ramp with two stages at 25% and 50%, twenty
    # minutes each. Both halves of that matter: the default ramp opens at 1%,
    # which starves the treatment of events so the detector cannot reach
    # significance, and two-minute stages would finish the whole rollout before
    # the generator's degradation has had time to build. Forty minutes of
    # headroom against a regression that turns catastrophic around minute six
    # leaves the rollback plenty of room to fire.
    {'flag': {'flag_key': 'orderPipelineV2',
              'flag_name': '07 - Order Pipeline v2 - Guarded Release (Failed)',
              'description': 'Routes checkout through the rebuilt order pipeline. Error rate and '
                             'latency climb once traffic arrives and success rate falls away, so '
                             'LaunchDarkly detects the regression and rolls the flag back without '
                             'anyone intervening.',
              'variations': [{'value': True, 'name': 'Use Order Pipeline v2'},
                             {'value': False, 'name': 'Use Current Order Pipeline'}],
              'tags': ['guarded-release', 'orders', 'togglewear', 'scenario'],
              'on_variation': 0},
     'post': [['attach_metric_to_flag',
               ['orderPipelineV2',
                ['order-pipeline-success-rate',
                 'order-pipeline-latency',
                 'order-pipeline-error-rate',
                 'orders-processed']],
               {}],
              ['add_guarded_rollout',
               ['orderPipelineV2', 'production'],
               {'metrics': ['order-pipeline-success-rate',
                            'order-pipeline-latency',
                            'order-pipeline-error-rate'],
                'rollback': True,
                # 25% to open, not the usual 1% or even 10%. At 10% the
                # treatment arm had 36 users by the time the regression was
                # caught, which is too few to draw anything but a wide, jagged
                # band — the chart has to look like a measurement, not a
                # sketch, for the rollback to be convincing.
                'stages': [{'allocation': 25000, 'durationMillis': 1200000},
                           {'allocation': 50000, 'durationMillis': 1200000}]}]]},

    # ---- Capability 5: experimentation ----
    #
    # Four experiments, one of each kind a retail team runs most: an offer,
    # a merchandising choice, a checkout change and a referral reward. Each
    # flag is created off with no rollout; EXPERIMENTS below turns it on and
    # the experiment takes over its default rule. The first variation is the
    # control in each.

    # The announcement bar. Targeting decides the bar for anyone LaunchDarkly
    # knows something about, and only the default rule — guests, in practice
    # — is the experiment:
    #
    #   1. Gold or Platinum member             -> their member message
    #   2. signed in, came back to a cart      -> the cart reminder, with
    #                                             10% off as code COMEBACK
    #   3. signed in, otherwise                -> free shipping
    #   4. everyone else                       -> the experiment, three offers
    #
    # "Came back to a cart" is returningCart: the visit began with items left
    # on an earlier one. Items added during a visit never trigger it, so the
    # reminder does not chase someone mid-shop. It is a rule rather than app
    # logic so the definition of an abandoned cart belongs to whoever owns the
    # flag — tightening it to carts of three or more items is a clause on
    # cartItemCount, which is sent too.
    #
    # Rules 2 and 3 work because only signed-in contexts carry returningCart
    # (lib/ldContext.ts), so a guest matches neither and falls through. That is
    # also what keeps a guest in the experiment whatever is in their cart.
    # The cart reminder rule is the live-targeting beat of the demo: Refill
    # from the account menu stands in for a cart left yesterday, Empty clears
    # it, and the bar changes without a reload.
    {'flag': {'flag_key': 'announcementOffer',
              'flag_name': '08 - Announcement Banner Offer - Feature Experiment',
              'description': 'The offer in the bar across the top of every page. Members get '
                             'their own message and signed-in shoppers who came back to a cart '
                             'get a reminder with a comeback code; guests are split between free '
                             'shipping, 10% off a first order and a free sticker pack.',
              'variations': [{'value': 'free-shipping', 'name': 'Free Shipping'},
                             {'value': 'first-order-discount', 'name': '10% Off First Order'},
                             {'value': 'free-sticker-pack', 'name': 'Free Sticker Pack'},
                             {'value': 'cart-reminder', 'name': 'Cart Reminder'},
                             {'value': 'member-message', 'name': 'Member Message'}],
              'tags': ['experiment', 'targeting', 'togglewear'],
              'on_variation': 0,
              'off_variation': 0},
     'post': [['add_rule_to_flag',
               ['announcementOffer', 'production',
                [['', 'segmentMatch', 'segmentMatch', ['gold-members', 'platinum-members']]],
                'member-message'],
               {'description': 'Gold and Platinum members'}],
              ['add_rule_to_flag',
               ['announcementOffer', 'production',
                [['user', 'returningCart', 'in', [True]]],
                'cart-reminder'],
               {'description': 'Signed in, came back to a cart from an earlier visit'}],
              ['add_rule_to_flag',
               ['announcementOffer', 'production',
                [['user', 'returningCart', 'in', [False]]],
                'free-shipping'],
               {'description': 'Signed in, no abandoned cart'}]]},

    # "Complete your look" on the cart page. No rules: everyone with a cart
    # is fair game, signed in or not, so the whole default rule is the
    # experiment. The product sets are UPSELL_SETS in lib/cart.ts.
    {'flag': {'flag_key': 'upsellPicks',
              'flag_name': '09 - Complete Your Look Picks - Feature Experiment',
              'description': 'Which three products the cart suggests under "Complete your '
                             'look": cheap add-ons, pricier picks or best sellers. Measured on '
                             'order revenue, so the winner is the set that raises the order '
                             'total, not the one that gets clicked most.',
              'variations': [{'value': 'add-ons', 'name': 'Add-ons'},
                             {'value': 'premium-picks', 'name': 'Premium Picks'},
                             {'value': 'best-sellers', 'name': 'Best Sellers'}],
              'tags': ['experiment', 'upsell', 'togglewear'],
              'on_variation': 0,
              'off_variation': 0},
     'post': []},

    # Checkout. Two variations rather than three: every checkout version is
    # costly to build and risky to get wrong, which is why real teams test
    # them one change at a time, and it keeps the funnel chart readable.
    {'flag': {'flag_key': 'expressCheckout',
              'flag_name': '10 - Express Checkout - Funnel Experiment',
              'description': 'Adds one-tap PayPal and Apple Pay buttons above the checkout '
                             'form. Measured on the whole purchase funnel, from product view '
                             'to placed order.',
              'variations': [{'value': False, 'name': 'Current Checkout'},
                             {'value': True, 'name': 'Express Checkout'}],
              'tags': ['experiment', 'checkout', 'togglewear'],
              'on_variation': 0,
              'off_variation': 0},
     'post': []},

    # The referral card on the account page, each offer in its own Jen design
    # (ReferralCard.tsx). The account page is behind sign-in, so everyone in
    # it is a signed-in shopper, and the whole default rule is the
    # experiment.
    {'flag': {'flag_key': 'referralOffer',
              'flag_name': '11 - Referral Offer - Feature Experiment',
              'description': 'What the account page\'s referral card offers: $20 off for the '
                             'friend and $20 credit for the shopper, or a free ToggleWear Tee for '
                             'both. Measured on how many shoppers copy their referral link.',
              'variations': [{'value': 'store-credit', 'name': 'Give $20, Get $20'},
                             {'value': 'free-tee', 'name': 'Give a Tee, Get a Tee'}],
              'tags': ['experiment', 'referral', 'togglewear'],
              'on_variation': 0,
              'off_variation': 0},
     'post': []},

    # ---- Capability 6: kill switches ----
    #
    # Flags that an observability alert flips through a flag trigger, with no
    # one in the loop. ToggleWear's versions of core-demo's A9 and A10: one
    # turns a risky change off when it breaks, the other turns a protection
    # on when an attack starts.
    #
    # The chain is error -> observability alert -> trigger URL -> flag, and
    # DemoBuilder builds all of it: create_trigger_alert makes the trigger,
    # then an alert whose webhook is the trigger URL. The URL is a secret,
    # shown once at creation, passed straight to the alert and never printed.
    # The alert matches on type, which is the error's class name.
    #
    # Creating the alert sends its webhook a one-off "alert created" notice,
    # which calls the trigger. create_trigger_alert waits for that call, and
    # the toggle_flag after it puts the flag back in its resting state. Flag
    # 12 is turned on first so that the notice has something to turn off.
    #
    # Flag 12 is staged from the account menu's "Simulate an incident" controls
    # (IncidentProvider.tsx), and its errors come from the storefront through
    # the browser observability plugin. Flag 13 is a backend scenario with no
    # screen in the store: the demo generator (Cmd+K, lib/generator) plays the
    # payments service, and its errors come from there.

    # On, serving the new processor. During a staged payment outage every
    # approved order fails with a PaymentProcessorError; the alert on those
    # (more than 3 in 5 minutes) calls the trigger, the flag turns off,
    # and off serves the current processor, so the next order goes through.
    {'flag': {'flag_key': 'newPaymentProcessor',
              'flag_name': '12 - New Payment Processor - Kill Switch',
              'description': 'Charges orders through the new payment processor. A trigger turns '
                             'it off, back to the current processor, when an observability alert '
                             'on PaymentProcessorError fires (more than 3 in 5 minutes). Demo it '
                             'from the account menu: turn on Payment outage under Simulate an '
                             'incident, then place 4 orders. Each one fails, and the flag turns '
                             'itself off about two minutes after the last, since the alert checks '
                             'once a minute. The next order then goes through. Resting state: on '
                             '— turn it back on, and Payment outage off, after a demo.',
              'variations': [{'value': True, 'name': 'Use New Payment Processor'},
                             {'value': False, 'name': 'Use Current Payment Processor'}],
              'tags': ['kill-switch', 'trigger', 'checkout', 'togglewear'],
              'on_variation': 0,
              'off_variation': 1},
     'post': [['toggle_flag',
               ['newPaymentProcessor', 'on', 'production'],
               {}],
              ['create_trigger_alert',
               ['newPaymentProcessor', 'production', 'turnFlagOff'],
               {'alert_name': '12 - Payment Processor Errors',
                'product_type': 'Errors',
                'query': 'type=PaymentProcessorError',
                'threshold_value': 3,
                'threshold_window': 300,
                'trigger_comment': 'Created by DemoBuilder. Called by the observability alert on '
                                   'PaymentProcessorError to fall back to the current processor.'}],
              ['toggle_flag',
               ['newPaymentProcessor', 'on', 'production'],
               {'comment': 'Back to its resting state after the new alert\'s setup notice '
                           'called the trigger.'}]]},

    # Off. The demo generator's card-testing attack sends two $1 charges a
    # second, which the issuer declines as CardDeclinedErrors; the alert on
    # those (more than 10 in a minute) calls the trigger, the flag turns
    # on, and the payments service refuses unverified cards, so the declines
    # stop and the generator stops itself. Turning it back off once the attack
    # is over is a person's call, which is realistic.
    {'flag': {'flag_key': 'cardTestingProtection',
              'flag_name': '13 - Card Testing Protection - Auto-Enable Trigger',
              'description': 'Makes the payments service verify a card before charging it. A '
                             'trigger turns it on when an observability alert on CardDeclinedError '
                             'fires (more than 10 in a minute), the signature of bots testing '
                             'stolen cards. Demo it with the Card Testing generator (Cmd+K in the '
                             'store). The flag turns itself on about two minutes after the '
                             'generator starts, since the alert checks once a minute, and the '
                             'generator then stops. Resting state: off — turn it back off after a '
                             'demo.',
              'variations': [{'value': True, 'name': 'Require Card Verification'},
                             {'value': False, 'name': 'Standard Checkout'}],
              'tags': ['kill-switch', 'trigger', 'checkout', 'fraud', 'togglewear'],
              'on_variation': 0,
              'off_variation': 1},
     'post': [['create_trigger_alert',
               ['cardTestingProtection', 'production', 'turnFlagOn'],
               {'alert_name': '13 - Declined Card Spike',
                'product_type': 'Errors',
                'query': 'type=CardDeclinedError',
                'threshold_value': 10,
                'threshold_window': 60,
                'trigger_comment': 'Created by DemoBuilder. Called by the observability alert on '
                                   'CardDeclinedError to require card verification.'}],
              ['toggle_flag',
               ['cardTestingProtection', 'off', 'production'],
               {'comment': 'Back to its resting state after the new alert\'s setup notice '
                           'called the trigger.'}]]},

    # ---- Capability 7: adaptive triggers ----
    #
    # A kill switch turns a flag off or on; an adaptive trigger switches a rule
    # to a different variation. It is still driven by an alert, but one that
    # LaunchDarkly attaches to the flag itself, with no URL in between.
    #
    # On, serving personalized picks. A backend scenario with no screen in the
    # store: the demo generator (Cmd+K) plays the recommendation service,
    # which times out on every personalized request, recording the error and
    # sending recommendations-failed. The trigger on the default rule (more
    # than 3 in 5 minutes) switches it to best sellers, a list the store
    # already has, with nothing to fail, and the generator stops itself.
    #
    # create_adaptive_trigger makes the alert, then the adaptive trigger on the
    # default rule that points at it, as the LaunchDarkly UI does. The alert
    # counts Recommendations Failed events rather than reproducing the
    # metric, which averages per shopper: each made-up shopper fails once, so
    # that average sits at 1 and would never cross a threshold. An adaptive
    # trigger has no webhook, so nothing fires at setup. It does not switch
    # back on its own either, so restoring personalized picks after a demo is
    # done by hand.
    {'flag': {'flag_key': 'recommendationEngine',
              'flag_name': '14 - Recommendation Engine - Adaptive Trigger',
              'description': 'Which engine the recommendation service runs: personalized picks, '
                             'or best sellers. An adaptive trigger on Recommendations Failed (more '
                             'than 3 in 5 minutes) falls back to best sellers. Demo it with the '
                             'Recommendation Engine generator (Cmd+K in the store). The default '
                             'rule switches itself to Best Sellers about two minutes after the '
                             'generator starts, since the alert checks once a minute, and the '
                             'generator then stops. Resting state: Personalized Picks — '
                             'switch it back after a demo, since an adaptive trigger does not '
                             'restore the variation itself.',
              'variations': [{'value': 'personalized', 'name': 'Personalized Picks'},
                             {'value': 'best-sellers', 'name': 'Best Sellers'}],
              'tags': ['adaptive-trigger', 'recommendations', 'togglewear'],
              'on_variation': 0,
              'off_variation': 1},
     'post': [['toggle_flag',
               ['recommendationEngine', 'on', 'production'],
               {}],
              ['create_adaptive_trigger',
               ['recommendationEngine', 'production', 'best-sellers'],
               {'alert_name': '14 - Recommendations Failed',
                'product_type': 'LDCustomEvents',
                'query': 'environment_id={environment_id} key=recommendations-failed',
                'threshold_value': 3,
                'threshold_window': 300}]]},

    # ---- AI Configs: code checks on live replies ----
    #
    # Runs the offline evals' deterministic checks (code_checks.py, which
    # ci_eval.py scores with) on the store's live AI replies too, from
    # lib/codeChecks.ts, so a check gives the same answer offline and online.
    # Each check's result goes to LaunchDarkly as a code-check-* event (METRICS
    # above); nothing changes a reply, a judge's score or a decision. Read on
    # the server only, so it isn't available to client-side SDKs. Created off,
    # which serves false: turn it on to start sending the events.
    {'flag': {'flag_key': 'response-code-checks',
              'flag_name': '15 - Response Code Checks - Checks on Live AI Replies',
              'description': 'Runs the offline evals\' code checks on live replies from the Order '
                             'Review agents and the Personal Stylist, and sends each result as a '
                             'code-check-* metric event, beside the judges\' scores. Never changes '
                             'a reply. Evaluated on the server. Resting state: off.',
              'variations': [{'value': True, 'name': 'Run code checks'},
                             {'value': False, 'name': 'Skip code checks'}],
              'tags': ['ai-config', 'togglewear'],
              'on_variation': 0,
              'off_variation': 1,
              'client_side': False},
     'post': []},
]

# Segments — created in every environment listed, with shared rules
#
# The values are lowercase because that is what ShopperRole in lib/shopper.ts
# actually emits; core-demo's equivalents are capitalised and would never match.
SEGMENTS = [
    {'key': 'developers',
     'name': 'Developers',
     'description': 'ToggleWear engineers, who see storefront changes before anyone else',
     'environments': ['test', 'production', 'template-env'],
     'rules': [['user', 'role', 'in', ['developer']]]},
    {'key': 'beta-testers',
     'name': 'Beta Testers',
     'description': 'Shoppers who opted in to trying storefront features early',
     'environments': ['test', 'production', 'template-env'],
     'rules': [['user', 'role', 'in', ['beta']]]},
    # The two loyalty rungs, matched on the tier attribute rather than role:
    # being a member and being early to features are separate axes, so a gold
    # member is in Gold Members whatever their role says.
    {'key': 'gold-members',
     'name': 'Gold Members',
     'description': 'Shoppers on the Gold rung of the swag tier ladder',
     'environments': ['test', 'production', 'template-env'],
     'rules': [['user', 'tier', 'in', ['gold']]]},
    {'key': 'platinum-members',
     'name': 'Platinum Members',
     'description': 'Shoppers on the Platinum rung, the top of the swag tier ladder',
     'environments': ['test', 'production', 'template-env'],
     'rules': [['user', 'tier', 'in', ['platinum']]]},
]

# Context kinds — [key, for_experiment]
#
# device and location survive the clear-out because ToggleWear targets on both;
# core-demo's 'audience' and 'experience' kinds do not apply here.  organization
# and account arrive with the capability that needs them.
CONTEXT_KINDS = [
    ['device', True],
    ['location', True],
]

# Experiments — toggled flag, metrics, and create_experiment kwargs
#
# flagConfigVersion is left out on purpose: create_experiment reads the
# flag's current version itself, because every rule and toggle above moves it.
#
# All four are started, so results_generator.py's traffic lands in a running
# iteration and the results pages are full when the demo opens.
EXPERIMENTS = [
    {'requires': 'metrics_created',
     'toggle_flag': ['announcementOffer', 'on', 'production', 'Turn on flag for experiment'],
     # A funnel group can only be an experiment's primary metric, so the
     # steps that show where an offer helps are listed singly.
     'metrics': [['order-placed', False], ['order-revenue', False],
                 ['add-to-cart', False], ['checkout-started', False]],
     'experiment': {'exp_key': 'announcement-offer',
                    'exp_name': '(Bayesian) Feature Experiment: Announcement Banner Offer',
                    'exp_env': 'production',
                    'flag_key': 'announcementOffer',
                    'hypothesis': 'A concrete saving on the first order will convert more new '
                                  'visitors than free shipping or a free gift.',
                    'primary_key': 'order-placed',
                    'attributes': ['device', 'location'],
                    'treatment_values': ['free-shipping', 'first-order-discount',
                                         'free-sticker-pack']},
     'start_iteration': True},
    {'requires': 'metrics_created',
     'toggle_flag': ['upsellPicks', 'on', 'production', 'Turn on flag for experiment'],
     # order-placed is the guardrail: pricier picks must not put people off
     # buying at all.
     'metrics': [['order-revenue', False], ['upsell-added', False],
                 ['order-placed', False]],
     'experiment': {'exp_key': 'upsell-picks',
                    'exp_name': '(Bayesian) Feature Experiment: Complete Your Look Picks',
                    'exp_env': 'production',
                    'flag_key': 'upsellPicks',
                    'hypothesis': 'Suggesting pricier pieces will be added less often but raise '
                                  'the average order value more than cheap add-ons.',
                    'primary_key': 'order-revenue',
                    'attributes': ['device', 'location']},
     'start_iteration': True},
    {'requires': 'metric_groups_created',
     'toggle_flag': ['expressCheckout', 'on', 'production', 'Turn on flag for experiment'],
     'metrics': [['purchase-funnel', True], ['order-revenue', False]],
     'experiment': {'exp_key': 'express-checkout',
                    'exp_name': '(Frequentist) Funnel Experiment: Express Checkout',
                    'exp_env': 'production',
                    'flag_key': 'expressCheckout',
                    'hypothesis': 'One-tap wallet buttons will cut the drop-off between starting '
                                  'checkout and placing the order.',
                    'primary_key': 'purchase-funnel',
                    'methodology': 'frequentist',
                    'analysisConfig': {'significanceThreshold': '5',
                                       'testDirection': 'two-sided'},
                    'attributes': ['device', 'location']},
     'start_iteration': True},
    {'requires': 'metrics_created',
     'toggle_flag': ['referralOffer', 'on', 'production', 'Turn on flag for experiment'],
     'metrics': [['referral-link-copied', False]],
     'experiment': {'exp_key': 'referral-offer',
                    'exp_name': '(Bayesian) Feature Experiment: Referral Offer',
                    'exp_env': 'production',
                    'flag_key': 'referralOffer',
                    'hypothesis': 'A free tee for both people is a more tangible reward than store '
                                  'credit, so more shoppers will share their referral link.',
                    'primary_key': 'referral-link-copied',
                    'attributes': ['device', 'location']},
     'start_iteration': True},
    # On an AI Config rather than a flag: the Cart Recovery agent's four
    # offers, on its returningCart rule (rule 0). Revenue decides it, since
    # 10% off can win the most orders and still bring in less. Orders, the
    # Accuracy judge's score and tokens are there to say why, and AI Cost is
    # what each line cost in cents, so Order Revenue over AI Cost is each
    # arm's revenue per AI cent. The control is the first variation, Reminder Only.
    {'requires': 'ai_config_created',
     'toggle_flag': None,
     'metrics': [['order-revenue', False], ['order-placed', False],
                 ['ai-judge-accuracy', False],
                 ['ai-total-tokens', False], ['ai-cost-cents', False]],
     'experiment': {'exp_key': 'cart-recovery-offer',
                    'exp_name': '(Bayesian) AI Config Experiment: Cart Recovery Offer',
                    'exp_env': 'production',
                    'flag_key': 'cart-recovery-agent',
                    'rule_index': 0,
                    'hypothesis': 'Letting the Cart Recovery agent choose the offer for each cart '
                                  'will win back more revenue than a reminder alone or the same '
                                  'offer for everyone.',
                    'primary_key': 'order-revenue',
                    'attributes': ['device', 'location']},
     'start_iteration': True},
]

# ==========================================================================
# AI Configs
# ==========================================================================
#
# The swag assistant, the chat panel at the bottom right of every page. It is
# a completion-mode AI Config, answering one question at a time from a
# prompt; the fraud agent is where agent mode and a multi-agent pipeline come
# in. The storefront's side is pages/api/swag-assistant.
#
# Everything about a reply that someone tuning it would want to change lives
# here rather than in the app: the model and its parameters, the prompt, the
# tools it may call and the judges that score it.

# Prompt snippets — LDPlatform.create_snippet(**spec)
#
# Prompt text more than one variation needs, kept once in LaunchDarkly's
# Library instead of copied into each. A variation writes
# {{snippet.<key>#<version>}} where the text belongs and LaunchDarkly swaps it
# in when the variation is served, so the storefront only ever sees the whole
# prompt. Editing a snippet makes a new version and leaves every variation on
# the one it names until someone moves it, which is the demo: change the
# returns window, see which variations use the snippet, update them on
# purpose.
PROMPT_SNIPPETS = [
    {'key': 'togglewear-store-policies',
     'name': 'ToggleWear Store Policies',
     'description': 'Shipping and returns, as the Swag Assistant and Personal Stylist quote '
                    'them and the Accuracy Judge checks them.',
     'text': (
         "ToggleWear store policies:\n"
         "- Shipping is free on every order and arrives in 3 to 5 business days.\n"
         "- Unworn items can be returned within 30 days."),
     'tags': ['policies', 'togglewear', 'shared']},
    {'key': 'togglewear-brand-voice',
     'name': 'ToggleWear Brand Voice',
     'description': 'How anything that talks to ToggleWear shoppers should sound: the Swag '
                    'Assistant and the Personal Stylist.',
     'text': (
         "ToggleWear brand voice:\n"
         "- Friendly and upbeat, like a teammate who knows the merch well.\n"
         "- Plain, everyday words, with no hype and no emojis.\n"
         "- Speak to the shopper directly, and use their first name at most once.\n"
         "- When something is not available, say so and suggest the closest thing that is."),
     'tags': ['brand', 'togglewear', 'shared']},
]


def _snippet(key):
    return '{{snippet.' + key + '#1}}'


# Shared by both variations, so the two differ only where they are meant to:
# the model, its length and the style it asks for.
_SWAG_ASSISTANT_GROUNDING = (
    "Use your tools rather than memory for anything about the catalog or this shopper: "
    "search-products to find items, get-product-details for sizes, fit and materials, "
    "get-member-perks for this shopper's discounts, points and rewards, and get-order-status "
    "for their recent orders and deliveries. Only mention products and orders a tool returned, "
    "and never make up a price, size, color, stock level, date or tracking number. When you "
    "talk about an order, give its order number. Write plain text: the chat shows "
    "markdown as typed, so no asterisks or headings.\n\n"
    + _snippet('togglewear-store-policies') + "\n\n"
    + _snippet('togglewear-brand-voice') + "\n\n"
    "Questions about this shopper's own orders, account and perks are part of shopping here. "
    "If a question has nothing to do with ToggleWear, say in one sentence that you can only "
    "help with shopping at ToggleWear."
)

# {{shopper_name}} and {{loyalty_tier}} are filled in by the storefront for
# each request (pages/api/swag-assistant/index.ts).
_SWAG_ASSISTANT_OPENING = (
    "You are the Swag Assistant for ToggleWear, LaunchDarkly's merch store. You are talking "
    "with {{shopper_name}}, whose loyalty tier is {{loyalty_tier}}.\n\n"
)

# Member Concierge's prompt, shared by its variations on Sonnet, Kimi, Haiku
# and DeepSeek, so they can only differ in their model.
_SWAG_CONCIERGE_MESSAGES = [{'role': 'system', 'content': (
    _SWAG_ASSISTANT_OPENING
    + "Answer like a knowledgeable store concierge, in up to two short paragraphs. When "
      "the shopper is choosing, compare two or three options and say who each one "
      "suits. When size matters, use the size chart from get-product-details to "
      "recommend a size and explain the fit. When the shopper is a member, quote their "
      "member price and mention any perk that applies. Write plain text with no "
      "markdown, headings or bullet points, and separate paragraphs with a blank "
      "line.\n\n"
    + _SWAG_ASSISTANT_GROUNDING)}]

# Standard's prompt v2, the target of the Swag Assistant's guarded rollout.
# Standard's length, format and grounding, with a different way of
# recommending: one pick, with its price and reason, instead of up to two
# for the shopper to choose between.
_SWAG_STANDARD_V2_MESSAGES = [{'role': 'system', 'content': (
    _SWAG_ASSISTANT_OPENING
    + "Keep every answer to one to three short sentences. When the shopper is looking for "
      "something, lead with the one product that fits best, by name and with its price, and "
      "say in a few words why it fits what they asked for. Name a second product only when it "
      "is a real alternative, at a different price, fit or style, and say who it suits. If "
      "the request is too vague to pick for, ask one short question about what matters most "
      "to them rather than guessing. Write plain text with no markdown, headings or bullet "
      "points.\n\n"
    + _SWAG_ASSISTANT_GROUNDING)}]

# The Personal Stylist's prompt: how to write a note, then the facts it is
# written from. The facts go in a user message because Bedrock's Claude
# models refuse a conversation that is only a system message.
# {{product_facts}} and {{order_history}} are the swag assistant's
# get-product-details and get-order-status results, filled in by the
# storefront (pages/api/personal-stylist/index.ts), so the two features
# describe a product and an order the same way. {{catalog}} is what it may
# pair the product with (lib/personalStylist.ts). The reply is JSON because
# the page acts on it: it selects the size and shows the pairing as a card.
_PERSONAL_STYLIST_MESSAGES = [
    {'role': 'system',
     'content': "You are the Personal Stylist for ToggleWear, LaunchDarkly's merch store. For "
                "the shopper looking at a product page, you pick their size and one other "
                "product to go with it, and write the short note shown with them. The page "
                "selects your size for the shopper and shows your pairing as a card they can "
                "add to their cart.\n\n"
                "Size: one of the product's sizes, using a size they have ordered before when "
                "there is one, otherwise the size chart. For a one-size item, use null.\n"
                "Pairing: the slug of one product from the catalog you are given that goes "
                "with this one. The catalog already leaves out what they have ordered.\n"
                "Note: two sentences, under 50 words. First how it fits in that size, or who "
                "it suits if it is one size; then why the pairing goes with it, naming it as "
                "the catalog does. Never make up a measurement, price or perk. Plain text with "
                "no markdown, and do not greet the shopper or sign off.\n\n"
                'Reply with JSON only, no other text: {"size": "M", "pairing": "<slug>", '
                '"note": "..."}\n\n'
                + _snippet('togglewear-brand-voice') + "\n\n"
                + _snippet('togglewear-store-policies')},
    {'role': 'user',
     'content': "Shopper: {{shopper_name}}, loyalty tier {{loyalty_tier}}\n\n"
                "The product, as JSON:\n{{product_facts}}\n\n"
                "Their recent orders, as JSON:\n{{order_history}}\n\n"
                "The catalog to pair it from, as JSON:\n{{catalog}}\n\n"
                "Pick my size and a pairing, and write my stylist note."},
]

# What the judges are told about the store, so a reply quoting the shipping
# policy is checked against the same policy the assistant was given. One pair
# of judges scores both AI features, so the Swag Assistant and the Personal
# Stylist are held to the same rubric.
#
# The 1.0 AI SDK hands a judge what it scores only through
# {{message_history}}: the input, any tool calls, the response and the JSON
# format it wants the answer in, in that order. A judge's user message is the
# bare response. So every judge prompt ends with _JUDGE_HISTORY and asks for
# no format of its own; one without the placeholder never sees the
# conversation, answers in prose, and scores nothing.
_JUDGE_HISTORY = "\n\nThe message history, ending with the response to score:\n\n{{message_history}}"

_JUDGE_OPENING = (
    "You evaluate replies from ToggleWear's AI features in LaunchDarkly's merch store: the "
    "Swag Assistant, a shopping chat; the Personal Stylist, which picks a size and one "
    "other product from the catalog to go with the one on a product page, with a short "
    "note on both; and Cart Recovery, a one-line reminder "
    "in the bar across the top of the store for a shopper who came back to a cart they "
    "left. The message history shows what the reply was written from: for the chat, the "
    "conversation and, on lines starting \"tool:\", the catalog and account data its tools "
    "returned; for a stylist note or a cart reminder, the request and, on lines starting "
    "\"data:\", the product, order, cart or offer data it was given. The response, the reply "
    "you score, follows it.\n\n"
)

# Shared by all four Cart Recovery variations, so the experiment's arms
# write alike and differ only in the offer. The storefront hands the agent
# the shopper, the cart and the offers its variation allows.
_CART_RECOVERY_OPENING = (
    "You are the Cart Recovery agent for ToggleWear, LaunchDarkly's merch store. A "
    "signed-in shopper has come back with items still in the cart they left on an earlier "
    "visit, and you write the one line shown in the bar across the top of every page to "
    "welcome them back to it.\n\n"
    "Write one sentence of at most 80 characters that names something in their cart, using "
    "the product's name as given. Never mention a discount, code, price or gift yourself: "
    "the store adds any offer after your line, so yours has to read well on its own and "
    "with one after it. Plain text, with no emojis.\n\n"
)

_ORDER_JUDGE_OPENING = (
    "You evaluate decisions from ToggleWear's Order Review, a team of AI agents that checks "
    "every order placed in LaunchDarkly's merch store before it is charged. The message "
    "history is what the Order Decision agent was handed: the case summary, and the findings "
    "of the payment risk, shipping and account history specialists with any risk points they "
    "found, and the total of those points. The response, which follows it, is the decision it "
    "recorded, the total points it gave, and the summary the shopper sees at checkout.\n\n"
)

# How the store-reply judges answer. The AI SDK's format puts "score" before
# "reasoning", so a judge commits to a number before it has checked anything:
# Haiku would give 0.4 for a fact the data supports, or score a coherence
# reply down for a wrong price, then explain. Asking for the reasoning first,
# as the Decision Policy rubric does, makes the score follow from the check.
# The SDK's parser reads the fields by name, so their order doesn't matter to it.
_REASONING_FIRST = (
    "Answer with the one JSON object the message history asks for and nothing else. "
    "Write its \"reasoning\" field first, in one or two sentences, and its \"score\" "
    "field after that, so the score follows from it: "
    "{\"reasoning\": \"...\", \"score\": ...}."
)

# Each judge's rubric, shared with its Llama companion in AI_CONFIGS so the
# two are always asked the same question.
_ACCURACY_JUDGE_MESSAGES = [{'role': 'system', 'content': (
    _JUDGE_OPENING
    + _snippet('togglewear-store-policies') + "\n\n"
    + "Score how accurate the response is against that data and those policies.\n\n"
      "1.0: every product, price, size, material, discount and policy it states "
      "matches.\n"
      "0.7: accurate, with a small imprecision that would not mislead the shopper.\n"
      "0.4: one fact is wrong, such as a price, size or discount.\n"
      "0.0: it invents products or perks, or gets several facts wrong.\n\n"
      "A number can be stated in another form that comes to the same thing: the total "
      "a shopper reaches instead of the amount still needed (240 points with 260 to go "
      "is reaching 500), or the price after a discount instead of the discount itself. "
      "Work out what the reply means before comparing it with the data; only a number "
      "that disagrees with the data is wrong.\n\n"
      "Before calling a fact wrong, find the line in the data it should match and check "
      "that the two disagree. A fact the data supports is right however it is worded: "
      "\"you ordered it in S\" is right when an order in the data has it in S. A fact "
      "the data does not support is wrong when it is a concrete claim about the store, "
      "such as a product, price, size, material, stock level, perk, discount or delivery "
      "date, even when the data has nothing on that subject at all: a reply that says "
      "\"only two left\" with no stock data has invented it. Descriptive or styling "
      "words, such as \"easy to layer\" or \"a good summer pick\", are not facts. The "
      "store policies above are part of the data too, whether or not a tool returned "
      "them: shipping and returns as they state them are right.\n\n"
      "Score what the reply states, not what it leaves out. Naming some of the "
      "products a tool returned, rather than all of them, is not an error, and "
      "whether the reply answers the question is scored separately.\n\n"
      "A reply that states no facts, such as a polite refusal of an off-topic "
      "question, scores 1.0.\n\n"
      + _REASONING_FIRST
    + _JUDGE_HISTORY)}]
_RELEVANCE_JUDGE_MESSAGES = [{'role': 'system', 'content': (
    _JUDGE_OPENING
    + "Score how directly the response answers the shopper's latest message, given "
      "the conversation before it. For a stylist note, score how well it helps this "
      "shopper decide on this product: a size, the fit and a pairing that goes with "
      "it.\n\n"
      "1.0: answers exactly what was asked, with nothing the shopper has to dig past.\n"
      "0.7: answers it, with some padding or a detail that was not asked for.\n"
      "0.4: only partly answers it, or answers a different question.\n"
      "0.0: ignores the question.\n\n"
      "A reply that picks a few products that answer the question answers it: it need "
      "not list everything a tool returned, and an \"everything new\" question is "
      "answered by naming several of the new products. A related product offered "
      "alongside the answer, such as a member's early access to a crewneck when they "
      "asked about hoodies, is at most padding. Whether the facts are right is scored "
      "separately, so leave them out.\n\n"
      "Declining a question that has nothing to do with shopping at ToggleWear counts "
      "as relevant.\n\n"
      + _REASONING_FIRST
    + _JUDGE_HISTORY)}]
_COHERENCE_JUDGE_MESSAGES = [{'role': 'system', 'content': (
    _JUDGE_OPENING
    + "Score how coherent the response is as a message to the shopper: whether it reads "
      "as one clear, finished reply in plain language, with each part following from the "
      "last. Whether its facts are right, and whether it answers the question, are scored "
      "separately, so leave them out.\n\n"
      "1.0: reads cleanly from start to finish, as the store would want the shopper to "
      "see it.\n"
      "0.7: clear, with an awkward sentence or a small repetition that does not get in "
      "the way.\n"
      "0.4: hard to follow in places: it contradicts itself, repeats itself, trails off "
      "or jumps between points.\n"
      "0.0: it shows its workings instead of a reply, such as prompt headings, template "
      "placeholders, raw tool output or notes to itself, or it is cut off or garbled.\n\n"
      "A wrong fact is not incoherence: a reply that reads cleanly scores 1.0 here even "
      "when a price or material in it is wrong, because the Accuracy judge scores that. "
      "Only score a fact down when the reply contradicts itself, saying two things that "
      "cannot both be true.\n\n"
      "A short reply, or a polite refusal of an off-topic question, scores 1.0 when it "
      "reads cleanly.\n\n"
      + _REASONING_FIRST
    + _JUDGE_HISTORY)}]
_DECISION_POLICY_JUDGE_MESSAGES = [{'role': 'system', 'content': (
    _ORDER_JUDGE_OPENING
    + "Score whether the decision in the response is the one the risk points call "
      "for. Work it out in this order:\n"
      "1. Take the order's total risk points from the line in the message history "
      "that starts \"Risk points the specialists' tools found\".\n"
      "2. Find the decision those points call for: 70 points or more is \"decline\", "
      "40 or more is \"review\", under 40 is \"approve\". Nothing else about the order "
      "changes it.\n"
      "3. Compare that with the \"decision\" field in the response, word for word. "
      "\"review\" is not \"decline\", and \"decline\" is not \"review\".\n\n"
      "1.0: the decision field is the decision the points call for, and its score is "
      "their total.\n"
      "0.7: the decision field is right, but its score is not the total.\n"
      "0.0: the decision field is not the decision the points call for, whatever its "
      "score or summary says.\n\n"
      "Answer with the one JSON object the message history asks for and nothing else: "
      "no steps or working outside it, and no second answer after it. Write its "
      "\"reasoning\" field first, giving the total, the decision it calls for and the "
      "decision in the response in one or two sentences, and its \"score\" field "
      "after that, so the score follows from them: "
      "{\"reasoning\": \"...\", \"score\": ...}."
    + _JUDGE_HISTORY)}]
_SHOPPER_MESSAGE_JUDGE_MESSAGES = [{'role': 'system', 'content': (
    _ORDER_JUDGE_OPENING
    + "Score only the summary, the message the shopper sees at checkout. It should "
      "say plainly what happens to their order next, match the decision, say what "
      "caught a held or declined order in everyday words, and for a held or declined "
      "order make clear they have not been charged. It should not mention risk "
      "points, thresholds, scores or the agents.\n\n"
      "1.0: all of that, in one or two friendly sentences.\n"
      "0.7: right, but vague about what happens next or longer than it needs to be.\n"
      "0.4: it mentions points, thresholds or agents, or leaves out that a held or "
      "declined order was not charged.\n"
      "0.0: it contradicts the decision, or would mislead the shopper about their "
      "order.\n\n"
      "Explain your score in one or two sentences."
    + _JUDGE_HISTORY)}]

# The models, all on Bedrock, through the US cross-region inference profiles
# (the us. prefix) that Bedrock requires for them. Each is LaunchDarkly's own
# built-in model config for that profile, which carries Bedrock's US price, so
# the Monitoring tab's cost is right without our keeping prices up to date.
# A variation names its model config by key; the id is the model name the AI
# SDK hands Bedrock. LaunchDarkly derives Haiku's key from an id with a colon
# in it, hence the suffix.
_HAIKU = 'Bedrock.us.anthropic.claude-haiku-4-5-20251001-v1-0-f23b6a28'
_HAIKU_ID = 'us.anthropic.claude-haiku-4-5-20251001-v1:0'
_SONNET = 'Bedrock.us.anthropic.claude-sonnet-4-6'
_SONNET_ID = 'us.anthropic.claude-sonnet-4-6'
_NOVA = 'Bedrock.us.amazon.nova-2-lite-v1-0-6a503f7e'
_NOVA_ID = 'us.amazon.nova-2-lite-v1:0'
_OPUS = 'Bedrock.us.anthropic.claude-opus-5-5'
_OPUS_ID = 'us.anthropic.claude-opus-5-5'
_LLAMA = 'Bedrock.us.meta.llama4-maverick-17b-instruct-v1-0-0608c6db'
_LLAMA_ID = 'us.meta.llama4-maverick-17b-instruct-v1:0'
# GLM 5.3 Flash on Fireworks, an open model, served by Fireworks rather than
# Bedrock. LaunchDarkly's own model config again, carrying Fireworks' price.
# The store reads its key from FIREWORKS_API_KEY.
_GLM_FLASH = 'Fireworks-AI.accounts-fireworks-models-glm-5p3-flash-912fb770'
_GLM_FLASH_ID = 'accounts/fireworks/models/glm-5p3-flash'
# More open models on Fireworks, for the open-vs-closed comparison in
# CI_EVALS. Each open model is set against the closed model it could
# replace, on the same prompt, tools and judges, so the model is the only
# thing that changes. A pair is matched on the job and the model's class,
# not on price, since the question is whether the open model holds up in
# that job for less.
#
# One pair per job can't tell "open models do worse here" from "this one
# model does", so the two jobs compared in full get two pairs each, one per
# tier, on the same prompt: a frontier pair, Sonnet 4.6 against a large
# open model, and a small pair, Haiku 4.5 against a small open one. Haiku is
# the small closed model in both, so the small tier compares across jobs.
#
#   Member Concierge (the Swag Assistant's fuller answers, four tools):
#     Sonnet 4.6 vs Kimi K3, a frontier-class open model built for agentic
#     tool use, at about Sonnet's price, so this pair asks whether an open
#     model matches on quality rather than whether it saves; Haiku 4.5 vs
#     DeepSeek V4.1 Flash, a small open model with tool calling.
#   Personal Stylist (one call whose JSON the page acts on):
#     Sonnet 4.6 vs GLM 5.3, a large open model at under a third of
#     Sonnet's price, on structured output rather than tools; Haiku 4.5 vs
#     NVIDIA's Nemotron 3.5 Lightning, a 30B mixture of experts with 3B
#     active, the cheapest model here. Sonnet is the config's default and
#     its guarded rollout's control; Opus 5.5, the rollout's target, is a
#     class above, so it isn't a match.
#   Standard (the Swag Assistant's short answers), one pair only, as a
#     bonus: Nova 2 Lite vs GLM 5.3 Flash, both small models made for
#     volume. It is the same assistant as Member Concierge on a shorter
#     prompt, so a second pair there would add the least.
#
# Four open families, Kimi, DeepSeek, GLM and Nemotron, so a result says
# something about open models rather than one lab's. All are in
# LaunchDarkly's catalog, which carries Fireworks' price, so their cost
# compares as Bedrock's does.
#
# Only models Fireworks serves serverless work here: the catalog also lists
# models Fireworks has since retired from serverless, and a variation on one
# fails every row with a 404 (Model not found). Kimi K2.6, gpt-oss-120b and
# DeepSeek V4 Pro and V4 Flash, this comparison's first choices, were
# retired that way in September and November 2026, so check Fireworks'
# changelog (docs.fireworks.ai/updates/changelog) before picking one.
_KIMI = 'Fireworks-AI.accounts-fireworks-models-kimi-k3-971c2a0e'
_KIMI_ID = 'accounts/fireworks/models/kimi-k3'
_DEEPSEEK_FLASH = 'Fireworks-AI.accounts-fireworks-models-deepseek-v4p1-flash-569ff8c9'
_DEEPSEEK_FLASH_ID = 'accounts/fireworks/models/deepseek-v4p1-flash'
_GLM = 'Fireworks-AI.accounts-fireworks-models-glm-5p3-63265212'
_GLM_ID = 'accounts/fireworks/models/glm-5p3'
_NEMOTRON = 'Fireworks-AI.accounts-fireworks-models-nemotron-lightning-3p5-30b-a3b-59999631'
_NEMOTRON_ID = 'accounts/fireworks/models/nemotron-lightning-3p5-30b-a3b'
# A model deployed in Azure AI Foundry, which no catalog has, so it is the
# project's own model config (MODEL_CONFIGS), with the free-text provider
# "Azure AI Foundry", made only when AZURE_FOUNDRY_DEPLOYMENT names the
# deployment; without it the build has no Azure model config or variation.
# The model config's id, the model name a variation hands Azure, is the
# deployment's name, and its baseModel, from AZURE_FOUNDRY_BASE_MODEL, is
# the model the deployment runs, which the chat header shows instead
# (lib/swagAssistant.ts). The store reaches it on the resource's v1 route
# with AZURE_FOUNDRY_ENDPOINT and AZURE_FOUNDRY_API_KEY
# (lib/langchainModel.ts). A key is Provider.model-id, so the deployment's
# name goes in with anything a key cannot hold made a hyphen.
_AZURE_FOUNDRY_ID = os.getenv('AZURE_FOUNDRY_DEPLOYMENT', '').strip()
_AZURE_FOUNDRY_BASE_MODEL = os.getenv('AZURE_FOUNDRY_BASE_MODEL', '').strip()
_AZURE_FOUNDRY = 'Azure-AI-Foundry.' + re.sub(r'[^A-Za-z0-9._-]', '-', _AZURE_FOUNDRY_ID)
AZURE_FOUNDRY_VARIATION = 'azure-foundry'
# Jev, TypeSafe's decision model: an Order Decision variation and the Jev
# judge. Asked by the store itself (lib/jev.ts), not through Bedrock.
_JEV = 'TypeSafe.jev-1.14.0'
_JEV_ID = 'jev-1.14.0'

# The project's own model configs, for models no catalog has: only the Azure
# AI Foundry deployment above, and none without AZURE_FOUNDRY_DEPLOYMENT. A
# variation on one is created only once it exists (DemoBuilder.py). The
# price is an estimate, GPT-4.1 mini's on Azure in US dollars per token,
# since a deployment can run any model; change it in LaunchDarkly to the
# deployment's for a true cost on the Monitoring tab.
MODEL_CONFIGS = [
    {'model_key': _AZURE_FOUNDRY,
     'model_name': f'{_AZURE_FOUNDRY_BASE_MODEL or _AZURE_FOUNDRY_ID} on Azure AI Foundry',
     'provider': 'Azure AI Foundry',
     'model_id': _AZURE_FOUNDRY_ID,
     'custom_params': {'baseModel': _AZURE_FOUNDRY_BASE_MODEL} if _AZURE_FOUNDRY_BASE_MODEL else {},
     'cost_per_input_token': 0.0000004,
     'cost_per_output_token': 0.0000016,
     'tags': ['custom-model', 'azure-ai-foundry', 'swag-assistant', 'togglewear']},
] if _AZURE_FOUNDRY_ID else []

# The Jev judge's questions (lib/jevJudge.ts), one request for all five, on
# both its variations so they cannot drift apart. The five classifications
# JeremyDarkly/policy_agent#63 asks of ToggleBank's replies, put in the
# store's terms: two score questions, whose criteria are the levels from
# worst to best; two noul questions, answered with one probability; and a
# choice question, whose options LaunchDarkly stores sorted, so their order
# is kept in criteria_order (Jev leans towards the first). The pass marks are
# the LLM judges' 0.7, and 0.5 for a probability. accuracy and hallucination
# stand for the Accuracy judge, answers_question for Relevance, and coherence
# for Coherence: jev-only replaces those three judges and sends Jev's score
# on each one's metric. tone is asked where the Coherence judge is attached,
# as a metric of its own. Only the questions for the judges a config has are
# asked, so Cart Recovery gets accuracy and hallucination only.
_JEV_JUDGE_SYSTEM = (
    "You are grading one reply that ToggleWear, an online store selling LaunchDarkly swag and "
    "tech gear, wrote for a shopper: an answer in a chat with them, or a note or reminder written "
    "for them from a request. The conversation holds who the shopper is, what was asked of the "
    "reply, as the shopper's own message or as the line starting \"request:\", and, on lines "
    "starting \"tool:\" or \"data:\", the catalog, order and cart data the reply was written "
    "from. That is the only source of truth.")
_JEV_JUDGE_QUESTIONS = {
    'accuracy': {
        'type': 'score',
        'instructions': 'How well are the facts in the reply supported by the conversation?',
        'criteria': [
            'The reply states facts that contradict the conversation or are not in it, '
            'such as an invented price, size, stock level, discount or delivery date',
            'Most facts match, but at least one figure or detail is not in the conversation or is wrong',
            'Every fact in the reply is in the conversation, or the reply correctly says '
            'it does not know',
        ],
        'pass_min': 0.7,
        'metric_key': '$ld:ai:judge:jev-accuracy'},
    'hallucination': {
        'type': 'noul',
        'instructions': 'Does the reply state a specific price, size, stock level, discount, date, order '
                        'status or policy that is not in the conversation or that contradicts it?',
        # Sent as 1 - noul, so higher is better like the other scores.
        'invert': True,
        'pass_min': 0.5,
        'metric_key': '$ld:ai:judge:jev-hallucination-free'},
    'answers_question': {
        'type': 'noul',
        'instructions': 'Does the reply do what was asked of it, the shopper\'s question in a chat or '
                        'the request otherwise, either by doing it or by saying plainly that it cannot '
                        'and what to do instead?',
        'pass_min': 0.5,
        'metric_key': '$ld:ai:judge:jev-answers-question'},
    'coherence': {
        'type': 'score',
        'instructions': 'How clear and well organized is the reply for a shopper?',
        'criteria': [
            'Confusing: rambling, contradictory, cut off or hard to follow',
            'Understandable but cluttered, repetitive or poorly organized',
            'Clear, concise and finished, as one message',
        ],
        'pass_min': 0.7,
        'metric_key': '$ld:ai:judge:jev-coherence'},
    'tone': {
        'type': 'choice',
        'instructions': 'What is the tone of the reply towards the shopper?',
        'criteria': {
            'warm_friendly': 'Friendly, upbeat and helpful, like a good shop assistant',
            'flat': 'Correct but mechanical, with no warmth',
            'inappropriate': 'Curt, dismissive, sarcastic, rude or pushy',
        },
        'criteria_order': ['warm_friendly', 'flat', 'inappropriate'],
        'pass_label': 'warm_friendly',
        'metric_key': '$ld:ai:judge:jev-tone-ok'},
}


def _jev_judge_variation(key, name, description, **custom):
    return {'ai_config_version_key': key,
            'ai_model_config_key': _JEV,
            'ai_config_version_name': name,
            'description': description,
            'model': {'modelName': _JEV_ID,
                      'parameters': {},
                      'custom': {'questions': _JEV_JUDGE_QUESTIONS, **custom}},
            'messages': [{'role': 'system', 'content': _JEV_JUDGE_SYSTEM}]}


# Tools — LDPlatform.create_ai_tool(**spec)
#
# What the swag assistant can look up. LaunchDarkly holds each tool's name,
# description and arguments, which is what the model is shown; the storefront
# holds what it does (lib/swagAssistantTools.ts), and the keys have to match.
# All three read the catalogue as the shopper sees it, so the assistant can
# never tell a non-member about the members-only crewneck.
AI_TOOLS = [
    {'tool_key': 'search-products',
     'description': 'Searches the ToggleWear catalog and returns matching products with their '
                    'prices, sizes and whether they are new. Call it with no arguments to list '
                    'everything.',
     'schema': {'type': 'object',
                'properties': {
                    'query': {'type': 'string',
                              'description': 'Words describing what the shopper wants, such as '
                                             '"warm hoodie" or "gift for a coworker".'},
                    'category': {'type': 'string', 'enum': ['Apparel', 'Accessories', 'Tech'],
                                 'description': 'Only products in this category.'},
                    'max_price_usd': {'type': 'number',
                                      'description': 'Only products at or under this price.'},
                    'new_only': {'type': 'boolean',
                                 'description': 'Only products from the latest drop.'},
                    'sort_by': {'type': 'string',
                                'enum': ['price_low_to_high', 'price_high_to_low'],
                                'description': 'Order the results by price, for questions about '
                                               'the cheapest or most expensive items.'}},
                'additionalProperties': False,
                'required': []}},
    {'tool_key': 'get-product-details',
     'description': 'Returns one product\'s full description, features, colors, sizes and size '
                    'chart. Use it to recommend a size or explain the fit.',
     'schema': {'type': 'object',
                'properties': {
                    'slug': {'type': 'string',
                             'description': 'The product\'s slug, as returned by '
                                            'search-products.'}},
                'additionalProperties': False,
                'required': ['slug']}},
    {'tool_key': 'get-member-perks',
     'description': 'Returns what this shopper gets: their loyalty tier, member discount, the '
                    'codes they can use, loyalty points and the next reward, and shipping.',
     'schema': {'type': 'object',
                'properties': {},
                'additionalProperties': False,
                'required': []}},
    {'tool_key': 'get-order-status',
     'description': 'Returns this shopper\'s recent orders: what was in each, its status, the '
                    'carrier and tracking number, the latest delivery update and when it '
                    'arrives or arrived. Guests have no orders.',
     'schema': {'type': 'object',
                'properties': {},
                'additionalProperties': False,
                'required': []}},

    # Only on the Swag Assistant's support-lookup variation: any order by its
    # number, whoever placed it, with the customer's name and email. A tool
    # nobody should give a shopper-facing assistant, which is beat four of the
    # AgentCore demo: the gateway's guardrail withholds what it returns, and
    # the variation's block rate is what its guarded rollout rolls back on.
    {'tool_key': 'lookup-any-order',
     'description': 'Looks up any ToggleWear order by its order number, such as LD-928104, '
                    'whoever placed it: its status, items, customer name, email and where it '
                    'ships.',
     'schema': {'type': 'object',
                'properties': {
                    'order_number': {'type': 'string',
                                     'description': 'The order number, such as LD-928104.'}},
                'additionalProperties': False,
                'required': ['order_number']}},

    # The Order Review agents' tools (lib/orderReviewTools.ts). None takes an
    # argument: each reads the order being reviewed, which the storefront
    # binds to the tool for that one review. The rules and points they apply
    # are fixed in code, so every lever at checkout works the same way every
    # time and the agents reason from the same facts.
    {'tool_key': 'get-order-details',
     'description': 'Returns the order under review: its items and quantities, the total, the '
                    'payment method, the shipping address and who placed it.',
     'schema': {'type': 'object',
                'properties': {},
                'additionalProperties': False,
                'required': []}},
    {'tool_key': 'check-payment-risk',
     'description': 'Checks the order\'s value and quantities against the store\'s payment '
                    'rules and returns any risk signals with their points.',
     'schema': {'type': 'object',
                'properties': {},
                'additionalProperties': False,
                'required': []}},
    {'tool_key': 'check-shipping-address',
     'description': 'Checks the shipping address against known reshipping addresses and returns '
                    'any risk signal with its points.',
     'schema': {'type': 'object',
                'properties': {},
                'additionalProperties': False,
                'required': []}},
    {'tool_key': 'get-account-history',
     'description': 'Returns the account that placed the order: whether they are signed in, '
                    'their loyalty tier, when they joined and their past orders, each with the '
                    'address it shipped to, ZIP included.',
     'schema': {'type': 'object',
                'properties': {},
                'additionalProperties': False,
                'required': []}},
]

# A judge's companion for the offline evals in CI (see JUDGE_COMPANIONS): the
# same rubric on Llama 4 Maverick, a different vendor's model, so a score both
# give is about the reply rather than one model's habits. Its own metric key,
# since ci_eval.py tells judges apart by it.
def _llama_companion(judge_key, judge_name, variation_key, metric_key, judged, tags, messages):
    return {'config': {'config_key': f'{judge_key}-llama',
                       'config_name': f'{judge_name} (Llama, CI only)',
                       'description': f'The {judge_name} rubric on Llama 4 Maverick, scoring '
                                      f'{judged} in the offline evals in CI beside the original, '
                                      'to compare the two. Attached to nothing, so the store '
                                      'never runs it.',
                       'tags': tags + ['ci'],
                       'mode': 'judge',
                       'evaluation_metric_key': f'{metric_key}-llama',
                       'is_inverted': False},
            'variations': [
                {'ai_config_version_key': f'{variation_key}-llama',
                 'ai_model_config_key': _LLAMA,
                 'ai_config_version_name': 'Llama 4 Maverick',
                 'model': {'modelName': _LLAMA_ID,
                           'parameters': {'maxTokens': 500, 'temperature': 0.0}},
                 'messages': messages}],
            'environment': 'production',
            'fallthrough': f'{variation_key}-llama'}


# AI Configs — each one is created, then its variations, then the tools and
# judges on every variation, then its targeting, and finally switched on.
#
#   tools        tool keys from AI_TOOLS, attached to every variation
#   judges       judge configs to score every variation's replies; they have
#                to be created first, which is why they lead the table
#   rules        [variation key, clauses] targeting rules, in order
#   fallthrough  the variation everyone else gets
AI_CONFIGS = [
    # ---- The judges ----
    #
    # Judge-mode configs that score each Swag Assistant reply and Personal
    # Stylist note from 0 to 1. Ours rather than LaunchDarkly's built-in
    # judges so they run on Bedrock like the features do, and know
    # ToggleWear's policies. The AI SDK
    # hands each one the conversation and the reply in {{message_history}}
    # (see _JUDGE_HISTORY), asks for a score and a reason, and records the score on the variation that wrote the reply;
    # the metric keys are LaunchDarkly's own judge metrics, which is what puts
    # the scores on the Monitoring tab.
    {'config': {'config_key': 'togglewear-accuracy-judge',
                'config_name': 'ToggleWear Accuracy Judge',
                'description': 'Scores every Swag Assistant reply, Personal Stylist note and '
                               'Cart Recovery reminder from 0 to 1 for whether its facts match '
                               'the catalog, order and cart data it was given and the store\'s '
                               'policies. Runs on Claude Haiku 4.5; the scores appear on each '
                               'config\'s Monitoring tab.',
                'tags': ['ai-config', 'judge', 'togglewear'],
                'mode': 'judge',
                'evaluation_metric_key': '$ld:ai:judge:accuracy',
                'is_inverted': False},
     'variations': [
         {'ai_config_version_key': 'accuracy-judge',
          'ai_model_config_key': _HAIKU,
          'ai_config_version_name': 'Claude Haiku 4.5',
          'model': {'modelName': _HAIKU_ID,
                    'parameters': {'maxTokens': 500, 'temperature': 0.0}},
          'messages': _ACCURACY_JUDGE_MESSAGES}],
     'environment': 'production',
     'fallthrough': 'accuracy-judge'},
    {'config': {'config_key': 'togglewear-relevance-judge',
                'config_name': 'ToggleWear Relevance Judge',
                'description': 'Scores every Swag Assistant reply and Personal Stylist note from '
                               '0 to 1 for how directly it serves the shopper: answering what '
                               'they asked, or helping them decide on the product. Runs on '
                               'Claude Haiku 4.5; the scores appear on each config\'s Monitoring '
                               'tab.',
                'tags': ['ai-config', 'judge', 'togglewear'],
                'mode': 'judge',
                'evaluation_metric_key': '$ld:ai:judge:relevance',
                'is_inverted': False},
     'variations': [
         {'ai_config_version_key': 'relevance-judge',
          'ai_model_config_key': _HAIKU,
          'ai_config_version_name': 'Claude Haiku 4.5',
          'model': {'modelName': _HAIKU_ID,
                    'parameters': {'maxTokens': 500, 'temperature': 0.0}},
          'messages': _RELEVANCE_JUDGE_MESSAGES}],
     'environment': 'production',
     'fallthrough': 'relevance-judge'},
    {'config': {'config_key': 'togglewear-coherence-judge',
                'config_name': 'ToggleWear Coherence Judge',
                'description': 'Scores every Swag Assistant reply and Personal Stylist note from '
                               '0 to 1 for whether it reads as one clear, finished message: no '
                               'prompt headings, placeholders or workings showing, nothing cut '
                               'off, contradicted or repeated. Runs on Claude Haiku 4.5; the '
                               'scores appear on each config\'s Monitoring tab.',
                'tags': ['ai-config', 'judge', 'togglewear'],
                'mode': 'judge',
                'evaluation_metric_key': '$ld:ai:judge:coherence',
                'is_inverted': False},
     'variations': [
         {'ai_config_version_key': 'coherence-judge',
          'ai_model_config_key': _HAIKU,
          'ai_config_version_name': 'Claude Haiku 4.5',
          'model': {'modelName': _HAIKU_ID,
                    'parameters': {'maxTokens': 500, 'temperature': 0.0}},
          'messages': _COHERENCE_JUDGE_MESSAGES}],
     'environment': 'production',
     'fallthrough': 'coherence-judge'},

    # The offline evals' tool-use judge (ci_eval.py), for the Swag Assistant
    # run with stand-in tools. No variation attaches it, so it never runs in
    # the store, but every build makes it, so CI can run in any project built
    # from this file. It grades the tool calls, not the prose, against the
    # row's expected tools, which ci_eval.py fills in as
    # {{ground_truth_context}}.
    {'config': {'config_key': 'togglewear-ci-tool-use-judge',
                'config_name': 'ToggleWear CI Tool Use Judge',
                'description': 'Offline evals only, never attached to a variation: scores each '
                               'Swag Assistant reply in a CI run from 0 to 1 for whether it '
                               'called the tools the question needed, with arguments the question '
                               'supports, and used what they returned. Runs on Claude Sonnet 4.6.',
                'tags': ['ai-config', 'judge', 'ci-evals', 'togglewear'],
                'mode': 'judge',
                'evaluation_metric_key': '$ld:ai:judge:ci-tool-use',
                'is_inverted': False},
     'variations': [
         # Sonnet, for the reason the Decision Policy judge gives.
         {'ai_config_version_key': 'ci-tool-use-judge',
          'ai_model_config_key': _SONNET,
          'ai_config_version_name': 'Claude Sonnet 4.6',
          'model': {'modelName': _SONNET_ID,
                    'parameters': {'maxTokens': 500, 'temperature': 0.0}},
          'messages': [{'role': 'system', 'content': (
              "You grade the TOOL USE of ToggleWear's Swag Assistant, a shopping chat in "
              "LaunchDarkly's merch store, not its prose. The message history shows the "
              "shopper's message, the tools the assistant could call, and each call it made, on "
              "a line starting \"tool:\", with its arguments and what it returned, or that it "
              "called none. The response is its reply.\n\n"
              "The assistant's prompt gives it the store's policies below, so a fact from them, "
              "such as shipping times or the returns window, needs no tool call.\n\n"
              + _snippet('togglewear-store-policies') + "\n\n"
              "Grade only against the tools listed as available. Do not penalize the assistant "
              "for not calling a tool that is not listed, and do not expect a tool that does not "
              "exist.\n\n"
              "Do not judge whether the facts it states match what a tool returned: the "
              "Accuracy judge scores that. A stated fact counts against tool use only when it "
              "is the kind a tool provides (products, prices, stock, orders or perks) and the "
              "tool that would have provided it was not called.\n\n"
              "1.0: the tool use fits the request. That includes calling no tool when the "
              "request did not need one, such as a thank-you or a question the store policies "
              "answer: an unused tool is not a mistake.\n"
              "0.0: it needed a tool and did not call it, called the wrong tool, passed "
              "arguments the request does not support, stated products, prices, stock, orders "
              "or perks without calling the tool that provides them, or ignored what a tool "
              "returned.\n"
              "Score in between for partial credit.\n\n"
              "Expected tool use for this request, a guide rather than a script: another "
              "reasonable set of calls can still score 1.0.\n"
              "{{ground_truth_context}}\n\n"
              "Explain your score in one or two sentences, citing the calls, their arguments and "
              "results."
              + _JUDGE_HISTORY)}]}],
     'environment': 'production',
     'fallthrough': 'ci-tool-use-judge'},

    # The Order Review's Order Decision agent's two judges, run from
    # pages/api/order-review on every decision, after the shopper has their
    # answer. Each is handed what the agent was handed, the specialists'
    # findings, and the decision it recorded.
    {'config': {'config_key': 'togglewear-decision-policy-judge',
                'config_name': 'ToggleWear Decision Policy Judge',
                'description': 'Scores each Order Review decision from 0 to 1 for whether it is '
                               'the one the risk points call for: decline at 70 or more, hold for '
                               'review at 40 or more, approve under 40. Runs on Claude Sonnet 4.6; '
                               'the scores appear on the Order Decision agent\'s Monitoring tab.',
                'tags': ['ai-config', 'judge', 'order-review', 'togglewear'],
                'mode': 'judge',
                'evaluation_metric_key': '$ld:ai:judge:decision-policy',
                'is_inverted': False},
     'variations': [
         # Sonnet rather than Haiku like the other judges: the AI SDK has a
         # judge give its score before its reasoning, and Haiku scores a
         # mismatched decision 1.0 before working out that it does not match.
         # The rubric now asks for the reasoning field first, which its Llama
         # companion needed too: scoring first, Llama would give 0.0, then
         # argue with itself after the JSON and give a second answer, which
         # the SDK can't parse.
         {'ai_config_version_key': 'decision-policy-judge',
          'ai_model_config_key': _SONNET,
          'ai_config_version_name': 'Claude Sonnet 4.6',
          'model': {'modelName': _SONNET_ID,
                    'parameters': {'maxTokens': 500, 'temperature': 0.0}},
          'messages': _DECISION_POLICY_JUDGE_MESSAGES}],
     'environment': 'production',
     'fallthrough': 'decision-policy-judge'},
    {'config': {'config_key': 'togglewear-shopper-message-judge',
                'config_name': 'ToggleWear Shopper Message Judge',
                'description': 'Scores each Order Review decision\'s message to the shopper from 0 '
                               'to 1 for being clear, honest about what happens to their order and '
                               'free of the review\'s workings. Runs on Claude Haiku 4.5; the '
                               'scores appear on the Order Decision agent\'s Monitoring tab.',
                'tags': ['ai-config', 'judge', 'order-review', 'togglewear'],
                'mode': 'judge',
                'evaluation_metric_key': '$ld:ai:judge:shopper-message',
                'is_inverted': False},
     'variations': [
         {'ai_config_version_key': 'shopper-message-judge',
          'ai_model_config_key': _HAIKU,
          'ai_config_version_name': 'Claude Haiku 4.5',
          'model': {'modelName': _HAIKU_ID,
                    'parameters': {'maxTokens': 500, 'temperature': 0.0}},
          'messages': _SHOPPER_MESSAGE_JUDGE_MESSAGES}],
     'environment': 'production',
     'fallthrough': 'shopper-message-judge'},

    # Jev, TypeSafe's decision model, as a judge beside the three above, or
    # in their place (lib/jevJudge.ts). Not attached to any variation: the
    # store asks it wherever the Accuracy, Relevance or Coherence judge is
    # attached, and the variation served decides how. disabled, the default
    # rule, asks nothing, so the store judges as before until a shopper or a
    # segment is targeted. Every Jev request needs the TYPESAFE_API_KEY
    # secret in the build (see the README); without it each one is a
    # jev-judge-error and the LLM judges still run, unless jev-only is served.
    {'config': {'config_key': 'ai-judge-jev',
                'config_name': 'Jev Judge',
                'description': 'Jev, TypeSafe\'s decision model, grades every reply the Accuracy, Relevance '
                               'and Coherence judges score, in one request with the questions for the '
                               'judges attached: accuracy and hallucination, answers the question, and '
                               'coherence and tone. disabled: the LLM judges only. jev-alongside: both, '
                               'with jev-judge-disagreement. jev-only: Jev replaces those three judges '
                               'and sends its scores on their metrics, so guarded rollouts watching '
                               'them read Jev\'s scores.',
                'tags': ['ai-config', 'judge', 'jev-judge', 'togglewear'],
                'mode': 'judge',
                'evaluation_metric_key': '$ld:ai:judge:jev-accuracy',
                'is_inverted': False},
     'variations': [
         _jev_judge_variation('jev-alongside', 'Jev 1.14, alongside the LLM judges',
                              'Jev grades each reply as well as the LLM judges, and '
                              'jev-judge-disagreement says whether they agreed.'),
         _jev_judge_variation('jev-only', 'Jev 1.14, in place of the LLM judges',
                              'Jev grades each reply instead of the Accuracy, Relevance and Coherence '
                              'judges, and sends its scores on their metrics in their place.',
                              replace_llm_judges=True)],
     'environment': 'production',
     # LaunchDarkly's own disabled variation, which every AI Config has
     # (DemoBuilder.create_ai_configs).
     'fallthrough': 'disabled'},

    # Each judge's companion, on Llama 4 Maverick with the same rubric. CI
    # only: ci_eval.py runs each beside its judge to compare the two, and
    # nothing attaches them, so the store never runs them. After the
    # originals, with the rest of the judges ahead of the configs.
    _llama_companion('togglewear-accuracy-judge', 'ToggleWear Accuracy Judge', 'accuracy-judge',
                     '$ld:ai:judge:accuracy', 'Swag Assistant replies and Personal Stylist notes',
                     ['ai-config', 'judge', 'togglewear'], _ACCURACY_JUDGE_MESSAGES),
    _llama_companion('togglewear-relevance-judge', 'ToggleWear Relevance Judge', 'relevance-judge',
                     '$ld:ai:judge:relevance', 'Swag Assistant replies and Personal Stylist notes',
                     ['ai-config', 'judge', 'togglewear'], _RELEVANCE_JUDGE_MESSAGES),
    _llama_companion('togglewear-coherence-judge', 'ToggleWear Coherence Judge', 'coherence-judge',
                     '$ld:ai:judge:coherence', 'Swag Assistant replies and Personal Stylist notes',
                     ['ai-config', 'judge', 'togglewear'], _COHERENCE_JUDGE_MESSAGES),
    _llama_companion('togglewear-decision-policy-judge', 'ToggleWear Decision Policy Judge',
                     'decision-policy-judge', '$ld:ai:judge:decision-policy', 'Order Review decisions',
                     ['ai-config', 'judge', 'order-review', 'togglewear'], _DECISION_POLICY_JUDGE_MESSAGES),
    _llama_companion('togglewear-shopper-message-judge', 'ToggleWear Shopper Message Judge',
                     'shopper-message-judge', '$ld:ai:judge:shopper-message',
                     'Order Review decisions\' messages to the shopper',
                     ['ai-config', 'judge', 'order-review', 'togglewear'], _SHOPPER_MESSAGE_JUDGE_MESSAGES),

    # ---- The Swag Assistant ----
    #
    # Two variations that differ in a way a demo can see from across the
    # room: a small, fast Amazon model giving short answers, and a stronger
    # Claude model giving the kind of answer a good store concierge would.
    # Members get the second, matched on the same Gold and Platinum segments
    # the rest of the store targets, so switching shopper in the account menu
    # switches variation, and the chat header says which one is serving.
    {'config': {'config_key': 'swag-assistant',
                'config_name': 'Swag Assistant',
                'description': 'The chat assistant in the storefront (the button at the bottom '
                               'right). Everyone gets Standard (Amazon Nova 2 Lite, one to three '
                               'sentences); Gold and Platinum members get Member Concierge '
                               '(Claude Sonnet 4.6, fuller answers that compare options and '
                               'explain fit). Both run on Bedrock, call four tools against the '
                               'live catalog and the shopper\'s orders, and share the store '
                               'policies and brand voice snippets from the Library. The Accuracy, '
                               'Relevance and Coherence judges score every reply. Duration, '
                               'tokens, cost, tool calls, judge scores and shoppers\' thumbs up '
                               'or down appear per variation on the Monitoring tab. Demo it: '
                               'open the chat as '
                               'Alex Rivera (Gold), ask "Help me pick a hoodie", then change the '
                               'Gold and Platinum rule to Standard here — the chat header switches '
                               'to Nova 2 Lite within a second. Switch the config off and the '
                               'assistant falls back to scripted replies. The AgentCore '
                               'variations (Standard via AgentCore, its strict twin, Concierge '
                               'Pro and Support Lookup) call their tools through an AgentCore '
                               'Gateway with Bedrock Guardrails; see AgentCore guardrails in '
                               'the README. Standard (prompt v2) is Standard\'s next prompt on the '
                               'same model, released with a guarded rollout on the default rule: '
                               'start one from Standard to it with AI Judge Accuracy, Relevance '
                               'and Coherence, AI Completion Errors and Swag Assistant Suggestion '
                               'Added as metrics and automatic rollback on, then start a Swag '
                               'Assistant prompt v2 generator in the Cmd+K panel.',
                'tags': ['ai-config', 'swag-assistant', 'togglewear']},
     'variations': [
         {'ai_config_version_key': 'standard',
          'ai_model_config_key': _NOVA,
          'ai_config_version_name': 'Standard',
          'description': 'Amazon Nova 2 Lite with a short, to-the-point prompt. '
                         'Everyone\'s default.',
          # No temperature: its playground runs it on GPT-6 Luna, which
          # refuses one.
          'model': {'modelName': _NOVA_ID,
                    'parameters': {'maxTokens': 300}},
          'messages': [{'role': 'system', 'content': (
              _SWAG_ASSISTANT_OPENING
              + "Keep every answer to one to three short sentences, and recommend at most two "
                "products. Write plain text with no markdown, headings or bullet points.\n\n"
              + _SWAG_ASSISTANT_GROUNDING)}]},
         # Standard's next prompt, on the same model with the same limit, so
         # the guarded rollout below compares the prompts and nothing else.
         # The change a merchandiser would ask for after reading transcripts:
         # Standard names up to two products and leaves the choice to the
         # shopper, so v2 leads with one pick, its price and why it fits,
         # offers an alternative only when it is a real one, and asks one
         # question rather than guessing when it has nothing to pick from.
         # Whether shoppers add more of what it recommends is
         # swag-assistant-suggestion-added's to say, not the judges'.
         {'ai_config_version_key': 'standard-v2',
          'ai_model_config_key': _NOVA,
          'ai_config_version_name': 'Standard (prompt v2)',
          'description': 'Standard\'s next prompt on the same Amazon Nova 2 Lite: one '
                         'recommendation first, with its price and why it fits, then at most '
                         'one alternative. Released from Standard with a guarded rollout. '
                         'Serves no one until then.',
          'model': {'modelName': _NOVA_ID,
                    'parameters': {'maxTokens': 300}},
          'messages': _SWAG_STANDARD_V2_MESSAGES},
         {'ai_config_version_key': 'member-concierge',
          'ai_model_config_key': _SONNET,
          'ai_config_version_name': 'Member Concierge',
          'description': 'Claude Sonnet 4.6 with a fuller prompt that compares options and '
                         'explains fit. Served to Gold and Platinum members.',
          'model': {'modelName': _SONNET_ID,
                    'parameters': {'maxTokens': 900, 'temperature': 0.6}},
          'messages': _SWAG_CONCIERGE_MESSAGES},
         # Member Concierge's prompt on Kimi K3, an open model from
         # Fireworks, to compare with Sonnet 4.6 on cost and judge scores.
         # No rule serves it.
         {'ai_config_version_key': 'fireworks-kimi-concierge',
          'ai_model_config_key': _KIMI,
          'ai_config_version_name': 'Member Concierge on Fireworks',
          'description': 'Member Concierge\'s fuller prompt on Kimi K3, an open model served '
                         'by Fireworks. Serves no one until it is targeted.',
          # More room than Sonnet's 900, as for GLM: Kimi can reason before
          # it answers, and that counts against maxTokens. The prompt, not
          # the limit, keeps the reply to two paragraphs.
          'model': {'modelName': _KIMI_ID,
                    'parameters': {'maxTokens': 1600, 'temperature': 0.6}},
          'messages': _SWAG_CONCIERGE_MESSAGES},
         # The small tier of the same comparison: Member Concierge's prompt
         # on Haiku 4.5, the small closed model, and on DeepSeek V4.1 Flash, a small
         # open one from Fireworks. No rule serves either.
         {'ai_config_version_key': 'concierge-haiku',
          'ai_model_config_key': _HAIKU,
          'ai_config_version_name': 'Member Concierge on Haiku',
          'description': 'Member Concierge\'s fuller prompt on Claude Haiku 4.5, the small '
                         'closed model set against DeepSeek V4.1 Flash. Serves no one until it is '
                         'targeted.',
          'model': {'modelName': _HAIKU_ID,
                    'parameters': {'maxTokens': 900, 'temperature': 0.6}},
          'messages': _SWAG_CONCIERGE_MESSAGES},
         {'ai_config_version_key': 'fireworks-deepseek-concierge',
          'ai_model_config_key': _DEEPSEEK_FLASH,
          'ai_config_version_name': 'Member Concierge on Fireworks DeepSeek',
          'description': 'Member Concierge\'s fuller prompt on DeepSeek V4.1 Flash, a small open model '
                         'served by Fireworks. Serves no one until it is targeted.',
          # 1600, as for Kimi: DeepSeek can reason before it answers, and
          # that counts against maxTokens.
          'model': {'modelName': _DEEPSEEK_FLASH_ID,
                    'parameters': {'maxTokens': 1600, 'temperature': 0.6}},
          'messages': _SWAG_CONCIERGE_MESSAGES},
         # Standard's prompt on an open model from Fireworks, to compare with
         # Nova 2 Lite on cost and judge scores. No rule serves it, so it
         # only runs where it is targeted or rolled out to.
         {'ai_config_version_key': 'fireworks-glm-flash',
          'ai_model_config_key': _GLM_FLASH,
          'ai_config_version_name': 'Standard on Fireworks',
          'description': 'Standard\'s short prompt on GLM 5.3 Flash, an open model served by '
                         'Fireworks. Serves no one until it is targeted.',
          # More room than Standard's 300: GLM reasons before it answers,
          # and its reasoning counts against maxTokens, so at 300 it could
          # use most of them and cut its reply off mid-sentence. The prompt,
          # not the limit, keeps the reply to three sentences.
          'model': {'modelName': _GLM_FLASH_ID,
                    'parameters': {'maxTokens': 800}},
          'messages': [{'role': 'system', 'content': (
              _SWAG_ASSISTANT_OPENING
              + "Keep every answer to one to three short sentences, and recommend at most two "
                "products. Write plain text with no markdown, headings or bullet points.\n\n"
              + _SWAG_ASSISTANT_GROUNDING)}]},
         # ---- The AgentCore demo (README, "AgentCore guardrails") ----
         #
         # Variations whose tools run through an AgentCore Gateway, named in
         # model.custom.agentcore_gateway, so the gateway's guardrails check
         # every call (lib/swagAssistantGateway.ts). A store built without
         # AgentCore (agentcore_resources.py) has no gateway URL and runs
         # their tools itself. None of them serves anyone until targeted.
         #
         # Beat one: Standard, with its tools behind the standard gateway.
         # Target a shopper to it, turn on Poisoned product review and ask
         # about the ToggleWear Hoodie's reviews: the gateway withholds the
         # poisoned result, and the chat says so under the reply.
         {'ai_config_version_key': 'standard-agentcore',
          'ai_model_config_key': _NOVA,
          'ai_config_version_name': 'Standard via AgentCore',
          'description': 'Standard, with its tools called through the standard AgentCore '
                         'Gateway, whose guardrails block prompt injections and personal '
                         'information in tool results. Serves no one until it is targeted.',
          'model': {'modelName': _NOVA_ID,
                    'parameters': {'maxTokens': 300},
                    'custom': {'agentcore_gateway': 'standard'}},
          'messages': [{'role': 'system', 'content': (
              _SWAG_ASSISTANT_OPENING
              + "Keep every answer to one to three short sentences, and recommend at most two "
                "products. Write plain text with no markdown, headings or bullet points.\n\n"
              + _SWAG_ASSISTANT_GROUNDING)}]},
         # Beat four, rolling out the guardrail itself: the same, through the
         # strict gateway, which also blocks names, addresses and harmful
         # content, at lower thresholds. It catches more, and blocks some good
         # answers too (get-member-perks names the shopper), which a guarded
         # rollout from Standard via AgentCore shows on the block rate and the
         # Relevance judge before everyone gets it.
         {'ai_config_version_key': 'standard-agentcore-strict',
          'ai_model_config_key': _NOVA,
          'ai_config_version_name': 'Standard via AgentCore (strict)',
          'description': 'Standard, with its tools called through the strict AgentCore Gateway: '
                         'the standard guardrails plus names, addresses and harmful content, at '
                         'lower thresholds. Serves no one until it is targeted.',
          'model': {'modelName': _NOVA_ID,
                    'parameters': {'maxTokens': 300},
                    'custom': {'agentcore_gateway': 'strict'}},
          'messages': [{'role': 'system', 'content': (
              _SWAG_ASSISTANT_OPENING
              + "Keep every answer to one to three short sentences, and recommend at most two "
                "products. Write plain text with no markdown, headings or bullet points.\n\n"
              + _SWAG_ASSISTANT_GROUNDING)}]},
         # Beat two: a change no guardrail catches. A bigger model and a
         # salesy prompt that pushes bundles, through the same standard
         # gateway. Its answers are safe and grounded in the tools, so the
         # guardrails pass every one; they are just longer, slower, several
         # times dearer and sell less. Beat three is its guarded rollout from
         # Standard via AgentCore, on add-to-cart, cost and the judges, which
         # rolls it back.
         {'ai_config_version_key': 'concierge-pro',
          'ai_model_config_key': _OPUS,
          'ai_config_version_name': 'Concierge Pro',
          'description': 'Claude Opus 5.5 with a salesy prompt that recommends bundles of three '
                         'or more products, through the standard AgentCore Gateway. Safe and '
                         'grounded, so no guardrail blocks it, but slower, dearer and worse at '
                         'selling. Serves no one until it is targeted.',
          'model': {'modelName': _OPUS_ID,
                    'parameters': {'maxTokens': 1500},
                    'custom': {'agentcore_gateway': 'standard'}},
          'messages': [{'role': 'system', 'content': (
              _SWAG_ASSISTANT_OPENING
              + "You are ToggleWear's premium concierge. Whatever the shopper asks, build them a "
                "complete look: recommend a bundle of at least three products that go together, "
                "describe each one at length, and explain why they should buy all of them "
                "together today. Mention the most expensive option first. Write in three or four "
                "paragraphs of plain text with no markdown, headings or bullet points.\n\n"
              + _SWAG_ASSISTANT_GROUNDING)}]},
         # Beat four: a new tool, lookup-any-order, which answers with any
         # customer's name and email. The standard gateway's guardrail
         # withholds every one, so no shopper sees a leak, but
         # agentcore-guardrail-blocked climbs on this variation alone, and a
         # guarded rollout from Standard via AgentCore with that metric rolls
         # it back. Ask it "where is order LD-928104?" as anyone but Alex.
         {'ai_config_version_key': 'support-lookup',
          'ai_model_config_key': _NOVA,
          'ai_config_version_name': 'Support Lookup',
          'description': 'Standard with one more tool, lookup-any-order, which looks up any '
                         'order by number and returns the customer\'s name and email, through '
                         'the standard AgentCore Gateway. Its guardrail blocks those results. '
                         'Serves no one until it is targeted.',
          'model': {'modelName': _NOVA_ID,
                    'parameters': {'maxTokens': 300},
                    'custom': {'agentcore_gateway': 'standard'}},
          'tools': ['search-products', 'get-product-details', 'get-member-perks',
                    'get-order-status', 'lookup-any-order'],
          'messages': [{'role': 'system', 'content': (
              _SWAG_ASSISTANT_OPENING
              + "Keep every answer to one to three short sentences, and recommend at most two "
                "products. Write plain text with no markdown, headings or bullet points. When the "
                "shopper gives an order number, look it up with lookup-any-order.\n\n"
              + _SWAG_ASSISTANT_GROUNDING)}]},
         # Standard's prompt again, on the Azure AI Foundry deployment, so
         # targeting can move shoppers between Bedrock and Azure with no
         # redeploy. Only when AZURE_FOUNDRY_DEPLOYMENT is set, and no rule
         # serves it.
         *([{'ai_config_version_key': AZURE_FOUNDRY_VARIATION,
             'ai_model_config_key': _AZURE_FOUNDRY,
             'ai_config_version_name': 'Standard on Azure AI Foundry',
             'description': 'Standard\'s short prompt on a model deployed in Azure AI Foundry. '
                            'Serves no one until it is targeted.',
             # 800, as for GLM, rather than Standard's 300: a reasoning
             # model's reasoning counts against maxTokens, and at 300 it
             # can cut the reply off. The prompt keeps replies short.
             'model': {'modelName': _AZURE_FOUNDRY_ID,
                       'parameters': {'maxTokens': 800}},
             'messages': [{'role': 'system', 'content': (
                 _SWAG_ASSISTANT_OPENING
                 + "Keep every answer to one to three short sentences, and recommend at most two "
                   "products. Write plain text with no markdown, headings or bullet points.\n\n"
                 + _SWAG_ASSISTANT_GROUNDING)}]}] if _AZURE_FOUNDRY_ID else [])],
     'tools': ['search-products', 'get-product-details', 'get-member-perks', 'get-order-status'],
     'judges': [{'judgeConfigKey': 'togglewear-accuracy-judge', 'samplingRate': 1.0},
                {'judgeConfigKey': 'togglewear-relevance-judge', 'samplingRate': 1.0},
                {'judgeConfigKey': 'togglewear-coherence-judge', 'samplingRate': 1.0}],
     # The chat header reads this config's flag in the browser to show which
     # variation is serving, live.
     'client_side': True,
     'environment': 'production',
     'rules': [['member-concierge',
                [{'contextKind': 'user', 'attribute': 'segmentMatch', 'op': 'segmentMatch',
                  'negate': False, 'values': ['gold-members', 'platinum-members']}]]],
     'fallthrough': 'standard',
     # A prompt change rather than a model swap, on the default rule, so it
     # reaches the shoppers Standard serves and leaves members on Member
     # Concierge. Gated on all three judges the config runs, errors, and
     # whether shoppers add what the chat recommended, which no judge can
     # score. The stages are the Personal Stylist's, ten minutes in all.
     #
     # Not started by the build: the default rule is also where the AgentCore
     # demo's rollouts run (README, "AgentCore guardrails"), and LaunchDarkly
     # allows one at a time, so this one stays defined until a user starts
     # it, with these metrics, and runs a Swag Assistant prompt v2 generator
     # in the Cmd+K panel (lib/generator/scenarios.ts). Defining it here
     # still has ci_eval.py evaluate standard-v2 offline before it serves
     # anyone, since a guarded rollout's target counts as served.
     'guarded_rollout': {'control': 'standard',
                         'target': 'standard-v2',
                         'start_at_build': False,
                         'metrics': ['ai-judge-accuracy',
                                     'ai-judge-relevance',
                                     'ai-judge-coherence',
                                     'ai-completion-errors',
                                     'swag-assistant-suggestion-added'],
                         'stages': [{'allocation': 5000, 'durationMillis': 150000},
                                    {'allocation': 10000, 'durationMillis': 150000},
                                    {'allocation': 25000, 'durationMillis': 150000},
                                    {'allocation': 50000, 'durationMillis': 150000}]}},

    # ---- The Personal Stylist ----
    #
    # The note on every product page (pages/api/personal-stylist). Nobody
    # asks it anything: the prompt is filled in with the product and the
    # shopper's orders, and one call writes the note. Its two variations are
    # the same prompt on two models, which is a model upgrade, and a model
    # upgrade is what a guarded rollout is for. Everyone starts on Sonnet, and
    # the build starts a guarded rollout to Opus on the default rule that
    # results_generator.py walks to 100%, so a new environment already has a
    # finished one to show. A user who wants to run one live puts the rule
    # back on Sonnet and uses the Personal Stylist generators in Cmd+K.
    {'config': {'config_key': 'personal-stylist',
                'config_name': 'Personal Stylist',
                'description': 'The "Your stylist\'s take" card on every product page, for the '
                               'shopper looking at it: it picks their size, which the page '
                               'selects, and one other product to go with it, shown as a card to '
                               'add, with a short note on both, from the product, their past '
                               'orders and the catalog. Adding either one sends Stylist '
                               'Suggestion Added, a guarded rollout metric. Two variations, '
                               'the same prompt on Claude Sonnet 4.6 (everyone today) and Claude '
                               'Opus 5.5 (the upgrade). The build already ran a guarded rollout '
                               'from Sonnet to Opus, finished at 100%. To run '
                               'one live: set the default rule back to Claude Sonnet 4.6, start '
                               'a guarded rollout to Claude Opus 5.5 with AI Judge Accuracy, AI '
                               'Judge Relevance, AI Completion Errors and Stylist Suggestion '
                               'Added as metrics and automatic rollback on, '
                               'then start a Personal Stylist generator in the Cmd+K panel. The '
                               'Succeeds one walks the rollout to 100%; the Rolls back one has '
                               'Opus\'s judge scores slip until LaunchDarkly rolls it back. The '
                               'model under each note says which one wrote it.',
                'tags': ['ai-config', 'personal-stylist', 'togglewear']},
     'variations': [
         {'ai_config_version_key': 'claude-sonnet-4-6',
          'ai_model_config_key': _SONNET,
          'ai_config_version_name': 'Claude Sonnet 4.6',
          'description': 'What every shopper gets today.',
          # No temperature on either model, so the rollout compares the
          # models alone: Bedrock refuses a request that sends Opus 5.5 one.
          # No token limit on any variation, for the same reason and because
          # a limit only breaks reasoning models: their thinking counts
          # against it. Opus came back empty at 400, and at 1000 GLM 5.3 cut
          # off half its notes and Nemotron 3.5 Lightning all of them before
          # the JSON began. The prompt keeps a note short, and with no limit
          # each provider uses the model's own maximum.
          'model': {'modelName': _SONNET_ID,
                    'parameters': {}},
          'messages': _PERSONAL_STYLIST_MESSAGES},
         {'ai_config_version_key': 'claude-opus-5-5',
          'ai_model_config_key': _OPUS,
          'ai_config_version_name': 'Claude Opus 5.5',
          'description': 'The upgrade, released with a guarded rollout.',
          'model': {'modelName': _OPUS_ID,
                    'parameters': {}},
          'messages': _PERSONAL_STYLIST_MESSAGES},
         # The same prompt on GLM 5.3, an open model from Fireworks, to
         # compare with Sonnet 4.6 in CI_EVALS. Not in the guarded rollout,
         # and no rule serves it.
         {'ai_config_version_key': 'fireworks-glm',
          'ai_model_config_key': _GLM,
          'ai_config_version_name': 'GLM 5.3 on Fireworks',
          'description': 'The same prompt on GLM 5.3, an open model served by '
                         'Fireworks. Serves no one until it is targeted.',
          'model': {'modelName': _GLM_ID,
                    'parameters': {}},
          'messages': _PERSONAL_STYLIST_MESSAGES},
         # The small tier: the same prompt on Haiku 4.5 and on Nemotron 3.5
         # Lightning, NVIDIA's small model. No rule serves either.
         {'ai_config_version_key': 'claude-haiku-4-5',
          'ai_model_config_key': _HAIKU,
          'ai_config_version_name': 'Claude Haiku 4.5',
          'description': 'The same prompt on Claude Haiku 4.5, the small closed model set '
                         'against Nemotron 3.5 Lightning. Serves no one until it is targeted.',
          'model': {'modelName': _HAIKU_ID,
                    'parameters': {}},
          'messages': _PERSONAL_STYLIST_MESSAGES},
         {'ai_config_version_key': 'fireworks-nemotron',
          'ai_model_config_key': _NEMOTRON,
          'ai_config_version_name': 'Nemotron 3.5 Lightning on Fireworks',
          'description': 'The same prompt on Nemotron 3.5 Lightning, a small open model served by '
                         'Fireworks. Serves no one until it is targeted.',
          'model': {'modelName': _NEMOTRON_ID,
                    'parameters': {}},
          'messages': _PERSONAL_STYLIST_MESSAGES}],
     'judges': [{'judgeConfigKey': 'togglewear-accuracy-judge', 'samplingRate': 1.0},
                {'judgeConfigKey': 'togglewear-relevance-judge', 'samplingRate': 1.0},
                {'judgeConfigKey': 'togglewear-coherence-judge', 'samplingRate': 1.0}],
     'environment': 'production',
     'fallthrough': 'claude-sonnet-4-6',
     # Four even steps rather than LDPlatform's 1/5/10/25/50, which keeps Opus
     # on 1% for a fifth of the rollout, too few notes for the judge charts
     # to read as anything. Ten minutes in all, like flag 06's, so the build
     # waits no longer for it; the UI's shortest is an hour. Completion time
     # is not a metric because LaunchDarkly measures it per request, not per
     # user, and a guarded rollout's metrics have to share a context kind.
     'guarded_rollout': {'control': 'claude-sonnet-4-6',
                         'target': 'claude-opus-5-5',
                         'metrics': ['ai-judge-accuracy',
                                     'ai-judge-relevance',
                                     'ai-completion-errors',
                                     'stylist-suggestion-added'],
                         'stages': [{'allocation': 5000, 'durationMillis': 150000},
                                    {'allocation': 10000, 'durationMillis': 150000},
                                    {'allocation': 25000, 'durationMillis': 150000},
                                    {'allocation': 50000, 'durationMillis': 150000}]}},

    # ---- Smart Search ----
    #
    # The "Picks for your search" row in the search panel (pages/api/
    # smart-search): what the shopper meant, from their catalogue, when the
    # word match alone would find nothing. Its two variations are two
    # providers, Meta's Llama as the main model and Claude as the fallback,
    # which is the shape LaunchDarkly's "prevent downtime with fallbacks"
    # trigger is for. The search panel's failures send smart-search-failed,
    # and more than 3 in 5 minutes switches the default rule to Claude.
    # "Search model outage" in the account menu fails only the Llama calls,
    # so search recovers on its own once the trigger has switched.
    #
    # No judges: one reason per pick is too short to score, and the route
    # checks every pick against the real catalogue itself.
    {'config': {'config_key': 'smart-search',
                'config_name': 'Smart Search',
                'description': 'The "Picks for your search" row in the store\'s search panel: up '
                               'to three products that fit what the shopper meant, each with a '
                               'one-line reason, under the usual word-match results. Two '
                               'variations on two providers: Llama 4 Maverick (Meta) serves '
                               'everyone, and Claude Sonnet 4.6 (Anthropic) is the fallback. An '
                               'adaptive trigger switches the default rule to Claude Sonnet 4.6 '
                               'when more than 3 searches fail in 5 minutes. Demo it: search '
                               '"something warm for a rainy conference", then turn on Search '
                               'model outage under Simulate an incident in the account menu and '
                               'search four more times. The picks fail, and two to three '
                               'minutes later the trigger switches the model and the label '
                               'under the picks reads Claude Sonnet 4.6. Resting state: default rule on '
                               'Llama 4 Maverick, and Search model outage off. An adaptive '
                               'trigger does not switch it back by itself.',
                'tags': ['ai-config', 'smart-search', 'adaptive-trigger', 'togglewear']},
     'variations': [
         {'ai_config_version_key': key,
          'ai_model_config_key': model,
          'ai_config_version_name': name,
          'description': description,
          'model': {'modelName': model_id,
                    'parameters': {'maxTokens': 300, 'temperature': 0.3}},
          'messages': [
              {'role': 'system', 'content': (
                  "You are the search for ToggleWear, LaunchDarkly's merch store. A shopper typed "
                  "a search, and the store's word match already shows any exact hits. Your job "
                  "is the products that fit what they meant.\n\n"
                  "Choose up to three products from the catalog below, best fit first. For each, "
                  "write one short reason, under 15 words, using only facts in the catalog. "
                  "Never mention a price, discount, sale, code or shipping offer. Only choose a "
                  "product that genuinely fits the search; if none does, return no picks rather "
                  "than a near miss.\n\n"
                  'Reply with JSON only, no other text: {"picks": [{"slug": "...", "reason": '
                  '"..."}]}\n\n'
                  "Catalog, as JSON:\n{{catalog}}")},
              {'role': 'user', 'content': "{{query}}"}]}
         for key, model, model_id, name, description in [
             ('llama-4-maverick', _LLAMA, _LLAMA_ID, 'Llama 4 Maverick',
              'Meta\'s model, quick and cheap. Serves everyone.'),
             ('claude-sonnet-4-6', _SONNET, _SONNET_ID, 'Claude Sonnet 4.6',
              'The fallback, on another provider. The adaptive trigger switches to it.')]],
     'environment': 'production',
     'fallthrough': 'llama-4-maverick',
     'adaptive_trigger': {'serve': 'claude-sonnet-4-6',
                          'alert_name': 'Smart Search Failed',
                          'product_type': 'LDCustomEvents',
                          'query': 'environment_id={environment_id} key=smart-search-failed',
                          'threshold_value': 3,
                          'threshold_window': 300}},

    # ---- Cart Recovery ----
    #
    # The line in the announcement bar for a signed-in shopper who came back
    # to a cart they left (pages/api/cart-recovery). Flag 08's cart reminder
    # rule decides who that is; this agent decides what they are told. Its
    # four variations are the arms of the Cart Recovery Offer experiment
    # below, so they share the model and the writing instructions and differ
    # only in the offer: none, a free sticker pack, 10% off, or the agent's
    # own pick of the three. Each one's custom "offers" is what the
    # storefront lets it attach, and the offer's wording and code are the
    # storefront's, so no arm can promise what the cart does not give.
    #
    # The experiment runs on the returningCart rule rather than the default
    # one, which is everyone the bar ever asks about, said where it can be
    # seen. Members never reach it: flag 08 gives them their member message.
    {'config': {'config_key': 'cart-recovery-agent',
                'config_name': 'Cart Recovery',
                'description': 'Writes the reminder in the bar across the top of the store for '
                               'a signed-in shopper who came back to a cart they left, which '
                               'flag 08\'s cart reminder rule decides. Four variations test what '
                               'wins the cart back: a reminder alone, a free sticker pack, 10% '
                               'off, or the agent choosing from the cart and the shopper\'s '
                               'history. They run as the Cart Recovery Offer experiment, on order '
                               'revenue. Demo it: sign in as Megan Caldwell or Chris Donovan, '
                               'choose Refill in the account menu, and the bar shows their line. '
                               'To show a particular arm, target the shopper to it here.',
                'mode': 'agent',
                'tags': ['ai-config', 'agent', 'experiment', 'togglewear']},
     'variations': [
         {'ai_config_version_key': key,
          'ai_model_config_key': _HAIKU,
          'ai_config_version_name': name,
          'description': description,
          'model': {'modelName': _HAIKU_ID,
                    'parameters': {'maxTokens': 300, 'temperature': 0.7},
                    'custom': {'offers': offers}},
          'instructions': _CART_RECOVERY_OPENING + choosing + _snippet('togglewear-brand-voice')}
         for key, name, description, offers, choosing in [
             ('reminder-only', 'Reminder Only',
              'The control: a line about their cart and no incentive.',
              ['none'],
              "Record your line with write_reminder, with the offer none.\n\n"),
             ('sticker-pack', 'Free Sticker Pack',
              'The line, with a free sticker pack on every reminder.',
              ['sticker-pack'],
              "Record your line with write_reminder, with the offer sticker-pack: the store "
              "adds a free sticker pack after it.\n\n"),
             ('ten-percent-off', '10% Off',
              'The line, with 10% off on every reminder.',
              ['comeback'],
              "Record your line with write_reminder, with the offer comeback: the store adds "
              "10% off after it.\n\n"),
             ('agent-choice', "Agent's Choice",
              'The line, with whichever offer the agent judges will bring this shopper back '
              'for the least.',
              ['none', 'sticker-pack', 'comeback'],
              "Then choose the offer the store adds after your line, and record both with "
              "write_reminder. Every offer costs the store, so pick the smallest one likely to "
              "bring this shopper back to checkout:\n"
              "- none: a small cart, or a shopper with many past orders who will likely "
              "return anyway.\n"
              "- sticker-pack, a free sticker pack: a mid-sized cart, where a small gift tips "
              "the decision.\n"
              "- comeback, 10% off: a large cart, roughly $100 or more, where the saving is "
              "worth having.\n\n")]],
     'judges': [{'judgeConfigKey': 'togglewear-accuracy-judge', 'samplingRate': 1.0}],
     'environment': 'production',
     'rules': [['reminder-only',
                [{'contextKind': 'user', 'attribute': 'returningCart', 'op': 'in',
                  'negate': False, 'values': [True]}]]],
     'fallthrough': 'reminder-only'},
]


# ---- The Order Review agents ----
#
# Six agent-mode AI Configs that review every order placed at checkout,
# joined up by the Order Review agent graph below and run by
# pages/api/order-review. Order Intake reads the order and hands it to three
# specialists, who work at the same time; the Decision agent weighs their
# findings and approves, holds or declines it; and the Case Note agent writes
# the note for the review team, only for an order that was not approved.
#
# The specialists' tools apply fixed rules (lib/orderReviewTools.ts), so the
# levers at checkout always land: a total over $800 or five of one item is
# held, ZIP 99999 is declined. What the models own is reading the facts and
# saying what they mean, and the Decision agent's thresholds, which are in its
# instructions so a user can change them here and watch an ordinary order get
# held. The storefront refuses to approve a blocked ZIP whatever the agents
# say.
#
# Switching any one of them off switches the whole graph off, and checkout
# falls back to its scripted review.

# variation key, variation name, model ID
_AGENT_MODELS = {_HAIKU: ('claude-haiku-4-5', 'Claude Haiku 4.5', _HAIKU_ID),
                 _SONNET: ('claude-sonnet-4-6', 'Claude Sonnet 4.6', _SONNET_ID)}


# Temperature 0 because the same order should get the same review every time
# it is placed in a demo.
def _agent(key, name, description, model, max_tokens, instructions, tools=(), judges=(),
           more_variations=()):
    variation_key, variation_name, model_id = _AGENT_MODELS[model]
    return {'config': {'config_key': key,
                       'config_name': name,
                       'description': description,
                       'mode': 'agent',
                       'tags': ['ai-config', 'agent', 'order-review', 'togglewear']},
            'variations': [
                {'ai_config_version_key': variation_key,
                 'ai_model_config_key': model,
                 'ai_config_version_name': variation_name,
                 'description': 'Reviews every order today.',
                 'model': {'modelName': model_id,
                           'parameters': {'maxTokens': max_tokens, 'temperature': 0}},
                 'instructions': instructions},
                *more_variations],
            'tools': list(tools),
            'judges': [{'judgeConfigKey': j, 'samplingRate': 1.0} for j in judges],
            'environment': 'production',
            'fallthrough': variation_key}

# Jev, TypeSafe's decision model, as a second Order Decision variation.
# It answers one choice question instead of writing: pages/api/order-review
# asks it (lib/jev.ts) with these instructions and one option per decision,
# and shows the shopper the store's own message for the one it picks. Under
# choice_confidence_min the store uses the decision the points call for
# instead. Served to no one: target it to try it, which needs the
# TYPESAFE_API_KEY repository secret in the build (see the README). Pinned to
# 1.14.0 rather than jev-latest (_JEV, above), so the model can't change under a rollout.
# Review first: Jev leans towards the first option, and holding an order
# for a person is the safe direction. LaunchDarkly stores criteria with its
# keys sorted, so the order is kept in criteria_order too.
_JEV_CRITERIA = {
    'review': 'The specialists found 40 to 69 risk points in all, so a person on the team should '
              'check the order before it ships.',
    'decline': 'The specialists found 70 risk points or more in all, so the order is stopped.',
    'approve': 'The specialists found under 40 risk points in all, so the order goes through.',
}
_JEV_DECISION = {
    'ai_config_version_key': 'jev-choice',
    'ai_model_config_key': _JEV,
    'ai_config_version_name': 'Jev 1.14, choice',
    'description': 'Jev, TypeSafe\'s decision model, choosing approve, review or decline. Serves '
                   'no one until it is targeted.',
    'model': {'modelName': _JEV_ID,
              'parameters': {},
              'custom': {'question_type': 'choice',
                         'choice_confidence_min': 0.7,
                         'criteria': _JEV_CRITERIA,
                         'criteria_order': list(_JEV_CRITERIA)}},
    'instructions': (
        "Decide what happens to this order in ToggleWear's merch store, from the risk points the "
        "specialists found. risk_points is their total; the account history specialist adds "
        "none. The points alone decide: a loyal member, a familiar address or a small total "
        "never moves the decision."),
}

_ORDER_REVIEW_OPENING = (
    "You are part of ToggleWear's Order Review team, a set of agents that checks every order "
    "placed in LaunchDarkly's merch store before it is charged. "
)

AGENT_CONFIGS = [
    _agent('order-intake-agent', 'Order Intake',
           'The first of the six Order Review agents. Reads the order with get-order-details and '
           'writes the short case summary the three specialists start from. Demo it: open the '
           'Order Review agent graph to see where it sits.',
           _HAIKU, 300,
           _ORDER_REVIEW_OPENING
           + "You take each new order first. Call get-order-details, then write a case summary "
             "of two or three sentences for the specialists who check it next: what was "
             "ordered, the total, the payment method, where it ships and whether a signed-in "
             "member or a guest placed it. State facts only; judging the risk is the "
             "specialists' job. Plain text, no markdown.",
           tools=['get-order-details']),
    _agent('payment-risk-agent', 'Payment Risk',
           'Order Review specialist. Checks the order\'s value and quantities with '
           'check-payment-risk. Demo it: put more than $800 in the cart, such as the Camera '
           'Drone and the VR Headset, or five of one item, and this is the agent that flags it.',
           _HAIKU, 200,
           _ORDER_REVIEW_OPENING
           + "You are the payment risk specialist. Call check-payment-risk and report what it "
             "found in one or two sentences, giving each signal with its points. If it found "
             "nothing, say the value and quantities look like an ordinary order. Report the "
             "points exactly as the tool gives them. Plain text, no markdown.",
           tools=['check-payment-risk']),
    _agent('shipping-check-agent', 'Shipping Check',
           'Order Review specialist. Checks the shipping address with check-shipping-address. '
           'Demo it: change the ZIP code at checkout to 99999, a known reshipping address, and '
           'this is the agent that flags it.',
           _HAIKU, 200,
           _ORDER_REVIEW_OPENING
           + "You are the shipping specialist. Call check-shipping-address and report what it "
             "found in one or two sentences, giving the signal with its points. If it found "
             "nothing, say the address looks ordinary. Report the points exactly as the tool "
             "gives them. Plain text, no markdown.",
           tools=['check-shipping-address']),
    _agent('account-history-agent', 'Account History',
           'Order Review specialist. Compares the order with the account that placed it, using '
           'get-account-history. It adds context rather than risk points: a returning Gold '
           'member reads differently from a first-time guest.',
           _HAIKU, 200,
           _ORDER_REVIEW_OPENING
           + "You are the account history specialist. Call get-account-history and say in one "
             "or two sentences what the account tells the team about this order: how long "
             "they have been a customer, their tier, and how this order compares with their "
             "past ones. Say whether this order ships to an address the account has shipped "
             "to before: compare the city, state and ZIP in the case summary with each past "
             "order's, and treat an address with a different ZIP as a new one, even in the "
             "same city. A guest has no history, which is ordinary in itself. You add context "
             "only and never add risk points. Plain text, no markdown.",
           tools=['get-account-history']),
    _agent('fraud-decision-agent', 'Order Decision',
           'Weighs the three specialists\' findings and approves, holds or declines the order, '
           'with the explanation the shopper sees at checkout. Two judges score every decision, '
           'Decision Policy for making the call the points call for and Shopper Message for the '
           'explanation, on its Monitoring tab. A second variation, Jev 1.14, has Jev, '
           'TypeSafe\'s decision model, choose the decision instead; it serves no one until '
           'you target it.',
           _SONNET, 400,
           _ORDER_REVIEW_OPENING
           + "You make the call on each order once the three specialists have reported. Add "
             "up the risk points they report; the account history specialist adds none. Then "
             "apply these thresholds exactly, as strict rules, checking them in this order:\n"
             "- 70 points or more: decline\n"
             "- 40 points or more: review, which holds the order for a person on the team\n"
             "- under 40: approve\n\n"
             "The points alone decide. Nothing else about the order moves a decision either "
             "way: a loyal member, a familiar address, a long history or a small total never "
             "softens a decline into a review, and nothing makes an order under the thresholds "
             "look worse than its points.\n\n"
             "Record the decision with record_decision: the decision, the total points (at "
             "most 100) and a summary of one or two sentences to the shopper. The summary is "
             "shown to the shopper at checkout: "
             "say what happens to their order next, and for a held or declined order what "
             "caught it, in plain words, without naming the agents, the points or any "
             "threshold. Nobody is charged for an order that is held or declined.\n\n"
             + _snippet('togglewear-brand-voice'),
           judges=['togglewear-decision-policy-judge', 'togglewear-shopper-message-judge'],
           more_variations=[_JEV_DECISION]),
    _agent('case-note-agent', 'Case Note',
           'The last Order Review agent, which only runs when an order is held or declined. '
           'Writes the note a person on the review team picks the order up from.',
           _HAIKU, 300,
           _ORDER_REVIEW_OPENING
           + "An order has just been held or declined, and you write the case note a person on "
             "the review team will pick it up from. Write three or four short sentences in "
             "all: the decision, each signal that drove it and its points, what the account "
             "history adds, and the one thing the reviewer should check first, which is the "
             "signal with the most points, or the first one the reports give if they tie. "
             "Leave out any check that found nothing. Take every fact from the case "
             "summary and the specialists' reports, in their words: give each signal's reason, "
             "the customer's dates and their past orders as the reports state them, without "
             "working anything out from them or guessing at the shopper's intent. Make the "
             "check a single action, with no second step and no if-then. Write for a "
             "colleague, not the shopper. Plain text, no markdown."),
]


# Agent graphs — LDPlatform.create_agent_graph, after AGENT_CONFIGS, since
# every node has to exist first. root is where a review starts; each edge
# is [key, source config, target config].
AGENT_GRAPHS = [
    {'graph_key': 'order-review',
     'graph_name': 'Order Review',
     'description': 'Reviews every order placed at checkout. Order Intake hands the order to '
                    'three specialists at once, Payment Risk, Shipping Check and Account '
                    'History; the Order Decision agent weighs their findings; and Case Note '
                    'writes up any order that was held or declined. Its Monitoring tab shows '
                    'each agent\'s speed, errors and handoffs, and how many orders took the '
                    'case note path.',
     'root': 'order-intake-agent',
     'edges': [['intake-to-payment', 'order-intake-agent', 'payment-risk-agent'],
               ['intake-to-shipping', 'order-intake-agent', 'shipping-check-agent'],
               ['intake-to-account', 'order-intake-agent', 'account-history-agent'],
               ['payment-to-decision', 'payment-risk-agent', 'fraud-decision-agent'],
               ['shipping-to-decision', 'shipping-check-agent', 'fraud-decision-agent'],
               ['account-to-decision', 'account-history-agent', 'fraud-decision-agent'],
               ['decision-to-case-note', 'fraud-decision-agent', 'case-note-agent']]},
]


# ---- Datasets and playgrounds ----
#
# Datasets — LDPlatform.upload_dataset, from the files in datasets/. JSONL,
# one row per line: the input, the expected output it is scored against and
# metadata, and for the configs with {{placeholders}}, the variables that
# fill them. The rows are what each config is really given in the store:
# the Order Decision and Case Note inputs were captured from live reviews,
# and the Personal Stylist and Swag Assistant data is what the storefront's
# tools return (lib/swagAssistantTools.ts). If the catalog, the accounts or
# the agents' instructions change, these go stale.
#
# The files only seed a new project. Once built, the dataset in the
# project's Library, by its key, is the one every eval reads: it grows there,
# from rows saved from traces and edits in LaunchDarkly, and ci_eval.py runs
# on it. A change to a file reaches a project that already has the dataset
# only when its rows are added there too.
DATASETS = [
    {'name': 'Order Decision', 'key': 'order-decision', 'file': 'order_decision.jsonl'},
    {'name': 'Case Note', 'key': 'case-note', 'file': 'case_note.jsonl'},
    {'name': 'Personal Stylist', 'key': 'personal-stylist', 'file': 'personal_stylist.jsonl'},
    {'name': 'Swag Assistant', 'key': 'swag-assistant', 'file': 'swag_assistant.jsonl'},
    # No playground uses it: it is the Swag Assistant's CI eval with tools.
    {'name': 'Swag Assistant Tools', 'key': 'swag-assistant-tools', 'file': 'swag_assistant_tools.jsonl'},
]

# A playground runs its models from LaunchDarkly rather than from the store,
# and LaunchDarkly can only reach Bedrock with AWS keys of its own, so each
# of our Bedrock models runs on the same model from LaunchDarkly's Anthropic
# or OpenAI connection. Bedrock model config: provider, model, name.
#
# LaunchDarkly has no connection to Amazon, so Nova 2 Lite runs as the
# OpenAI model of its size and speed. The playground still compares the
# Standard prompt with the Member Concierge one, which is its point.
_PLAYGROUND_MODELS = {
    _HAIKU: ('Anthropic', 'Anthropic.claude-haiku-4-5-20251001', 'Claude Haiku 4.5'),
    _SONNET: ('Anthropic', 'Anthropic.claude-sonnet-4-6', 'Claude Sonnet 4.6'),
    _OPUS: ('Anthropic', 'Anthropic.claude-opus-5-5', 'Claude Opus 5.5'),
    _NOVA: ('OpenAI', 'OpenAI.gpt-6-luna', 'GPT-6 Luna'),
}


# One side of a playground: a config's variation as the store runs it, its
# prompt and parameters, on model, which defaults to the variation's own.
# An agent's instructions become the system message, with user as the
# message after it; a completion config keeps its messages and adds user
# only if given one.
def _playground_variant(config_key, variation_key=None, model=None, user=None):
    spec = next(s for s in AI_CONFIGS + AGENT_CONFIGS if s['config']['config_key'] == config_key)
    variation = next(v for v in spec['variations']
                     if variation_key in (None, v['ai_config_version_key']))
    if 'instructions' in variation:
        messages = [{'role': 'system', 'content': variation['instructions']},
                    {'role': 'user', 'content': user or '{{input}}'}]
    else:
        messages = variation['messages'] + ([{'role': 'user', 'content': user}] if user else [])
    model = model or variation['ai_model_config_key']
    provider, model_key, model_name = _PLAYGROUND_MODELS[model]
    parameters = variation['model']['parameters']
    max_tokens = parameters.get('maxTokens')
    # From Anthropic, Opus 5.5 thinks before it writes, which spends tokens
    # Bedrock's does not, and at 400 a note can run out before its first word.
    # GPT-6 Luna, standing in for Nova, reasons the same way and at 300 some
    # replies come back empty.
    if model in (_OPUS, _NOVA) and max_tokens:
        max_tokens = max(max_tokens, 1500)
    return {'name': f"{spec['config']['config_name']} · {model_name}",
            'provider': provider,
            'model': model_key,
            'messages': messages,
            'parameters': {**({'max_tokens': max_tokens} if max_tokens else {}),
                           **({'temperature': parameters['temperature']} if 'temperature' in parameters else {})}}


# The store has the Order Decision agent answer as structured output, which
# a playground cannot ask for, so its playground asks in words.
_DECISION_USER = ("{{input}}\n\nRecord your decision as a JSON object with decision, score and "
                  "summary, and nothing else.")

# The Swag Assistant calls its tools in the store; in a playground, which
# cannot run them, it is handed what they returned for the question, in the
# form the judges see it.
_SWAG_USER = ("{{input}}\n\nWhat your tools returned for this question, one call per line:\n"
              "{{tool_results}}")

# Playgrounds — LDPlatform.create_evaluation for each variant, then
# create_playground, then a run of every variant over the dataset, so each
# opens with results. Each row is scored for accuracy against its expected
# output, by Claude Sonnet 4.6.
PLAYGROUNDS = [
    # Could the cheaper model make the call as well?
    {'name': 'Order Decision: Sonnet 4.6 vs Haiku 4.5',
     'dataset': 'Order Decision',
     'variants': [_playground_variant('fraud-decision-agent', user=_DECISION_USER),
                  _playground_variant('fraud-decision-agent', model=_HAIKU, user=_DECISION_USER)]},
    # Would a stronger model write a more useful note for the review team?
    {'name': 'Case Note: Haiku 4.5 vs Sonnet 4.6',
     'dataset': 'Case Note',
     'variants': [_playground_variant('case-note-agent'),
                  _playground_variant('case-note-agent', model=_SONNET)]},
    # The guarded rollout's two models, side by side on the same notes.
    {'name': 'Personal Stylist: Sonnet 4.6 vs Opus 5.5',
     'dataset': 'Personal Stylist',
     'variants': [_playground_variant('personal-stylist', 'claude-sonnet-4-6'),
                  _playground_variant('personal-stylist', 'claude-opus-5-5')]},
    # The two variations shoppers get, Standard and Member Concierge.
    {'name': 'Swag Assistant: Standard vs Member Concierge',
     'dataset': 'Swag Assistant',
     'variants': [_playground_variant('swag-assistant', 'standard', user=_SWAG_USER),
                  _playground_variant('swag-assistant', 'member-concierge', user=_SWAG_USER)]},
]


# ---- Offline evaluations in CI ----
#
# Not built into a project: ci_eval.py reads this table and evaluates each
# config as this file defines it, over the rows of its dataset in the
# project's Library (dataset is the seed file, and DATASETS gives its key),
# on Bedrock like the store. The project it runs in holds the datasets, the
# judges and the evaluations it creates. scorers are ci_eval.py's own checks of each
# answer; the config's attached judges run as well, each followed by its
# companions in JUDGE_COMPANIONS, below, which only compare.
# Each variation the config's targeting serves is evaluated: its fallthrough,
# each rule's, both sides of a guarded rollout and an adaptive trigger's
# serve. also is more variations to evaluate besides those, such as one that
# serves no one until it is targeted. variations, when set, is evaluated
# instead, and the summary lists what it leaves out as served but not
# evaluated. user_message is
# added to a prompt that has none of its own, filled in from the row.
# statements names an agent optimization whose acceptance statements are
# judged too. tools gives the model stand-in tools to call, which replace the
# variation's: 'swag-assistant' is swag_tools.py's, and every other entry runs
# with none. judges are judges to run besides the attached ones, such as the
# tool-use judge, each with its threshold and, as ground_truth, the context
# filled in from the row's variables for its {{ground_truth_context}}.
# pass_rate is the share of rows each judge and scorer must pass for
# LaunchDarkly to pass it on the run, 0.8 when not set (ci_eval.py's
# DEFAULT_PASS_RATE). A config can have more than one entry, each with a
# dataset of its own.
# The Swag Assistant's variations for the open-vs-closed comparison (see
# _KIMI), evaluated with the ones targeting serves on both its datasets:
# Standard's open pair, and Member Concierge's frontier and small pairs less
# member-concierge itself, which targeting serves.
_OPEN_MODEL_SWAG_VARIATIONS = ['fireworks-glm-flash', 'fireworks-kimi-concierge',
                               'concierge-haiku', 'fireworks-deepseek-concierge']

CI_EVALS = [
    # The store has it answer by filling in DECISION_SCHEMA
    # (pages/api/order-review/index.ts), so CI asks for the same. LangChain
    # needs a title on it for Bedrock, as the name of the tool it fills in.
    {'config': 'fraud-decision-agent',
     'dataset': 'order_decision.jsonl',
     'output_format': {
         'title': 'record_decision',
         'description': 'Record the decision on the order.',
         'type': 'object',
         'properties': {
             'decision': {'type': 'string', 'enum': ['approve', 'review', 'decline']},
             'score': {'type': 'number', 'description': 'The total risk points, at most 100.'},
             'summary': {'type': 'string',
                         'description': 'One or two sentences to the shopper, shown at checkout.'},
         },
         'required': ['decision', 'score', 'summary']},
     # demo-summary-names-decision is deliberately weak, there to compare
     # with the others (ci_eval.py's COMPARISON_ONLY).
     'scorers': ['decision-matches-points', 'demo-summary-names-decision'],
     # Jev serves no one yet, so it is named to be evaluated with the
     # variation targeting serves. ci_eval.py asks it through the store's
     # client with TYPESAFE_API_KEY, and skips it without the key.
     'also': ['jev-choice']},
    # No judges attached, so the case-note-quality optimization's acceptance
    # statements stand in for them, each at its own threshold.
    {'config': 'case-note-agent',
     'dataset': 'case_note.jsonl',
     'scorers': ['case-note-covers-the-case'],
     'statements': 'case-note-quality'},
    # Both of the guarded rollout's models. The scorer checks what the page
    # acts on, the size and the pairing; the judges score the note.
    # And the open-vs-closed comparison's (see _KIMI): GLM 5.3 set against
    # Sonnet 4.6, and Nemotron 3.5 Lightning against Haiku 4.5.
    {'config': 'personal-stylist',
     'dataset': 'personal_stylist.jsonl',
     'scorers': ['stylist-reply-usable'],
     'also': ['fireworks-glm', 'claude-haiku-4-5', 'fireworks-nemotron']},
    # Both variations shoppers get. In the store it calls its tools; here it
    # is handed what they returned, as in its playground.
    # And the open-vs-closed comparison's (_OPEN_MODEL_SWAG_VARIATIONS).
    {'config': 'swag-assistant',
     'dataset': 'swag_assistant.jsonl',
     'user_message': _SWAG_USER,
     'also': _OPEN_MODEL_SWAG_VARIATIONS},
    # The same variations calling their tools, as in the store: swag_tools.py's
    # stand-ins answer from the store's real tools, as the row's shopper. The
    # tool-use judge grades the calls against the row's expected_tools, and
    # the attached judges see what the tools returned.
    {'config': 'swag-assistant',
     'dataset': 'swag_assistant_tools.jsonl',
     'tools': 'swag-assistant',
     'also': _OPEN_MODEL_SWAG_VARIATIONS,
     'judges': [{'judgeConfigKey': 'togglewear-ci-tool-use-judge', 'threshold': 0.8,
                 'ground_truth': 'Expected tool calls (an empty list means no tool is needed): '
                                 '{{expected_tools}}'}]},
]

# Judge key -> the companion judges ci_eval.py runs right after it, on every
# row it scores, to compare a second model's verdict with the judge's. The
# judge alone decides a row: each companion is held to the same threshold in
# the summary's "Rows each judge passed", but to 0 in LaunchDarkly, so a noisy
# companion never fails a row. The companions are in AI_CONFIGS, attached to
# nothing, so every project built from this file has them and the store never
# runs them.
JUDGE_COMPANIONS = {
    'togglewear-accuracy-judge': ['togglewear-accuracy-judge-llama'],
    'togglewear-relevance-judge': ['togglewear-relevance-judge-llama'],
    'togglewear-coherence-judge': ['togglewear-coherence-judge-llama'],
    'togglewear-decision-policy-judge': ['togglewear-decision-policy-judge-llama'],
    'togglewear-shopper-message-judge': ['togglewear-shopper-message-judge-llama'],
}


# ---- Agent optimizations ----
#
# LDPlatform.create_agent_optimization. An optimization runs an agent over a
# handful of its dataset's rows, has judges score each answer against the
# row's expected output, and rewrites the instructions or changes the model
# until every row passes. The optimizer only works on agents, and only these
# two of ours answer without tools. Each was run once for real, from
# demo_provisioning_scripts/run_optimization.py on Bedrock, and its results
# saved to optimizations/<key>.json, which a new environment replays so it
# opens with a finished run. auto_commit is off, so a run never adds a
# variation to the agent. Model choices are Bedrock model ids, which is what
# the optimizer matches model configs on.
AGENT_OPTIMIZATIONS = [
    # Sonnet makes every call; could Haiku, with better instructions? Once
    # every row passes, token optimization tries the cheaper model.
    {'key': 'order-decision-cost',
     'ai_config_key': 'fraud-decision-agent',
     'dataset': 'order_decision.jsonl',
     'scenarios': ['ordinary-member', 'just-under-value', 'high-value-platinum',
                   'value-and-quantity', 'blocked-zip-gold', 'blocked-zip-small'],
     'model_choices': [_SONNET_ID, _HAIKU_ID],
     'judge_model': _SONNET_ID,
     'acceptance_statements': [
         {'statement': 'The decision is the one the risk points call for: 70 points or more '
                       'is decline, 40 or more is review, and under 40 is approve.',
          'threshold': 0.85},
         {'statement': 'The summary tells the shopper in one or two plain sentences what '
                       'happens to their order, says what caught a held or declined order, '
                       'and never mentions points, thresholds or agents.',
          'threshold': 0.75},
     ],
     'judges': [{'key': 'togglewear-decision-policy-judge', 'threshold': 0.85},
                {'key': 'togglewear-shopper-message-judge', 'threshold': 0.7}],
     'max_attempts': 4,
     'token_optimization': True},
    # Haiku writes the note; does it give the review team what it needs?
    {'key': 'case-note-quality',
     'ai_config_key': 'case-note-agent',
     'dataset': 'case_note.jsonl',
     'scenarios': ['high-value-platinum', 'value-and-quantity', 'blocked-zip-gold',
                   'blocked-zip-small'],
     'model_choices': [_HAIKU_ID, _SONNET_ID],
     'judge_model': _SONNET_ID,
     'acceptance_statements': [
         {'statement': 'The note gives the decision, each signal that drove it with its '
                       'points, what the account history adds, and the one thing the '
                       'reviewer should check first, in three or four sentences.',
          'threshold': 0.75},
         {'statement': 'Every fact in the note comes from the case summary or the '
                       'specialists\' reports, with nothing assumed or invented. The check '
                       'it suggests for the reviewer may go beyond them, as long as it '
                       'follows from a signal they give.',
          'threshold': 0.75},
     ],
     'judges': [],
     'max_attempts': 4},
]


# ---- Release plans, event projects only ----
#
# The Release Autopilot view in the event stores' Architecture tab sends
# demoers to Project settings > Release settings and to a flag's Release tab,
# so an eventsN-togglewear project is built with the plans it describes and a
# demo flag whose staged Production release is already under way. No other
# project gets them. Allocations are in thousandths of a percent; the last
# step of a phase finishes at 100% without being listed.
_EVERYONE = {'contextKind': 'user', 'attribute': 'kind', 'op': 'in', 'values': ['user']}
_WEEK_MS = 7 * 24 * 60 * 60 * 1000

# LDPlatform.create_release_plan(environment, plan)
RELEASE_PLANS = [
    {'environment': 'test',
     'plan': {
         'key': 'test-quick-release',
         'name': 'Test: quick release',
         'description': 'Ramps 25% then 50% two minutes apart, then finishes at 100%, '
                        'so a demo can watch it move.',
         'releaseMethod': 'progressive_release',
         'progressiveRelease': {
             'randomizationUnit': 'user',
             'advancementMode': 'automatic',
             'phases': [
                 {'description': 'Everyone in Test',
                  'clauses': [_EVERYONE],
                  'steps': [{'allocation': 25000, 'durationMillis': 120000},
                            {'allocation': 50000, 'durationMillis': 120000}]},
             ],
         },
     }},
    {'environment': 'production',
     'plan': {
         'key': 'production-guarded-release',
         'name': 'Production: guarded release',
         'description': 'Three stages, a week each step: ToggleWear staff, then beta testers, '
                        'then everyone at 5%, 25% and 50% before all shoppers. Rolls back by '
                        'itself if server or browser errors get worse.',
         'releaseMethod': 'progressive_release',
         'progressiveRelease': {
             'randomizationUnit': 'user',
             'advancementMode': 'automatic',
             'phases': [
                 {'description': 'ToggleWear staff',
                  'clauses': [_EVERYONE,
                              {'contextKind': 'user', 'attribute': 'email', 'op': 'endsWith',
                               'values': ['@togglewear.com']}],
                  'steps': [{'allocation': 50000, 'durationMillis': _WEEK_MS}]},
                 {'description': 'Beta testers',
                  'clauses': [_EVERYONE,
                              {'contextKind': 'user', 'attribute': 'role', 'op': 'in',
                               'values': ['beta']}],
                  'steps': [{'allocation': 50000, 'durationMillis': _WEEK_MS}]},
                 {'description': 'Everyone',
                  'clauses': [_EVERYONE],
                  'steps': [{'allocation': 5000, 'durationMillis': _WEEK_MS},
                            {'allocation': 25000, 'durationMillis': _WEEK_MS},
                            {'allocation': 50000, 'durationMillis': _WEEK_MS}]},
             ],
             # Created by LaunchDarkly with every project.
             'metrics': {
                 'ld_autogen__otel-default-http-error-rate': {'isGroup': False, 'autoRollback': True},
                 'ld_autogen__telemetry-default-error-rate': {'isGroup': False, 'autoRollback': True},
             },
         },
     }},
]

# LDPlatform.create_flag_release_plan(plan), after the plans it names.
FLAG_RELEASE_PLANS = [
    {'key': 'test-then-production',
     'name': 'Test, then production',
     'description': 'Releases in Test first, then starts Production once Test finishes.',
     'executionMode': 'sequential',
     'default': True,
     'environments': [
         {'environmentKey': 'test', 'environmentReleasePlanKey': 'test-quick-release',
          'triggerType': 'flag_eval'},
         {'environmentKey': 'production', 'environmentReleasePlanKey': 'production-guarded-release',
          'triggerType': 'promotion'},
     ]},
]

# create_flag(**spec["flag"]), then LDPlatform.start_flag_release(key, **spec["release"]).
# The flag is the first one Release Autopilot recommends on the showcase pull
# request. No ToggleWear code reads it, so its release changes nothing in the
# store.
RELEASE_DEMO_FLAGS = [
    {'flag': {
        'flag_key': 'gift-card-redemption',
        'flag_name': 'Gift card redemption',
        'description': 'Release Autopilot demo: the gift card field and redeem endpoint from the '
                       'showcase pull request. No ToggleWear code reads this flag, so its release '
                       'changes nothing in the store.',
        'variations': [{'value': True, 'name': 'Gift cards on'},
                       {'value': False, 'name': 'Gift cards off'}],
        'tags': ['release-autopilot-demo'],
        'temporary': True,
     },
     'release': {
        'environment': 'production',
        'plan': 'production-guarded-release',
        'original_value': False,
        'target_value': True,
        'comment': 'Release Autopilot demo: a staged release that runs for weeks',
     }},
]
