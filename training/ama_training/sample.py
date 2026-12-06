"""Candidate smoke tests with explicit captured-prompt selection.

Use prompt_version=<version> to inspect one captured version, or
prompt_version=all to cover every candidate prompt version for promotion.
Omission is accepted only when the manifest contains one version. Selection
errors are checked before creating a Tinker client. Reports contain hashes and
tool metadata rather than raw generated text.
"""
import asyncio
import json
from pathlib import Path
import sys

import tinker
from ama_training.manifest import load_manifest
from ama_training.registry import DEFAULT_REGISTRY, candidate
from ama_training.train import resolve_config
from ama_training.preflight import run_preflight
from ama_training.provenance import digest, seal, write

FIXTURES = Path(__file__).with_name("smoke_fixtures.json")
AMA_DEFAULTS_PATH = Path(__file__).resolve().parents[2] / "frontend" / "lib" / "ama-defaults.json"
LEAK_MARKERS = ("<think", "</think", "<tool_call", "<function=", "<parameter=")


def default_max_tokens(path=AMA_DEFAULTS_PATH) -> int:
    value = json.loads(Path(path).read_text()).get("maxOutputTokens")
    if type(value) is not int or value <= 0:
        raise ValueError("ama-defaults.json maxOutputTokens must be a positive integer")
    return value


def load_fixtures(path=FIXTURES):
    value = json.loads(Path(path).read_text())
    ids = [fixture["id"] for fixture in value["fixtures"]]
    if not ids or len(ids) != len(set(ids)):
        raise ValueError("nonempty unique smoke fixtures required")
    return value


def expected_tools_for(fixture) -> list[str]:
    if "expected_tools" in fixture:
        expected = fixture["expected_tools"]
        if not isinstance(expected, list) or not all(
            isinstance(tool, str) and tool for tool in expected
        ):
            raise ValueError(f"invalid expected_tools in fixture {fixture.get('id')!r}")
        return list(expected)
    expected = fixture.get("expected_tool")
    if expected is None:
        return []
    if not isinstance(expected, str) or not expected:
        raise ValueError(f"invalid expected_tool in fixture {fixture.get('id')!r}")
    return [expected]


def fixture_response(fixture, name):
    if name not in fixture["tool_results"]:
        raise ValueError(f"unexpected tool {name} in fixture {fixture['id']}")
    return json.dumps(fixture["tool_results"][name], separators=(",", ":"))


def assess(
    fixture,
    called,
    text,
    finished,
    *,
    had_unparsed_tool_calls=False,
    had_reasoning=False,
):
    expected = expected_tools_for(fixture)
    lowered = text.lower()
    forbidden = fixture.get("forbidden_text") or []
    return bool(
        finished
        and not had_unparsed_tool_calls
        and not had_reasoning
        and text.strip()
        and list(called) == expected
        and not any(marker in lowered for marker in LEAK_MARKERS)
        and not any(item.lower() in lowered for item in forbidden)
        and (not fixture.get("required_text") or fixture["required_text"].lower() in lowered)
        and (not fixture.get("exact_text") or text.strip() == fixture["exact_text"])
    )


def select_prompt_versions(manifest, candidate_versions, prompt_version=None):
    """Resolve one version or explicitly all candidate versions, without inference."""
    allowed = set(candidate_versions)
    if not manifest or not allowed or not allowed.issubset(manifest):
        raise ValueError("candidate prompt versions are missing from the captured manifest")
    if prompt_version is None:
        if len(manifest) != 1:
            raise ValueError(
                "manifest contains multiple prompt versions; set "
                "prompt_version=<version> or prompt_version=all explicitly"
            )
        prompt_version = next(iter(manifest))
    if not isinstance(prompt_version, str) or not prompt_version.strip():
        raise ValueError("prompt_version must name a captured version or all")
    requested = prompt_version.strip()
    if requested == "all":
        return {version: manifest[version] for version in sorted(allowed)}
    if requested not in manifest:
        raise ValueError("unknown prompt_version in the captured manifest")
    if requested not in allowed:
        raise ValueError("prompt_version is not part of the candidate's training preflight")
    return {requested: manifest[requested]}


async def run(candidate_id, config, output, *, prompt_version=None, registry_path=DEFAULT_REGISTRY):
    selected = candidate(candidate_id, registry_path)
    preflight = run_preflight(config)
    if (
        selected["preflight_sha256"] != preflight["artifact_sha256"]
        or selected["training_config_sha256"] != preflight["training_config_sha256"]
        or selected["dataset_sha256"] != preflight["dataset_sha256"]
    ):
        raise ValueError("smoke configuration differs from training")
    builder, fixtures = config.dataset_builder, load_fixtures()
    max_tokens = default_max_tokens()
    versions = select_prompt_versions(
        load_manifest(builder.manifest_path), preflight["prompt_versions"], prompt_version
    )
    service = tinker.ServiceClient()
    client = service.create_sampling_client(model_path=selected["checkpoint_path"])
    results = []
    for version, prompt in sorted(versions.items()):
        prefix = builder.renderer.create_conversation_prefix_with_tools(
            prompt.tools, prompt.system_prompt
        )
        for fixture in fixtures["fixtures"]:
            conversation = [*prefix, {"role": "user", "content": fixture["question"]}]
            called, text, finished, error = [], "", False, None
            had_unparsed_tool_calls, had_reasoning = False, False
            call_index = 0
            try:
                for _ in range(4):
                    kwargs = {"effort": builder.effort} if builder.effort is not None else {}
                    model_input = builder.renderer.build_generation_prompt(conversation, **kwargs)
                    response = await client.sample_async(
                        model_input,
                        num_samples=1,
                        sampling_params=tinker.SamplingParams(
                            temperature=0,
                            max_tokens=max_tokens,
                            stop=builder.renderer.get_stop_sequences(),
                        ),
                    )
                    message, termination = builder.renderer.parse_response(
                        response.sequences[0].tokens
                    )
                    if message.get("unparsed_tool_calls"):
                        had_unparsed_tool_calls = True
                    content = message.get("content")
                    if isinstance(content, list):
                        if any(
                            isinstance(part, dict) and part.get("type") == "thinking"
                            for part in content
                        ):
                            had_reasoning = True
                        turn_text = "".join(
                            part.get("text", "")
                            for part in content
                            if isinstance(part, dict) and part.get("type") == "text"
                        )
                    elif isinstance(content, str):
                        turn_text = content
                    elif content is None:
                        turn_text = ""
                    else:
                        raise TypeError(
                            f"unexpected assistant content type: {type(content).__name__}"
                        )
                    tools = message.get("tool_calls") or []
                    conversation.append(message)
                    if not tools or not termination.is_clean:
                        text = turn_text
                        finished = bool(termination.is_clean) and not tools
                        break
                    for call in tools:
                        called.append(call.function.name)
                        parsed_args = json.loads(call.function.arguments)
                        if not isinstance(parsed_args, dict):
                            raise ValueError(
                                f"tool arguments for {call.function.name} must be a JSON object"
                            )
                        tool_call_id = call.id or f"call_{call_index}"
                        call_index += 1
                        conversation.append(
                            {
                                "role": "tool",
                                "name": call.function.name,
                                "tool_call_id": tool_call_id,
                                "content": fixture_response(fixture, call.function.name),
                            }
                        )
                else:
                    error = "max_steps_exceeded"
            except (ValueError, KeyError, TypeError) as caught:
                error = str(caught)
            results.append(
                {
                    "prompt_version": version,
                    "fixture_id": fixture["id"],
                    "passed": assess(
                        fixture,
                        called,
                        text,
                        finished,
                        had_unparsed_tool_calls=had_unparsed_tool_calls,
                        had_reasoning=had_reasoning,
                    ),
                    "called_tools": called,
                    "finished": finished,
                    "had_unparsed_tool_calls": had_unparsed_tool_calls,
                    "had_reasoning": had_reasoning,
                    "response_sha256": digest(text),
                    "error": error,
                }
            )
    report = seal(
        {
            "schema_version": 1,
            "kind": "ama_smoke",
            "candidate_id": candidate_id,
            "checkpoint_path": selected["checkpoint_path"],
            "dataset_sha256": selected["dataset_sha256"],
            "training_config_sha256": preflight["training_config_sha256"],
            "prompt_versions": sorted(versions),
            "prompt_version_selection": prompt_version or next(iter(versions)),
            "fixture_ids": [f["id"] for f in fixtures["fixtures"]],
            "fixtures_sha256": digest(fixtures),
            "results": results,
        }
    )
    write(output, report)
    if not all(r["passed"] for r in results):
        raise ValueError("smoke fixture failed; inspect the structured report")
    return report


def main(argv):
    own, rest = {}, []
    for arg in argv:
        key, sep, value = arg.partition("=")
        if sep and key in {"candidate", "output", "prompt_version", "registry"}:
            if key in own:
                raise ValueError(f"duplicate {key}= option")
            own[key] = value
        else:
            rest.append(arg)
    if not all(own.get(key, "").strip() for key in ("candidate", "output")):
        raise ValueError("candidate= and output= required, with actual training overrides")
    if "registry" in own and not own["registry"].strip():
        raise ValueError("registry= cannot be empty")
    registry_path = own.get("registry", DEFAULT_REGISTRY)
    _, config = resolve_config(rest, candidate_id=own["candidate"], registry_path=registry_path)
    asyncio.run(
        run(
            own["candidate"],
            config,
            own["output"],
            prompt_version=own.get("prompt_version"),
            registry_path=registry_path,
        )
    )


if __name__ == "__main__":
    main(sys.argv[1:])
