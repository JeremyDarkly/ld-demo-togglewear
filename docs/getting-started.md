# Getting started

How to get a ToggleWear environment of your own, run the store on a laptop, and fix the problems people usually hit. For the demo itself, see [Demo beats](demo-beats.md).

- [Getting a demo environment](#getting-a-demo-environment)
- [Running locally](#running-locally)
- [Troubleshooting](#troubleshooting)

## Getting a demo environment

Environments are created and managed by GitHub Actions workflows, all started by hand from the **Actions** tab with **Run workflow**. Each takes your username, the part of your LaunchDarkly email before the `@`.

| Workflow | What it does |
|---|---|
| **Create Demo Environment** (`cloud_demo_environment_create.yaml`) | Builds a new environment: a LaunchDarkly project, a container image and a pod, and a DNS record. |
| **Rebuild Demo Environment (Delete + Create)** (`cloud_demo_environment_recreate.yaml`) | Deletes your environment and builds it again from the current code. Use it to pick up changes or to reset a demo that has drifted. |
| **Redeploy Demo Environment (keep project)** (`cloud_demo_environment_redeploy.yaml`) | Rebuilds the image from the current code and rolls the pod, keeping the LaunchDarkly project as it is. Rotates the store's keys on the way. Takes a username, or `all` for every environment, four at a time. For getting a fix onto every environment. |
| **Delete Demo Environment** (`cloud_demo_environment_deprovisioning.yaml`) | Deletes your environment: the LaunchDarkly project, its reset key and code references, the Kubernetes namespace and the DNS record. |
| **Add Code References** (`ld-add-code-references.yaml`) | Refreshes one user's code references by hand. Create and Rebuild already add them. |

A build takes around fifteen minutes, ten of which are the generators filling in experiment and rollout results (see [How provisioning works](developing.md#how-provisioning-works)). When it finishes:

- **Store:** `https://<name>-togglewear.launchdarklydemos.com`
- **LaunchDarkly project:** `<name>-togglewear`, named "ToggleWear Demo - \<name\>"

Everything is suffixed with `-togglewear` so it never collides with the same person's ToggleBank environment, which uses the bare name. Deleting one never touches the other.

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
| `LD_PROJECT_KEY` and `LD_RESET_TOKEN` | Optional, for the Reset demo button: the project's key, and its reset key (see [Resetting after a demo](demo-beats.md#resetting-after-a-demo)) |
| `DEMO_API_SECRET` | Optional in `next dev`, required by `next start`: the key the browser sends to the AI and demo routes (see [Security](../README.md#security)). Any string will do locally |
| `AWS_REGION` | Optional. Defaults to `us-east-1` |
| `TYPESAFE_API_KEY` | Optional. TypeSafe's API key, for the Order Decision agent's Jev variation and the Jev judge (see [AI Configs and agents](demo-beats.md#ai-configs-and-agents)). Without it, that variation's decisions fail and the review falls back to the store's own rules, and the Jev judge records an error and leaves the LLM judges to score |
| `AZURE_FOUNDRY_ENDPOINT` and `AZURE_FOUNDRY_API_KEY` | Optional. The Azure AI Foundry resource and its key, for the Swag Assistant's `azure-foundry` variation (see [Serving from Azure AI Foundry](demo-beats.md#serving-from-azure-ai-foundry)) |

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

## Troubleshooting

**Playground or evaluation rows show Error.** The Claude models in Playgrounds use the LaunchDarkly account's Anthropic connection, and the evaluation judge is Claude too, so an Anthropic billing or credit problem shows up as errors on every row, including the GPT ones. The store itself is unaffected, since it calls Claude through Bedrock.

**The Swag Assistant gives scripted replies.** The Swag Assistant AI Config is switched off, or the server can't reach LaunchDarkly. Check the config, then the server's `LD_SDK_KEY`.

**The AI features say they couldn't answer.** The server can't call Bedrock, which almost always means it has no AWS credentials. On a laptop, check that your AWS CLI profile is signed in. In a new demo environment, the pod probably started before EKS applied its Pod Identity association; run Rebuild.

**`run_optimization.py` says the agent "has no instructions configured".** The SDK key in `.env` isn't valid for the project, so the SDK can't read the agent. Copy the production SDK key from the project's settings.

**A guarded-release generator says it is waiting.** It needs the rollout started first. The generator's description in the Cmd+K panel says exactly what to set up.

**A trigger hasn't fired.** The alerts check once a minute, so allow about two minutes after the errors start.
