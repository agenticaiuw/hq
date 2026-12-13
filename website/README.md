# Agentic AI UW Website

Public website for [agenticaiuw.com](https://agenticaiuw.com) built with SvelteKit, Svelte 5, TypeScript, Tailwind CSS, and GSAP, deployed as static files on Cloudflare Pages.

All site copy, board members, teams, events, partners, and FAQ items are edited in the Hub's Handbook and fetched at build time from `/api/site`.

## Development

Node.js 24 LTS:

```sh
npm ci
npm run dev -- --open
npm run build        # snapshots live Hub text to src/lib/site/content.json -> build/
npm run preview
```

## Deploy

The root GitHub Action (`.github/workflows/website.yml`) builds and deploys to Cloudflare Pages on pushes to `website/`, on Hub Handbook edits (via `GITHUB_DISPATCH_TOKEN`), and nightly. Manual deploy:

```sh
npx wrangler pages deploy build --project-name agenticaiuw --branch main
```

Fonts are self-hosted in `static/fonts/`. `static/_redirects` maps legacy paths and `static/_headers` keeps `*.pages.dev` previews out of search indexes.
