# Stage 2 — Serve the fine-tuned Qwen on Modal + vLLM

Serves **our fine-tune**. For Qwen3.5-4B this means the **merged model**, not a
runtime LoRA adapter — see the box below. vLLM loads the merged standalone model
normally; every delta (including the linear-attention projections) is baked in.

> ### Why merged, not LoRA-on-base (load-bearing)
>
> Qwen3.5-4B is a **3:1 hybrid**: 8 of 32 layers are full attention
> (`q/k/v/o_proj`); the other **24 (75%) are linear attention** using a **fused**
> `in_proj_qkv`. Tinker trains **split** `in_proj_q/k/v` adapters. vLLM's LoRA
> path only recognizes the fused name, so as a runtime `--lora-modules` adapter
> it would **silently ignore** our `in_proj_q/k/v` (and `embed_tokens`) deltas
> and serve near-**base** behavior on ~75% of layers (vLLM warns-and-ignores
> unknown modules; it does not error). The merged export fuses the split deltas
> into `in_proj_qkv` at the right Q‖K‖V offsets (cookbook `_merge_qwen3_5.py`),
> so nothing is dropped. Runtime LoRA remains valid for models without this
> fused-projection mismatch; it is simply wrong here.

## 0. Select an explicit candidate

Use a candidate ID from the versioned `data/checkpoints.json` registry. Its
`checkpoint_path` must be an actual `sampler_weights/` checkpoint recorded by
training. `latest_training_state` is for resumption; it never implies release
readiness. Legacy state-only entries require a new run with verified ancestry
(or a fresh-base run) before they can become promotion candidates.

Install the pinned local CLI and tests with `uv sync --frozen --group dev` from
`training/`. The commands below stage or deploy only when explicitly run;
automatic checkpoint promotion does not run them.

## 1. Export an immutable merged candidate (needs `TINKER_API_KEY`)

```bash
cd training
uv run --no-sync python -m ama_training.export_adapter \
    preset=qwen3.5-4b candidate=CANDIDATE_ID merged=true \
    output=data/models/CANDIDATE_ID
# A standalone model plus artifact-manifest.json binding every file to the candidate.
```

An explicit `checkpoint=tinker://.../sampler_weights/...` can be used for an
exploratory export, but an unbound export cannot pass promotion. Existing output
directories are rejected. Keep reports outside the model directory and preserve
`artifact-manifest.json` when uploading. Do not edit, re-shard, or add files to a
sealed artifact: boot and verification reject file-set or content changes.

Two operational gotchas (both handled/expected, noted so they don't alarm):

- **Flaky first archive build.** Tinker builds the downloadable archive
  server-side on first request; that build can take several minutes and time
  out the client ("Creating checkpoint archive … still running" then "Failed to
  get download URL"). This does NOT mean the checkpoint is missing — each attempt
  advances the build until it caches. `export_adapter` retries with backoff
  (5×20s); a manual re-run also works once the archive is warm. Liveness is
  independently confirmable with `create_sampling_client(model_path=…/sampler_weights/final)`.
- **Base weights download.** The merge pulls the ~9.3 GB base model from HF (to
  fuse the deltas into base weights); unauthenticated HF is rate-limited and slow.
  Set `HF_TOKEN` to speed it up. Cached under `~/.cache/huggingface`, so one-time.
  The merge itself needs enough RAM to hold the model (fits on a 16 GB+ machine;
  it can also run on Modal if local RAM is short).
- **Telemetry hang.** Tinker's async telemetry can hit a retry storm (422 on a
  malformed session_id) that starves the download's event loop and hangs the
  export at 0% CPU. `export_adapter` defaults `TINKER_TELEMETRY=0` to avoid it;
  if you invoke the SDK directly, set that env var yourself.

The ~292 MB PEFT adapter (`merged=false`) remains available for exploratory
exports and reuse on other models. Qwen3.5 defaults to the merged export.

## 2. Stage the merged model into a Modal Volume

```bash
uv run --no-sync modal volume create ama-merged
uv run --no-sync modal volume put ama-merged ./data/models/CANDIDATE_ID /qwen
uv run --no-sync modal volume put ama-merged deploy/chat_template_parity.jinja /chat_template_parity.jinja
```

**Slow-uplink gotchas (all hit for real on a ~900KB/s residential uplink):**

- **Large shards can exceed upload deadlines.** Presigned upload URLs and the
  client's per-file timeout may expire on a slow connection. Use a sufficiently
  fast connection for the exported shards. Re-sharding an already sealed artifact
  invalidates its identity and all evidence; do not regenerate a hash manually to
  bypass this check.
- **Retries are cheap:** blobs are content-addressed server-side, so shards
  that completed in a failed attempt are skipped on the next one. Wrap the
  upload in a retry loop and let it converge; nothing commits to the volume
  until the whole batch succeeds.
- Run the upload under `caffeinate` (macOS) — lid-close killed one attempt.

## 3. Deploy

```bash
uv run --no-sync modal deploy deploy/modal_app.py     # `deploy`, not `run` (snapshots/URL need deploy)
```

Prime the deployed endpoint immediately after every deploy, before sending
preview or production traffic to it. The primer makes an authenticated, real
chat-completion request with a 10-minute startup budget. It retries Modal's
documented scale-to-zero `503` response and client-side request timeouts, but
fails immediately for auth, configuration, and other network/HTTP errors:

```bash
export AMA_INFERENCE_BASE_URL=https://<deployed-app-server>.modal.direct/v1
export AMA_DEPLOYMENT_MODEL=ama
export AMA_INFERENCE_HEADERS='{"Modal-Key":"wk-…","Modal-Secret":"ws-…"}'
uv run --no-sync python deploy/prime_modal.py
```

The first successful run proves that the snapshot-building cold boot finished
and that vLLM can generate a non-empty completion. For Modal's recommended
2–3-snapshot coverage, stop the active server container in the Modal dashboard
and rerun the primer for two more cold boots. Then stop it once more, rerun the
primer, and record that restore time as the deployment's scale-to-zero gate.
This keeps `min_containers=0`; do not change the application to an always-on
worker just to pass the gate.

### Cold starts — GPU memory snapshots + vLLM sleep mode + baked caches

The app scales to zero (`min_containers=0`) and combines Modal GPU memory
snapshots, image-baked compile/Triton caches, and vLLM Level-1 `/sleep`: at
image build time (`Image.run_function`), `vllm_image` pre-warms
`torch.compile`, TorchInductor, and Triton/FLA kernels into `/opt/ama-cache/*`;
at `@modal.enter(snap=True)`, `_stage_baked_caches()` copies those caches into
local `/tmp/*`, boots vLLM, warms plain + structured-output (`json_schema`) +
tool-calling paths, and calls `POST /sleep?level=1` (~8 GiB offloaded to CPU
RAM, warmup KV discarded) before snapshot capture. On restore, `@modal.enter(snap=False)`
wakes the engine in `~0.5s`. Measured benchmarks (Qwen3.5-4B, 32k context):

- **Baseline L4 (`v6`, unset `cpu`/`memory`, RW cache Volume):** cold-build
  `411.9s` (`~464s` E2E, including `121s` FlashInfer `nvcc` sampler JIT and
  `174s` compile/warmup on `cpu=0.125`), steady restore `9.24–32.67s` E2E
  (`18.49s` median), `28.8 tok/s` warm decode.
- **Optimized L4 (`L3`, `cpu=8.0`, image-baked caches, `VLLM_USE_FLASHINFER_SAMPLER=0`,
  `read_only=True` `ama-merged`):** cold-build `81.2s` (`5.1x` faster),
  steady restore `6.81–23.11s` (`10.99s` median on `/health`-first polling),
  `28.8 tok/s` warm decode.
- **Winning A10 (`G3`, `gpu="A10"`, `cpu=8.0`, `memory=24576`, image-baked caches,
  Level-1 sleep):** cold-build `53.7s` (`104–115s` E2E, `7.7x` faster server
  build), steady restore **`6.46–11.80s` E2E (`8.18s` median, `0.46–0.61s` wake)**,
  and **`51.8 tok/s` warm decode** (1.8x faster than L4, matching L40S steady
  restore `7.40–10.39s` at half the hourly rate).
- **Level-2 sleep (`/sleep?level=2` + `reload_weights`)** shrank snapshot capture
  (`15.6s` vs `40–44s`), but 9P `reload_weights` (`2.7–5.2s`) made restores
  slower end-to-end (`8.76–17.81s` on A10) than Level-1 (`~0.5s` CPU→GPU wake).

Design points:

- **No `--enforce-eager`.** Compile + CUDA-graph cost is paid at image/snapshot
  build; eager mode costs ~3x decode throughput on a small model.
- **Image-baked caches + `/tmp`, no RW cache Volume.** RW Volumes use async
  background commits and can trigger silent 9P `vfs.CompleteRestore()` snapshot
  fallbacks. `ama-merged` is mounted `read_only=True` and caches live in `/opt/ama-cache`
  → `/tmp`.
- **`VLLM_USE_FLASHINFER_SAMPLER=0`.** Eliminates an ~83–121s cold-boot `nvcc`/`ninja`
  JIT compile for FlashInfer's sampler (attention still uses FlashAttention v2
  and GDN still uses Triton/FLA).
- **`min_containers=0`.** The service remains scale-to-zero; snapshots reduce
  restoration work without paying for an always-on GPU.
- **`scaledown_window=600`.** The 60s default is chat-hostile — a visitor who
  pauses two minutes to read an answer eats a mid-conversation cold start.
  10 idle minutes on an A10 costs pennies at personal-site traffic.
- **First 1–3 cold boots per worker SKU after EVERY deploy build snapshots** —
  don't judge steady-state latency until each host SKU has a captured snapshot.
- **Wake-ahead:** the chat UI fires a fire-and-forget `POST /api/chat/wake` on
  mount; the Next.js route (server-side, so it can hold the proxy-auth headers)
  pings `<base>/models`, booting the container while the visitor types their
  first message. `@app.server` returns a retryable 503 while a container is
  restoring; if the visitor submits before it is ready, the chat route polls
  that state and bounded client timeouts with backoff capped at 1s, sharing one
  285-second budget between readiness and generation. The AI SDK's own model-call
  retries are disabled on this path so a single cold worker does not receive three
  duplicate completion requests. No silent fallback to a gateway model —
  substituting a different model while ours warms would defeat the point of
  serving the fine-tune.

Endpoint is exposed with `@app.server` and its authenticated default
(`unauthenticated=False`): Modal's edge rejects unauthenticated requests before
a container starts, so random traffic never pays a GPU cold start. Proxy auth
is **not Bearer** — it requires `Modal-Key` / `Modal-Secret` HTTP headers
(create a proxy-auth token pair in the Modal dashboard under Settings → Proxy
Auth Tokens). The AI SDK reuses the existing `AMA_INFERENCE_BASE_URL` seam,
sending those headers via `AMA_INFERENCE_HEADERS`. Use the `.modal.direct` URL
printed by `modal deploy` and append `/v1`:

```
AMA_INFERENCE_BASE_URL = https://<deployed-app-server>.modal.direct/v1
AMA_DEPLOYMENT_MODEL   = ama
AMA_INFERENCE_HEADERS  = {"Modal-Key":"wk-…","Modal-Secret":"ws-…"}
```

(`AMA_INFERENCE_API_KEY` stays unset for Modal — it sends `Authorization:
Bearer`, which Modal proxy auth ignores; it remains the right variable for
Bearer-style endpoints like Tinker's OAI service or vLLM `--api-key`.)

## Deploy gates — each proves we serve the fine-tune faithfully

1. **Merge integrity / module coverage.** With the merged model this is largely
   moot (deltas are in the weights, not runtime LoRA), but sanity-check anyway:
   the merged dir loads in vLLM without shape/key errors, and — belt and
   suspenders — grep the startup log for "will be ignored" / "not in supported
   LoRA target modules" (should be silent; there is no LoRA at serve). The merge
   itself is the real check: it must fuse `in_proj_q/k/v → in_proj_qkv` (24
   layers), `in_proj_z`, `out_proj`, full-attn, MLP, and `embed_tokens` — verify
   the output config has the canonical fused `in_proj_qkvz`/`in_proj_ba` layout.
2. **No thinking leak.** `curl` a scope-refusal prompt; assert no `<think>` in
   `content` (the exact Tinker-endpoint failure this config fixes).
3. **Render parity.** Diff **token IDs** from the tinker `qwen3_5_disable_thinking`
   renderer vs vLLM's `/tokenize` (with `enable_thinking=false`) over a battery
   (system+tools, user, assistant tool_call, `role:tool` result, multi-turn).
   Nonzero → set `CUSTOM_CHAT_TEMPLATE` to a training-matched Jinja and re-diff.
   The checked template now matches all six synthetic fixture strings, including
   Unicode tool arguments and parallel tool results. **Token-ID parity remains a
   known release blocker:** Tinker tokenizes some whitespace in chunks while the
   HF serving template tokenizes the complete string. The automated gate rejects
   this difference. Byte equality and earlier smoke-answer similarity do not
   waive the token check; resolve renderer/tokenizer fidelity before promotion.
4. **Behavioral parity.** Same prompts through `ama_training.sample` (our
   checkpoint, train-identical render) vs the Modal endpoint → outputs match.
   This is the decisive "is this our fine-tune?" test — it directly catches any
   merge that dropped deltas.
5. **Serving contract.** Stable `tool_call.id`, incremental deltas, valid JSON
   args (qwen3_xml type-casting is the risky one), `finish_reason:"tool_calls"`,
   `role:"tool"` round-trip, streaming usage, no XML in content.
6. **Production selection and final release.** Run the production-profile
   selection suite against the artifact alias, using the tuned runtime settings.
   The frozen final suite runs once, only after the training release command has
   locked a winner. Overall quality must be >=85%, every category >=75%, with
   zero critical failures and complete required judges. See [training release
   commands](../README.md#5-lock-the-winner-evaluate-final-once-and-promote-automatically).

## Produce serving evidence for promotion

The server verifies all merged model files before boot, then advertises
`ama-artifact-<artifact hash>` and `ama-serving-<server configuration hash>` through
`/v1/models`. The launch command and advertised configuration share one resolver. The artifact alias is first in `--served-model-name`, because [vLLM uses that first name in completion responses](https://docs.vllm.ai/en/v0.21.0/cli/serve/#--served-model-name).
Use the artifact alias as `AMA_DEPLOYMENT_MODEL` for bound evaluations; `ama` is
only a convenience alias and cannot establish candidate identity.

Create a runtime JSON file using the exact settings from production evaluation:

```json
{
  "call_settings": {
    "maxOutputTokens": 1536,
    "temperature": 0,
    "seed": 1,
    "maxRetries": 0
  }
}
```

The displayed cap is illustrative: use the selected budget. If configured,
include `reasoning_effort` with its exact value. The current non-thinking template
only supports omitted, `"none"`, or numeric zero effort.

```bash
uv run --no-sync python -m ama_training.verify_serving \
  model_dir=data/models/CANDIDATE_ID template=deploy/chat_template_parity.jinja \
  runtime_settings=data/evidence/runtime.json out=data/evidence/serving.json
```

The probe first checks artifact integrity and local token parity. Only after
those pass does it prime the staging endpoint, verify advertised identities, and
make two streamed requests exercising tool arguments, tool-result grounding,
finish framing, usage, and absence of raw reasoning/XML. It writes hashed checks
and observations, excluding credentials and response bodies. A failed or missing
check cannot produce passing evidence. This is a credentialed staging check,
separate from the synthetic offline tests; skipping it never counts as a pass.

Include this report and the exact artifact in the candidate evidence bundle.
Changing model files, template, server flags, endpoint, or runtime settings
requires fresh matching evidence. On success the local release pipeline updates
`deployable` and retains rollback history; production deployment and rollback
deployment remain explicit operator operations.

## Version-sensitive — re-verify before trusting

- `vllm==0.21.0` pin and every flag (`--tool-call-parser qwen3_xml`,
  `--reasoning-parser qwen3`, `--default-chat-template-kwargs`,
  `--language-model-only`, `--enable-sleep-mode`, `--compilation-config`).
  Parser names change between releases; `enable_thinking:false`+tools was
  broken pre-0.9 / vLLM #35574. The `/sleep`/`/wake_up` endpoints need
  `VLLM_SERVER_DEV_MODE=1` (set in the image).
- GPU memory snapshots are **alpha** (`experimental_options={"enable_gpu_snapshot": True}`)
  — the API namespace may change between modal releases, and per-GPU support
  is undocumented (driver 570+ gate).
- Qwen3.5 loads correctly in the pinned vLLM (hybrid linear-attention support is
  relatively recent — vLLM Qwen3-Next lineage).
- `@app.server` API and `nvidia/cuda:12.9.0` base in your installed `modal`
  version. Verify the emitted `.modal.direct` URL after each deployment.
- `A10` (`$0.99/hr`) vs `L4` (`$0.74/hr`) per-second price; both support GPU memory
  snapshots cleanly (`modal==1.5.5`), with `A10` delivering 1.8x faster decode and
  faster steady-state restores (`~8.18s` median E2E).
