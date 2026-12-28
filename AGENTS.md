# AGENTS.md

Instructions in this file apply to the entire repository unless a closer nested `AGENTS.md` overrides them.

## Project Overview

- This repo is a pnpm + Turborepo monorepo with:
  - `frontend/`: Next.js App Router portfolio and AMA chat runtime
  - `frontend/evals/ama/`: live-model AMA evaluation suite, fixtures, and reports
  - `training/`: local Node + Python (`uv`) AMA behavioral-distillation, dataset export, serving verification, and release-promotion pipeline
- `about`, `career`, and `projects` content is loaded from Vercel Edge Config key `siteContent` to power the AMA homepage (`/`) intro and the `get_public_site_content` tool; legacy `/ama`, `/career`, and `/projects` routes permanently redirect (`308`) to `/`.
- Blog content (`/blog` and `/blog/[slug]`) is loaded from private Vercel Blob storage using `BLOB_BLOG_PREFIX`.
- AMA chat is implemented in Next.js API routes using AI SDK Agents.
- Resume context for chat is loaded from private Vercel Blob storage.
- Additional AMA context is loaded from private Vercel Blob storage under two hard-coded prefixes: `work/` (work-related docs) and `personal/` (side-project docs).

## Setup Commands

Install dependencies:

```bash
pnpm install
```

Start development server:

```bash
pnpm dev
```

Build:

```bash
pnpm build
```

Lint:

```bash
pnpm lint
```

Typecheck:

```bash
pnpm typecheck
```

Format check:

```bash
pnpm format:check
```

Test (unit tests across workspaces via Turborepo):

```bash
pnpm test
```

Browser tests (Playwright):

```bash
pnpm --filter frontend test:browser
```

Python training tests (offline):

```bash
uv run --project training --group dev python -m pytest training/tests
```

## Environment Variables

Configure these for local (`frontend/.env.local`, see `frontend/.env.example`) and production:

- `AI_GATEWAY_API_KEY`
- `AMA_CHAT_MODEL` (default: `openai/gpt-5-mini`)
- `AMA_MAX_OUTPUT_TOKENS` (positive integer; defaults to `1536`, recorded in `frontend/lib/ama-defaults.json`)
- `AMA_CHAT_PROVIDERS` (optional: `openai` or `vertex,anthropic`; leave unset for AI Gateway auto-routing)
- `AMA_INFERENCE_BASE_URL` (optional: OpenAI-compatible endpoint for a fine-tuned deployment, e.g. Tinker's `.../oai/api/v1` or Modal's `https://<app>.modal.direct/v1`; when set, it replaces AI Gateway routing)
- `AMA_INFERENCE_API_KEY` (optional: bearer token for the inference endpoint)
- `AMA_INFERENCE_HEADERS` (optional: JSON object of extra request headers, for endpoints whose auth is not Bearer-shaped — e.g. Modal proxy auth `{"Modal-Key":"wk-...","Modal-Secret":"ws-..."}`)
- `AMA_DEPLOYMENT_MODEL` (required with `AMA_INFERENCE_BASE_URL`: the served model id, e.g. `ama`, `ama-artifact-<hash>`, or a `tinker://.../sampler_weights/final` checkpoint path)
- `AMA_INFERENCE_REASONING_EFFORT` (optional: `none`..`xhigh` or a float in `[0, 0.99]`; must match the effort the checkpoint was trained with)
- `DATABASE_URL` (Vercel-injected Neon connection string used for AMA trace persistence and training snapshot export)
- `AMA_TRACE_LOGGING_ENABLED` (optional; set to `0` to disable trace writes)
- `EDGE_CONFIG`
- `BLOB_READ_WRITE_TOKEN`
- `BLOB_BLOG_PREFIX`
- `BLOB_RESUME_PATH`

Do not commit any `.env*` files (except committed `.env.example` / `env.example` templates).

## Code Style

- TypeScript strict mode
- Single quotes
- No semicolons
- Prettier + ESLint

Run `pnpm lint`, `pnpm typecheck`, and `pnpm format:check` before committing.

## Testing

- Frontend unit tests use Vitest + React Testing Library in `frontend/tests`.
- Browser E2E tests use Playwright (`pnpm --filter frontend test:browser`).
- Live-model AMA evals live in `frontend/evals/ama/` (`pnpm --filter frontend eval:ama`).
- Training exporter tests use Node's test runner (`training/export/*.test.mjs`, included in `pnpm test`), and training Python tests use `pytest` (`training/tests`).
- Add tests for chat route behavior, blob resume retrieval behavior, and AMA UI behavior when changing chat flow.

## Development Workflow

1. `pnpm install`
2. `pnpm dev`
3. Make changes in `frontend/` (or `training/` for distillation/serving tooling)
4. `pnpm lint && pnpm typecheck && pnpm format:check && pnpm test && pnpm build`
5. `pnpm --filter frontend test:browser` (when changing UI or chat transport behavior)

## Agent Notes

- Root instructions apply by default.
- Nested `AGENTS.md` files take precedence for files under their directories.
- Keep the portfolio/chat runtime frontend-only; do not add backend/infra service dependencies to `frontend/` without explicit user request.
