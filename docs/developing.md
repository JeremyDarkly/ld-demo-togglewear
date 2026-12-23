# Developing ToggleWear

How an environment is built, where things are in the repository, and how to change the store, its LaunchDarkly resources and its agents. To set up first, see [Getting started](getting-started.md).

- [How provisioning works](#how-provisioning-works)
- [Repository layout](#repository-layout)
- [Making changes](#making-changes)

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
├── docs/
│   ├── getting-started.md    Getting an environment, running locally, troubleshooting
│   ├── demo-beats.md         The demo, beat by beat
│   ├── developing.md         This page
│   └── api_endpoint_usage.csv  Which LaunchDarkly REST endpoints the build calls
├── ops/                      Runbooks for the cluster
│   └── ingress-nginx-remediation.md  Upgrading or replacing the cluster's ingress controller
├── .github/actions/setup-kubectl/  Installs pinned, checksum-checked kubectl for the workflows
└── .github/workflows/
    ├── cloud_demo_environment_*.yaml   The environment workflows (see Getting started)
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
- The Order Review table in [Demo beats](demo-beats.md#ai-configs-and-agents).

**Deploying a change.** Push to `main`, then run **Redeploy** for your environment, or with `all` for every environment. It keeps the LaunchDarkly project and takes a few minutes. Run **Rebuild** instead when the change is to `demo_resources.py`, since only a rebuild makes the project again. The workflows build from the branch they are run on.
