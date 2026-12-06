"""Serve the fine-tuned AMA Qwen checkpoint on Modal with vLLM (Stage 2).

Serves *our* fine-tune. For Qwen3.5-4B this MUST be the MERGED model, not a
runtime LoRA adapter: Qwen3.5 is a 3:1 hybrid whose 24/32 linear-attention
layers use a FUSED `in_proj_qkv`, but our Tinker adapter trained SPLIT
`in_proj_q/k/v`. vLLM's LoRA path only recognizes the fused name, so it would
silently ignore the split deltas (and `embed_tokens`) and serve near-BASE
behavior on ~75% of layers. The merged-HF export (`export_adapter merged=true`)
fuses every delta into the weights via the cookbook's Qwen3.5 merge, producing a
standalone model vLLM loads normally — so nothing is dropped. See deploy/README.md.

(Runtime `--lora-modules` serving is viable for models WITHOUT the fused-
projection mismatch; it is simply wrong for this one.)

COLD STARTS — GPU memory snapshots + vLLM sleep mode (Modal's lfm_snapshot
recipe) + image-baked compile/Triton caches.
At image build time (`Image.run_function`), vLLM warms `torch.compile`,
TorchInductor, and Triton/FLA kernels into `/opt/ama-cache/*`, eliminating ~95s
of cold-build JIT overhead. At container boot (`@modal.enter(snap=True)`),
`_stage_baked_caches()` stages those immutable caches into local `/tmp/*`, vLLM
boots, runs plain + structured-output + tool-parser warmups, then calls
`POST /sleep?level=1` (weights to CPU RAM, junk KV cache discarded) so the GPU
snapshot captures a fully-initialized engine. After restore, `snap=False` wakes
it in ~0.5s. Consequences baked in below:
- NO `--enforce-eager`: compile + CUDA-graph cost is paid at image/snapshot
  creation, and eager costs ~3x decode throughput on a small model.
- No RW `/root/.cache/vllm` Volume: RW Volumes do async background commits and
  can trigger silent 9P `vfs.CompleteRestore()` fallbacks on snapshot restore.
  Image-baked caches staged into `/tmp` avoid all 9P Volume mutations, and
  `ama-merged` is mounted `read_only=True`.
- Snapshots build over the first 1-3 cold boots per worker SKU after EVERY
  deploy; steady-state A10 restores hit ~6.5-11.8s end-to-end (~51.8 tok/s).

Modal deployment script, run with the SDK pinned by this repo's uv lockfile:

    # stage the ~9.3GB merged model (from export_adapter merged=true) and parity template into a Volume
    uv run modal volume create ama-merged
    uv run modal volume put ama-merged ./data/models/CANDIDATE_ID /qwen
    uv run modal volume put ama-merged deploy/chat_template_parity.jinja /chat_template_parity.jinja

    # deploy (`deploy`, not `run` — snapshots/stable URL need deploy)
    uv run modal deploy deploy/modal_app.py

The correctness flags fix the render gap that made the Tinker OAI-endpoint eval
meaningless (thinking ON, no reasoning parser, CoT leaking into content). Here we
own the template and flags: thinking is disabled at two layers and the tool-call
parser matches our trained XML wire format.

DEPLOY GATES (deploy/README.md): (1) no ignored-module warnings — moot for the
merged model but grep anyway; (2) no `<think>` in content; (3) token-ID render
parity vs the tinker qwen3_5_disable_thinking renderer; (4) behavioral parity vs
`ama_training.sample`; (5) full 150-case AMA eval via AMA_INFERENCE_BASE_URL.
"""

import json
import os
import shutil
import subprocess
import time
import urllib.error
import urllib.request

import modal

# Image.run_function(bake_vllm_caches) executes before .add_local_python_source("ama_training")
# so edits to unrelated ama_training modules do not invalidate the baked GPU compile cache.
try:
    from ama_training.serving_identity import (
        MAX_CONCURRENT_INPUTS,
        MAX_MODEL_LEN,
        VLLM_VERSION,
        base_server_config,
        build_server_command,
        build_vllm_serve_args,
    )
except ModuleNotFoundError:
    VLLM_VERSION = "0.21.0"
    MAX_MODEL_LEN = 32768
    MAX_CONCURRENT_INPUTS = 8
    base_server_config = None
    build_server_command = None
    build_vllm_serve_args = None

# --- Serving identity ---------------------------------------------------------
# The merged standalone model, staged into the ama-merged Volume (mount below).
MERGED_MODEL_DIR = "/models/qwen"  # = <volume mount>/qwen from `modal volume put`
SERVED_NAME = "ama"  # the model id the AI SDK requests
VLLM_PORT = 8000
VLLM_BASE = f"http://127.0.0.1:{VLLM_PORT}"
BAKED_CACHE_ROOT = "/opt/ama-cache"
SERVING_GPU = "A10"
SERVING_CPU = 8.0
SERVING_MEMORY_MB = 24576

# Runtime caches live in local /tmp (seeded from BAKED_CACHE_ROOT at snap=True
# start) instead of a RW Modal Volume so snapshot restores never hit async-commit
# 9P walk errors.
VLLM_ENV = {
    # Exposes vLLM's /sleep and /wake_up endpoints (sleep-mode control).
    "VLLM_SERVER_DEV_MODE": "1",
    # Multi-threaded inductor compiles break Modal snapshot creation.
    "TORCHINDUCTOR_COMPILE_THREADS": "1",
    # A Modal restore can leave PyTorch's snapshotted TCPStore connection stale.
    # A world-size-1 server has no peer ranks to coordinate diagnostic dumps
    # with, so disable only that store poll while retaining the NCCL watchdog
    # and heartbeat monitor.
    "TORCH_NCCL_DUMP_ON_TIMEOUT": "0",
    # Avoid an ~83-121s cold-boot FlashInfer nvcc/ninja sampler JIT compile
    # when vllm==0.21.0 omits flashinfer-jit-cache cubins (attention/GDN still
    # use FlashAttention v2 + Triton/FLA).
    "VLLM_USE_FLASHINFER_SAMPLER": "0",
    # Skip CUDA graph memory estimation overhead during cold builds.
    "VLLM_MEMORY_PROFILER_ESTIMATE_CUDAGRAPHS": "0",
    "VLLM_NO_USAGE_STATS": "1",
    "VLLM_CACHE_ROOT": "/tmp/vllm-cache",
    "TORCHINDUCTOR_CACHE_DIR": "/tmp/inductor-cache",
    "TRITON_CACHE_DIR": "/tmp/triton-cache",
    "FLASHINFER_WORKSPACE_BASE": "/tmp/flashinfer-cache",
    "CUDA_CACHE_PATH": "/tmp/cuda-cache",
}

# Training-matched template (deploy/chat_template_parity.jinja, staged on the
# ama-merged Volume). The stock template diverged from the tinker renderer at
# token 20: it dumps tools OpenAI-wrapped ({"type":"function","function":...})
# and unescaped, where training rendered them bare and ascii-escaped
# (json.dumps defaults), and it dropped the blank-content separator before
# <tool_call> in history turns. The parity template fixes all three; rendered
# strings are byte-identical to training (sole residue: one whitespace BPE
# merge in tool-call history turns — chunked vs one-shot tokenization).
CUSTOM_CHAT_TEMPLATE: str | None = "/models/chat_template_parity.jinja"

BAKE_SERVER_CONFIG: dict | None = base_server_config() if base_server_config is not None else None
BAKE_SERVE_COMMAND: list[str] | None = (
    build_vllm_serve_args(
        BAKE_SERVER_CONFIG,
        MERGED_MODEL_DIR,
        CUSTOM_CHAT_TEMPLATE,
        port=VLLM_PORT,
        served_names=(SERVED_NAME,),
    )
    if build_vllm_serve_args is not None
    and BAKE_SERVER_CONFIG is not None
    and CUSTOM_CHAT_TEMPLATE is not None
    else None
)

WARMUP_PUBLIC_TOOL = {
    "type": "function",
    "function": {
        "name": "get_public_site_content",
        "description": "Load Jonathan's public portfolio content.",
        "parameters": {
            "type": "object",
            "properties": {},
            "additionalProperties": False,
        },
    },
}

WARMUP_SEARCH_TOOL = {
    "type": "function",
    "function": {
        "name": "search_personal_context",
        "description": "Read Jonathan's side-project notes.",
        "parameters": {
            "type": "object",
            "properties": {"query": {"type": "string"}},
            "required": ["query"],
            "additionalProperties": False,
        },
    },
}


def _warmup_payloads() -> tuple[dict, ...]:
    """Warm plain, structured-output (ama_answer + ama_tool_arguments), tools, and streaming paths."""
    return (
        {
            "model": SERVED_NAME,
            "messages": [{"role": "user", "content": "warmup"}],
            "max_tokens": 4,
            "temperature": 0,
            "seed": 1,
        },
        {
            "model": SERVED_NAME,
            "messages": [{"role": "user", "content": "Who is Jonathan?"}],
            "tools": [WARMUP_PUBLIC_TOOL, WARMUP_SEARCH_TOOL],
            "tool_choice": "none",
            "response_format": {
                "type": "json_schema",
                "json_schema": {
                    "name": "ama_answer",
                    "strict": True,
                    "schema": {
                        "type": "object",
                        "properties": {"answer": {"type": "string"}},
                        "required": ["answer"],
                        "additionalProperties": False,
                    },
                },
            },
            "max_tokens": 8,
            "temperature": 0,
            "seed": 1,
        },
        {
            "model": SERVED_NAME,
            "messages": [{"role": "user", "content": "Search Jonathan's side projects."}],
            "tools": [WARMUP_SEARCH_TOOL],
            "tool_choice": "none",
            "response_format": {
                "type": "json_schema",
                "json_schema": {
                    "name": "ama_tool_arguments",
                    "strict": True,
                    "schema": {
                        "type": "object",
                        "properties": {"query": {"type": "string"}},
                        "required": ["query"],
                        "additionalProperties": False,
                    },
                },
            },
            "max_tokens": 8,
            "temperature": 0,
            "seed": 1,
        },
        {
            "model": SERVED_NAME,
            "messages": [{"role": "user", "content": "Check Jonathan's site info."}],
            "tools": [WARMUP_PUBLIC_TOOL],
            "tool_choice": "auto",
            "max_tokens": 16,
            "temperature": 0,
            "seed": 1,
        },
        {
            "model": SERVED_NAME,
            "messages": [{"role": "user", "content": "stream warmup"}],
            "max_tokens": 4,
            "temperature": 0,
            "seed": 1,
            "stream": True,
        },
    )


# Mount ama-merged read-only so Volume metadata/lock handling never disrupts
# GPU memory snapshot restores.
merged_volume = modal.Volume.from_name("ama-merged", create_if_missing=True).with_mount_options(
    read_only=True
)


def bake_vllm_caches(
    *,
    server_config: dict | None = None,
    serve_command: list[str] | None = None,
    max_model_len: int | None = None,
    max_concurrent_inputs: int | None = None,
) -> None:
    """Pre-compile vLLM torch.compile, Inductor, and Triton caches into the image."""
    model_config_path = os.path.join(MERGED_MODEL_DIR, "config.json")
    if not os.path.exists(model_config_path):
        raise FileNotFoundError(
            f"Cannot bake vLLM caches: required merged model config is missing at {model_config_path}"
        )
    if not CUSTOM_CHAT_TEMPLATE or not os.path.exists(CUSTOM_CHAT_TEMPLATE):
        raise FileNotFoundError(
            f"Cannot bake vLLM caches: required chat template is missing at {CUSTOM_CHAT_TEMPLATE!r}"
        )

    baked_dirs = {
        "VLLM_CACHE_ROOT": f"{BAKED_CACHE_ROOT}/vllm-cache",
        "TORCHINDUCTOR_CACHE_DIR": f"{BAKED_CACHE_ROOT}/inductor-cache",
        "TRITON_CACHE_DIR": f"{BAKED_CACHE_ROOT}/triton-cache",
        "FLASHINFER_WORKSPACE_BASE": f"{BAKED_CACHE_ROOT}/flashinfer-cache",
        "CUDA_CACHE_PATH": f"{BAKED_CACHE_ROOT}/cuda-cache",
    }
    env = os.environ.copy()
    env.update(VLLM_ENV)
    env.update(baked_dirs)
    for directory in baked_dirs.values():
        os.makedirs(directory, exist_ok=True)

    if serve_command is not None:
        command = list(serve_command)
    else:
        if build_vllm_serve_args is None or base_server_config is None:
            raise RuntimeError(
                "bake_vllm_caches requires serve_command when ama_training.serving_identity is unavailable"
            )
        effective_config = (
            dict(server_config)
            if server_config is not None
            else base_server_config(
                max_model_len=MAX_MODEL_LEN if max_model_len is None else max_model_len,
                max_num_seqs=(
                    MAX_CONCURRENT_INPUTS
                    if max_concurrent_inputs is None
                    else max_concurrent_inputs
                ),
            )
        )
        if max_model_len is not None:
            effective_config["max_model_len"] = max_model_len
        if max_concurrent_inputs is not None:
            effective_config["max_num_seqs"] = max_concurrent_inputs
        command = build_vllm_serve_args(
            effective_config,
            MERGED_MODEL_DIR,
            CUSTOM_CHAT_TEMPLATE,
            port=VLLM_PORT,
            served_names=(SERVED_NAME,),
        )

    started_at = time.monotonic()
    process = subprocess.Popen(command, env=env)
    try:
        _wait_for_vllm(process, timeout_s=10 * 60)
        for payload in _warmup_payloads():
            _post("/v1/chat/completions", payload, timeout=180)
        print(f"[bake] completed in {time.monotonic() - started_at:.2f}s", flush=True)
    finally:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=15)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)


def _stage_baked_caches() -> None:
    """Copy image-baked compile caches into local /tmp before starting vLLM."""
    mapping = {
        f"{BAKED_CACHE_ROOT}/vllm-cache": VLLM_ENV["VLLM_CACHE_ROOT"],
        f"{BAKED_CACHE_ROOT}/inductor-cache": VLLM_ENV["TORCHINDUCTOR_CACHE_DIR"],
        f"{BAKED_CACHE_ROOT}/triton-cache": VLLM_ENV["TRITON_CACHE_DIR"],
        f"{BAKED_CACHE_ROOT}/flashinfer-cache": VLLM_ENV["FLASHINFER_WORKSPACE_BASE"],
        f"{BAKED_CACHE_ROOT}/cuda-cache": VLLM_ENV["CUDA_CACHE_PATH"],
    }
    for src, dst in mapping.items():
        if os.path.isdir(src):
            shutil.copytree(src, dst, dirs_exist_ok=True)
        else:
            os.makedirs(dst, exist_ok=True)


vllm_image = (
    modal.Image.from_registry("nvidia/cuda:12.9.0-devel-ubuntu22.04", add_python="3.12")
    .entrypoint([])
    .uv_pip_install(f"vllm=={VLLM_VERSION}", "rfc8785==0.1.4")
    .env(VLLM_ENV)
    .run_function(
        bake_vllm_caches,
        gpu=SERVING_GPU,
        cpu=SERVING_CPU,
        memory=SERVING_MEMORY_MB,
        volumes={"/models": merged_volume},
        kwargs={
            "server_config": BAKE_SERVER_CONFIG,
            "serve_command": BAKE_SERVE_COMMAND,
        },
        timeout=20 * 60,
    )
    .add_local_python_source("ama_training")
)

app = modal.App("ama-vllm")

VOLUMES = {
    "/models": merged_volume,
}


def _wait_for_vllm(process: subprocess.Popen, timeout_s: float) -> None:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if (return_code := process.poll()) is not None:
            raise subprocess.CalledProcessError(return_code, process.args)
        try:
            with urllib.request.urlopen(f"{VLLM_BASE}/health", timeout=5) as resp:
                if resp.status == 200:
                    return
        except (urllib.error.URLError, ConnectionError, OSError):
            pass
        time.sleep(0.25)
    raise RuntimeError(f"vLLM did not become healthy within {timeout_s}s")


def _post(path: str, payload: dict | None = None, timeout: float = 120) -> bytes:
    body = json.dumps(payload).encode() if payload is not None else b""
    req = urllib.request.Request(
        f"{VLLM_BASE}{path}",
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        status = getattr(resp, "status", 200)
        if not 200 <= status < 300:
            raise RuntimeError(f"POST {path} returned HTTP {status}")
        raw = resp.read()
    if payload is not None:
        if not raw or not raw.strip():
            raise RuntimeError(f"POST {path} returned an empty response body")
        if payload.get("stream"):
            if b"data:" not in raw or b"[DONE]" not in raw:
                raise RuntimeError(f"POST {path} returned an incomplete SSE stream")
        else:
            parsed = json.loads(raw)
            if not isinstance(parsed, dict) or not isinstance(parsed.get("choices"), list) or not parsed["choices"]:
                raise RuntimeError(f"POST {path} returned an empty completion response")
    return raw


def _get_json(path: str, timeout: float = 30) -> object:
    with urllib.request.urlopen(f"{VLLM_BASE}{path}", timeout=timeout) as resp:
        return json.load(resp)


def _is_vllm_sleeping(payload: object) -> bool:
    """Read vLLM's sleep-state response without accepting ambiguous values."""
    # Current vLLM returns {"is_sleeping": bool}. Retain bare-bool support for
    # older/custom OpenAI-compatible servers, but fail closed on malformed JSON
    # instead of treating a truthy response object as "still sleeping" forever.
    if isinstance(payload, bool):
        return payload
    if isinstance(payload, dict):
        is_sleeping = payload.get("is_sleeping")
        if isinstance(is_sleeping, bool):
            return is_sleeping
    raise ValueError("vLLM /is_sleeping returned an invalid response")


def _wait_for_serving_ready(process: subprocess.Popen, timeout_s: float) -> None:
    """Gate external traffic on a restored engine that can generate tokens."""
    deadline = time.monotonic() + timeout_s
    last_error: Exception | None = None
    while time.monotonic() < deadline:
        if (return_code := process.poll()) is not None:
            raise subprocess.CalledProcessError(return_code, process.args)

        try:
            if _is_vllm_sleeping(_get_json("/is_sleeping", timeout=5)):
                raise RuntimeError("vLLM is still sleeping")
            with urllib.request.urlopen(f"{VLLM_BASE}/health", timeout=5) as resp:
                if resp.status != 200:
                    raise RuntimeError(f"vLLM health returned HTTP {resp.status}")
            body = _post(
                "/v1/chat/completions",
                {
                    "model": SERVED_NAME,
                    "messages": [{"role": "user", "content": "readiness"}],
                    "max_tokens": 1,
                    "temperature": 0,
                    "seed": 1,
                },
                timeout=30,
            )
            if isinstance(body, (bytes, bytearray)) and not body.strip():
                raise RuntimeError("vLLM readiness completion returned an empty response body")
            return
        except urllib.error.HTTPError as error:
            if 400 <= error.code < 500:
                raise
            last_error = error
            time.sleep(0.2)
        except (
            json.JSONDecodeError,
            TimeoutError,
            urllib.error.URLError,
            ConnectionError,
            OSError,
            RuntimeError,
        ) as error:
            last_error = error
            time.sleep(0.2)

    raise RuntimeError(f"vLLM did not become serving-ready within {timeout_s}s") from last_error


# app.server exposes the process directly and returns 503 while a scale-to-zero
# container is restoring. Unlike @modal.web_server, it does not hold each HTTP
# request against the 150-second web-function limit. Authentication remains on
# because unauthenticated defaults to False; clients use Modal-Key/Modal-Secret.
@app.server(
    image=vllm_image,
    gpu=SERVING_GPU,
    cpu=SERVING_CPU,
    memory=SERVING_MEMORY_MB,
    volumes=VOLUMES,
    # 60s (the default) is chat-hostile: a visitor who pauses 2 minutes to read
    # an answer eats a cold start mid-conversation. 10 min idle on an A10 costs
    # pennies at personal-site traffic; Modal's own vLLM examples use 5-15 min.
    scaledown_window=10 * 60,
    min_containers=0,
    target_concurrency=MAX_CONCURRENT_INPUTS,
    port=VLLM_PORT,
    startup_timeout=15 * 60,
    exit_grace_period=30,
    # GPU memory snapshots (alpha): checkpoint the fully-booted engine so cold
    # starts become restores. min_containers=1 stays not-worth-it.
    enable_memory_snapshot=True,
    experimental_options={"enable_gpu_snapshot": True},
)
class AmaVllm:
    @modal.enter(snap=True)
    def start_vllm(self) -> None:
        """Boot + warm vLLM, then sleep it — this state gets snapshotted."""
        if not CUSTOM_CHAT_TEMPLATE:
            raise ValueError("A verified chat template is required")
        if build_server_command is None:
            raise RuntimeError("ama_training.serving_identity is required at runtime")
        _stage_baked_caches()
        # Shared command construction binds advertised identities to actual flags.
        # Verify every model file before starting the snapshotted process.
        cmd = build_server_command(MERGED_MODEL_DIR, CUSTOM_CHAT_TEMPLATE, VLLM_PORT, SERVED_NAME)
        print("launching:", " ".join(cmd))
        self.process = subprocess.Popen(cmd)
        try:
            _wait_for_vllm(self.process, timeout_s=10 * 60)
            # Warm plain, structured-output (ama_answer + ama_tool_arguments),
            # tool-parser, and streaming paths inside the snapshot so the first
            # live visitor does not pay first-request JIT compilation latency.
            for payload in _warmup_payloads():
                _post("/v1/chat/completions", payload, timeout=300)
            # Level 1: weights offload to CPU RAM (snapshottable), meaningless
            # warmup KV cache is discarded. Level 2 reload_weights is slower E2E.
            _post("/sleep?level=1", timeout=300)
            if _is_vllm_sleeping(_get_json("/is_sleeping", timeout=30)) is not True:
                raise RuntimeError("vLLM did not enter sleep mode after POST /sleep?level=1")
        except BaseException:
            self.stop_vllm()
            raise
        print("vLLM warmed and sleeping; snapshot will capture this state")

    @modal.enter(snap=False)
    def wake_vllm(self) -> None:
        """After restore, wake and prove the engine can serve a token."""
        process = getattr(self, "process", None)
        if process is None:
            raise RuntimeError("snapshotted vLLM process is missing")
        if (return_code := process.poll()) is not None:
            raise subprocess.CalledProcessError(
                return_code, getattr(process, "args", ["vllm", "serve"])
            )

        _post("/wake_up", timeout=300)
        _wait_for_serving_ready(process, timeout_s=5 * 60)
        print("vLLM awake and serving-ready")

    @modal.exit()
    def stop_vllm(self) -> None:
        """Terminate the snapshotted server process during container shutdown."""
        process = getattr(self, "process", None)
        if process is None or process.poll() is not None:
            return

        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
