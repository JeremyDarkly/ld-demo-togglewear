# ToggleWear

ToggleWear is LaunchDarkly's retail demo: an online store selling LaunchDarkly swag and tech gear, built so a user can walk a customer through LaunchDarkly one capability at a time. Every feature in the store is behind a flag or an AI Config, and every LaunchDarkly resource the demo needs is created by code in this repo, so each user's environment is identical and can be rebuilt from scratch in about fifteen minutes.

It replaces ToggleBank (ld-core-demo) as the core demo. Where ToggleBank covers five industries, ToggleWear covers one, in depth.

- **Storefront:** Next.js 16 (pages router), React 19, Tailwind CSS 3
- **LaunchDarkly:** React client SDK, Node server SDK, AI SDK, Observability and Session Replay
- **AI:** Amazon Bedrock through LangChain (Claude Sonnet 4.6, Claude Haiku 4.5, Claude Opus 5.5 and Amazon Nova 2 Lite)
- **Hosting:** one pod per user on the shared EKS cluster, at `https://<name>-togglewear.launchdarklydemos.com`

## Documentation

| Document | For | What is in it |
|---|---|---|
| [Getting started](docs/getting-started.md) | Anyone setting up | Getting a demo environment, running the store locally, troubleshooting |
| [Demo beats](docs/demo-beats.md) | Presenters | The shoppers, each flag and AI Config and how to show it, the AgentCore demo script, the Cmd+K generator, Observability, Under the hood, and resetting after a demo |
| [Developing ToggleWear](docs/developing.md) | Contributors | How provisioning works, the repository layout, and making changes, including the offline evals |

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
