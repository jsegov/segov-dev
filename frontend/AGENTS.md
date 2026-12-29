# AGENTS.md

Instructions in this file apply to everything under `frontend/`.

## Frontend Overview

- Next.js 15 App Router app with TypeScript and Tailwind CSS.
- `about`, `career`, and `projects` content comes from Vercel Edge Config key `siteContent` to power the AMA homepage (`/`) intro (with static fallback in `frontend/lib/ama-intro.ts`) and the `get_public_site_content` tool; legacy `/ama`, `/career`, and `/projects` routes permanently redirect (`308`) to `/`.
- Blog content (`/blog` and `/blog/[slug]`) comes from private Vercel Blob storage using `BLOB_BLOG_PREFIX`.
- Additional AMA context comes from private Vercel Blob storage under two hard-coded prefixes: `work/` (work docs) and `personal/` (side-project docs).
- AMA chat is frontend-only:
  - API routes:
    - `frontend/app/api/chat/route.ts` (`POST /api/chat`)
    - `frontend/app/api/chat/wake/route.ts` (`POST /api/chat/wake` — server-side pre-warm ping for scale-to-zero inference endpoints)
  - Agent & retrieval libs:
    - `frontend/lib/ama-agent.ts` (agent orchestration, instructions, tools)
    - `frontend/lib/ama-source-policy.ts` (per-request source planning & retrieval status classification)
    - `frontend/lib/resume-context.ts` (resume loader)
    - `frontend/lib/ama-context.ts` (`searchWorkContextFromBlob`, `searchPersonalContextFromBlob`)
  - Model, reliability, wake, defaults & trace libs:
    - `frontend/lib/ama-defaults.json` (committed runtime defaults such as `maxOutputTokens`)
    - `frontend/lib/ama-model-config.ts` (AI Gateway vs. OpenAI-compatible inference model/provider/header resolution)
    - `frontend/lib/ama-model-reliability.ts` (empty-completion semantic retry middleware)
    - `frontend/lib/ama-wake.ts` (endpoint wake-ahead and readiness polling)
    - `frontend/lib/ama-traces.ts` (best-effort Neon Postgres trace collection and persistence)

## Chat Architecture Rules

- Use AI SDK Agents (`ToolLoopAgent`) for chat orchestration.
- Use `createAgentUIStreamResponse` for `/api/chat` streaming responses.
- Keep the AMA homepage (`/`, `frontend/components/ama/ama-workspace.tsx`) on `useChat` with `DefaultChatTransport`.
- Resume context must come from private Blob via `BLOB_RESUME_PATH`.
- Work context must come from private Blob under the hard-coded `work/` prefix; personal/side-project context from the hard-coded `personal/` prefix. Do not reintroduce an env var for these.
- Do not reintroduce backend proxy, Cloud Run, WIF, MCP, or vLLM coupling in the frontend app (optional fine-tuned endpoints plug in strictly through the OpenAI-compatible `AMA_INFERENCE_*` seam).

## UX Rules

- Preserve the hybrid `Geist` + `JetBrains Mono` terminal-inspired AMA and site visual style unless requested otherwise.
- Keep assistant responses concise and terminal-friendly, using limited Markdown rendered via `react-markdown` + `remark-gfm` (`frontend/components/ama/ama-markdown.tsx`) with short headings, bullets, bold text, links (rendering safe GitHub links as inline monospace pills), and inline/fenced code; images and raw HTML are disallowed.

## Testing

- Run:
  - `pnpm --filter frontend lint` (or `pnpm lint`)
  - `pnpm --filter frontend typecheck` (or `pnpm typecheck`)
  - `pnpm --filter frontend format:check` (or `pnpm format:check`)
  - `pnpm --filter frontend test` (or `pnpm test`)
  - `pnpm --filter frontend build` (or `pnpm build`)
  - `pnpm --filter frontend test:browser` (Playwright browser tests)
  - `pnpm --filter frontend eval:ama` (live-model AMA eval suite in `frontend/evals/ama/`, requires credentials)
- Add/update tests when changing:
  - `/api/chat` or `/api/chat/wake` route behavior
  - blob resume or work/personal context retrieval logic
  - AMA chat UI interaction behavior

## Environment Variables

See `frontend/.env.example` for copyable placeholders:

- `AI_GATEWAY_API_KEY`
- `AMA_CHAT_MODEL` (default: `openai/gpt-5-mini`)
- `AMA_MAX_OUTPUT_TOKENS` (positive integer; defaults to `1536`, recorded in `frontend/lib/ama-defaults.json`)
- `AMA_CHAT_PROVIDERS` (optional: `openai` or `vertex,anthropic`; provider slugs must match the selected model, leave unset for AI Gateway auto-routing)
- `AMA_INFERENCE_BASE_URL` (optional: OpenAI-compatible endpoint for a fine-tuned deployment, e.g. Tinker's `.../oai/api/v1` or Modal's `https://<app>.modal.direct/v1`; when set, it replaces AI Gateway routing)
- `AMA_INFERENCE_API_KEY` (optional: bearer token for the inference endpoint)
- `AMA_INFERENCE_HEADERS` (optional: JSON object of extra request headers, for endpoints whose auth is not Bearer-shaped — e.g. Modal proxy auth `{"Modal-Key":"wk-...","Modal-Secret":"ws-..."}`)
- `AMA_DEPLOYMENT_MODEL` (required with `AMA_INFERENCE_BASE_URL`: the served model id, e.g. `ama`, `ama-artifact-<hash>`, or a `tinker://.../sampler_weights/final` checkpoint path)
- `AMA_INFERENCE_REASONING_EFFORT` (optional: `none`..`xhigh` or a float in `[0, 0.99]`; must match the effort the checkpoint was trained with)
- `DATABASE_URL` (Vercel-injected Neon connection string used for AMA trace persistence)
- `AMA_TRACE_LOGGING_ENABLED` (optional; set to `0` to disable trace writes)
- `EDGE_CONFIG`
- `BLOB_READ_WRITE_TOKEN`
- `BLOB_BLOG_PREFIX`
- `BLOB_RESUME_PATH`
