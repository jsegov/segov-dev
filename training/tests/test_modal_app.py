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
    completion_calls = []
    monkeypatch.setattr(modal_app, "_get_json", lambda path, timeout: {"is_sleeping": False})
    monkeypatch.setattr(
        modal_app.urllib.request,
        "urlopen",
        lambda url, timeout: HealthyResponse(),
    )
    monkeypatch.setattr(
        modal_app,
        "_post",
        lambda path, payload, timeout: completion_calls.append(
            {"path": path, "payload": payload, "timeout": timeout}
        ),
    )

    modal_app._wait_for_serving_ready(RunningProcess(), timeout_s=1)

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


