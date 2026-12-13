# Badger Bot

Agentic AI UW's Discord AI assistant, running on Cloudflare Workers, Durable Objects, R2, and Cloudflare Sandbox.

- Answers questions in `#ask-badge` / `#ask-badger`, its threads, and DMs (strictly read-only everywhere else in the server, enforced at the REST layer).
- Reads live club Handbook pages and personal meeting schedules from the Hub over authenticated requests.
- Syncs Hub teams/roles to Discord managed roles, archives Discord channels into the Hub, and provides execs an isolated Linux sandbox workspace.

## Development

```sh
npm install
node --test tests/*.test.mjs
BADGER_PUBLIC_URL=https://badger-bot.<subdomain>.workers.dev npm run typecheck
```

`BADGER_PUBLIC_URL` (HTTPS, no trailing slash) is never committed; pass it for `dev`, `typecheck`, `build`, and `deploy`.

## Deploy

Nothing deploys automatically on push.

1. `npm run signin` authenticates and writes secrets to `~/.config/badger-bot/secrets.env` (outside the repo).
2. `BADGER_PUBLIC_URL=https://badger-bot.<subdomain>.workers.dev npx cf deploy --containers-rollout none`

All messages, memories, and activity live in Durable Object storage and R2, never in git.
