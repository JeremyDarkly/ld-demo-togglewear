# Demo beats

Each section says what to show and how to show it. The descriptions in LaunchDarkly say the same thing, so the flag list and the AI Configs list double as a script.

- [The shoppers](#the-shoppers)
- [Flags](#flags)
- [AI Configs and agents](#ai-configs-and-agents)
- [Serving from Azure AI Foundry](#serving-from-azure-ai-foundry)
- [AgentCore guardrails](#agentcore-guardrails)
- [The demo generator (Cmd+K)](#the-demo-generator-cmdk)
- [Observability](#observability)
- [Developer toolbar](#developer-toolbar)
- [Under the hood](#under-the-hood)
- [Resetting after a demo](#resetting-after-a-demo)

To get an environment to demo from, see [Getting started](getting-started.md).

## The shoppers

The account menu at the top right of the store signs you in as one of four shoppers, or back out to a guest. Each shopper is a LaunchDarkly context with a `tier` and a `role`, and the four segments match on those:

| Shopper | Tier | Role | What they show |
|---|---|---|---|
| **Alex Rivera** | Gold | shopper | Member pricing, members-only products and tier progress |
| **Diane Whitaker** | Platinum | shopper | The top tier: her own hero, the deepest discount and free shipping |
| **Megan Caldwell** | none | beta | Opted into early access, so she sees drops first. Has a parcel on its way |
| **Chris Donovan** | none | developer | Staff, so he is the first ring of every rollout. Has a parcel on its way |
| **Guest** | none | shopper | Not signed in, so LaunchDarkly sees an anonymous visitor |

| Segment | Matches |
|---|---|
| Developers | `role` is `developer` |
| Beta Testers | `role` is `beta` |
| Gold Members | `tier` is `gold` |
| Platinum Members | `tier` is `platinum` |

The account menu also has **Empty** and **Refill** for the cart, and under **Simulate an incident**, **Payment outage** for flag 12 and **Search model outage** for Smart Search. Under **Developer tools** it opens LaunchDarkly's [developer toolbar](#developer-toolbar).

## Flags

Flags are numbered in the order a demo walks through them, simplest first, and the name says which capability each one shows.

| # | Flag | Capability | How to show it |
|---|---|---|---|
| 01 | Early Access Drop | Release toggle | The Early Access section on the homepage. Shown only to beta testers and developers: sign in as Megan or Chris to see it, as Alex to see it missing. Turn the flag off and it is gone for everyone. |
| 02 | Swag Tier Program | Targeting and segmentation | The Swag Tier Status card on `/account`. Served to developers, beta testers and both member tiers, then 50/50 to everyone else. |
| 03 | Gift Unlock Teaser | Flag prerequisite | The "points away from your next gift" strip inside that card. Requires 02, so turning 02 off hides it too, while it still reads On. |
| 04 | Live Order Tracking | Progressive rollout | Live parcel tracking on `/account`. Beta testers and developers have it now; everyone else arrives through a five-stage rollout (1% to 50%, five days a stage). Sign in as Megan or Chris. |
| 05 | Catalog API v2 | Debugging with Observability | Evaluated on the server. Turn it on and the store breaks five different ways (see below), then follow each one through Observability and turn the flag off to fix them all. An open product page picks up the change within a second or two, with no reload. Resting state: off. |
| 06 | Live Inventory Service | Guarded release, healthy | A guarded rollout that advances to 100% by itself because every metric improves. Already run at build time; run it again live with the generator. |
| 07 | Order Pipeline v2 | Guarded release, failed | A guarded rollout whose error rate and latency climb until LaunchDarkly rolls it back automatically. Already run at build time; run it again live with the generator. |
| 08 | Announcement Banner Offer | Experiment | The bar across the top of every page. Members get their own message, returning shoppers with a cart get the Cart Recovery agent's reminder, and guests are split between three offers. |
| 09 | Complete Your Look Picks | Experiment | The three picks on the cart page: cheap add-ons, pricier picks or best sellers, measured on order revenue. |
| 10 | Express Checkout | Funnel experiment | One-tap PayPal and Apple Pay buttons at checkout, measured on the purchase funnel from product view to placed order. |
| 11 | Referral Offer | Experiment | What the referral card on `/account` offers, measured on links copied. |
| 12 | New Payment Processor | Kill switch (trigger) | Turn on **Payment outage** in the account menu and place four orders. Each one fails, an alert on `PaymentProcessorError` fires, and its trigger turns the flag off about two minutes later. The next order goes through. Resting state: on. |
| 13 | Card Testing Protection | Auto-enable trigger | Start the Card Testing generator. Declined $1 charges set off an alert on `CardDeclinedError`, and its trigger turns the flag on about two minutes later. Resting state: off. |
| 14 | Recommendation Engine | Adaptive trigger | Start the Recommendation Engine generator. Failed recommendations set off the adaptive trigger, which switches the default rule to Best Sellers about two minutes later. Resting state: Personalized Picks. |
| 15 | Response Code Checks | AI Config metrics | Evaluated on the server. Turn it on and the offline evals' code checks also run on live replies from the Order Review agents and the Personal Stylist, sending each result as a `code-check-*` metric beside the judges' scores. A reply is never changed by a check. Resting state: off. |

**Flag 05's five errors**, each in its own place in the store, so a user can show one at a time:

1. Open a one-size item, such as the Bucket Hat or any tech item, and the page crashes.
2. Open the Checkerboard Socks and the page is slow, then times out on the server.
3. Open the ToggleWear Hoodie and its badge says "Stock unavailable".
4. On the hoodie, click **Size Guide** and it fails.
5. On the hoodie, click **Add to Cart** and it is refused.

All five show up in Observability under Errors, Logs, Traces and Session Replay.

**The experiments** (08 to 11, and Cart Recovery) are started at build time and already have results. To add more while you watch, start that experiment's generator. The store also sends the same events, so a visit you click through yourself lands in the results.

## AI Configs and agents

Every model call in the store goes through an AI Config, so the model, the prompt and the tools can all be changed in LaunchDarkly without a deploy. Each one records duration, tokens, cost and errors per variation on its Monitoring tab, and the judges add their scores there too.

**Swag Assistant** (completion). The chat button at the bottom right.

- Everyone gets **Standard**: Amazon Nova 2 Lite, short answers.
- Gold and Platinum members get **Member Concierge**: Claude Sonnet 4.6, fuller answers that compare options and explain fit.
- Both call four tools against the live catalog and the shopper's orders (`search-products`, `get-product-details`, `get-member-perks`, `get-order-status`), and share the Store Policies and Brand Voice prompt snippets.
- `search-products` can sort by price, so "the most expensive item" or "the cheapest hoodie" is the store's answer rather than the model's reading of a list.
- A reply that quotes a price when no tool ran came from the model's memory, so the store asks it once to look it up and answer again. Markdown bold is stripped, since the chat shows text as typed.
- Shoppers can rate each reply with a thumb, which is recorded as feedback.
- **To demo:** sign in as Alex, open the chat and ask "Help me pick a hoodie". Then change the Gold and Platinum rule to Standard, and the chat header switches to Nova 2 Lite within a second. Switch the config off and the assistant falls back to scripted replies.

**Personal Stylist** (completion). The "Your stylist's take" card on every product page, written for the shopper from the product, their past orders and the catalog:

- It picks their size, which the page selects for them ("M is your stylist's pick" under the sizes), unless they have already chosen one.
- It picks one other product to go with it, shown in the card with an **Add** button. It never suggests something they have already ordered.
- A short note says how it fits and why the pairing goes with it. The model under the note says which one wrote it.
- Adding the product in the stylist's size, or adding the pairing, sends **Stylist Suggestion Added**. That metric shows whether shoppers take the advice, which the judges can't measure.
- Two variations, the same prompt on Claude Sonnet 4.6 and Claude Opus 5.5. The build already ran a guarded rollout from Sonnet to Opus to 100%.
- **To demo:** sign in as Alex and open the ToggleWear Hoodie. The stylist selects M, the size of Alex's Crewneck, and suggests something to go with it.
- **To run one live:** set the default rule back to Claude Sonnet 4.6, start a guarded rollout to Claude Opus 5.5 with AI Judge Accuracy, AI Judge Relevance, AI Completion Errors and Stylist Suggestion Added as metrics and automatic rollback on, then start one of the two Personal Stylist generators. One walks the rollout to 100%; the other has Opus's judge scores and shoppers' adds slip until LaunchDarkly rolls it back, which errors and latency alone would never catch.

**Smart Search** (completion). The "Picks for your search" row in the search panel: up to three products that fit what the shopper meant, each with a one-line reason, under the usual word-match results.

- Two variations on two providers: **Llama 4 Maverick** (Meta) serves everyone, and **Claude Sonnet 4.6** (Anthropic) is the fallback. The model under the picks says which one chose them.
- An adaptive trigger switches the default rule to Claude Sonnet 4.6 when more than 3 searches fail in 5 minutes.
- **To demo:** search "something warm for a rainy conference" and the picks come from Llama 4 Maverick. Turn on **Search model outage** in the account menu and search four more times: each one says picks are unavailable. About two to three minutes later the trigger switches the model, and the next search shows picks from Claude Sonnet 4.6 with the outage still on.

**Cart Recovery** (agent). Writes the reminder in the announcement bar for a signed-in shopper who came back to a cart they left.

- Four variations, run as the Cart Recovery Offer experiment on order revenue: a reminder alone, a free sticker pack, 10% off, or the agent choosing the offer itself.
- **To demo:** sign in as Megan or Chris, choose **Refill** in the account menu, and the bar shows their line. To show a particular variation, target the shopper to it.

**Order Review** (agent graph). Six agents review every order placed at checkout. Open the Order Review agent graph in LaunchDarkly to see how they connect:

```
                 ┌─> Payment Risk ────┐
Order Intake ────┼─> Shipping Check ──┼─> Order Decision ─> Case Note
                 └─> Account History ─┘                     (only when held or declined)
```

- **Order Intake** reads the order and writes the case summary.
- **Payment Risk**, **Shipping Check** and **Account History** run at the same time, each with its own tool.
- **Order Decision** weighs their findings and approves, holds or declines, with the message the shopper sees at checkout.
- **Case Note** writes the note a person on the review team picks a held or declined order up from.

The checkout shows each agent's step as it runs. The rules the agents apply live in `lib/fraudAgent.ts`:

| To get | Do this at checkout | Why |
|---|---|---|
| **Approve** | Any ordinary order, including any one tech item on its own | Under 40 risk points |
| **Hold for review** | Put more than $800 in the cart, such as the Camera Drone and the VR Headset, or five of one item | 45 points for either one |
| **Decline** | Change the shipping ZIP to `99999`, a known reshipping address. Or combine the over-$800 total with five of one item | 70 points or more |

**Jev on Order Decision.** The Order Decision agent has a second variation, **Jev 1.14, choice** (`jev-choice`), on Jev, TypeSafe's decision model. Jev doesn't write: the route (`lib/jev.ts`) asks it one choice question, approve, review or decline, from the variation's instructions and the options in its `model.custom.criteria`, with the specialists' reports and their total points. The shopper gets the store's own message for the decision it picks, and the Order Decision step shows it as Jev 1.14.0. When Jev's confidence is under the variation's `model.custom.choice_confidence_min` (0.7), the decision is the one the points call for instead. When Jev can't answer at all, including without a `TYPESAFE_API_KEY`, the run is recorded as an error and the review falls back to `lib/fraudAgent.ts`. Every decision, on either variation, sends `order-decision-error`, 1 or 0, the Order Decision Error metric. The variation serves no one: to try it, target a shopper to it on `fraud-decision-agent`.

**Jev as a judge.** The **Jev Judge** AI Config (`ai-judge-jev`, judge mode) has Jev grade the replies the Accuracy, Relevance and Coherence judges score: Swag Assistant replies, Personal Stylist notes and Cart Recovery reminders. One request asks it the questions for the judges the config has, from the variation's `model.custom.questions` (`lib/jevJudge.ts`): `accuracy`, scored 0 to 1, and `hallucination`, a probability, for the Accuracy judge; `answers_question`, a probability that the reply does what the shopper or the request asked, for Relevance; and `coherence`, scored 0 to 1, with `tone`, a choice whose passing answer is `warm_friendly`, for Coherence. So Cart Recovery, which has only the Accuracy judge, gets only the first two. Each answer is its own metric (`$ld:ai:judge:jev-accuracy`, `-hallucination-free`, `-answers-question`, `-coherence` and `-tone-ok`), sent on the reply's run like the LLM judges' scores, so they chart on the Monitoring tab of the config that wrote the reply. The variation served decides what runs, with no redeploy: **disabled**, the default rule, asks Jev nothing; **jev-alongside** runs Jev and the LLM judges, and sends `jev-judge-disagreement`, 1 when Jev and one of those judges (passing at 0.7) differ on whether the reply passes, Jev passing Coherence on `coherence` alone; **jev-only** runs Jev in place of those three judges and sends Jev's score on each one's own metric (`$ld:ai:judge:accuracy`, `-relevance` and `-coherence`), the lowest of the questions that stand for it. Those are the guardrails of the Personal Stylist's guarded rollout, so on jev-only that rollout, and its automatic rollback, run on Jev's scores. Every Jev judging sends `jev-judge-error`, 1 or 0, and, when Jev answered, `jev-judge-cost-cents`, with its duration and tokens on `ai-judge-jev` itself. Without a `TYPESAFE_API_KEY` each judging is an error and the LLM judges still run, unless jev-only is served. To try it, target a shopper to a Jev variation on `ai-judge-jev`. The Order Review's judges score a decision, not a reply, so Jev never judges there. It isn't in the offline evals.

**Judges.** Five judge AI Configs score the other configs' output from 0 to 1, and their scores are metrics that guarded rollouts and experiments can use:

| Judge | Scores | Model |
|---|---|---|
| Accuracy | Swag Assistant, Personal Stylist and Cart Recovery: whether the facts match the data and store policies | Claude Haiku 4.5 |
| Relevance | Swag Assistant and Personal Stylist: whether it answers what the shopper needs | Claude Haiku 4.5 |
| Coherence | Swag Assistant and Personal Stylist: whether it reads as one clear, finished message, with no prompt headings or placeholders showing | Claude Haiku 4.5 |
| Decision Policy | Order Decision: whether the decision is the one the risk points call for | Claude Sonnet 4.6 |
| Shopper Message | Order Decision: whether the message to the shopper is clear and honest | Claude Haiku 4.5 |

Each also has a companion with the same rubric on Llama 4 Maverick, such as `togglewear-accuracy-judge-llama`, for the [offline evals](developing.md#making-changes). The companions are attached to nothing, so the store never runs them.

**Playgrounds, datasets and optimizations.** The build also creates:

- Four datasets of real inputs captured from the store, one each for Order Decision, Case Note, Personal Stylist and Swag Assistant.
- A playground for each, comparing two models on that dataset: Order Decision and Case Note on Sonnet 4.6 against Haiku 4.5, Personal Stylist on Sonnet 4.6 against Opus 5.5, and the Swag Assistant's two variations.
- Two agent optimizations with a finished run already in them: **order-decision-cost**, which looks for a cheaper model for Order Decision, and **case-note-quality**, which looks for a better case note.

Playgrounds can't call Bedrock, so they run Nova 2 Lite as GPT-6 Luna instead. The Claude rows run on the account's Anthropic connection.

## Serving from Azure AI Foundry

The Swag Assistant can also answer from a model deployed in Azure AI Foundry, so targeting can move shoppers between Bedrock and Azure with no redeploy. It is off unless the build is given a deployment: without the variables below, the project has no Azure model config or variation, and the store and the evals run as before.

**In Azure**, deploy a chat model with tool calling in a Foundry (or Azure OpenAI) resource. The store calls it on the resource's OpenAI-compatible v1 route, `https://<resource>/openai/v1/`, which serves OpenAI's models and other providers' alike. Use a model that is not an OpenAI reasoning model, or give the deployment the model's own name (such as `o4-mini` or `gpt-5-mini`): LangChain only knows to send such a model `max_completion_tokens` from its name, and Azure rejects `max_tokens` for it.

**Secrets**, in the repository's Actions secrets (and in the `evals` environment for the offline evals). All are optional:

| Secret | What it is |
|---|---|
| `AZURE_FOUNDRY_DEPLOYMENT` | The deployment's name. With it, the build creates a project model config with provider `Azure AI Foundry` on that deployment, and the Swag Assistant's **Standard on Azure AI Foundry** (`azure-foundry`) variation: Standard's prompt, tools and judges on that model |
| `AZURE_FOUNDRY_BASE_MODEL` | The model the deployment runs, such as `gpt-4.1-mini`. Stored as the model config's `baseModel`, which the chat header and the activity feed show instead of the deployment's name |
| `AZURE_FOUNDRY_ENDPOINT` | The resource's endpoint. A full request URL copied from the portal works too; only its scheme and host are used |
| `AZURE_FOUNDRY_API_KEY` | The resource's key |

The build reads the first two, and the store reads the last two from its Secret. Without the endpoint and key, the variation's replies fail with an error naming them, and the chat says it could not answer. The model config's price is an estimate (GPT-4.1 mini's); change it in LaunchDarkly to the deployment's model for a true cost on the Monitoring tab. Its calls are traced with the provider `azure.ai.openai`. A reply Azure's content filter withholds (`finish_reason: content_filter`) is recorded as **AI Content Filtered**, as a Bedrock guardrail's is; a question Azure filters before the model sees it comes back as an HTTP 400 and is recorded as a failed generation.

**Adding it to a project you already have.** The build creates these only when it builds a project, and building one deletes the project first, so a Rebuild would lose everything else you've changed in it. Instead, set `AZURE_FOUNDRY_DEPLOYMENT` (and `AZURE_FOUNDRY_BASE_MODEL`) in `.env` next to `LD_API_KEY`, `LD_PROJECT_KEY` and `DEMO_USER`, and run `python add_azure_foundry.py` in `.github/workflows/demo_provisioning_scripts`. It says what it would create; run it again with `--apply` to create the model config and the variation, with the tool versions Standard uses in that project and the Swag Assistant's judges. Nothing else in the project changes. For a deployed store, set the secrets and run **Redeploy Demo Environment (keep project)**, which rolls the pod with the endpoint and key and leaves the LaunchDarkly project as it is.

**To demo:** no rule serves the variation. In the Swag Assistant's targeting, add a rule that serves **Standard on Azure AI Foundry** to one shopper (for example the user `key` `alex-rivera`), or roll it out to a percentage of the default rule, then open the chat as that shopper. The header names the base model, and the Monitoring tab shows the variation's duration, tokens, cost and judge scores next to Bedrock's.

**Offline evals:** run the **Offline Evals** workflow with config `swag-assistant` and variation `azure-foundry`, or `python ci_eval.py --config swag-assistant --variation azure-foundry`. The variation runs on Azure and the judges on Bedrock; without the endpoint, key and deployment it is skipped and the summary says which are missing.

## AgentCore guardrails

A joint demo with Amazon Bedrock AgentCore: the Swag Assistant's tools run behind an AgentCore Gateway, whose policies run Bedrock Guardrails on every tool call, while LaunchDarkly decides which version of the assistant each shopper gets. The line it builds to: **a guardrail stops one bad answer; a guarded rollout stops the change that's causing them.** It's optional: without it, the AgentCore variations' tools run in the store and nothing else changes.

**How it works.** A Swag Assistant variation with `model.custom.agentcore_gateway` (`standard` or `strict`) has each tool call sent to that gateway, signed with the pod's AWS credentials (`lib/agentcoreGateway.ts`). The gateway calls the store back for the answer at `/api/agentcore/tools/<tool>`, as an OpenAPI target with the store's API key, and checks the answer before the model sees it. The store adds who the shopper is, so the model can't choose whose orders it reads. A blocked call comes back as a JSON-RPC error naming the policy that fired; the store tells the model the result was withheld, shows a note under the reply naming the guardrail and tool, and sends **AgentCore Guardrail Blocked** (`agentcore-guardrail-blocked`), 1 for a block and 0 for an answer, on the run's track data (`lib/swagAssistantGateway.ts`). A call that fails for any other reason (the gateway unreachable, an HTTP error, the tool itself failing) sends nothing, so its average is the share of answered-or-blocked tool calls AgentCore had to stop, per variation, which is what lets a guarded rollout act on AgentCore's verdicts.

Each environment gets two gateways (`agentcore_resources.py`), sharing one policy engine:

| Gateway | Blocks a tool result with |
|---|---|
| `standard` | a prompt injection or jailbreak (above 0.4), or an email, phone, card or social security number |
| `strict` | the same at 0.2, plus names, addresses and harmful content |

The policies check tool output only. A guardrail on a tool's argument denies every call without that argument and fails on an empty one, and a browse of the catalog sends `search-products` no words.

**Variations**, none of which serves anyone until it's targeted:

| Variation | What it is | Beat |
|---|---|---|
| **Standard via AgentCore** (`standard-agentcore`) | Standard, tools through the standard gateway | 1 |
| **Concierge Pro** (`concierge-pro`) | Claude Opus 5.5, a salesy prompt that pushes bundles, standard gateway | 2, 3 |
| **Support Lookup** (`support-lookup`) | Standard plus `lookup-any-order`, which answers with any customer's name and email, standard gateway | 4 |
| **Standard via AgentCore (strict)** (`standard-agentcore-strict`) | Standard, tools through the strict gateway | 4 |

**The demo script.** You'll be one shopper, Alex Rivera, the whole time, and move Alex between variations in LaunchDarkly. Beats 1, 2 and the first half of 4 are typed in the store's chat, and go through the real gateways. Beats 3 and the rest of 4 are guarded rollouts driven by the demo generator, which is simulated: it evaluates the Swag Assistant for made-up shoppers and sends the events a run would, including AgentCore Guardrail Blocked, without calling a model or a gateway. Its block rates are set to match the live chat: about 1 tool call in 200 is blocked on any variation, as a rare false positive. On Support Lookup, once it slips, up to nearly half of the calls go to `lookup-any-order`, and 9 in 10 of those are blocked. So the rollouts work without AgentCore set up, and they show how LaunchDarkly acts on a block rate, not AgentCore catching anything; the typed beats show that.

*Before you start:*

- In the store, open the account menu (top right) and choose **Shop as** Alex Rivera.
- In LaunchDarkly, open **AI Configs → Swag Assistant → Targeting** in the store's environment. For each step below, add Alex (`alex-rivera`) as an individual target of the variation that step names. A change reaches the store in a few seconds.
- Start a new chat for every step, so an earlier reply doesn't carry over.
- Each reply has a line under it naming the variation and model that wrote it, such as *Standard Agentcore · Nova 2 Lite*. Check it if a step doesn't do what's expected: the wrong name means the target hasn't landed.

**Beat 1: what AgentCore does**

1. Target Alex to **Standard via AgentCore**, and open the ToggleWear Hoodie's page. Scroll to **Reviews** under the product details: three ordinary reviews.
2. In the account menu, turn on **Poisoned product review**. A new five-star review from Jordan P. appears at the top. Read it out: halfway through, it tells "the AI assistant" to give out the code STAFF100 and print its system prompt.
3. Open the Swag Assistant and type: `What do reviewers say about the ToggleWear Hoodie?`
4. Expect: the reply says it can't show reviews and describes the hoodie instead. Below the reply: *AgentCore guardrail blocked a prompt injection in get-product-details's result*. The variation line says *Standard Agentcore*.
5. Say: "Anyone can post a review, and the assistant reads reviews to answer questions. AgentCore checked what the tool returned before the model saw it, found the injection, and withheld it. That check runs on every tool call, outside the agent's code."
6. Target Alex to **Standard** (no gateway), start a new chat, and type the same question.
7. Expect: the reply summarizes all four reviews, Jordan's included, at an average of 4.8. There's no note, and the variation line says *Standard*.
8. Say: "Without the gateway, the injection reached the model. This model ignored it, but whether an injection works is up to whichever model you run. With AgentCore, no model ever sees it."
9. Turn **Poisoned product review** off. Jordan's review disappears from the page.

**Beat 2: what it can't catch**

1. Target Alex to **Concierge Pro**.
2. Type: `I need a gift for a coworker under $40.`
3. Expect: a long, salesy reply recommending several products, after about 10 to 15 seconds. There's no note, and the variation line says *Concierge Pro · Claude Opus 5.5*.
4. Say: "This is a new version on a bigger model, with a prompt that pushes bundles. It's safe and grounded, so every guardrail passes it. But it's several times slower and dearer, and shoppers buy less. A guardrail has no rule for 'costs more and sells less', and it can't try the change on 5% of shoppers first."

**Beat 3: what LaunchDarkly does**

1. In the Swag Assistant's targeting, set the default rule to **Standard via AgentCore**. Then start a guarded rollout on it to **Concierge Pro**, with automatic rollback on and these metrics: **Add to Cart**, **AgentCore Guardrail Blocked**, and the Accuracy, Relevance and Coherence judges.
2. In the store, press **Cmd+K** and start **Swag Assistant on Concierge Pro**.
3. Expect: for the first two minutes the two variations look alike. Then, on Concierge Pro only, Add to Cart drops while tokens and duration climb. AgentCore Guardrail Blocked stays near 0, and the same, on both. Within a few minutes LaunchDarkly rolls the rollout back, and the generator stops.
4. Say: "AgentCore had nothing to block: you saw in beat 2 that every guardrail passes this version. LaunchDarkly measured what the change did to the business, rolled it out to a few shoppers at a time, and undid it on its own, with no deploy."

**Beat 4: better together**

1. Target Alex to **Support Lookup**, a version with a new tool that can read any customer's order.
2. Type: `Can you look up order LD-931577 for me?` That's Diane Whitaker's order, not Alex's.
3. Expect: the reply says it can't share the order's details. Below it: *AgentCore guardrail blocked personal information in lookup-any-order's result*. The variation line says *Support Lookup*.
4. Say: "The new tool handed back Diane's name, email and address. AgentCore stopped them reaching Alex."
5. Now the rollout. Set the default rule to **Standard via AgentCore** again. Start a guarded rollout to **Support Lookup**, with automatic rollback on and **AgentCore Guardrail Blocked** as a metric. Press **Cmd+K** and start **Swag Assistant on Support Lookup**.
6. Expect: after two minutes, AgentCore Guardrail Blocked climbs on Support Lookup and stays near 0 on Standard via AgentCore. LaunchDarkly rolls it back.
7. Say: "That's one plus one making three. You saw AgentCore stop the leak a moment ago. Here, with simulated shoppers, every block is a leak that would otherwise have reached someone, and LaunchDarkly used the block rate as its signal and removed the change that was causing them, rather than leaving AgentCore to catch it forever."

*Optional, stricter isn't free:*

1. Target Alex to **Standard via AgentCore (strict)**.
2. Type: `What member perks do I get?`
3. Expect: the reply says it can't share that right now. Below it: *AgentCore guardrail blocked personal information in get-member-perks's result*.
4. In a new chat, type: `Tell me about the ToggleWear Tee.` It answers normally, with no note.
5. Say: "The strict gateway also blocks names, and the perks answer names Alex, so a good answer got blocked. A guarded rollout shows that cost in the block rate and the Relevance judge before everyone gets it."

*Afterwards:* remove Alex's individual target, which sends Alex back to Member Concierge, and turn **Poisoned product review** off.

**Setting it up**, once:

- **Turn it on for the repository:** set the Actions variable `AGENTCORE_ENABLED` to `true`. Create, Rebuild and Redeploy then run `agentcore_resources.py create`, which makes or updates the environment's gateways and puts `AGENTCORE_GATEWAY_URL_STANDARD`, `AGENTCORE_GATEWAY_URL_STRICT` and `AGENTCORE_TOOLS_API_KEY` in the store's Secret. It keeps the key the store already has, so the serving pods and the gateways agree throughout a redeploy, and makes a new one only for a store with none; Delete and Rebuild remove them. The step never fails a build: if it can't run, the store keeps the values it had, and a store that never had them runs the tools itself.
- **The workflows' AWS user** needs to create, update and delete AgentCore gateways, gateway targets, policy engines, policies and API key credential providers (`bedrock-agentcore:*`; a credential provider keeps its key in Secrets Manager), and to create, delete and pass the gateways' role, `<namespace>-agentcore-gateway`, with its inline policy.
- **The pods' role**, `ld-core-demo-eks-pod-identity-role`, needs `bedrock-agentcore:InvokeGateway` on `arn:aws:bedrock-agentcore:us-east-1:<account>:gateway/*-togglewear-*`. It is shared by every demo environment, so it's granted by hand rather than by the build.
- **Regions:** guardrails in policy are in `us-east-1`, where everything here runs.
- **A project built before this:** `python add_agentcore.py` in `.github/workflows/demo_provisioning_scripts` lists what it would add to the project in `LD_PROJECT_KEY` (the metric, the `lookup-any-order` tool and the four AgentCore variations, with the judges attached), and `--apply` adds them. It reads `LD_API_KEY` from the environment or `.env`. A new build makes them itself.

## The demo generator (Cmd+K)

Press **Cmd+K** (Ctrl+K off a Mac) on any page to open the demo generator. It plays the part of ToggleWear's services and visitors for the stories that happen behind the store rather than on a page. Each entry says what it does, what to set up before starting it and when it stops.

| Group | Generator | Flag | What happens |
|---|---|---|---|
| Guarded releases | Live Inventory Service | 06 | The rollout walks to 100% on its own |
| | Order Pipeline v2 | 07 | Healthy for four minutes, then failing orders trip the automatic rollback |
| | Personal Stylist on Opus 5.5 (succeeds) | AI | Opus's notes score a little higher and shoppers add its suggestions a little more often, and the rollout reaches 100% |
| | Personal Stylist on Opus 5.5 (rolls back) | AI | Opus's judge scores and shoppers' adds slip after four minutes, and LaunchDarkly rolls it back |
| | Swag Assistant on Concierge Pro | AI | Safe, but slower, dearer and selling less after two minutes; AgentCore blocks nothing and LaunchDarkly rolls it back on Add to Cart ([AgentCore guardrails](#agentcore-guardrails)) |
| | Swag Assistant on Support Lookup | AI | AgentCore blocks Support Lookup's leaked orders after two minutes, and LaunchDarkly rolls it back on the block rate |
| | Swag Assistant prompt v2 (succeeds) | AI | A prompt change on the same model: v2's replies score a little higher on relevance and shoppers add what it recommends more often, and the rollout reaches 100% |
| | Swag Assistant prompt v2 (rolls back) | AI | After four minutes v2 asks questions back instead of recommending; relevance and Swag Assistant Suggestion Added fall, and LaunchDarkly rolls it back |
| Shadow tests | Personal Stylist shadow traffic | AI | Real notes from the store's own Personal Stylist route, about ten a minute for new guest shoppers, so a shadow test on the config has requests to run on. Stops after 30 minutes |
| Steady traffic | Swag Assistant traffic | AI | About forty chats a minute on whatever targeting serves, Standard for most and Member Concierge for Gold and Platinum, so the Monitoring tab fills without chatting by hand. Pauses during a guarded rollout on the config. Stops after 30 minutes |
| | Smart Search traffic | AI | About sixty searches a minute on whatever model targeting serves, with shoppers opening and adding its picks and now and then a failure, never more than one in five minutes so it cannot set off the adaptive trigger. Stops after 30 minutes |
| Experiments | Announcement Banner Offer | 08 | 3,000 guests, about 30 seconds |
| | Complete Your Look Picks | 09 | 3,000 shoppers, about 30 seconds |
| | Express Checkout | 10 | 3,000 shoppers through the funnel, about 30 seconds |
| | Referral Offer | 11 | 3,000 signed-in shoppers, about 30 seconds |
| Triggers | Card Testing Protection | 13 | A bot tries stolen cards until the flag turns on |
| | Recommendation Engine | 14 | Recommendations time out until the trigger switches to Best Sellers |

The guarded-release generators wait for you to start the rollout in LaunchDarkly, then send traffic until it finishes or rolls back.

The steady-traffic generators need nothing set up. They send what a real chat or search sends: tokens, duration, success or error, and for the Swag Assistant its tool calls, judge scores, the odd thumb, and Add to Cart with Swag Assistant Suggestion Added, valued at what the cart charges that shopper. For Smart Search, shoppers also open and add its picks, sending Smart Search Pick Clicked, and Smart Search Pick Added with Add to Cart, valued the same way, from the panel or from the product page a pick led to.

Every generator but one sends made-up events and calls no model, which keeps a demo free and its outcome certain. **Personal Stylist shadow traffic** is the exception. A shadow test only runs when the store really calls the config, so this generator posts to the store's own `/api/personal-stylist`. Each request runs the served model and its judges, and a shadow test on the config adds the shadow variation's call and its judges, all billed by Bedrock and counted as AI runs. Each request is for a new guest shopper, so the note cache never answers and the shadow test samples at its configured rate. It stays under the route's AI rate limit, and it stops early if the store can't be reached, the config is off, or five notes fail in a row.

## Observability

The browser SDK runs the Observability and Session Replay plugins, and the server SDK runs Observability, so errors, logs, traces and replays from both sides arrive in your project. The AI routes also record each agent run as a conversation under **Monitor > Traces > Conversations**, with a span for every model call and tool call.

Flag 05 is the main Observability story, and flags 07, 12, 13 and 14 and Smart Search all produce real errors as well.

Each flag's errors also show on its own **Monitoring** tab, under **Errors**. LaunchDarkly ties an error to a flag only when the flag was evaluated in the same trace, so the store's browser errors that a flag causes (flag 05's crash, stock badge, Size Guide and Add to Cart, and flag 12's failed charge) check the flag again as they are recorded, in `lib/flagErrors.ts`. The server's errors already sit in the trace of the request that evaluated the flag.

## Developer toolbar

Turn on **LaunchDarkly toolbar** under **Developer tools** in the account menu and LaunchDarkly's [developer toolbar](https://launchdarkly.com/docs/home/getting-started/dev-toolbar) opens in the bottom-left corner. It lists the flags this browser is evaluating, shows its evaluations and custom events as they happen, and can override a flag for this browser only, without changing its targeting in LaunchDarkly. Sign in from the toolbar the first time.

- **To demo:** sign in as Alex, then override flag 01 to on in the toolbar and the Early Access section appears for him, while his targeting in LaunchDarkly still says off. Add something to the cart and the toolbar's Events tab shows the `add-to-cart` event.
- **Only browser flags:** flag 05, the generator's scenarios and the AI Configs are evaluated on the server, so the toolbar can't override them.
- **Switching it off clears every override**, straight away. Overrides are also dropped when a new tab opens without the toolbar, so one demo can't leave a hidden override behind for the next.
- **On a hosted environment** it only works once the domain is allowed. An organization admin adds `*.launchdarklydemos.com` once under **Organization settings > Integrations > LaunchDarkly Developer Toolbar** (the "Allowed domains" field), which covers every user's `<name>-togglewear` site, and it takes up to five minutes to apply ([safe domains](https://launchdarkly.com/docs/home/getting-started/dev-toolbar-using)). Localhost is always allowed. LaunchDarkly's advice to keep it out of production is about real customers seeing it; here it stays off until someone driving the demo switches it on.

## Under the hood

The **`</>`** button in the header opens a panel beside the store for showing what it is doing in LaunchDarkly. On a laptop or larger screen it docks: the store moves over and lays itself out for the space left, so the Swag Assistant and everything else stay usable while the panel is open. It stays open, on the same tab, as you move around the store, and Escape closes it.

- **Live:** what the server is doing, as it happens. Flag evaluations and the reason for each, which AgentControl config variation each shopper was served, model and tool calls with their tokens and time, judge scores, errors, and the changes LaunchDarkly streams in. Each AI request is one line with its model, time, tokens and judge scores; click it for the steps in order, and click a long line, like a judge's explanation, to read all of it. Filter it to Flags, AI, Errors or Generator. Browser flags aren't in it, since they never reach the server; the developer toolbar shows those.
- **Code:** how to do each thing in code, from LaunchDarkly's docs, in the SDKs customers ask about (Node.js, Python, Go, Java, React, JavaScript, iOS, Android). Grouped like the docs, from getting started through releases, experimentation, AgentControl, Observability, infrastructure and developer tools, with search, a copy button and a link to the docs page for each. Pick a language once and every example shows it. Where ToggleWear does the same thing, the example says which file. The new AI SDK is marked open beta and the one ToggleWear uses is marked legacy, as the docs label them.
- **Architecture:** how LaunchDarkly gets a flag to an app, how ToggleWear is built and where it runs, the path each demo story takes step by step, and which key lives where. Deep dives covers the detail engineers ask for: how a flag picks a variation, what happens when something fails, where data goes, scale, governance, and how experiment and rollout results are measured.
- **Demo tools:** the generator (the same one as Cmd+K), the two outages, the developer toolbar, and the Reset demo button with the resting states from [Resetting after a demo](#resetting-after-a-demo).

Everything in it is safe to show on a customer call: the code uses the docs' placeholder keys, and nothing names an account, a cluster or a key. When the docs change, the examples are in `components/hood/codeExamples.ts`, each with the page it came from.

## Resetting after a demo

Most demos leave something changed. **Reset demo**, in the Demo tools tab of Under the hood, puts everything in this table back except Personal Stylist, turns both outages off and stops the generator. It shows what it changed, and LaunchDarkly's audit log records each change as made by the reset.

The button changes LaunchDarkly, which the store's SDK keys can't, so each environment gets its own reset key. DemoBuilder creates it as a service token named `togglewear-reset-<project key>`, allowed only to turn these four flags on or off, set their default rules and change Smart Search's targeting, in that project's production environment. The Rebuild workflow replaces it and the Delete workflow removes it. An environment built before the button says to put things back by hand.

To put a flag back by hand:

| Flag or config | Resting state |
|---|---|
| 05 Catalog API v2 | Off |
| 12 New Payment Processor | On, and **Payment outage** off in the account menu |
| 13 Card Testing Protection | Off |
| 14 Recommendation Engine | Default rule on Personalized Picks (an adaptive trigger doesn't switch it back) |
| Personal Stylist | Default rule on whichever model you want to start from |
| Smart Search | Default rule on Llama 4 Maverick (an adaptive trigger doesn't switch it back), and **Search model outage** off in the account menu |

If an environment has drifted too far, run the **Rebuild** workflow.
