"""Full offline preflight using the actual training overrides.

Optional limit=0..100 bounds metadata-only train/selection previews AFTER every
row passes preflight. It never reduces validation or changes the saved preflight
identity. The default limit=0 prints only aggregate metadata. Previews contain
no raw messages, tool payloads, or final-partition targets.
"""
import json
from pathlib import Path
import sys

from ama_training import train as train_module
from ama_training.preflight import run_preflight
from ama_training.provenance import digest, read, write
from ama_training.registry import load_registry, resolve_parent
from ama_training.train import resolve_config

MAX_PREVIEW_ROWS = 100


def parse_preview_limit(value):
    if not value.isascii() or not value.isdecimal():
        raise ValueError(f"limit must be an integer between 0 and {MAX_PREVIEW_ROWS}")
    limit = int(value)
    if limit > MAX_PREVIEW_ROWS:
        raise ValueError(f"limit must be an integer between 0 and {MAX_PREVIEW_ROWS}")
    return limit


def preview_metadata(builder, limit):
    """Summarize at most limit already-validated non-final examples without text."""
    if not limit:
        return []
    previews = []
    for row, partition, conversation in builder.conversations_with_metadata():
        if partition == "final":
            continue
        previews.append(
            {
                "example_sha256": digest(row),
                "partition": partition,
                "prompt_version": row["system_prompt_version"],
                "message_count": len(conversation),
            }
        )
        if len(previews) == limit:
            break
    return previews


def main(argv):
    output = None
    limit = 0
    registry_path = None
    args = []
    seen = set()
    for arg in argv:
        key, sep, value = arg.partition("=")
        if sep and key in {"output", "limit", "registry"}:
            if key in seen:
                raise ValueError(f"duplicate {key}= option")
            seen.add(key)
            if key == "output":
                if not value.strip():
                    raise ValueError("output= cannot be empty")
                output = value
            elif key == "limit":
                limit = parse_preview_limit(value)
            elif key == "registry":
                if not value.strip():
                    raise ValueError("registry= cannot be empty")
                registry_path = value
        else:
            args.append(arg)
    explicit_log_path = any(arg.partition("=")[0] == "log_path" and "=" in arg for arg in args)
    effective_registry = registry_path or train_module.CHECKPOINT_REGISTRY
    preset_name, config = resolve_config(
        args, registry_path=effective_registry, resume=explicit_log_path
    )
    report = run_preflight(config)
    resolve_parent(
        config.load_checkpoint_path, preset_name, report, load_registry(effective_registry)
    )
    if explicit_log_path:
        log_path = Path(config.log_path)
        prior = log_path / "preflight.json"
        if log_path.exists() and any(log_path.iterdir()):
            if (
                not prior.exists()
                or read(prior, "ama_preflight")["artifact_sha256"] != report["artifact_sha256"]
            ):
                raise ValueError(
                    "existing run has different or missing provenance; choose a new log_path"
                )
    if output:
        write(output, report)
    print(
        f"Validated {report['validated_rows']} rows, rendered {report['rendered_rows']} train/selection rows: {report['counts']}; max tokens={report['max_tokens']}; preflight={report['artifact_sha256']}"
    )
    for preview in preview_metadata(config.dataset_builder, limit):
        print(f"Preview: {json.dumps(preview, sort_keys=True)}")
    return report


if __name__ == "__main__":
    main(sys.argv[1:])
