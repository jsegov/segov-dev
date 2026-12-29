"""Modal deployment readiness tests.

The deployment SDK is installed in the dev dependency group so these tests
run in the same environment as dataset and pipeline tests.
"""

import pytest

import modal  # noqa: F401 — Deployment SDK is an intentional CI dependency.

from deploy import modal_app


def test_disables_only_cross_rank_nccl_dump_polling():
    assert modal_app.VLLM_ENV["TORCH_NCCL_DUMP_ON_TIMEOUT"] == "0"
    assert modal_app.VLLM_ENV.get("TORCH_NCCL_ENABLE_MONITORING", "1") == "1"


@pytest.mark.parametrize(
    ("payload", "expected"),
    [
        ({"is_sleeping": False}, False),
        ({"is_sleeping": True}, True),
        (False, False),
        (True, True),
    ],
)
def test_parses_vllm_sleep_state(payload, expected):
    assert modal_app._is_vllm_sleeping(payload) is expected


@pytest.mark.parametrize(
    "payload",
    [None, {}, {"sleeping": False}, {"is_sleeping": "false"}],
)
def test_rejects_ambiguous_vllm_sleep_state(payload):
    with pytest.raises(ValueError, match="invalid response"):
        modal_app._is_vllm_sleeping(payload)


class RunningProcess:
    args = ["vllm", "serve"]

    def poll(self):
        return None


class HealthyResponse:
    status = 200

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return None


def test_readiness_advances_from_awake_state_to_health_and_generation(monkeypatch):
    import io
    import json

    class FakeResp(io.BytesIO):
        def __init__(self, body: bytes, status: int = 200):
            super().__init__(body)
            self.status = status

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            self.close()

    visited = []
    completion_calls = []

    def fake_urlopen(request_or_url, timeout):
        if isinstance(request_or_url, str):
            path = request_or_url.removeprefix(modal_app.VLLM_BASE)
            visited.append(path)
            if path == "/is_sleeping":
                return FakeResp(b'{"is_sleeping": false}')
            if path == "/health":
                return FakeResp(b"", status=200)
            raise AssertionError(f"unexpected GET {request_or_url}")
        path = request_or_url.full_url.removeprefix(modal_app.VLLM_BASE)
        visited.append(path)
        completion_calls.append(
            {
                "path": path,
                "payload": json.loads(request_or_url.data),
                "timeout": timeout,
            }
        )
        return FakeResp(b'{"choices": [{"message": {"content": "ok"}}]}')

    monkeypatch.setattr(modal_app.urllib.request, "urlopen", fake_urlopen)

    modal_app._wait_for_serving_ready(RunningProcess(), timeout_s=1)

    assert visited == ["/is_sleeping", "/health", "/v1/chat/completions"]
    assert completion_calls == [
        {
            "path": "/v1/chat/completions",
            "payload": {
                "model": "ama",
                "messages": [{"role": "user", "content": "readiness"}],
                "max_tokens": 1,
                "temperature": 0,
                "seed": 1,
            },
            "timeout": 30,
        }
    ]


def test_readiness_rejects_a_malformed_sleep_state_immediately(monkeypatch):
    monkeypatch.setattr(modal_app, "_get_json", lambda path, timeout: {})

    with pytest.raises(ValueError, match="invalid response"):
        modal_app._wait_for_serving_ready(RunningProcess(), timeout_s=1)


def test_cold_start_env_and_volume_config():
    assert modal_app.SERVING_GPU == "A10"
    assert modal_app.SERVING_CPU == 8.0
    assert modal_app.SERVING_MEMORY_MB == 24576
    assert modal_app.VLLM_ENV["VLLM_USE_FLASHINFER_SAMPLER"] == "0"
    assert modal_app.VLLM_ENV["VLLM_MEMORY_PROFILER_ESTIMATE_CUDAGRAPHS"] == "0"
    assert modal_app.VLLM_ENV["TORCHINDUCTOR_COMPILE_THREADS"] == "1"
    assert modal_app.VLLM_ENV["VLLM_CACHE_ROOT"] == "/tmp/vllm-cache"
    assert modal_app.VLLM_ENV["TRITON_CACHE_DIR"] == "/tmp/triton-cache"
    assert modal_app.VLLM_ENV["TORCHINDUCTOR_CACHE_DIR"] == "/tmp/inductor-cache"
    assert list(modal_app.VOLUMES.keys()) == ["/models"]


def test_stage_baked_caches_copies_existing_and_creates_missing(tmp_path, monkeypatch):
    baked_root = tmp_path / "baked"
    runtime_root = tmp_path / "runtime"
    (baked_root / "vllm-cache" / "sub").mkdir(parents=True)
    (baked_root / "vllm-cache" / "sub" / "artifact.bin").write_bytes(b"cached")

    monkeypatch.setattr(modal_app, "BAKED_CACHE_ROOT", str(baked_root))
    monkeypatch.setitem(modal_app.VLLM_ENV, "VLLM_CACHE_ROOT", str(runtime_root / "vllm"))
    monkeypatch.setitem(modal_app.VLLM_ENV, "TORCHINDUCTOR_CACHE_DIR", str(runtime_root / "inductor"))
    monkeypatch.setitem(modal_app.VLLM_ENV, "TRITON_CACHE_DIR", str(runtime_root / "triton"))
    monkeypatch.setitem(modal_app.VLLM_ENV, "FLASHINFER_WORKSPACE_BASE", str(runtime_root / "flashinfer"))
    monkeypatch.setitem(modal_app.VLLM_ENV, "CUDA_CACHE_PATH", str(runtime_root / "cuda"))

    modal_app._stage_baked_caches()

    assert (runtime_root / "vllm" / "sub" / "artifact.bin").read_bytes() == b"cached"
    assert (runtime_root / "triton").is_dir()
    assert (runtime_root / "inductor").is_dir()


def test_modal_app_imports_without_ama_training_for_image_builder():
    import importlib.util
    from pathlib import Path
    import sys

    class BlockAmaTraining:
        def find_spec(self, fullname, path, target=None):
            if fullname == "ama_training" or fullname.startswith("ama_training."):
                raise ModuleNotFoundError(f"No module named {fullname!r}")
            return None

    modal_app_path = Path(modal_app.__file__).resolve()
    spec = importlib.util.spec_from_file_location("modal_app_builder_probe", modal_app_path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)

    blocker = BlockAmaTraining()
    saved_modules = {
        name: mod
        for name, mod in sys.modules.items()
        if name == "ama_training" or name.startswith("ama_training.")
    }
    for name in saved_modules:
        sys.modules.pop(name, None)
    sys.meta_path.insert(0, blocker)
    try:
        spec.loader.exec_module(module)
    finally:
        sys.meta_path.remove(blocker)
        sys.modules.update(saved_modules)

    assert module.build_server_command is None
    assert callable(module.bake_vllm_caches)


def _extract_engine_flags(command: list[str]) -> list[str]:
    """Return vLLM serve argv with only per-instance served-model-name values normalized."""
    assert command[:2] == ["vllm", "serve"]
    result = list(command[:3])
    idx = 3
    while idx < len(command):
        token = command[idx]
        if token == "--served-model-name":
            idx += 1
            while idx < len(command) and not command[idx].startswith("--"):
                idx += 1
            continue
        result.append(token)
        idx += 1
    return result


def test_bake_vllm_caches_fails_fast_when_model_config_missing(tmp_path, monkeypatch):
    monkeypatch.setattr(modal_app, "MERGED_MODEL_DIR", str(tmp_path / "missing-model"))
    template = tmp_path / "template.jinja"
    template.write_text("template")
    monkeypatch.setattr(modal_app, "CUSTOM_CHAT_TEMPLATE", str(template))

    with pytest.raises(FileNotFoundError, match="config.json"):
        modal_app.bake_vllm_caches()


def test_bake_vllm_caches_fails_fast_when_template_missing(tmp_path, monkeypatch):
    model_dir = tmp_path / "model"
    model_dir.mkdir()
    (model_dir / "config.json").write_text("{}")
    monkeypatch.setattr(modal_app, "MERGED_MODEL_DIR", str(model_dir))
    monkeypatch.setattr(modal_app, "CUSTOM_CHAT_TEMPLATE", str(tmp_path / "missing.jinja"))

    with pytest.raises(FileNotFoundError, match="chat template"):
        modal_app.bake_vllm_caches()


def test_bake_vllm_caches_emits_same_vllm_engine_flags_as_build_server_command(
    tmp_path, monkeypatch
):
    from ama_training.provenance import file_hash, seal, write
    from ama_training.serving_identity import base_server_config, build_server_command

    model_dir = tmp_path / "model"
    model_dir.mkdir()
    for name in ("config.json", "tokenizer_config.json", "model.safetensors"):
        (model_dir / name).write_text("fixture")
    artifact = seal(
        {
            "schema_version": 1,
            "kind": "ama_model_artifact",
            "candidate_id": "cand-1",
            "checkpoint_path": "tinker://test/sampler_weights/10",
            "format": "merged",
            "files": {p.name: file_hash(p) for p in model_dir.iterdir()},
        }
    )
    write(model_dir / "artifact-manifest.json", artifact)
    template = tmp_path / "chat_template_parity.jinja"
    template.write_text("template")

    monkeypatch.setattr(modal_app, "MERGED_MODEL_DIR", str(model_dir))
    monkeypatch.setattr(modal_app, "CUSTOM_CHAT_TEMPLATE", str(template))
    monkeypatch.setattr(modal_app, "BAKED_CACHE_ROOT", str(tmp_path / "baked-cache"))

    launched = {}
    warmups = []

    class FakeProcess:
        def __init__(self, cmd, env=None):
            launched["cmd"] = list(cmd)
            launched["env"] = env
            self.args = cmd
            self.terminated = False

        def poll(self):
            return 0 if self.terminated else None

        def terminate(self):
            self.terminated = True

        def wait(self, timeout=None):
            return 0

    monkeypatch.setattr(modal_app.subprocess, "Popen", FakeProcess)
    monkeypatch.setattr(modal_app, "_wait_for_vllm", lambda proc, timeout_s: None)
    monkeypatch.setattr(
        modal_app,
        "_post",
        lambda path, payload=None, timeout=120: warmups.append((path, payload)) or b"{}",
    )

    modal_app.bake_vllm_caches()

    serve_cmd = build_server_command(
        model_dir, template, port=modal_app.VLLM_PORT, served_name=modal_app.SERVED_NAME
    )
    assert _extract_engine_flags(launched["cmd"]) == _extract_engine_flags(serve_cmd)
    assert modal_app.BAKE_SERVER_CONFIG == base_server_config()
    assert modal_app.BAKE_SERVE_COMMAND is not None

    payloads = [payload for path, payload in warmups if path == "/v1/chat/completions"]
    assert not any(
        (p.get("response_format") or {}).get("type") == "json_object" for p in payloads
    )
    assert any(
        (p.get("response_format") or {}).get("json_schema", {}).get("name") == "ama_answer"
        and p.get("tool_choice") == "none"
        and p.get("tools")
        for p in payloads
    )
    assert any(
        (p.get("response_format") or {}).get("json_schema", {}).get("name") == "ama_tool_arguments"
        and p.get("tool_choice") == "none"
        and p.get("tools")
        for p in payloads
    )
    assert any(p.get("tool_choice") == "auto" and p.get("tools") for p in payloads)
    assert any(p.get("stream") is True for p in payloads)


def test_post_validates_non_empty_completion_and_stream_bodies(monkeypatch):
    import io

    class FakeResp(io.BytesIO):
        def __init__(self, body: bytes, status: int = 200):
            super().__init__(body)
            self.status = status

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            self.close()

    # Empty body on /sleep (no payload) is allowed.
    monkeypatch.setattr(modal_app.urllib.request, "urlopen", lambda req, timeout: FakeResp(b""))
    assert modal_app._post("/sleep?level=1") == b""

    # Empty body on /v1/chat/completions must fail.
    with pytest.raises(RuntimeError, match="empty response body"):
        modal_app._post("/v1/chat/completions", {"model": "ama", "messages": []})

    # Empty choices list must fail.
    monkeypatch.setattr(
        modal_app.urllib.request,
        "urlopen",
        lambda req, timeout: FakeResp(b'{"choices": []}'),
    )
    with pytest.raises(RuntimeError, match="empty completion response"):
        modal_app._post("/v1/chat/completions", {"model": "ama", "messages": []})

    # Incomplete SSE stream must fail.
    monkeypatch.setattr(
        modal_app.urllib.request,
        "urlopen",
        lambda req, timeout: FakeResp(b'data: {"choices": []}\n\n'),
    )
    with pytest.raises(RuntimeError, match="incomplete SSE stream"):
        modal_app._post("/v1/chat/completions", {"model": "ama", "messages": [], "stream": True})

    # Valid completion JSON and complete SSE stream pass.
    monkeypatch.setattr(
        modal_app.urllib.request,
        "urlopen",
        lambda req, timeout: FakeResp(b'{"choices": [{"message": {"content": "ok"}}]}'),
    )
    assert modal_app._post("/v1/chat/completions", {"model": "ama", "messages": []})
    monkeypatch.setattr(
        modal_app.urllib.request,
        "urlopen",
        lambda req, timeout: FakeResp(b'data: {"choices": []}\n\ndata: [DONE]\n\n'),
    )
    assert modal_app._post(
        "/v1/chat/completions", {"model": "ama", "messages": [], "stream": True}
    )


def test_readiness_fails_immediately_on_4xx_http_error(monkeypatch):
    import urllib.error

    sleeps = []
    monkeypatch.setattr(modal_app.time, "sleep", sleeps.append)
    monkeypatch.setattr(modal_app, "_get_json", lambda path, timeout: {"is_sleeping": False})
    monkeypatch.setattr(
        modal_app.urllib.request,
        "urlopen",
        lambda url, timeout: HealthyResponse(),
    )

    def fail_422(path, payload, timeout):
        raise urllib.error.HTTPError("http://127.0.0.1:8000" + path, 422, "bad", None, None)

    monkeypatch.setattr(modal_app, "_post", fail_422)

    with pytest.raises(urllib.error.HTTPError) as exc_info:
        modal_app._wait_for_serving_ready(RunningProcess(), timeout_s=60)
    assert exc_info.value.code == 422
    assert sleeps == []


def test_start_vllm_terminates_process_on_failure_and_verifies_sleep_state(monkeypatch):
    class TrackedProcess:
        args = ["vllm", "serve"]

        def __init__(self):
            self.terminated = False

        def poll(self):
            return 0 if self.terminated else None

        def terminate(self):
            self.terminated = True

        def wait(self, timeout=None):
            return 0

    proc = TrackedProcess()
    monkeypatch.setattr(modal_app, "_stage_baked_caches", lambda: None)
    monkeypatch.setattr(modal_app, "build_server_command", lambda *a, **kw: ["vllm", "serve"])
    monkeypatch.setattr(modal_app.subprocess, "Popen", lambda cmd: proc)
    monkeypatch.setattr(modal_app, "_wait_for_vllm", lambda p, timeout_s: None)
    monkeypatch.setattr(modal_app, "_post", lambda path, payload=None, timeout=120: b"{}")
    monkeypatch.setattr(modal_app, "_get_json", lambda path, timeout=30: {"is_sleeping": False})

    user_cls = modal_app.AmaVllm._get_user_cls()
    instance = user_cls()
    with pytest.raises(RuntimeError, match="enter sleep mode"):
        instance.start_vllm()
    assert proc.terminated is True

    # Warmup failure also terminates the spawned vLLM process.
    proc_warmup = TrackedProcess()
    monkeypatch.setattr(modal_app.subprocess, "Popen", lambda cmd: proc_warmup)
    monkeypatch.setattr(
        modal_app,
        "_post",
        lambda path, payload=None, timeout=120: (_ for _ in ()).throw(
            RuntimeError("warmup failed")
        ),
    )
    with pytest.raises(RuntimeError, match="warmup failed"):
        instance.start_vllm()
    assert proc_warmup.terminated is True

    # Succeeds when /is_sleeping returns True and records all required warmups.
    proc2 = TrackedProcess()
    posted = []
    monkeypatch.setattr(modal_app.subprocess, "Popen", lambda cmd: proc2)
    monkeypatch.setattr(
        modal_app,
        "_post",
        lambda path, payload=None, timeout=120: posted.append((path, payload)) or b"{}",
    )
    monkeypatch.setattr(modal_app, "_get_json", lambda path, timeout=30: {"is_sleeping": True})
    instance.start_vllm()
    assert proc2.terminated is False
    warmup_payloads = [p for path, p in posted if path == "/v1/chat/completions"]
    assert any(
        (p.get("response_format") or {}).get("json_schema", {}).get("name") == "ama_tool_arguments"
        and p.get("tool_choice") == "none"
        and p.get("tools")
        for p in warmup_payloads
    )
    assert any(p.get("stream") is True for p in warmup_payloads)
    assert not any(
        (p.get("response_format") or {}).get("type") == "json_object" for p in warmup_payloads
    )


def test_wake_vllm_checks_process_liveness_before_calling_wake_up(monkeypatch):
    import subprocess

    class DeadProcess:
        args = ["vllm", "serve"]

        def poll(self):
            return 137

    called = []
    monkeypatch.setattr(modal_app, "_post", lambda *a, **kw: called.append(a))

    instance = modal_app.AmaVllm._get_user_cls()()
    instance.process = DeadProcess()
    with pytest.raises(subprocess.CalledProcessError) as exc_info:
        instance.wake_vllm()
    assert exc_info.value.returncode == 137
    assert called == []
