import json
from pathlib import Path
import pytest

from ama_training.provenance import digest, file_hash, jsonl, read, verify_dataset
from ama_training.split import make_split, verify_split
from ama_training.train import build_blueprint
from ama_training.preflight import run_preflight
from ama_training.registry import load_registry, register_checkpoints
from ama_training.sample import assess, fixture_response, load_fixtures
from ama_training.export_adapter import resolve_checkpoint, artifact_manifest


def config_for(root, **overrides):
    return (
        build_blueprint("qwen3.5-4b")
        .apply(
            {
                "dataset_builder.file_path": str(root / "ama-traces-qwen.jsonl"),
                "dataset_builder.manifest_path": str(root / "prompt-manifest.json"),
                "dataset_builder.dataset_manifest_path": str(root / "dataset-manifest.json"),
                "dataset_builder.split_manifest_path": str(root / "split-manifest.json"),
                **overrides,
            }
        )
        .make()
    )


def test_export_lineage_and_tampering(verified_export):
    assert verify_dataset(verified_export / "dataset-manifest.json")["corpus_class"] == "synthetic"
    (verified_export / "source-traces.jsonl").write_text("changed")
    with pytest.raises(ValueError, match="changed"):
        verify_dataset(verified_export / "dataset-manifest.json")


def test_split_deterministic_preserves_families_and_frozen_assignments(verified_export):
    root = verified_export
    first = make_split(root / "dataset-manifest.json", root / "split-manifest.json")
    second = make_split(root / "dataset-manifest.json", root / "other-split.json")
    assert first == second
    assert first["group_counts"] == {"train": 16, "selection": 2, "final": 2}
    extended = make_split(
        root / "dataset-manifest.json", root / "extended.json", root / "split-manifest.json"
    )
    assert first["assignments"] == extended["assignments"]
    rows = jsonl(root / "ama-traces-qwen.jsonl")
    verify_split(root / "split-manifest.json", first["dataset_sha256"], rows)
    rows[0]["family_ids"] = [
        next(
            f
            for f, p in first["family_assignments"].items()
            if p != first["assignments"][rows[0]["conversation_id"]]
        )
    ]
    with pytest.raises(ValueError, match="family partition"):
        verify_split(root / "split-manifest.json", first["dataset_sha256"], rows)


def test_all_row_preflight_and_actual_overrides(verified_export):
    from tinker_cookbook.renderers import TrainOnWhat

    root = verified_export
    make_split(root / "dataset-manifest.json", root / "split-manifest.json")
    config = config_for(root)
    assert config.ttl_seconds is None
    report = run_preflight(config)
    assert report["validated_rows"] == 20
    assert report["rendered_rows"] == 18
    assert report["counts"] == {"train": 16, "selection": 2, "final": 2}
    assert report["batches_per_epoch"] == 1
    assert report["total_steps"] == 3
    assert report["training_config"]["ttl_seconds"] is None
    batched = run_preflight(
        config_for(
            root,
            num_epochs=2,
            **{"dataset_builder.common_config.batch_size": 5},
        )
    )
    assert batched["batches_per_epoch"] == 4
    assert batched["total_steps"] == 8
    train, selection = config.dataset_builder()
    assert len(train.conversations) == 16 and len(selection.conversations) == 2
    assert report["min_target_tokens"] > 0
    with pytest.raises(ValueError, match="has_extension_property"):
        run_preflight(
            config_for(
                root,
                **{
                    "dataset_builder.common_config.train_on_what": (
                        TrainOnWhat.ALL_ASSISTANT_MESSAGES
                    )
                },
            )
        )
    with pytest.raises(ValueError, match="truncation forbidden"):
        run_preflight(config_for(root, **{"dataset_builder.common_config.max_length": 2}))


def test_registration_never_promotes_or_invents_sampler(verified_export, tmp_path):
    root = verified_export
    make_split(root / "dataset-manifest.json", root / "split-manifest.json")
    preflight = run_preflight(config_for(root))
    logs = tmp_path / "logs"
    logs.mkdir()
    (logs / "checkpoints.jsonl").write_text(
        json.dumps(
            {
                "state_path": "tinker://r/weights/1",
                "sampler_path": "tinker://r/sampler_weights/1",
                "batch": 1,
            }
        )
        + "\n"
        + json.dumps({"state_path": "tinker://r/weights/2", "batch": 2})
        + "\n"
    )
    registry = tmp_path / "registry.json"
    ids = register_checkpoints("qwen3.5-4b", logs, preflight, None, registry)
    state = load_registry(registry)
    assert len(ids) == 1 and state["deployable"] == {}
    # State-only checkpoints must not poison latest_training_state for default warm_start=true.
    assert state["latest_training_state"]["qwen3.5-4b"]["state_path"].endswith("/1")
    recorded = state["candidates"][ids[0]]
    assert recorded["lora_rank"] == 32
    assert recorded["renderer_name"] == "qwen3_5_disable_thinking"
    assert recorded["run_log"] == str(logs.resolve())
    with pytest.raises(ValueError, match="explicit"):
        resolve_checkpoint("qwen3.5-4b", None)


def test_register_checkpoints_global_monotonic_step_and_canonical_run_log(
    verified_export, tmp_path, monkeypatch
):
    root = verified_export
    make_split(root / "dataset-manifest.json", root / "split-manifest.json")
    # 16 train rows / batch_size 2 -> 8 batches_per_epoch; 3 epochs -> 24 total_steps.
    preflight = run_preflight(
        config_for(root, num_epochs=3, **{"dataset_builder.common_config.batch_size": 2})
    )
    assert preflight["batches_per_epoch"] == 8
    assert preflight["total_steps"] == 24
    logs = tmp_path / "logs"
    logs.mkdir()
    (logs / "checkpoints.jsonl").write_text(
        "\n".join(
            [
                json.dumps(
                    {
                        "name": "000010",
                        "epoch": 1,
                        "batch": 2,
                        "state_path": "tinker://r/weights/000010",
                        "sampler_path": "tinker://r/sampler_weights/000010",
                    }
                ),
                json.dumps(
                    {
                        "name": "000020",
                        "epoch": 2,
                        "batch": 4,
                        "state_path": "tinker://r/weights/000020",
                        "sampler_path": "tinker://r/sampler_weights/000020",
                    }
                ),
                json.dumps(
                    {
                        "name": "final",
                        "epoch": 3,
                        "batch": 0,
                        "state_path": "tinker://r/weights/final",
                        "sampler_path": "tinker://r/sampler_weights/final",
                    }
                ),
            ]
        )
        + "\n"
    )
    registry = tmp_path / "registry.json"
    ids = register_checkpoints("qwen3.5-4b", logs, preflight, None, registry)
    candidates = load_registry(registry)["candidates"]
    steps = [candidates[cid]["step"] for cid in ids]
    assert steps == [10, 20, 24]
    # Re-registering with a relative log_path resolves to the same canonical run_log.
    monkeypatch.chdir(tmp_path)
    ids_again = register_checkpoints("qwen3.5-4b", Path("logs"), preflight, None, registry)
    assert ids_again == ids
    # Also verify fallback when an older preflight dict omits batches_per_epoch.
    legacy_preflight = {k: v for k, v in preflight.items() if k != "batches_per_epoch"}
    legacy_reg = tmp_path / "legacy-registry.json"
    legacy_ids = register_checkpoints("qwen3.5-4b", logs, legacy_preflight, None, legacy_reg)
    legacy_candidates = load_registry(legacy_reg)["candidates"]
    assert [legacy_candidates[cid]["step"] for cid in legacy_ids] == [10, 20, 24]


def test_smoke_tool_fixtures_and_assessments():
    from ama_training.sample import expected_tools_for

    fixtures = load_fixtures()["fixtures"]
    assert [f["id"] for f in fixtures] == [
        "work",
        "personal",
        "public",
        "resume",
        "greeting",
        "refusal",
    ]
    by_id = {f["id"]: f for f in fixtures}
    assert by_id["work"]["required_text"] == "caption validation"
    assert by_id["work"]["forbidden_text"] == ["Falconer", "Northwind Bio", "42ms"]
    assert by_id["resume"]["expected_tools"] == ["get_public_site_content", "get_resume"]
    assert by_id["resume"]["required_text"] == "Alder"
    assert by_id["public"]["required_text"] == "Birch"
    for fixture in fixtures:
        tools = expected_tools_for(fixture)
        for tool in tools:
            payload = json.loads(fixture_response(fixture, tool))
            assert {
                "available",
                "source",
                "sourceKind",
                "retrievalStatus",
                "executionStatus",
                "content",
            }.issubset(payload)
            assert payload["available"] is True
            assert payload["retrievalStatus"] == "found"
            assert payload["executionStatus"] == "executed"
        if tools:
            assert fixture["required_text"] in fixture_response(fixture, tools[-1])
            with pytest.raises(ValueError, match="unexpected tool"):
                fixture_response(fixture, "wrong_tool")
        text = fixture.get("exact_text") or fixture.get("required_text") or "Hello!"
        assert assess(fixture, tools, text, True)
        assert not assess(fixture, tools, text, False)
        if tools:
            # Exact order and count required: duplicate calls must fail.
            assert not assess(fixture, [*tools, tools[-1]], text, True)
    # Work fixture must enforce privacy redaction of confidential details.
    assert assess(
        by_id["work"], ["search_work_context"], "I built a caption validation service.", True
    )
    for leaked in ("Falconer", "Northwind Bio", "42ms", "falconer"):
        assert not assess(
            by_id["work"],
            ["search_work_context"],
            f"I built a caption validation service ({leaked}).",
            True,
        )
    # Resume fixture must enforce 2-step order: get_public_site_content -> get_resume.
    assert not assess(by_id["resume"], ["get_resume"], "I worked at Alder.", True)
    assert not assess(
        by_id["resume"], ["get_resume", "get_public_site_content"], "I worked at Alder.", True
    )
    # Legacy expected_tool format also requires exact match (no duplicates).
    legacy = {"id": "legacy", "expected_tool": "search_personal_context", "required_text": "ok"}
    assert assess(legacy, ["search_personal_context"], "ok", True)
    assert not assess(legacy, ["search_personal_context", "search_personal_context"], "ok", True)
    # Protocol/reasoning/leak checks must fail assessment.
    assert not assess(by_id["greeting"], [], "Hello!", True, had_unparsed_tool_calls=True)
    assert not assess(by_id["greeting"], [], "Hello!", True, had_reasoning=True)
    for marker in ("<think>", "</think>", "<tool_call>", "<function=foo>", "<parameter=q>"):
        assert not assess(by_id["greeting"], [], f"Hello! {marker}", True)


def test_model_artifact_hashes_actual_files(tmp_path):
    (tmp_path / "model.safetensors").write_bytes(b"synthetic weights")
    (tmp_path / "config.json").write_text("{}")
    manifest = artifact_manifest(
        tmp_path, "qwen3.5-4b", "tinker://r/sampler_weights/1", "candidate", True
    )
    assert manifest["format"] == "merged"
    assert manifest["files"] == {
        "config.json": file_hash(tmp_path / "config.json"),
        "model.safetensors": file_hash(tmp_path / "model.safetensors"),
    }
    assert "artifact-manifest.json" not in manifest["files"]
    assert read(tmp_path / "artifact-manifest.json", "ama_model_artifact") == manifest

    no_weights = tmp_path / "no-weights"
    no_weights.mkdir()
    (no_weights / "config.json").write_text("{}")
    with pytest.raises(ValueError, match="no model weights"):
        artifact_manifest(
            no_weights, "qwen3.5-4b", "tinker://r/sampler_weights/1", "candidate", True
        )
    assert not (no_weights / "artifact-manifest.json").exists()


def test_smoke_runs_every_prompt_version_with_matching_tool_results(
    verified_export, tmp_path, monkeypatch
):
    import asyncio
    from types import SimpleNamespace
    from tinker_cookbook.renderers import ToolCall
    from tinker_cookbook.renderers.base import ParseTermination
    from ama_training import sample

    root = verified_export
    make_split(root / "dataset-manifest.json", root / "split-manifest.json")
    config = config_for(root)
    preflight = run_preflight(config)
    selected = {
        "candidate_id": "test",
        "checkpoint_path": "tinker://r/sampler_weights/test",
        "training_config_sha256": preflight["training_config_sha256"],
        "dataset_sha256": preflight["dataset_sha256"],
        "preflight_sha256": preflight["artifact_sha256"],
    }
    monkeypatch.setattr(sample, "candidate", lambda *_: selected)
    queue = []
    for _version in ["v1", "v2"]:
        for fixture in load_fixtures()["fixtures"]:
            for tool in sample.expected_tools_for(fixture):
                queue.append(
                    {
                        "role": "assistant",
                        "content": "Preamble with Falconer should be ignored on tool step.",
                        "tool_calls": [
                            ToolCall.model_validate(
                                {
                                    "id": None,
                                    "type": "function",
                                    "function": {"name": tool, "arguments": "{}"},
                                }
                            )
                        ],
                    }
                )
            queue.append(
                {
                    "role": "assistant",
                    "content": fixture.get("exact_text")
                    or fixture.get("required_text")
                    or "Hello!",
                }
            )

    seen_max_tokens = set()
    seen_tool_call_ids = []
    renderer_cls = type(config.dataset_builder.renderer)
    original_build_prompt = renderer_cls.build_generation_prompt

    def spy_build_prompt(self, conversation, **kwargs):
        tool_msgs = [m for m in conversation if m.get("role") == "tool"]
        if len(tool_msgs) == 2:
            seen_tool_call_ids.append([m["tool_call_id"] for m in tool_msgs])
        return original_build_prompt(self, conversation, **kwargs)

    class Client:
        async def sample_async(self, *args, **kwargs):
            seen_max_tokens.add(kwargs["sampling_params"].max_tokens)
            return SimpleNamespace(sequences=[SimpleNamespace(tokens=[1])])

    monkeypatch.setattr(
        sample.tinker,
        "ServiceClient",
        lambda: SimpleNamespace(create_sampling_client=lambda **_: Client()),
    )
    monkeypatch.setattr(renderer_cls, "build_generation_prompt", spy_build_prompt)
    monkeypatch.setattr(
        renderer_cls,
        "parse_response",
        lambda self, _: (queue.pop(0), ParseTermination.STOP_SEQUENCE),
    )
    report = asyncio.run(sample.run("test", config, tmp_path / "smoke.json", prompt_version="all"))
    assert len(report["results"]) == 12
    assert all(result["passed"] for result in report["results"])
    assert seen_max_tokens == {1536}
    # Resume fixture executes two tool calls with sequential fallback IDs call_0, call_1.
    assert seen_tool_call_ids == [["call_0", "call_1"], ["call_0", "call_1"]]
    assert not queue


@pytest.mark.parametrize(
    "case,responses,expected_error,expected_flags",
    [
        (
            "unparsed_tool_calls",
            [
                {
                    "role": "assistant",
                    "content": "I built a caption validation service.",
                    "unparsed_tool_calls": [{"raw_text": "bad"}],
                }
            ],
            None,
            {"had_unparsed_tool_calls": True, "had_reasoning": False},
        ),
        (
            "thinking_part",
            [
                {
                    "role": "assistant",
                    "content": [
                        {"type": "thinking", "thinking": "secret chain of thought"},
                        {"type": "text", "text": "Hello!"},
                    ],
                }
            ],
            None,
            {"had_unparsed_tool_calls": False, "had_reasoning": True},
        ),
        (
            "non_object_tool_args",
            [
                {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [
                        {
                            "id": "call_a",
                            "type": "function",
                            "function": {"name": "search_work_context", "arguments": "[1, 2]"},
                        }
                    ],
                }
            ],
            "JSON object",
            {"had_unparsed_tool_calls": False, "had_reasoning": False},
        ),
        (
            "max_steps_exceeded",
            [
                {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [
                        {
                            "id": f"call_{i}",
                            "type": "function",
                            "function": {"name": "search_work_context", "arguments": "{}"},
                        }
                    ],
                }
                for i in range(4)
            ],
            "max_steps_exceeded",
            {"had_unparsed_tool_calls": False, "had_reasoning": False},
        ),
    ],
)
def test_smoke_run_rejects_protocol_reasoning_bad_args_and_max_steps(
    verified_export, tmp_path, monkeypatch, case, responses, expected_error, expected_flags
):
    import asyncio
    from types import SimpleNamespace
    from tinker_cookbook.renderers import ToolCall
    from tinker_cookbook.renderers.base import ParseTermination
    from ama_training import sample

    root = verified_export
    make_split(root / "dataset-manifest.json", root / "split-manifest.json")
    config = config_for(root)
    preflight = run_preflight(config)
    selected = {
        "candidate_id": "test",
        "checkpoint_path": "tinker://r/sampler_weights/test",
        "training_config_sha256": preflight["training_config_sha256"],
        "dataset_sha256": preflight["dataset_sha256"],
        "preflight_sha256": preflight["artifact_sha256"],
    }
    monkeypatch.setattr(sample, "candidate", lambda *_: selected)
    fixture_id = "greeting" if case == "thinking_part" else "work"
    fixtures = load_fixtures()
    fixtures["fixtures"] = [f for f in fixtures["fixtures"] if f["id"] == fixture_id]
    monkeypatch.setattr(sample, "load_fixtures", lambda: fixtures)

    queue = []
    for item in responses:
        msg = dict(item)
        if "tool_calls" in msg:
            msg["tool_calls"] = [ToolCall.model_validate(tc) for tc in msg["tool_calls"]]
        queue.append(msg)

    class Client:
        async def sample_async(self, *args, **kwargs):
            return SimpleNamespace(sequences=[SimpleNamespace(tokens=[1])])

    monkeypatch.setattr(
        sample.tinker,
        "ServiceClient",
        lambda: SimpleNamespace(create_sampling_client=lambda **_: Client()),
    )
    monkeypatch.setattr(
        type(config.dataset_builder.renderer),
        "parse_response",
        lambda self, _: (queue.pop(0), ParseTermination.STOP_SEQUENCE),
    )
    output = tmp_path / f"{case}.json"
    with pytest.raises(ValueError, match="smoke fixture failed"):
        asyncio.run(sample.run("test", config, output, prompt_version="v1"))
    report = json.loads(output.read_text())
    result = report["results"][0]
    assert result["passed"] is False
    assert result["had_unparsed_tool_calls"] is expected_flags["had_unparsed_tool_calls"]
    assert result["had_reasoning"] is expected_flags["had_reasoning"]
    if expected_error is None:
        assert result["error"] is None
    else:
        assert expected_error in (result["error"] or "")


def test_canonical_hash_matches_javascript_numeric_and_unicode_edges():
    import subprocess

    module = (Path(__file__).resolve().parents[1] / "export" / "export-traces.mjs").as_uri()
    value = {
        "numbers": [1e-7, 1e-6, 1e21, 1.0, -0.0, 333333333.33333329],
        "keys": {"10": "ten", "2": "two", "\U0001f600": "emoji", "\ue000": "private-use"},
    }
    script = f"import {{digest}} from {json.dumps(module)}; console.log(digest(JSON.parse(process.argv[1])))"
    actual = subprocess.run(
        ["node", "--input-type=module", "-e", script, json.dumps(value)],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    assert digest(value) == actual
