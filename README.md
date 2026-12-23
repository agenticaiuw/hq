# Agentic AI UW

Open-source operating system for [Agentic AI UW](https://agenticaiuw.com) — member Hub, public website, Discord AI bot, and iOS app — running on Cloudflare Workers, D1, R2, Durable Objects, and Pages.

| Folder | What it is | Stack | Live |
| --- | --- | --- | --- |
| [`hub/`](hub/) | All-in-one club workspace: meetings (WebRTC video + live voting/asks), tasks, multi-tab docs, knowledge base, decisions, shared email, Outreach/Grants, Discord/GitHub sync, and MCP server | SvelteKit · Cloudflare Workers · D1 · R2 · Durable Objects · Workers AI | [hub.agenticaiuw.com](https://hub.agenticaiuw.com) |
| [`website/`](website/) | Public club website, statically built from live Hub Handbook data | SvelteKit · Tailwind · Cloudflare Pages | [agenticaiuw.com](https://agenticaiuw.com) |
| [`badger-bot/`](badger-bot/) | Discord AI assistant backed by Hub Handbook/Meetings, Durable Objects memory, and a Cloudflare Sandbox workspace | Cloudflare Workers · Durable Objects · Sandbox | Club Discord |
| [`ios/`](ios/) | Native iPhone app syncing Hub tasks to Apple Reminders and meetings to Calendar | SwiftUI · EventKit | Xcode |

## Quickstart

Each folder is a standalone project (Node.js 24+). To run the Hub locally with an in-memory/local D1 database:

```sh
cd hub
npm install
npm run db:migrate:local
npm run dev        # http://localhost:8787 (emails logged locally, no external keys required)
npm test           # 189 unit + property-based invariant tests
```

See [`hub/README.md`](hub/README.md), [`website/README.md`](website/README.md), [`badger-bot/README.md`](badger-bot/README.md), and [`ios/README.md`](ios/README.md) for deployment and self-hosting configuration.

## Privacy & License

Live club data lives in D1/R2/Durable Objects, never in this repository. All secrets are stored via `wrangler secret` or ignored local `.dev.vars` / `.env` files. Licensed under [MIT](LICENSE).
