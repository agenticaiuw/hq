# Agentic AI UW Hub

All-in-one club workspace running on Cloudflare Workers, D1, R2, Durable Objects, Workers AI, and Email Routing ([hub.agenticaiuw.com](https://hub.agenticaiuw.com)).

## What's inside

- **Meetings & Events**: live agendas, embedded Ask/Vote blocks, WebRTC calls (`MeetingRoom` DO), QR check-in, recurring series, and summary-to-decisions sync.
- **Tasks & Team Boards**: team-scoped individual tasks and shared team cards, smart 3-email reminder cadence (assigned, pre-deadline, overdue), and one-click signed `Mark done` links.
- **Knowledge Base & Decisions**: multi-tab rich docs, signed commit history, majority-vote governance (`Yes / Refine / No`), and public Handbook fields that drive `agenticaiuw.com`.
- **Shared Email (`/email`) & Outreach/Grants**: threaded `@agenticaiuw.com` inbox via Cloudflare Email Routing/Sending, scheduled sends, and Business team Outreach/Grants.
- **Integrations & MCP (`/mcp`)**: Discord role sync & channel archive, GitHub org/PR/code mirror, semantic search (`@cf/google/embeddinggemma-300m`), and Streamable HTTP MCP server for agents.

Sign-in uses emailed 6-digit codes or passkeys (WebAuthn). Exec teams, exec meetings, private Discord channels, private GitHub repos, and shared email are strictly role-gated.

## Development

```sh
npm install
npm run db:migrate:local
npm run dev        # http://localhost:8787 (emails logged locally)
npm test           # unit + property-based tests (node:sqlite)
npm run check      # SvelteKit / TypeScript check
npm run build
```

## Self-hosting / Deploy

1. Update `wrangler.jsonc` with your D1 `database_id`, R2 bucket names, domain (`APP_URL`, `MAIL_FROM`), and bootstrap `ADMIN_EMAILS`.
2. Set Worker secrets (`npx wrangler secret put ...`): `APP_SECRET`, `BADGER_TOKEN` (optional), `GITHUB_DISPATCH_TOKEN` (optional, for website rebuilds), `GITHUB_TOKEN` / `GITHUB_WEBHOOK_SECRET` (optional).
3. Apply migrations in `migrations/` (`npx wrangler d1 execute <db> --remote --file=migrations/<file>.sql`) and deploy with `npm run deploy`.
4. Optional: enable Cloudflare Email Sending and catch-all Email Routing to this Worker for `/email`.
