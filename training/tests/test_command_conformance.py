"""Offline CLI contracts: explicit prompt selection and full validation with previews."""
import asyncio
import json
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from ama_training import sample, train, validate
from ama_training.dataset import AmaTraceDatasetBuilder
from ama_training.split import make_split


def smoke_setup(monkeypatch, versions=("v1", "v2")):
    preflight = {
        "artifact_sha256": "preflight",
        "training_config_sha256": "config",
        "dataset_sha256": "dataset",
        "prompt_versions": list(versions),
    }
    selected = {
        "checkpoint_path": "tinker://synthetic/candidate",
        "preflight_sha256": "preflight",
        "training_config_sha256": "config",
        "dataset_sha256": "dataset",
    }
    manifest = {
        version: SimpleNamespace(tools=[], system_prompt=f"PRIVATE_SYSTEM_{version}")
        for version in versions
    }
    monkeypatch.setattr(sample, "candidate", lambda *_: selected)
    monkeypatch.setattr(sample, "run_preflight", lambda _: preflight)
    monkeypatch.setattr(sample, "load_manifest", lambda _: manifest)
    monkeypatch.setattr(
        sample,
        "load_fixtures",
        lambda: {
            "fixtures": [
                {
                    "id": "synthetic",
                    "question": "PRIVATE_QUESTION",
                    "expected_tool": None,
                    "tool_results": {},
                    "required_text": "safe",
                }
            ]
        },
    )
    prompts = []

    def generation_prompt(conversation, **_):
        prompts.append(conversation)
        return SimpleNamespace()

    renderer = SimpleNamespace(
        create_conversation_prefix_with_tools=lambda tools, system: [
            {"role": "system", "content": system}
        ],
        build_generation_prompt=generation_prompt,
        get_stop_sequences=lambda: ["stop"],
        parse_response=lambda _: (
            {"role": "assistant", "content": "A safe answer."},
            SimpleNamespace(is_clean=True),
        ),
    )
    config = SimpleNamespace(
        dataset_builder=SimpleNamespace(
            manifest_path="captured.json", renderer=renderer, effort=None
        )
    )

    class Client:
        async def sample_async(self, *_args, **_kwargs):
            return SimpleNamespace(sequences=[SimpleNamespace(tokens=[1])])

    service = Mock(return_value=SimpleNamespace(create_sampling_client=lambda **_: Client()))
    monkeypatch.setattr(sample.tinker, "ServiceClient", service)
    return config, service, prompts


@pytest.mark.parametrize(
    "selector,error",
    [
        (None, "multiple prompt versions"),
        ("missing", "unknown prompt_version"),
        ("", "must name"),
    ],
)
def test_sample_rejects_invalid_selection_before_tinker(monkeypatch, tmp_path, selector, error):
    config, service, _ = smoke_setup(monkeypatch)
    output = tmp_path / "smoke.json"
    with pytest.raises(ValueError, match=error):
        asyncio.run(sample.run("candidate", config, output, prompt_version=selector))
    service.assert_not_called()
    assert not output.exists()


@pytest.mark.parametrize("selector,expected", [("v1", ["v1"]), ("all", ["v1", "v2"])])
def test_sample_runs_only_the_explicit_selection(monkeypatch, tmp_path, selector, expected):
    config, service, prompts = smoke_setup(monkeypatch)
    output = tmp_path / "smoke.json"
    report = asyncio.run(sample.run("candidate", config, output, prompt_version=selector))
    assert report["prompt_versions"] == expected
    assert report["prompt_version_selection"] == selector
    assert [row["prompt_version"] for row in report["results"]] == expected
    assert len(prompts) == len(expected)
    service.assert_called_once()
    assert "PRIVATE_" not in output.read_text()


def test_sample_infers_only_a_single_manifest_version(monkeypatch, tmp_path):
    config, service, _ = smoke_setup(monkeypatch, ("v1",))
    report = asyncio.run(sample.run("candidate", config, tmp_path / "smoke.json"))
    assert report["prompt_versions"] == ["v1"]
    service.assert_called_once()


def test_manifest_ambiguity_is_explicit_even_if_candidate_uses_only_one_version():
    manifest = {"v1": object(), "v2": object()}
    with pytest.raises(ValueError, match="multiple prompt versions"):
        sample.select_prompt_versions(manifest, ["v1"])
    with pytest.raises(ValueError, match="candidate's training preflight"):
        sample.select_prompt_versions(manifest, ["v1"], "v2")
    assert list(sample.select_prompt_versions(manifest, ["v1"], "all")) == ["v1"]


def _validate_args(verified_export, tmp_path, monkeypatch):
    root = verified_export
    make_split(root / "dataset-manifest.json", root / "split-manifest.json")
    monkeypatch.setattr(train, "TRAINING_DIR", tmp_path)
    monkeypatch.setattr(train, "CHECKPOINT_REGISTRY", tmp_path / "registry.json")
    return [
        "preset=qwen3.5-4b",
        f"dataset_builder.file_path={root / 'ama-traces-qwen.jsonl'}",
        f"dataset_builder.manifest_path={root / 'prompt-manifest.json'}",
        f"dataset_builder.dataset_manifest_path={root / 'dataset-manifest.json'}",
        f"dataset_builder.split_manifest_path={root / 'split-manifest.json'}",
    ]


def _parse_previews(stdout):
    return [
        json.loads(line.removeprefix("Preview: "))
        for line in stdout.splitlines()
        if line.startswith("Preview: ")
    ]


def test_preview_limit_does_not_reduce_full_validation_or_saved_evidence(
    verified_export, qwen_tokenizer, monkeypatch, tmp_path, capsys
):
    args = _validate_args(verified_export, tmp_path, monkeypatch)
    output = tmp_path / "preflight.json"
    report = validate.main([*args, "limit=1", f"output={output}"])
    assert report["validated_rows"] == 20
    assert report["rendered_rows"] == 18
    assert report["counts"] == {"train": 16, "selection": 2, "final": 2}
    assert report == json.loads(output.read_text())
    stdout = capsys.readouterr().out
    previews = _parse_previews(stdout)
    assert len(previews) == 1
    assert previews[0]["partition"] != "final"
    assert "Synthetic question" not in stdout and "Synthetic reply" not in stdout
    assert "Validated 20 rows, rendered 18 train/selection rows" in stdout

    # Requesting more previews than non-final rows guarantees validate.preview_metadata
    # skips every final-partition row regardless of hash partition ordering.
    report_all = validate.main([*args, "limit=20"])
    assert report_all["artifact_sha256"] == report["artifact_sha256"]
    stdout_all = capsys.readouterr().out
    all_previews = _parse_previews(stdout_all)
    assert len(all_previews) == 18
    assert all(preview["partition"] != "final" for preview in all_previews)
    assert "Synthetic question" not in stdout_all and "Synthetic reply" not in stdout_all


def test_validation_rejects_errors_beyond_the_preview_limit(
    verified_export, qwen_tokenizer, monkeypatch, tmp_path, capsys
):
    args = _validate_args(verified_export, tmp_path, monkeypatch)
    _, config = train.resolve_config(args, registry_path=tmp_path / "registry.json")
    non_final_lengths = [
        config.dataset_builder.render(conversation)[0].length
        for _, partition, conversation in config.dataset_builder.conversations_with_metadata()
        if partition != "final"
    ]
    first_length = non_final_lengths[0]
    assert max(non_final_lengths[1:]) > first_length

    preview_calls = 0
    real_preview = validate.preview_metadata

    def spy_preview(builder, limit):
        nonlocal preview_calls
        preview_calls += 1
        return real_preview(builder, limit)

    monkeypatch.setattr(validate, "preview_metadata", spy_preview)
    output = tmp_path / "failed-preflight.json"
    with pytest.raises(ValueError, match="exceeds max_length; truncation forbidden"):
        validate.main(
            [
                *args,
                "limit=1",
                f"dataset_builder.common_config.max_length={first_length}",
                f"output={output}",
            ]
        )
    assert preview_calls == 0
    assert not output.exists()
    assert "Preview:" not in capsys.readouterr().out


def test_validation_default_prints_no_example_text_or_preview(
    verified_export, qwen_tokenizer, monkeypatch, tmp_path, capsys
):
    args = _validate_args(verified_export, tmp_path, monkeypatch)
    read_calls = 0
    real_read = AmaTraceDatasetBuilder.conversations_with_metadata

    def spy_read(self):
        nonlocal read_calls
        read_calls += 1
        return real_read(self)

    monkeypatch.setattr(AmaTraceDatasetBuilder, "conversations_with_metadata", spy_read)
    report = validate.main(args)
    assert report["validated_rows"] == 20
    assert report["rendered_rows"] == 18
    assert read_calls == 1
    stdout = capsys.readouterr().out
    assert "Preview:" not in stdout
    assert "Synthetic question" not in stdout and "Synthetic reply" not in stdout


@pytest.mark.parametrize("value", ["-1", "101", "1.5", "NaN", "", "1e2"])
def test_invalid_preview_limit_fails_before_config_or_preflight(monkeypatch, value):
    resolve = Mock()
    preflight = Mock()
    monkeypatch.setattr(validate, "resolve_config", resolve)
    monkeypatch.setattr(validate, "run_preflight", preflight)
    with pytest.raises(ValueError, match="limit must be an integer"):
        validate.main([f"limit={value}"])
    resolve.assert_not_called()
    preflight.assert_not_called()


def test_preview_limit_bounds_and_duplicate_options():
    assert validate.parse_preview_limit("0") == 0
    assert validate.parse_preview_limit("100") == 100
    with pytest.raises(ValueError, match="duplicate limit"):
        validate.main(["limit=1", "limit=2"])
    with pytest.raises(ValueError, match="duplicate registry"):
        validate.main(["registry=a.json", "registry=b.json"])
    with pytest.raises(ValueError, match="duplicate prompt_version"):
        sample.main(
            ["candidate=id", "output=report.json", "prompt_version=v1", "prompt_version=all"]
        )
