"""Explicit Tinker NLL evaluation of a registered candidate on the selection split."""
import asyncio
import math
import sys
import tinker
from tinker_cookbook.supervised.nll_evaluator import NLLEvaluator
from ama_training.registry import DEFAULT_REGISTRY, candidate, load_registry
from ama_training.train import resolve_config
from ama_training.preflight import run_preflight
from ama_training.provenance import read, seal, write
from ama_training.dataset import InMemorySupervisedDataset

SCORE_CLI_KEYS = {
    "candidate",
    "output",
    "partition",
    "decision",
    "registry",
    "final_attempt",
    "dry_run",
}


def _parse_bool(name: str, value: str) -> bool:
    lowered = value.lower()
    if lowered in {"true", "1"}:
        return True
    if lowered in {"false", "0"}:
        return False
    raise ValueError(f"invalid {name} value {value!r}; expected true/false/1/0")


async def run(
    candidate_id,
    config,
    output=None,
    partition="selection",
    decision_path=None,
    registry_path=DEFAULT_REGISTRY,
    final_attempt=None,
    dry_run=False,
):
    if not isinstance(dry_run, bool):
        raise ValueError("dry_run must be a boolean")
    if not dry_run and (not output or not str(output).strip()):
        raise ValueError("output path required unless dry_run=True")
    selected = candidate(candidate_id, registry_path)
    preflight = run_preflight(config)
    if selected["preflight_sha256"] != preflight["artifact_sha256"]:
        raise ValueError("scoring code/dependencies/data differ from training preflight")
    for key in ("dataset_sha256", "split_sha256", "training_config_sha256"):
        if selected[key] != preflight[key]:
            raise ValueError(f"candidate {key} differs from scoring configuration")
    decision = None
    if partition == "final":
        if not decision_path:
            raise ValueError("final NLL requires the locked selection decision")
        decision = read(decision_path, "ama_selection_decision")
        state = load_registry(registry_path)["decisions"].get(
            decision["policy"]["final_dataset_sha256"]
        )
        allowed_statuses = {"locked", "final_running"} if dry_run else {"final_running"}
        if (
            not state
            or state.get("status") not in allowed_statuses
            or state["decision"]["artifact_sha256"] != decision["artifact_sha256"]
            or decision["winner"]["candidate_id"] != candidate_id
        ):
            raise ValueError("final NLL is limited to the locked winner")
        if not dry_run and (
            not final_attempt or state.get("final_attempt_id") != final_attempt
        ):
            raise ValueError("final NLL is limited to the locked winner")
        if (
            dry_run
            and state.get("status") == "final_running"
            and final_attempt is not None
            and state.get("final_attempt_id") != final_attempt
        ):
            raise ValueError("final NLL is limited to the locked winner")
        builder = config.dataset_builder
        conversations = [
            conversation
            for _, part, conversation in builder.conversations_with_metadata()
            if part == "final"
        ]
        if not conversations:
            raise ValueError("frozen final partition has no examples")
        for conversation in conversations:
            model_input, weights = builder.render(conversation)
            if model_input.length > builder.common_config.max_length:
                raise ValueError(
                    "frozen final example exceeds trained context length; stop without tuning against final"
                )
            if len(weights) != model_input.length:
                raise ValueError("renderer input/weight lengths differ")
            datum = builder.to_datum(conversation)
            actual = datum.loss_fn_inputs["weights"].data
            if (
                not actual
                or any(not math.isfinite(float(w)) or w < 0 for w in actual)
                or sum(actual) <= 0
            ):
                raise ValueError("frozen final shifted datum has no finite positive targets")
        dataset = InMemorySupervisedDataset(conversations, len(conversations), builder.to_datum)
    elif partition == "selection":
        _, dataset = config.dataset_builder()
    else:
        raise ValueError("NLL partition must be selection or final")
    if dry_run:
        return {
            "dry_run": True,
            "candidate_id": candidate_id,
            "partition": partition,
            "examples": len(dataset.conversations),
            "preflight_sha256": preflight["artifact_sha256"],
            "selection_decision_sha256": decision["artifact_sha256"] if decision else None,
        }
    evaluator = NLLEvaluator.from_dataset(
        dataset, name=partition, tokenizer=config.dataset_builder.tokenizer
    )
    service = tinker.ServiceClient()
    client = await service.create_training_client_from_state_async(selected["state_path"])
    metrics = await evaluator(client)
    payload = {
        "schema_version": 1,
        "kind": "ama_nll",
        "candidate_id": candidate_id,
        "checkpoint_path": selected["checkpoint_path"],
        "dataset_sha256": selected["dataset_sha256"],
        "split_sha256": selected["split_sha256"],
        "training_config_sha256": selected["training_config_sha256"],
        "partition": partition,
        "final_attempt_id": final_attempt,
        "selection_decision_sha256": decision["artifact_sha256"] if decision else None,
        "examples": len(dataset.conversations),
        "nll": metrics[f"{partition}/nll"],
    }
    bpb_key = f"{partition}/bpb"
    if bpb_key in metrics:
        bpb = metrics[bpb_key]
        if not isinstance(bpb, (int, float)) or isinstance(bpb, bool) or not math.isfinite(bpb):
            raise ValueError("non-finite bits-per-byte metric")
        payload["bpb"] = bpb
    report = seal(payload)
    write(output, report)
    return report


def main(argv):
    own, args = {}, []
    for arg in argv:
        key, sep, value = arg.partition("=")
        if sep and key in SCORE_CLI_KEYS:
            if key in own:
                raise ValueError(f"duplicate {key}= option")
            own[key] = value
        else:
            args.append(arg)
    dry_run = _parse_bool("dry_run", own["dry_run"]) if "dry_run" in own else False
    required = ("candidate",) if dry_run else ("candidate", "output")
    if not all(own.get(key, "").strip() for key in required):
        raise ValueError(
            "candidate= and output= required (output= optional with dry_run=true), "
            "followed by the actual training overrides"
        )
    if "registry" in own and not own["registry"].strip():
        raise ValueError("registry= cannot be empty")
    registry_path = own.get("registry", DEFAULT_REGISTRY)
    _, config = resolve_config(
        args, candidate_id=own["candidate"], registry_path=registry_path
    )
    return asyncio.run(
        run(
            own["candidate"],
            config,
            own.get("output"),
            own.get("partition", "selection"),
            own.get("decision"),
            registry_path,
            own.get("final_attempt"),
            dry_run=dry_run,
        )
    )


if __name__ == "__main__":
    main(sys.argv[1:])
