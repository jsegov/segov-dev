"""Keep original warm-start provenance while registry progress advances, entirely offline."""

import json
import shutil
from types import SimpleNamespace

import pytest
import tinker

from ama_training import sample, score, train, validate
from ama_training.provenance import read, seal, write
from ama_training.registry import candidate, load_registry, transaction
from ama_training.split import make_split


def _make_train_without_network(root_dir, calls):
    async def train_without_network(config):
        calls.append(config)
        name = config.log_path.rsplit("/", 1)[-1]
        path = root_dir / name / "checkpoints.jsonl"
        path.write_text(
            json.dumps(
                {
                    "state_path": f"tinker://{name}/weights/final",
                    "sampler_path": f"tinker://{name}/sampler_weights/final",
                    "batch": 10,
                }
            )
            + "\n"
        )

    return train_without_network


@pytest.fixture(scope="session")
def _warm_runs_template(tmp_path_factory, _verified_export_template, qwen_tokenizer):
    template_root = tmp_path_factory.mktemp("warm-runs-template")
    root = template_root / "dataset"
    shutil.copytree(_verified_export_template, root)
    registry = template_root / "registry.json"
    make_split(root / "dataset-manifest.json", root / "split-manifest.json")
    common = [
        "preset=qwen3.5-4b",
        f"dataset_builder.file_path={root / 'ama-traces-qwen.jsonl'}",
        f"dataset_builder.manifest_path={root / 'prompt-manifest.json'}",
        f"dataset_builder.dataset_manifest_path={root / 'dataset-manifest.json'}",
        f"dataset_builder.split_manifest_path={root / 'split-manifest.json'}",
    ]
    calls = []
    args = {
        name: [*common, f"log_path={template_root / name}"] for name in ("base", "child", "next")
    }
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(train, "CHECKPOINT_REGISTRY", registry)
        mp.setattr(train.train, "main", _make_train_without_network(template_root, calls))
        train.main(args["base"])
        train.main(args["child"])
    candidates = {
        value["state_path"].split("/")[2]: value
        for value in load_registry(registry)["candidates"].values()
    }
    assert candidates["base"]["warm_start"] is None
    assert candidates["child"]["warm_start"] == candidates["base"]["state_path"]
    pointer = load_registry(registry)["latest_training_state"]["qwen3.5-4b"]
    assert pointer["state_path"] == candidates["child"]["state_path"]
    return template_root, calls


@pytest.fixture
def warm_runs(tmp_path, _warm_runs_template, monkeypatch):
    template_root, template_calls = _warm_runs_template
    shutil.copytree(template_root, tmp_path, dirs_exist_ok=True)
    root = tmp_path / "dataset"
    registry = tmp_path / "registry.json"
    reg = load_registry(registry)
    by_name = {
        value["state_path"].split("/")[2]: (cid, value)
        for cid, value in reg["candidates"].items()
    }
    base_id, base_val = by_name["base"]
    child_id, child_val = by_name["child"]
    new_base = seal(
        {
            **{k: v for k, v in base_val.items() if k != "artifact_sha256"},
            "run_log": str((tmp_path / "base").resolve()),
        }
    )
    new_child = seal(
        {
            **{k: v for k, v in child_val.items() if k != "artifact_sha256"},
            "parent_candidate_sha256": new_base["artifact_sha256"],
            "run_log": str((tmp_path / "child").resolve()),
        }
    )
    reg["candidates"][base_id] = new_base
    reg["candidates"][child_id] = new_child
    reg["latest_training_state"]["qwen3.5-4b"]["run_log"] = str((tmp_path / "child").resolve())
    registry.write_text(json.dumps(seal(reg), indent=2) + "\n", encoding="utf-8")

    monkeypatch.setattr(train, "CHECKPOINT_REGISTRY", registry)
    calls = list(template_calls)
    monkeypatch.setattr(train.train, "main", _make_train_without_network(tmp_path, calls))
    common = [
        "preset=qwen3.5-4b",
        f"dataset_builder.file_path={root / 'ama-traces-qwen.jsonl'}",
        f"dataset_builder.manifest_path={root / 'prompt-manifest.json'}",
        f"dataset_builder.dataset_manifest_path={root / 'dataset-manifest.json'}",
        f"dataset_builder.split_manifest_path={root / 'split-manifest.json'}",
    ]
    args = {name: [*common, f"log_path={tmp_path / name}"] for name in ("base", "child", "next")}
    candidates = {"base": new_base, "child": new_child}
    return SimpleNamespace(
        root=root, registry=registry, args=args, candidates=candidates, calls=calls
    )


@pytest.mark.parametrize("name", ["base", "child"])
@pytest.mark.parametrize("partition", ["selection", "final"])
def test_candidate_score_and_sample_reuse_original_arguments_after_registration(
    warm_runs, name, partition, tmp_path, monkeypatch
):
    runs = warm_runs
    selected = runs.candidates[name]
    state_paths, sampler_paths = [], []
    _, config = train.resolve_config(
        runs.args[name], candidate_id=selected["candidate_id"], registry_path=runs.registry
    )
    tokens = config.dataset_builder.tokenizer.encode("Hello!<|im_end|>")

    class Client:
        async def forward_async(self, data, *, loss_fn):
            assert loss_fn == "cross_entropy" and len(data) == 2

            async def result():
                return SimpleNamespace(
                    loss_fn_outputs=[
                        {
                            "logprobs": tinker.TensorData(
                                data=[-1.25] * len(datum.loss_fn_inputs["weights"].data),
                                dtype="float32",
                                shape=[len(datum.loss_fn_inputs["weights"].data)],
                            )
                        }
                        for datum in data
                    ]
                )

            return SimpleNamespace(result_async=result)

        async def sample_async(self, *args, **kwargs):
            return SimpleNamespace(sequences=[SimpleNamespace(tokens=tokens)])

    class OfflineService:
        async def create_training_client_from_state_async(self, state_path):
            state_paths.append(state_path)
            return Client()

        def create_sampling_client(self, *, model_path):
            sampler_paths.append(model_path)
            return Client()

    monkeypatch.setattr(tinker, "ServiceClient", OfflineService)
    fixtures = sample.load_fixtures()
    fixtures["fixtures"] = [f for f in fixtures["fixtures"] if f["id"] == "greeting"]
    monkeypatch.setattr(sample, "load_fixtures", lambda: fixtures)
    nll_path, smoke_path = tmp_path / "nll.json", tmp_path / "smoke.json"
    bindings = [f"candidate={selected['candidate_id']}", f"registry={runs.registry}"]
    final_bindings = []
    if partition == "final":
        # Seed the same locked-winner/claimed-attempt state required by score;
        # release gate behavior is covered separately, without any final model call.
        decision = seal(
            {
                "schema_version": 1,
                "kind": "ama_selection_decision",
                "policy": {
                    "final_dataset_sha256": selected["evaluation_datasets"]["final_dataset_sha256"]
                },
                "winner": {"candidate_id": selected["candidate_id"]},
            }
        )
        decision_path = tmp_path / "decision.json"
        write(decision_path, decision)
        with transaction(runs.registry) as registry:
            registry["decisions"][decision["policy"]["final_dataset_sha256"]] = {
                "status": "final_running",
                "final_attempt_id": "offline-attempt",
                "decision": decision,
            }
        final_bindings = [f"decision={decision_path}", "final_attempt=offline-attempt"]
    score.main(
        [
            *bindings,
            f"output={nll_path}",
            f"partition={partition}",
            *final_bindings,
            *runs.args[name],
        ]
    )
    if name == "base" and partition == "selection":
        monkeypatch.setattr(sample, "DEFAULT_REGISTRY", runs.registry)
        monkeypatch.setattr(train, "CHECKPOINT_REGISTRY", tmp_path / "unused-train-registry.json")
        sample_bindings = [f"candidate={selected['candidate_id']}"]
    else:
        sample_bindings = bindings
    sample.main([*sample_bindings, f"output={smoke_path}", "prompt_version=all", *runs.args[name]])
    nll, smoke = read(nll_path, "ama_nll"), read(smoke_path, "ama_smoke")
    assert nll["nll"] == pytest.approx(1.25)
    assert "bpb" in nll and nll["bpb"] > 0
    assert nll["partition"] == partition
    assert nll["training_config_sha256"] == selected["training_config_sha256"]
    assert smoke["training_config_sha256"] == selected["training_config_sha256"]
    assert state_paths == [selected["state_path"]]
    assert sampler_paths == [selected["checkpoint_path"]]
    assert smoke["prompt_versions"] == ["v1", "v2"]
    assert all(result["passed"] for result in smoke["results"])


def test_same_run_resume_preserves_parent_and_new_run_reads_latest(warm_runs):
    runs = warm_runs
    before = candidate(runs.candidates["child"]["candidate_id"], runs.registry)
    train.main(runs.args["child"])
    assert runs.calls[-1].load_checkpoint_path == runs.candidates["base"]["state_path"]
    assert candidate(before["candidate_id"], runs.registry) == before
    # The original default-warm-start base run remains a base run, too.
    _, base = train.resolve_config(runs.args["base"], resume=True)
    assert base.load_checkpoint_path is None
    train.main(runs.args["next"])
    assert runs.calls[-1].load_checkpoint_path == before["state_path"]


@pytest.mark.parametrize("name", ["base", "child"])
def test_validate_uses_the_same_saved_run_parent_as_training(warm_runs, name, tmp_path):
    runs = warm_runs
    output = tmp_path / "validated.json"
    report = validate.main([*runs.args[name], f"output={output}"])
    assert report["artifact_sha256"] == runs.candidates[name]["preflight_sha256"]
    original_parent = runs.candidates[name]["warm_start"]
    assert (
        read(output, "ama_preflight")["training_config"]["load_checkpoint_path"] == original_parent
    )


@pytest.mark.parametrize(
    "option", ["warm_start=false", "warm_start_from=OTHER", "load_checkpoint_path=OTHER"]
)
@pytest.mark.parametrize("context", ["candidate", "resume"])
def test_explicit_conflicting_checkpoint_is_rejected(warm_runs, option, context):
    runs = warm_runs
    kwargs = (
        {"candidate_id": runs.candidates["child"]["candidate_id"], "registry_path": runs.registry}
        if context == "candidate"
        else {"resume": True}
    )
    with pytest.raises(ValueError, match="explicit warm-start setting differs"):
        train.resolve_config([*runs.args["child"], option], **kwargs)


def test_explicit_matching_parent_and_other_config_mismatches_remain_checked(
    warm_runs, monkeypatch, tmp_path
):
    runs = warm_runs
    selected = runs.candidates["child"]
    _, config = train.resolve_config(
        [*runs.args["child"], f"warm_start_from={selected['warm_start']}"],
        candidate_id=selected["candidate_id"],
        registry_path=runs.registry,
    )
    assert config.load_checkpoint_path == selected["warm_start"]

    def no_service():
        pytest.fail("invalid configuration reached Tinker")

    monkeypatch.setattr(tinker, "ServiceClient", no_service)
    with pytest.raises(ValueError, match="differ from training preflight"):
        score.main(
            [
                f"candidate={selected['candidate_id']}",
                f"registry={runs.registry}",
                f"output={tmp_path / 'invalid.json'}",
                *runs.args["child"],
                "learning_rate=1e-5",
            ]
        )


@pytest.mark.parametrize("damage", ["missing", "inconsistent"])
def test_resume_rejects_missing_or_inconsistent_run_provenance(warm_runs, damage):
    runs = warm_runs
    path = runs.root.parent / "child" / "run-manifest.json"
    if damage == "missing":
        path.unlink()
    else:
        manifest = read(path, "ama_run")
        manifest.pop("artifact_sha256")
        manifest["warm_start"] = "tinker://other/weights/final"
        write(path, seal(manifest))
    with pytest.raises(ValueError, match=f"existing run has {damage} provenance"):
        train.main(runs.args["child"])
    assert len(runs.calls) == 2


@pytest.mark.parametrize(
    "bad_args,match",
    [
        (["preset=qwen3.5-4b", "preset=qwen3.5-4b"], "duplicate preset"),
        (["warm_start=true", "warm_start=false"], "duplicate warm_start"),
        (["warm_start_from=a", "warm_start_from=b"], "duplicate warm_start_from"),
        (["registry=a.json", "registry=b.json"], "duplicate registry"),
        (["warm_start=maybe"], "invalid warm_start"),
        (["warm_start=false", "warm_start_from=tinker://x/weights/1"], "conflicting"),
        (["warm_start_from="], "cannot be empty"),
        (["registry="], "cannot be empty"),
    ],
)
def test_train_cli_rejects_duplicate_invalid_and_conflicting_options(bad_args, match):
    with pytest.raises(ValueError, match=match):
        train.resolve_config(bad_args)


def test_train_main_accepts_explicit_registry_option(verified_export, tmp_path, monkeypatch):
    root = verified_export
    make_split(root / "dataset-manifest.json", root / "split-manifest.json")
    custom_registry = tmp_path / "custom-registry.json"
    default_registry = tmp_path / "unused-default.json"
    monkeypatch.setattr(train, "CHECKPOINT_REGISTRY", default_registry)

    async def train_without_network(config):
        path = tmp_path / "run" / "checkpoints.jsonl"
        path.write_text(
            json.dumps(
                {
                    "name": "final",
                    "epoch": 3,
                    "batch": 0,
                    "state_path": "tinker://run/weights/final",
                    "sampler_path": "tinker://run/sampler_weights/final",
                }
            )
            + "\n"
        )

    monkeypatch.setattr(train.train, "main", train_without_network)
    train.main(
        [
            "preset=qwen3.5-4b",
            f"registry={custom_registry}",
            f"log_path={tmp_path / 'run'}",
            f"dataset_builder.file_path={root / 'ama-traces-qwen.jsonl'}",
            f"dataset_builder.manifest_path={root / 'prompt-manifest.json'}",
            f"dataset_builder.dataset_manifest_path={root / 'dataset-manifest.json'}",
            f"dataset_builder.split_manifest_path={root / 'split-manifest.json'}",
        ]
    )
    assert custom_registry.exists()
    assert not default_registry.exists()
    assert len(load_registry(custom_registry)["candidates"]) == 1


def test_warm_start_rejects_lora_rank_and_renderer_name_mismatch_in_train_validate_and_lineage(
    warm_runs, tmp_path
):
    from ama_training.registry import verify_candidate_lineage

    runs = warm_runs
    # lora_rank mismatch rejected in both train.main and validate.main before network work.
    with pytest.raises(ValueError, match="lora_rank"):
        train.main([*runs.args["next"], "lora_rank=16"])
    assert len(runs.calls) == 2

    out = tmp_path / "bad-validate.json"
    with pytest.raises(ValueError, match="lora_rank"):
        validate.main(
            [*runs.args["next"], f"registry={runs.registry}", "lora_rank=16", f"output={out}"]
        )
    assert not out.exists()

    # renderer_name mismatch rejected in both train.main and validate.main before network work.
    renderer_override = [
        "renderer_name=qwen3_5",
        "dataset_builder.common_config.renderer_name=qwen3_5",
    ]
    with pytest.raises(ValueError, match="renderer_name"):
        train.main([*runs.args["next"], *renderer_override])
    assert len(runs.calls) == 2
    with pytest.raises(ValueError, match="renderer_name"):
        validate.main([*runs.args["next"], f"registry={runs.registry}", *renderer_override])

    # verify_candidate_lineage enforces lora_rank and renderer_name on candidate dicts.
    reg = load_registry(runs.registry)
    child = reg["candidates"][runs.candidates["child"]["candidate_id"]]
    bad_rank = seal({**{k: v for k, v in child.items() if k != "artifact_sha256"}, "lora_rank": 16})
    with pytest.raises(ValueError, match="lora_rank"):
        verify_candidate_lineage(bad_rank, reg)
    bad_renderer = seal(
        {
            **{k: v for k, v in child.items() if k != "artifact_sha256"},
            "renderer_name": "qwen3_5",
        }
    )
    with pytest.raises(ValueError, match="renderer_name"):
        verify_candidate_lineage(bad_renderer, reg)


def test_validate_checks_explicit_log_path_preflight_and_ignores_default_log_dir(
    warm_runs, tmp_path, monkeypatch
):
    runs = warm_runs
    # Populate a conflicting default log dir (with base's warm_start=None) and point the
    # default registry elsewhere so both resume=explicit_log_path and registry= forwarding
    # are genuinely exercised.
    monkeypatch.setattr(train, "TRAINING_DIR", tmp_path)
    default_log = tmp_path / "logs" / "ama-qwen3.5-4b"
    default_log.mkdir(parents=True)
    for filename in ("preflight.json", "run-manifest.json"):
        (default_log / filename).write_bytes((tmp_path / "base" / filename).read_bytes())
    unused_registry = tmp_path / "unused-default-registry.json"
    monkeypatch.setattr(train, "CHECKPOINT_REGISTRY", unused_registry)

    # Matching explicit log_path succeeds using child's saved parent and explicit registry=.
    valid_child = validate.main([*runs.args["child"], f"registry={runs.registry}"])
    assert valid_child["artifact_sha256"] == runs.candidates["child"]["preflight_sha256"]
    assert (
        valid_child["training_config"]["load_checkpoint_path"]
        == runs.candidates["base"]["state_path"]
    )

    # Existing explicit log_path with changed hyperparameter must fail parity check.
    bad_out = tmp_path / "mismatch.json"
    with pytest.raises(ValueError, match="different or missing provenance"):
        validate.main(
            [
                *runs.args["child"],
                f"registry={runs.registry}",
                "learning_rate=1e-5",
                f"output={bad_out}",
            ]
        )
    assert not bad_out.exists()

    # Without explicit log_path=, validate ignores the populated default log directory
    # and resolves child from the explicitly forwarded registry=.
    no_log_args = [arg for arg in runs.args["next"] if not arg.startswith("log_path=")]
    report = validate.main([*no_log_args, f"registry={runs.registry}"])
    assert report["training_config"]["load_checkpoint_path"] == runs.candidates["child"]["state_path"]
    assert not unused_registry.exists()


def test_score_dry_run_validates_final_before_claim_without_tinker_or_output(
    warm_runs, tmp_path, monkeypatch
):
    runs = warm_runs
    selected = runs.candidates["child"]
    decision = seal(
        {
            "schema_version": 1,
            "kind": "ama_selection_decision",
            "policy": {
                "final_dataset_sha256": selected["evaluation_datasets"]["final_dataset_sha256"]
            },
            "winner": {"candidate_id": selected["candidate_id"]},
        }
    )
    decision_path = tmp_path / "decision.json"
    write(decision_path, decision)
    with transaction(runs.registry) as registry:
        registry["decisions"][decision["policy"]["final_dataset_sha256"]] = {
            "status": "locked",
            "decision": decision,
        }

    def no_service():
        pytest.fail("dry_run must never create a Tinker ServiceClient")

    monkeypatch.setattr(tinker, "ServiceClient", no_service)

    # Pre-claim dry_run succeeds on locked state without output= or final_attempt=.
    result = score.main(
        [
            f"candidate={selected['candidate_id']}",
            "partition=final",
            f"decision={decision_path}",
            f"registry={runs.registry}",
            "dry_run=true",
            *runs.args["child"],
        ]
    )
    assert result["dry_run"] is True
    assert result["partition"] == "final"
    assert result["examples"] == 2
    assert result["selection_decision_sha256"] == decision["artifact_sha256"]

    # Even if output= is passed with dry_run=true, it must not be written.
    unwritten = tmp_path / "should-not-exist.json"
    score.main(
        [
            f"candidate={selected['candidate_id']}",
            "partition=final",
            f"decision={decision_path}",
            f"registry={runs.registry}",
            f"output={unwritten}",
            "dry_run=1",
            *runs.args["child"],
        ]
    )
    assert not unwritten.exists()

    # Non-dry-run still rejects locked (unclaimed) state.
    with pytest.raises(ValueError, match="locked winner"):
        score.main(
            [
                f"candidate={selected['candidate_id']}",
                "partition=final",
                f"decision={decision_path}",
                f"registry={runs.registry}",
                f"output={unwritten}",
                "dry_run=false",
                *runs.args["child"],
            ]
        )

    # Dry-run rejects final_failed state.
    with transaction(runs.registry) as registry:
        registry["decisions"][decision["policy"]["final_dataset_sha256"]]["status"] = "final_failed"
    with pytest.raises(ValueError, match="locked winner"):
        score.main(
            [
                f"candidate={selected['candidate_id']}",
                "partition=final",
                f"decision={decision_path}",
                f"registry={runs.registry}",
                "dry_run=true",
                *runs.args["child"],
            ]
        )

    # Dry-run validates every final conversation (shifted datum weights must be finite and positive).
    with transaction(runs.registry) as registry:
        registry["decisions"][decision["policy"]["final_dataset_sha256"]]["status"] = "locked"
    _, child_config = train.resolve_config(
        runs.args["child"], candidate_id=selected["candidate_id"], registry_path=runs.registry
    )
    import asyncio

    builder_cls = type(child_config.dataset_builder)
    real_to_datum = builder_cls.to_datum
    final_prompts = {
        conversation[-2]["content"]
        for _, part, conversation in child_config.dataset_builder.conversations_with_metadata()
        if part == "final"
    }

    def zero_weight_final_datum(self, conversation):
        datum = real_to_datum(self, conversation)
        if conversation[-2]["content"] in final_prompts:
            datum.loss_fn_inputs["weights"] = tinker.TensorData(
                data=[0.0] * len(datum.loss_fn_inputs["weights"].data),
                dtype="float32",
                shape=[len(datum.loss_fn_inputs["weights"].data)],
            )
        return datum

    monkeypatch.setattr(builder_cls, "to_datum", zero_weight_final_datum)
    with pytest.raises(ValueError, match="frozen final shifted datum has no finite positive targets"):
        asyncio.run(
            score.run(
                selected["candidate_id"],
                child_config,
                partition="final",
                decision_path=decision_path,
                registry_path=runs.registry,
                dry_run=True,
            )
        )

    # Strict boolean parsing & duplicate key checks on score.py CLI.
    with pytest.raises(ValueError, match="invalid dry_run"):
        score.main(
            [f"candidate={selected['candidate_id']}", "dry_run=yes", *runs.args["child"]]
        )
    with pytest.raises(ValueError, match="duplicate partition"):
        score.main(
            [
                f"candidate={selected['candidate_id']}",
                "partition=selection",
                "partition=final",
                "dry_run=true",
            ]
        )


def test_unknown_legacy_warm_start_is_rejected_before_registration(
    verified_export, qwen_tokenizer
):
    from ama_training.preflight import run_preflight
    from ama_training.registry import resolve_parent

    root = verified_export
    make_split(root / "dataset-manifest.json", root / "split-manifest.json")
    config = (
        train.build_blueprint("qwen3.5-4b", "tinker://legacy/weights/final")
        .apply(
            {
                "dataset_builder.file_path": str(root / "ama-traces-qwen.jsonl"),
                "dataset_builder.manifest_path": str(root / "prompt-manifest.json"),
                "dataset_builder.dataset_manifest_path": str(root / "dataset-manifest.json"),
                "dataset_builder.split_manifest_path": str(root / "split-manifest.json"),
            }
        )
        .make()
    )
    preflight = run_preflight(config)
    with pytest.raises(ValueError, match="verified candidate"):
        resolve_parent(
            "tinker://legacy/weights/final", "qwen3.5-4b", preflight, {"candidates": {}}
        )
    with pytest.raises(ValueError, match="actual training configuration"):
        resolve_parent(None, "qwen3.5-4b", preflight, {"candidates": {}})
