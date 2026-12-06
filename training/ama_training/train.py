"""Train an AMA adapter on Tinker.

Usage (from training/):

    TINKER_API_KEY=... uv run python -m ama_training.train preset=qwen3.5-4b
    TINKER_API_KEY=... uv run python -m ama_training.train preset=inkling-small

Any tinker_cookbook train.Config field can be overridden as key=value, e.g.:

    uv run python -m ama_training.train preset=qwen3.5-4b learning_rate=1e-4 num_epochs=1

Presets encode the per-model table in training/README.md:
renderer, export construction, and masking are one decision made together —
the collapsed export trains every assistant message (valid because tml_v0
renders history identically at train and inference time), while the per-turn
export trains only the last assistant turn (because qwen renderers rewrite
thinking in history). Adding a future model means adding a preset here after
checking which construction its renderer supports.
"""

import asyncio
import sys
from pathlib import Path

import chz
from tinker_cookbook.renderers import TrainOnWhat
from tinker_cookbook.supervised import train
from tinker_cookbook.supervised.types import ChatDatasetBuilderCommonConfig

from ama_training.dataset import AmaTraceDatasetBuilder

TRAINING_DIR = Path(__file__).resolve().parents[1]
EXPORT_DIR = TRAINING_DIR / "data" / "export"

from ama_training.registry import (
    DEFAULT_REGISTRY,
    candidate as registered_candidate,
    load_registry,
    register_checkpoints,
    resolve_parent,
)
from ama_training.preflight import run_preflight
from ama_training.provenance import read, write, seal

CHECKPOINT_REGISTRY = DEFAULT_REGISTRY


def registered_checkpoint(preset_name: str, registry_path=None) -> str | None:
    entry = load_registry(registry_path or CHECKPOINT_REGISTRY)["latest_training_state"].get(
        preset_name
    )
    return entry.get("state_path") if entry else None


PRESETS: dict[str, dict] = {
    # Stage 1: collapsed one-example-per-conversation export. tml_v0 has the
    # extension property, so every assistant message can take loss exactly once.
    "inkling-small": {
        "model_name": "thinkingmachines/Inkling-Small",
        "renderer_name": "tml_v0",
        "file": "ama-traces-inkling.jsonl",
        "train_on_what": TrainOnWhat.ALL_ASSISTANT_MESSAGES,
    },
    # Stage 2: per-turn export, prefix weight-0. qwen3_5 renderers rewrite
    # thinking in history, so whole-conversation examples would train early
    # turns against a prefix the model never sees at inference.
    "qwen3.5-4b": {
        "model_name": "Qwen/Qwen3.5-4B",
        "renderer_name": "qwen3_5_disable_thinking",
        "file": "ama-traces-qwen.jsonl",
        "train_on_what": TrainOnWhat.LAST_ASSISTANT_TURN,
    },
}

# Starting points from the Tinker sft_sweep results for Qwen3.5-4B (LR optimum
# 3e-4, rank >= 16 within noise of 128; batch 64 keeps enough steps on a small
# corpus). No published sweep exists for Inkling-Small — same starting point,
# but watch held-out NLL closely.
DEFAULT_HYPERPARAMS = {
    "learning_rate": 3e-4,
    "lr_schedule": "linear",
    "num_epochs": 3,
    "lora_rank": 32,
    "eval_every": 5,
    "save_every": 10,
    "ttl_seconds": None,
}


def build_blueprint(
    preset_name: str, load_checkpoint_path: str | None = None
) -> chz.Blueprint[train.Config]:
    preset = PRESETS[preset_name]
    builder = AmaTraceDatasetBuilder(
        file_path=str(EXPORT_DIR / preset["file"]),
        manifest_path=str(EXPORT_DIR / "prompt-manifest.json"),
        dataset_manifest_path=str(EXPORT_DIR / "dataset-manifest.json"),
        split_manifest_path=str(EXPORT_DIR / "split-manifest.json"),
        common_config=ChatDatasetBuilderCommonConfig(
            model_name_for_tokenizer=preset["model_name"],
            renderer_name=preset["renderer_name"],
            # Right-truncation destroys the targets (they end the sequence), so
            # this must cover the longest rendered example; ama_training.validate
            # fails if any example exceeds it. Corpus max observed: ~26K tokens.
            max_length=32768,
            batch_size=64,
            train_on_what=preset["train_on_what"],
        ),
    )
    return chz.Blueprint(train.Config).apply(
        {
            "log_path": str(TRAINING_DIR / "logs" / f"ama-{preset_name}"),
            "model_name": preset["model_name"],
            "recipe_name": "ama_sft",
            "renderer_name": preset["renderer_name"],
            "load_checkpoint_path": load_checkpoint_path,
            "dataset_builder": AmaTraceDatasetBuilder,
            "dataset_builder.common_config": ChatDatasetBuilderCommonConfig,
            **{
                f"dataset_builder.{key}": value
                for key, value in chz.asdict(builder).items()
                if key != "common_config"
            },
            **{
                f"dataset_builder.common_config.{key}": value
                for key, value in chz.asdict(builder.common_config).items()
            },
            **DEFAULT_HYPERPARAMS,
        }
    )


def saved_run_checkpoint(preset_name, log_path):
    """Recover the original parent; the cookbook separately resumes local progress."""
    log_path = Path(log_path)
    if not log_path.exists() or not any(log_path.iterdir()):
        return False, None
    prior, manifest = log_path / "preflight.json", log_path / "run-manifest.json"
    if not prior.exists() or not manifest.exists():
        raise ValueError("existing run has missing provenance; choose a new log_path")
    preflight, run = read(prior, "ama_preflight"), read(manifest, "ama_run")
    if (
        run.get("preset") != preset_name
        or "warm_start" not in run
        or "load_checkpoint_path" not in preflight["training_config"]
        or run["warm_start"] != preflight["training_config"]["load_checkpoint_path"]
        or run.get("preflight_sha256") != preflight["artifact_sha256"]
        or any(
            run.get(key) != preflight[key]
            for key in ("dataset_sha256", "split_sha256", "training_config_sha256")
        )
    ):
        raise ValueError("existing run has inconsistent provenance; choose a new log_path")
    return True, run["warm_start"]


def resolve_config(argv: list[str], *, candidate_id=None, registry_path=None, resume=False):
    preset_name = "qwen3.5-4b"
    warm_start = True
    warm_start_explicit = False
    warm_start_from = None
    argv_registry = None
    seen_options: set[str] = set()
    overrides = []
    for arg in argv:
        key, sep, value = arg.partition("=")
        if sep and key in {"preset", "warm_start", "warm_start_from", "registry"}:
            if key in seen_options:
                raise ValueError(f"duplicate {key}= option")
            seen_options.add(key)
            if key == "preset":
                preset_name = value
            elif key == "warm_start":
                warm_start_explicit = True
                lowered = value.lower()
                if lowered in {"true", "1", "yes"}:
                    warm_start = True
                elif lowered in {"false", "0", "no"}:
                    warm_start = False
                else:
                    raise ValueError(
                        f"invalid warm_start value {value!r}; expected true/false/1/0/yes/no"
                    )
            elif key == "warm_start_from":
                if not value.strip():
                    raise ValueError("warm_start_from= cannot be empty")
                warm_start_from = value
            elif key == "registry":
                if not value.strip():
                    raise ValueError("registry= cannot be empty")
                argv_registry = value
        else:
            overrides.append(arg)
    if argv_registry is not None:
        if registry_path is not None:
            raise ValueError("duplicate registry= option")
        registry_path = argv_registry
    if warm_start_explicit and not warm_start and warm_start_from is not None:
        raise ValueError("conflicting warm_start=false and warm_start_from= options")
    if preset_name not in PRESETS:
        raise ValueError(f"unknown preset {preset_name!r}")
    # Resolve paths and explicit overrides before consulting any mutable pointer.
    config = build_blueprint(preset_name, warm_start_from).apply_from_argv(overrides).make()
    explicit_checkpoint = warm_start_from is not None or any(
        arg.partition("=")[0] == "load_checkpoint_path" and "=" in arg for arg in overrides
    )
    if warm_start_explicit and not warm_start and config.load_checkpoint_path is not None:
        raise ValueError("conflicting warm_start=false and load_checkpoint_path= options")
    bound, checkpoint = False, None
    if candidate_id is not None:
        selected = registered_candidate(candidate_id, registry_path or CHECKPOINT_REGISTRY)
        if selected["preset"] != preset_name or "warm_start" not in selected:
            raise ValueError("candidate preset or original warm-start provenance differs")
        bound, checkpoint = True, selected["warm_start"]
    elif resume:
        bound, checkpoint = saved_run_checkpoint(preset_name, config.log_path)
    if bound:
        if (explicit_checkpoint and config.load_checkpoint_path != checkpoint) or (
            not explicit_checkpoint and not warm_start and checkpoint is not None
        ):
            raise ValueError(
                "explicit warm-start setting differs from the recorded original checkpoint"
            )
    else:
        checkpoint = (
            config.load_checkpoint_path
            if explicit_checkpoint
            else registered_checkpoint(preset_name, registry_path) if warm_start else None
        )
    config = chz.replace(config, load_checkpoint_path=checkpoint)
    return preset_name, config


def main(argv: list[str]) -> None:
    registry_path = None
    args = []
    for arg in argv:
        key, sep, value = arg.partition("=")
        if sep and key == "registry":
            if registry_path is not None:
                raise ValueError("duplicate registry= option")
            if not value.strip():
                raise ValueError("registry= cannot be empty")
            registry_path = value
        else:
            args.append(arg)
    effective_registry = registry_path or CHECKPOINT_REGISTRY
    preset_name, config = resolve_config(args, registry_path=effective_registry, resume=True)
    # Resolve overrides once; validate all rows, render every train/selection datum before network work.
    preflight = run_preflight(config)
    resolve_parent(
        config.load_checkpoint_path, preset_name, preflight, load_registry(effective_registry)
    )
    log_path = Path(config.log_path)
    prior = log_path / "preflight.json"
    if log_path.exists() and any(log_path.iterdir()):
        if (
            not prior.exists()
            or read(prior, "ama_preflight")["artifact_sha256"] != preflight["artifact_sha256"]
        ):
            raise ValueError(
                "existing run has different or missing provenance; choose a new log_path"
            )
    log_path.mkdir(parents=True, exist_ok=True)
    write(prior, preflight)
    write(
        log_path / "run-manifest.json",
        seal(
            {
                "schema_version": 1,
                "kind": "ama_run",
                "preset": preset_name,
                "preflight_sha256": preflight["artifact_sha256"],
                "dataset_sha256": preflight["dataset_sha256"],
                "split_sha256": preflight["split_sha256"],
                "training_config_sha256": preflight["training_config_sha256"],
                "warm_start": config.load_checkpoint_path,
            }
        ),
    )
    asyncio.run(train.main(config))
    candidates = register_checkpoints(
        preset_name, config.log_path, preflight, config.load_checkpoint_path, effective_registry
    )
    print(
        f"Recorded {len(candidates)} checkpoint candidates; deployable pointer requires release checks."
    )


if __name__ == "__main__":
    main(sys.argv[1:])
