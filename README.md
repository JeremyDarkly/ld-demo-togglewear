# ToggleWear

ToggleWear is LaunchDarkly's retail demo: an online store selling LaunchDarkly swag and tech gear, built so a user can walk a customer through LaunchDarkly one capability at a time. Every feature in the store is behind a flag or an AI Config, and every LaunchDarkly resource the demo needs is created by code in this repo, so each user's environment is identical and can be rebuilt from scratch in about fifteen minutes.

It replaces ToggleBank (ld-core-demo) as the core demo. Where ToggleBank covers five industries, ToggleWear covers one, in depth.

- **Storefront:** Next.js 16 (pages router), React 19, Tailwind CSS 3
- **LaunchDarkly:** React client SDK, Node server SDK, AI SDK, Observability and Session Replay
- **AI:** Amazon Bedrock through LangChain (Claude Sonnet 4.6, Claude Haiku 4.5, Claude Opus 5.5 and Amazon Nova 2 Lite)
- **Hosting:** one pod per user on the shared EKS cluster, at `https://<name>-togglewear.launchdarklydemos.com`

## Contents

- [Getting a demo environment](#getting-a-demo-environment)
- [Demo guide](#demo-guide)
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
- [Running locally](#running-locally)
- [How provisioning works](#how-provisioning-works)
- [Repository layout](#repository-layout)
- [Making changes](#making-changes)
- [Troubleshooting](#troubleshooting)
- [Security](#security)

## Getting a demo environment

Environments are created and managed by GitHub Actions workflows, all started by hand from the **Actions** tab with **Run workflow**. Each takes your username, the part of your LaunchDarkly email before the `@`.

| Workflow | What it does |
|---|---|
| **Create Demo Environment** (`cloud_demo_environment_create.yaml`) | Builds a new environment: a LaunchDarkly project, a container image and a pod, and a DNS record. |
| **Rebuild Demo Environment (Delete + Create)** (`cloud_demo_environment_recreate.yaml`) | Deletes your environment and builds it again from the current code. Use it to pick up changes or to reset a demo that has drifted. |
| **Redeploy Demo Environment (keep project)** (`cloud_demo_environment_redeploy.yaml`) | Rebuilds the image from the current code and rolls the pod, keeping the LaunchDarkly project as it is. Rotates the store's keys on the way. Takes a username, or `all` for every environment, four at a time. For getting a fix onto every environment. |
| **Delete Demo Environment** (`cloud_demo_environment_deprovisioning.yaml`) | Deletes your environment: the LaunchDarkly project, its reset key and code references, the Kubernetes namespace and the DNS record. |
| **Add Code References** (`ld-add-code-references.yaml`) | Refreshes one user's code references by hand. Create and Rebuild already add them. |

A build takes around fifteen minutes, ten of which are the generators filling in experiment and rollout results (see [How provisioning works](#how-provisioning-works)). When it finishes:

- **Store:** `https://<name>-togglewear.launchdarklydemos.com`
- **LaunchDarkly project:** `<name>-togglewear`, named "ToggleWear Demo - \<name\>"

Everything is suffixed with `-togglewear` so it never collides with the same person's ToggleBank environment, which uses the bare name. Deleting one never touches the other.

## Demo guide

Each section says what to show and how to show it. The descriptions in LaunchDarkly say the same thing, so the flag list and the AI Configs list double as a script.

### The shoppers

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

### Flags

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

### AI Configs and agents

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

Each also has a companion with the same rubric on Llama 4 Maverick, such as `togglewear-accuracy-judge-llama`, for the offline evals below. The companions are attached to nothing, so the store never runs them.

**Playgrounds, datasets and optimizations.** The build also creates:

- Four datasets of real inputs captured from the store, one each for Order Decision, Case Note, Personal Stylist and Swag Assistant.
- A playground for each, comparing two models on that dataset: Order Decision and Case Note on Sonnet 4.6 against Haiku 4.5, Personal Stylist on Sonnet 4.6 against Opus 5.5, and the Swag Assistant's two variations.
- Two agent optimizations with a finished run already in them: **order-decision-cost**, which looks for a cheaper model for Order Decision, and **case-note-quality**, which looks for a better case note.

Playgrounds can't call Bedrock, so they run Nova 2 Lite as GPT-6 Luna instead. The Claude rows run on the account's Anthropic connection.

### Serving from Azure AI Foundry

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

### AgentCore guardrails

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

### The demo generator (Cmd+K)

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
| | Cart Recovery Offer | AI | About two returning shoppers a second, each in the Cart Recovery arm targeting gives them, sending the line's tokens, duration and accuracy score, a trace with the offer (and for Agent's Choice, its reason), and checkout and orders valued as the cart charges them. Adds to the build-time results live. Stops after 30 minutes |
| Triggers | Card Testing Protection | 13 | A bot tries stolen cards until the flag turns on |
| | Recommendation Engine | 14 | Recommendations time out until the trigger switches to Best Sellers |

The guarded-release generators wait for you to start the rollout in LaunchDarkly, then send traffic until it finishes or rolls back.

The steady-traffic generators need nothing set up. They send what a real chat or search sends: tokens, duration, success or error, and for the Swag Assistant its tool calls, judge scores, the odd thumb, and Add to Cart with Swag Assistant Suggestion Added, valued at what the cart charges that shopper. For Smart Search, shoppers also open and add its picks, sending Smart Search Pick Clicked, and Smart Search Pick Added with Add to Cart, valued the same way, from the panel or from the product page a pick led to.

**Cart Recovery Offer** is the one experiment generator that keeps going rather than sending a batch, so new results arrive while you watch. Its odds and token counts are `results_generator.py`'s, so live traffic agrees with what DemoBuilder made at build time: Reminder Only brings back 18% of shoppers, Free Sticker Pack 23%, 10% Off 28%, and Agent's Choice 28%, while giving 10% off only to carts of about $100 or more. Order totals come from real carts through the checkout's own arithmetic, with the arm's code and tax, so Agent's Choice wins on revenue. The reasoning is in `lib/generator/cartRecovery.ts`.

Every generator but one sends made-up events and calls no model, which keeps a demo free and its outcome certain. **Personal Stylist shadow traffic** is the exception. A shadow test only runs when the store really calls the config, so this generator posts to the store's own `/api/personal-stylist`. Each request runs the served model and its judges, and a shadow test on the config adds the shadow variation's call and its judges, all billed by Bedrock and counted as AI runs. Each request is for a new guest shopper, so the note cache never answers and the shadow test samples at its configured rate. It stays under the route's AI rate limit, and it stops early if the store can't be reached, the config is off, or five notes fail in a row.

### Observability

The browser SDK runs the Observability and Session Replay plugins, and the server SDK runs Observability, so errors, logs, traces and replays from both sides arrive in your project. The AI routes also record each agent run as a conversation under **Monitor > Traces > Conversations**, with a span for every model call and tool call.

Flag 05 is the main Observability story, and flags 07, 12, 13 and 14 and Smart Search all produce real errors as well.

Each flag's errors also show on its own **Monitoring** tab, under **Errors**. LaunchDarkly ties an error to a flag only when the flag was evaluated in the same trace, so the store's browser errors that a flag causes (flag 05's crash, stock badge, Size Guide and Add to Cart, and flag 12's failed charge) check the flag again as they are recorded, in `lib/flagErrors.ts`. The server's errors already sit in the trace of the request that evaluated the flag.

### Developer toolbar

Turn on **LaunchDarkly toolbar** under **Developer tools** in the account menu and LaunchDarkly's [developer toolbar](https://launchdarkly.com/docs/home/getting-started/dev-toolbar) opens in the bottom-left corner. It lists the flags this browser is evaluating, shows its evaluations and custom events as they happen, and can override a flag for this browser only, without changing its targeting in LaunchDarkly. Sign in from the toolbar the first time.

- **To demo:** sign in as Alex, then override flag 01 to on in the toolbar and the Early Access section appears for him, while his targeting in LaunchDarkly still says off. Add something to the cart and the toolbar's Events tab shows the `add-to-cart` event.
- **Only browser flags:** flag 05, the generator's scenarios and the AI Configs are evaluated on the server, so the toolbar can't override them.
- **Switching it off clears every override**, straight away. Overrides are also dropped when a new tab opens without the toolbar, so one demo can't leave a hidden override behind for the next.
- **On a hosted environment** it only works once the domain is allowed. An organization admin adds `*.launchdarklydemos.com` once under **Organization settings > Integrations > LaunchDarkly Developer Toolbar** (the "Allowed domains" field), which covers every user's `<name>-togglewear` site, and it takes up to five minutes to apply ([safe domains](https://launchdarkly.com/docs/home/getting-started/dev-toolbar-using)). Localhost is always allowed. LaunchDarkly's advice to keep it out of production is about real customers seeing it; here it stays off until someone driving the demo switches it on.

### Under the hood

The **`</>`** button in the header opens a panel beside the store for showing what it is doing in LaunchDarkly. On a laptop or larger screen it docks: the store moves over and lays itself out for the space left, so the Swag Assistant and everything else stay usable while the panel is open. It stays open, on the same tab, as you move around the store, and Escape closes it.

- **Live:** what the server is doing, as it happens. Flag evaluations and the reason for each, which AgentControl config variation each shopper was served, model and tool calls with their tokens and time, judge scores, errors, and the changes LaunchDarkly streams in. Each AI request is one line with its model, time, tokens and judge scores; click it for the steps in order, and click a long line, like a judge's explanation, to read all of it. Filter it to Flags, AI, Errors or Generator. Browser flags aren't in it, since they never reach the server; the developer toolbar shows those.
- **Code:** how to do each thing in code, from LaunchDarkly's docs, in the SDKs customers ask about (Node.js, Python, Go, Java, React, JavaScript, iOS, Android). Grouped like the docs, from getting started through releases, experimentation, AgentControl, Observability, infrastructure and developer tools, with search, a copy button and a link to the docs page for each. Pick a language once and every example shows it. Where ToggleWear does the same thing, the example says which file. The new AI SDK is marked open beta and the one ToggleWear uses is marked legacy, as the docs label them.
- **Architecture:** how LaunchDarkly gets a flag to an app, how ToggleWear is built and where it runs, the path each demo story takes step by step, and which key lives where. Deep dives covers the detail engineers ask for: how a flag picks a variation, what happens when something fails, where data goes, scale, governance, and how experiment and rollout results are measured.
- **Demo tools:** the generator (the same one as Cmd+K), the two outages, the developer toolbar, and the Reset demo button with the resting states from [Resetting after a demo](#resetting-after-a-demo).

Everything in it is safe to show on a customer call: the code uses the docs' placeholder keys, and nothing names an account, a cluster or a key. When the docs change, the examples are in `components/hood/codeExamples.ts`, each with the page it came from.

### Resetting after a demo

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

## Running locally

**You need:**

- Node.js 22 or 24 and npm. The image runs on 24.
- A LaunchDarkly project to point at. Your demo environment's project works, or a test project built with `DemoBuilder.py` (see below).
- AWS credentials with Bedrock access in `us-east-1`, for the AI features. The app uses the standard AWS credential chain, so a signed-in AWS CLI profile is enough. Without credentials the rest of the store still works, but the AI features can't answer.

**Set up:**

```bash
npm install
```

Create `.env.local` in the repo root:

| Variable | What it is |
|---|---|
| `NEXT_PUBLIC_LD_CLIENT_KEY` | The project's client-side ID, from the production environment |
| `LD_SDK_KEY` | The production environment's server-side SDK key |
| `LD_PROJECT_KEY` and `LD_RESET_TOKEN` | Optional, for the Reset demo button: the project's key, and its reset key (see [Resetting after a demo](#resetting-after-a-demo)) |
| `DEMO_API_SECRET` | Optional in `next dev`, required by `next start`: the key the browser sends to the AI and demo routes (see [Security](#security)). Any string will do locally |
| `AWS_REGION` | Optional. Defaults to `us-east-1` |
| `TYPESAFE_API_KEY` | Optional. TypeSafe's API key, for the Order Decision agent's Jev variation and the Jev judge (see [AI Configs and agents](#ai-configs-and-agents)). Without it, that variation's decisions fail and the review falls back to the store's own rules, and the Jev judge records an error and leaves the LLM judges to score |
| `AZURE_FOUNDRY_ENDPOINT` and `AZURE_FOUNDRY_API_KEY` | Optional. The Azure AI Foundry resource and its key, for the Swag Assistant's `azure-foundry` variation (see [Serving from Azure AI Foundry](#serving-from-azure-ai-foundry)) |

Then:

```bash
npm run dev      # http://localhost:3000
npm run build    # production build, what the deploy runs
npm run start    # serve the production build
```

`/tokens` is a design-token reference page for checking the Tailwind config against Jen's Figma variables. It isn't part of the demo.

**If an AI coding agent starts the dev server**, Next.js 16.3 adds `AGENTS.md` and `CLAUDE.md` to the repo root. They aren't part of the project; delete them and don't commit them.

**Running the provisioning scripts locally.** The Python scripts read a `.env` in the repo root:

| Variable | What it is |
|---|---|
| `LD_API_KEY` | A LaunchDarkly API access token that can create projects |
| `LD_PROJECT_KEY` | The project to build, such as `<name>-togglewear-test` |
| `DEMO_USER` | Your username. The project's owner email and name are built from it |
| `LD_SDK_KEY` | The project's server-side SDK key, for `run_optimization.py` |
| `LD_API_KEY_USER` | Optional, unused by the current build |
| `AZURE_FOUNDRY_DEPLOYMENT` and `AZURE_FOUNDRY_BASE_MODEL` | Optional. The Azure AI Foundry deployment, and the model it runs, for the Swag Assistant's `azure-foundry` variation |

```bash
cd .github/workflows/demo_provisioning_scripts
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
python DemoBuilder.py
```

`DemoBuilder.py` **deletes the project first if it already exists**, so point `LD_PROJECT_KEY` at a test project, never at someone's demo.

## How provisioning works

The Create and Rebuild workflows do the same work:

1. **Build the LaunchDarkly project.** `DemoBuilder.py` creates everything in `demo_resources.py`, in this order:
   1. The project.
   2. The device and location context kinds.
   3. The segments.
   4. The metrics and the purchase funnel.
   5. The flags, with their targeting and rollouts.
   6. The prompt snippets, AI tools, judges, AI Configs and agents.
   7. The Order Review agent graph.
   8. The datasets and playgrounds.
   9. The agent optimizations.
   10. The experiments.
   11. Results: the generators run for about ten minutes so every experiment and guarded rollout has data.

   The SDK and client keys and the reset key are masked in the log and handed to the next steps.
2. **Make the store's demo key**, a random string the browser has to send with every call to the AI and demo routes. It is masked too.
3. **Create the EKS Pod Identity association**, which gives the pod its AWS credentials for Bedrock. It runs before the build because a pod started before EKS applies it comes up without credentials.
4. **Build and push the image** to the `ld-demo-togglewear` ECR repository. The build takes one thing, the client-side ID, which the browser bundle inlines and which is public by design. No key goes into the image.
5. **Deploy** into the `<name>-togglewear` namespace on the shared `ld-core-demo-eks` cluster. First a Secret, `ld-demo-togglewear-secrets`, holding the SDK key, the reset key and the demo key, written from the workflow's environment so none of them appears in the log. It also holds TypeSafe's API key from the optional `TYPESAFE_API_KEY` repository secret, which only the Order Decision agent's Jev variation and the Jev judge use; without the secret the key is empty, that variation's decisions fall back to the store's own rules, and the Jev judge records errors while the LLM judges score as before. Then `deploy_files/deploy.yaml`: a deployment that reads that Secret, a service and an ingress with a TLS certificate. `update_k8s_deploy_file.py` fills in the namespace, host, image and project key.
6. **Point DNS** at the cluster's ingress with a Route 53 CNAME for `<name>-togglewear.launchdarklydemos.com`.
7. **Add code references**, so each flag's Code references tab in LaunchDarkly shows where the store uses it. It uploads under a repository name of the user's own, `ld-demo-togglewear-<name>`, because each upload replaces whatever was under its name; with one shared name only the last person to run it would keep theirs. `.launchdarkly/coderefs.yaml` makes it match flag keys outside quotes, as in `const { earlyAccessDrop } = useFlags()`, and `.ldignore` leaves out the build scripts, which name every flag. A failure here never fails the build. The Delete workflow removes the repository.
8. **Wait for the store's certificate.** Until cert-manager gets the store its Let's Encrypt certificate, usually about five minutes after DNS, the ingress serves its built-in "Kubernetes Ingress Controller Fake Certificate" and browsers warn. So the build waits for the pod to roll out and for the `<name>-togglewear-tls-secret` Certificate to be Ready, up to ten minutes, before the user is told the store is ready. If it isn't ready by then, the step logs a warning and the build carries on.
9. **Check everything was built.** `check_build.py` reads the project back and compares it with `demo_resources.py`, since DemoBuilder logs a failed resource and carries on. If anything is missing, it lists it on the run's summary page and fails the step. The store is already online by then, and the provisioning app tells the user part of their project didn't build. To check a project by hand, run `python check_build.py <project-key>` with `LD_API_KEY` set; it only reads.
10. **Tell the user in Slack.** `notify_slack.py` sends them a direct message from the ToggleWear Slack app: their store is ready, it's up but part of the project didn't build, or it failed. They're found by their `<name>@launchdarkly.com` email. This runs after a failure too, but not after a cancel. It needs the app's bot token in the `SLACK_BOT_TOKEN` repository secret; without it, or if Slack doesn't answer, the step skips the message and the build is unaffected.

The Create and Rebuild workflows also report their progress to the demo portal's records Lambda, under the user key `<name>-togglewear`. The Delete workflow reports to a webhook instead, when it is given one.

**Redeploy** does steps 4 and 5 only, for one environment or all of them, and rotates the keys first: `rotate_keys.py` resets the project's SDK key (the old one keeps working for thirty minutes, long enough for the new pod to take over), makes a new reset key and reads the client-side ID; the workflow makes a new demo key. So an image already in the registry, or a pod already running, is left with nothing that still works. It does not touch the project, so a demo in progress keeps its flags and its data, and it is how a fix to the code or a dependency reaches every environment.

Every workflow begins by checking the name it was given against `^[a-z0-9-]{1,30}$` (in `authorize.yaml`), and from there the name only ever reaches a shell through an environment variable, never pasted into a script. The JSON sent to the Lambda and the webhook is built with `jq` for the same reason.

## Repository layout

```
├── pages/                    Next.js pages
│   ├── index.tsx             Homepage
│   ├── products/             Product listing and product pages
│   ├── cart.tsx, checkout.tsx, order-confirmation.tsx
│   ├── account.tsx, about.tsx
│   ├── tokens.tsx            Design-token reference (not part of the demo)
│   └── api/                  Server routes
│       ├── swag-assistant/   Chat (Swag Assistant AI Config) and its feedback
│       ├── personal-stylist/ Stylist notes and their feedback
│       ├── cart-recovery/    The Cart Recovery agent's reminder
│       ├── order-review/     The six-agent Order Review
│       ├── catalog/, stock/  Product and stock data (flag 05 on the server)
│       ├── demo-key.ts       Hands the browser the key the guarded routes want
│       ├── demo-reset.ts     The Reset demo button
│       └── generators.ts     The Cmd+K demo generator
├── components/               React components, grouped by page or area
│   ├── generator/            The Cmd+K panel
│   ├── hood/                 The Under the hood panel and its code examples
│   └── ui/                   Shared pieces, including the LaunchDarkly provider
├── lib/                      Data and server logic
│   ├── apiGuard.ts           Rate limits and the demo key, in front of the AI and demo routes
│   ├── products.ts           The catalog: best sellers, new arrivals, tech and members-only
│   ├── reviews.ts            Each product's reviews, and the AgentCore demo's poisoned one
│   ├── shopper.ts            The shoppers and their LaunchDarkly contexts
│   ├── fraudAgent.ts         The Order Review's risk rules and thresholds
│   ├── aiServer.ts           The LaunchDarkly AI client and shared AI helpers
│   ├── codeChecks.ts         The offline evals' code checks, run on live replies behind flag 15
│   ├── llmTrace.ts           Conversation traces for the AI routes
│   ├── activity.ts           The server activity the Live tab shows
│   ├── ldServer.ts           The LaunchDarkly server client
│   ├── events.ts             The metric events the store sends
│   └── generator/            What each Cmd+K generator does
├── public/                   Images and icons
├── scripts/                  tool-call-errors.test.mjs: runs the tool loops on a scripted model, no credentials
│                             code-checks.test.mjs: runs the code checks over the shared cases, no credentials
│                             swag-tool-results.mjs: regenerates the Swag Assistant dataset's tool results
│                             swag-tools.mjs: calls the Swag Assistant's tools, for the offline evals' stand-ins
├── styles/                   Global CSS and the Söhne fonts
├── dockerfile                The production image: Next's standalone output on Node 24, no npm
├── docs/api_endpoint_usage.csv  Which LaunchDarkly REST endpoints the build calls
├── ops/                      Runbooks for the cluster
│   └── ingress-nginx-remediation.md  Upgrading or replacing the cluster's ingress controller
├── .github/actions/setup-kubectl/  Installs pinned, checksum-checked kubectl for the workflows
└── .github/workflows/
    ├── cloud_demo_environment_*.yaml   The workflows above
    ├── authorize.yaml                  Stops any run Melanie or Kevin didn't start
    ├── evals.yml                       The offline evals (see Making changes)
    ├── deploy_files/deploy.yaml        The Kubernetes manifest
    ├── update_k8s_deploy_file.py       Fills in its placeholders
    └── demo_provisioning_scripts/
        ├── demo_resources.py   Every LaunchDarkly resource, as tables
        ├── DemoBuilder.py      Builds the project from those tables
        ├── check_build.py      Confirms the build made all of them
        ├── notify_slack.py     Tells the user in Slack how the build went
        ├── rotate_keys.py      New SDK and reset keys for an environment Redeploy keeps
        ├── LDPlatform.py       The LaunchDarkly API client
        ├── results_generator.py, LDGeneratorsRunner.py   Build-time results
        ├── run_optimization.py Reruns an agent optimization on Bedrock
        ├── ci_eval.py, requirements-ci-eval.txt   The offline evals
        ├── code_checks.py      Their code checks, which lib/codeChecks.ts mirrors
        ├── code_check_cases.json, check_code_checks.py   The cases both are tested against
        ├── swag_tools.py       The Swag Assistant's stand-in tools for the evals, and their parity check
        ├── check_judge_prompts.py   Fails if a judge prompt lacks {{message_history}}
        ├── datasets/           The four playground datasets, which the evals use too
        └── optimizations/      Recorded optimization runs the build replays
```

## Making changes

**Checking a change before a pull request.** The store's tests are on Node's own test runner, in `scripts/*.test.mjs`, and need no credentials or `.env`. The **PR Checks** workflow (`pr_checks.yml`) runs all three on every pull request:

```bash
npm test             # node --test over scripts/*.test.mjs
npm run typecheck    # next typegen, then tsc --noEmit
npm run build        # next build
```

**All LaunchDarkly resources come from `demo_resources.py`.** Nothing should be created by hand in a project, because the next Rebuild won't have it. The tables there say which `LDPlatform` method each one is passed to.

**Adding or changing a flag.**

- Add an entry to `FLAGS` in `demo_resources.py`, with any targeting as `post` calls.
- Put it where it belongs in the demo script and renumber the flags after it. Only the name carries the number, never the key, so renumbering never touches the app.
- Read it in the app with the React SDK's `useFlags()`, or with the server client in `lib/ldServer.ts` for server-side flags.

**Adding a product.**

- Add it to `lib/products.ts`.
- Put its images in `public/images/products/` at 620×880.
- Check the price against the $800 review threshold, so the fraud demo still behaves (see below).

**Changing an agent's instructions, model or tools.**

1. Edit its entry in `AI_CONFIGS` or `AGENT_CONFIGS`, or the tool in `AI_TOOLS`. A new environment picks this up on its own. In an existing project, editing a tool creates a new version of it, and the variations have to be repinned to that version.
2. If the change affects what the agent sees or says, recapture its dataset in `datasets/` from the store, so the playground compares real inputs. For the Swag Assistant, a change to its tools or to the catalogue changes what its rows' recorded calls return; regenerate them, and reread the expected output of each row it changes:

   ```bash
   node --no-warnings --import ./scripts/tool-call-errors-register.mjs scripts/swag-tool-results.mjs
   ```

   With `--check` it changes nothing, and lists any row whose results have drifted.
3. For Order Decision or Case Note, rerun its optimization so the recorded run matches, then commit the updated `optimizations/<key>.json`:

   ```bash
   cd .github/workflows/demo_provisioning_scripts
   python run_optimization.py order-decision-cost
   python run_optimization.py case-note-quality
   ```

   This needs `LD_API_KEY` and a valid `LD_SDK_KEY` for the project in `.env`, and AWS credentials with Bedrock.
4. Check it with the offline evals (below) before pushing.

**Checking a change with the offline evals.** `ci_eval.py` runs an AI Config, as `demo_resources.py` defines it, over its dataset in the project's Library on Bedrock, with the judges attached to it and checks of its own, and records each run as an evaluation in LaunchDarkly. Which configs it covers, and how each is scored, is the `CI_EVALS` table in `demo_resources.py`. It evaluates every variation a config's targeting serves: the fallthrough, each rule's, both sides of a guarded rollout and an adaptive trigger's serve. An `also` list on an entry adds variations besides those, such as `fraud-decision-agent`'s `jev-choice`, which serves no one yet. A `variations` list on an entry overrides all that, and `--variation` picks one, whether targeting serves it or not. A variation on a TypeSafe model config is Jev: it's asked through the store's own client (`lib/jev.ts`, through `scripts/jev-decision.mjs`) with `TYPESAFE_API_KEY` instead of Bedrock, its answer is filled in as the store's route fills it in, and it's scored by the same judges and checks. Without the key it's skipped, and the summary says so. The summary says what serves each variation it evaluated, and lists any that targeting serves but an override left out under **Served but not evaluated**. Every judged row is also scored by each judge's companion in `JUDGE_COMPANIONS`, the same rubric on another vendor's model, so a judge's quirks can be told from a real problem in the reply. The judge alone decides the row: a companion is held to a threshold of 0 in LaunchDarkly and its low scores aren't listed. **Rows each judge passed** compares the two, with the rows each passed at the judge's threshold and **Same verdict**, the rows both passed or both failed out of those both scored. A project built before the companions were added doesn't have them, so they're skipped and the summary says so. **Rows each scorer and judge passed** lists every criterion a run scored, by dataset and kind: a `scorer`, one of `CI_EVALS`'s code checks; a `judge`, passing a row at its threshold of 0.7; or a `statement`, one of the `case-note-quality` optimization's acceptance statements at its own threshold. Companions aren't in it, since **Rows each judge passed** already compares them with their judges. Its **Same verdict as** compares a scorer with a criterion that checks what it does, over the rows both scored: `decision-matches-points` with the Decision Policy judge, `case-note-covers-the-case` with `case-note-quality-1`, the statement about the note's structure (the second, that every fact is grounded, is a different requirement), and `stylist-reply-usable` with nothing, since the stylist's judges score the note. `demo-summary-names-decision`, the deliberately weak check, runs on `fraud-decision-agent` for comparison only: it's in its own **Comparison only** table, held to 0 in LaunchDarkly so it never fails a row, and its failures aren't listed. Each row's verdicts are kept in `--json-out` and the baseline, and each count says how it changed from `main`'s. The results are advisory: they're scores to read, not a pass or fail.

The Library's dataset is the one evaluated, every row of it. The files in `datasets/` only seed a new project, under the keys in `DATASETS`; after that the dataset grows in LaunchDarkly, from rows saved from traces and edits made there, and each run reads it as it is then. A change to a seed file isn't evaluated until its rows are added to the dataset in the project too. A run with `--changed BASE`, as the workflow's pull request and push runs are, lists the seed files committed since `BASE` under **Seed files changed**; a run without it, or an edit not yet committed, gets no such note. `--inline` runs a seed file's rows instead, to try such a change first; those runs never update the baseline. A code check that's missing what it reads from a row, the metadata `expected_decision` (and `risk_points` for `decision-matches-points`), or the variables `product_facts` and `catalog` for `stylist-reply-usable`, leaves the row to the judges: it scores 1, so it fails nothing in LaunchDarkly, and the summary counts it as not graded. A row saved from a trace usually has none of them. The judges then get the row's input as it is, without what the store adds to it, and the summary names such a row by a hash of its input rather than by its text, since the summary is public. Jev needs a row's `risk_points`, so a row without them is an error for `jev-choice`.

Before any model call it checks each seed file: two rows with the same input and variables, or a line with a character outside ASCII (write those as JSON escapes), stop the run, and a row of 4,000 characters or more is listed as a warning, since LaunchDarkly's upload screen may show it as empty.

The Swag Assistant is evaluated twice. On `swag_assistant.jsonl` it's handed what its tools returned, as in its playground. On `swag_assistant_tools.jsonl` it calls them: `swag_tools.py` gives it stand-ins for its four tools that answer from the store's real ones (`lib/swagAssistantTools.ts`, run on Node through `scripts/swag-tools.mjs`) as the row's `metadata.shopper`, so a member sees member prices. The AI SDK records each call, the Accuracy, Relevance and Coherence judges see what the tools returned, and the CI Tool Use judge (`togglewear-ci-tool-use-judge`, attached to no variation) scores whether it called the right tools with the right arguments against the row's `expected_tools`, including the control rows that need none. The summary's Tools column says which runs had tools. `python swag_tools.py` checks the stand-ins against the real tools, with no credentials, and the workflow runs it first. Both need Node 22.18 or later.

```bash
cd .github/workflows/demo_provisioning_scripts
pip install -r requirements-ci-eval.txt     # its own: the AI SDK 1.0.0, for its evaluations API
python ci_eval.py --config fraud-decision-agent
python ci_eval.py --config fraud-decision-agent --inline   # the seed file's rows, not the Library's
python ci_eval.py --config fraud-decision-agent \
    --replace "- 70 points or more: decline" "- 95 points or more: decline"   # try a prompt change
```

It needs `LD_API_KEY`, `LD_PROJECT_KEY` and `LD_SDK_KEY` in `.env` for the demo project built from `demo_resources.py`, and AWS credentials that can invoke the store's Bedrock models. `jev-choice` also needs `TYPESAFE_API_KEY`, and the project to have the variation, since the AI SDK reads each variation it runs from the project before generating. The evals run against that project: they only read its judges, but every run adds an evaluation to its list. The judges come from the project, not from the branch, so a PR that changes a judge needs the judge added or updated in the project as `demo_resources.py` defines it before its evals can use it, as #51 did by updating each judge's variation in place. A judge the project doesn't have yet is left out of its target, which runs on without it, and the summary lists it under **Judges missing from the project**; its companions are left out with it, the run is marked as failed so that's seen, a `--baseline-out` keeps the target's previous result, and the other judges and targets still run. `--json-out` keeps every listed answer and the judge's full reasoning, which is how to tell a judge's mistake from the agent's.

The **Offline Evals** workflow (`evals.yml`) runs the same thing: by hand from the Actions tab, and, once the repository variable `EVALS_ON_CHANGES` is `true`, on pull requests and pushes to `main` that change a config, judge, snippet or seed file it covers, or the code the Swag Assistant's stand-in tools or the Jev variation answer from, and every night in full. Each run compares itself with `main`'s last result. Its credentials, all in the `evals` environment, are listed at the top of the workflow, and must never be the build's: a pull request runs the branch's code. It doesn't go through `authorize.yaml`: anyone with write access to the repository can start it, and its credentials reach the demo project and Bedrock.

**Changing a code check.** The evals' code checks are in `code_checks.py`, and `lib/codeChecks.ts` runs the same checks on live replies while flag 15 serves true. Change both, add a case to `code_check_cases.json`, and run both against it. Neither needs credentials:

```bash
python .github/workflows/demo_provisioning_scripts/check_code_checks.py
node --no-warnings --test scripts/code-checks.test.mjs
```

**Changing the fraud rules.** The thresholds are in `lib/fraudAgent.ts`: review at 40 points, decline at 70, and 45 points each for a total over $800 or five of one item. When you change them, also update:

- The Payment Risk description in `demo_resources.py`.
- The Order Decision and Case Note datasets.
- The two optimizations.
- The table in this README.

**Deploying a change.** Push to `main`, then run **Redeploy** for your environment, or with `all` for every environment. It keeps the LaunchDarkly project and takes a few minutes. Run **Rebuild** instead when the change is to `demo_resources.py`, since only a rebuild makes the project again. The workflows build from the branch they are run on.

## Troubleshooting

**Playground or evaluation rows show Error.** The Claude models in Playgrounds use the LaunchDarkly account's Anthropic connection, and the evaluation judge is Claude too, so an Anthropic billing or credit problem shows up as errors on every row, including the GPT ones. The store itself is unaffected, since it calls Claude through Bedrock.

**The Swag Assistant gives scripted replies.** The Swag Assistant AI Config is switched off, or the server can't reach LaunchDarkly. Check the config, then the server's `LD_SDK_KEY`.

**The AI features say they couldn't answer.** The server can't call Bedrock, which almost always means it has no AWS credentials. On a laptop, check that your AWS CLI profile is signed in. In a new demo environment, the pod probably started before EKS applied its Pod Identity association; run Rebuild.

**`run_optimization.py` says the agent "has no instructions configured".** The SDK key in `.env` isn't valid for the project, so the SDK can't read the agent. Copy the production SDK key from the project's settings.

**A guarded-release generator says it is waiting.** It needs the rollout started first. The generator's description in the Cmd+K panel says exactly what to set up.

**A trigger hasn't fired.** The alerts check once a minute, so allow about two minutes after the errors start.

## Security

This repository and its Actions logs are **public**.

- Never put a key, token, webhook URL or account ID in code, in a workflow's `echo`, or in a workflow expression that ends up in a printed script.
- Secrets from GitHub are masked automatically. Anything else a workflow generates or receives as an input has to be masked with `::add-mask::` before it is used. The Delete workflow's webhook steps show how.
- `.env`, `.env.local` and `.env.production` are git-ignored. Keep them that way.
- Every workflow except the offline evals starts with `authorize.yaml`, which stops the run unless Melanie or Kevin started it, and unless the name it was given is 1 to 30 lowercase letters, digits or hyphens. The Demo Hub starts every user's Create and Rebuild with Melanie's token, so users are unaffected. If the Demo Hub's token is ever replaced with someone else's, add their GitHub account to `authorize.yaml` first.
- **No key is in the image.** The SDK key, the reset key and the demo key reach the pod from the namespace's Kubernetes Secret, written by the workflow. The image holds the client-side ID only, which is public by design. Redeploy rotates all three keys.
- **The AI and demo routes are guarded** (`lib/apiGuard.ts`): the swag assistant, personal stylist, smart search, cart recovery, order review and their feedback routes, and the generators' and Reset demo's POSTs. Each is rate limited per client address and in total, caps its body size and its fields, and wants the store's demo key in an `x-demo-key` header. The browser fetches the key from `/api/demo-key`, so it is the store's identity rather than a visitor's: it stops scanners that hit every store alike and other sites making a visitor's browser call these routes, not a visitor who reads the page. The per-store totals are what cap the Bedrock spend: 40 AI answers a minute across a store, set for one presenter and a couple of followers, with no spend alert behind them. A store without a `DEMO_API_SECRET` answers 503 on these routes rather than serving them open.
- **Every response carries security headers**, set in `next.config.js`: a Content Security Policy that lets scripts load only from the store itself and unpkg (where the developer toolbar fetches its bundle), lets the browser talk only to the store and LaunchDarkly (including the `ld.catamorphic.com` hosts the developer toolbar's own client uses), refuses eval, plugins and other sites' frames (inline scripts stay allowed, because Next inlines Turbopack's per-page chunk list and prerenders most pages, so neither a hash nor a nonce can name it; see `next.config.js`), HSTS, `X-Content-Type-Options: nosniff` and a referrer policy. If a new third-party script or host is added, add it to the policy or the browser blocks it.
- The `x-ld-context` header a route reads the shopper from is accepted up to 4 KB; anything bigger reads as an anonymous shopper.
- The runtime image is Next's standalone output on the current Node LTS, without npm, devDependencies or a shell user: most image scanner findings came from the npm CLI inside the base image, not from the app. The pod runs read-only, without privileges, as a non-root user.
