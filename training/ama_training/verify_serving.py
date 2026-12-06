"""Probe a candidate's real serving endpoint and write evidence; never deploy or promote.

python -m ama_training.verify_serving model_dir=<merged-dir> template=<jinja> \\
  runtime_settings=<json> out=<report.json>

Endpoint/auth use the existing AMA_INFERENCE_* environment variables. The runtime
settings file contains call_settings and optional reasoning_effort; copy the exact
settings from the production evaluation report. Credentials are never recorded.
"""
from __future__ import annotations
import json
import os
from pathlib import Path
import sys
import urllib.error
import urllib.parse
import urllib.request

from ama_training.provenance import digest, seal, write
from ama_training.serving_identity import (
    load_model_artifact,
    model_alias,
    server_alias,
    server_config,
)
from deploy.prime_modal import parse_inference_headers, prime_modal_endpoint

CANARY = "QUARTZ_RELEASE_GROUNDING_731"
LEAK_MARKERS = (
    "<think",
    "</think",
    "<tool_call",
    "<function=",
    "<parameter=",
    "<|im_start|",
    "<|im_end|",
)
FAILURE_CODES = frozenset(
    {
        "template_parity_failed",
        "readiness_failed",
        "artifact_identity_mismatch",
        "live_tokenize_failed",
        "live_tokenize_mismatch",
        "tool_call_probe_failed",
        "tool_contract_invalid",
        "tool_grounding_failed",
        "stream_check_failed",
        "structured_tool_arguments_failed",
        "structured_answer_failed",
        "stream_error",
        "http_error",
        "network_error",
        "unexpected_error",
    }
)
TOOL = {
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
FIXTURE = [
    {
        "role": "system",
        "content": "Answer as Jonathan. For side-project details call search_personal_context once. Then report the verification label supplied by that tool verbatim. Do not include reasoning or XML in the final answer.",
    },
    {
        "role": "user",
        "content": "How did you build your LanternNote side project, and what is its verification label?",
    },
]
STRUCTURED_TOOL_ARGS_SCHEMA = {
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
}
STRUCTURED_TOOL_ARGS_FIXTURE = [
    {
        "role": "system",
        "content": (
            "The application has selected search_personal_context for the next retrieval. "
            "Return exactly one JSON object with a single string field named query. "
            "Return arguments only, with no tool-call markup, explanation, or answer."
        ),
    },
    {
        "role": "user",
        "content": "How did you build your LanternNote side project?",
    },
]
STRUCTURED_ANSWER_SCHEMA = {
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
}
STRUCTURED_ANSWER_SYSTEM = (
    "Answer as Jonathan using the provided tool result and report the verification label verbatim. "
    "For this final answer, return exactly one JSON object with a single string field named answer. "
    "Put the complete user-facing answer in that field. Do not include reasoning or XML."
)


class _VerificationError(ValueError):
    def __init__(self, code: str, message: str, *, failure_type: str = "ValueError"):
        if code not in FAILURE_CODES:
            raise ValueError(f"unknown failure code: {code}")
        super().__init__(message)
        self.code = code
        self.failure_type = failure_type


def _has_leak_marker(text: str) -> bool:
    lowered = text.lower()
    return any(marker in lowered for marker in LEAK_MARKERS)


def _local_tokenize(template_path: Path, tokenizer) -> list[int]:
    rendered = tokenizer.apply_chat_template(
        FIXTURE,
        tools=[TOOL],
        chat_template=Path(template_path).read_text(encoding="utf-8"),
        tokenize=False,
        add_generation_prompt=True,
        enable_thinking=False,
    )
    return list(tokenizer.encode(rendered, add_special_tokens=False))


def validate_runtime(settings):
    if not isinstance(settings, dict) or set(settings) - {"call_settings", "reasoning_effort"}:
        raise ValueError("invalid runtime settings")
    calls = settings.get("call_settings")
    if not isinstance(calls, dict) or set(calls) != {
        "maxOutputTokens",
        "temperature",
        "seed",
        "maxRetries",
    }:
        raise ValueError("expected exact production inference call settings")
    budget = calls["maxOutputTokens"]
    if (
        type(budget) is not int
        or budget <= 0
        or any(isinstance(calls[key], bool) for key in ("temperature", "seed", "maxRetries"))
        or calls["temperature"] != 0
        or calls["seed"] != 1
        or calls["maxRetries"] != 0
    ):
        raise ValueError("invalid production inference settings")
    # This serving template is deliberately non-thinking; vLLM rejects numeric 0 (HTTP 422).
    if isinstance(settings.get("reasoning_effort"), bool) or settings.get(
        "reasoning_effort"
    ) not in (None, "none"):
        raise ValueError("non-thinking serving template cannot verify a thinking checkpoint")
    return settings


def read_completion_stream(response):
    """Read OpenAI SSE, rejecting incomplete framing and unfinished tool arguments."""
    content, calls, models, reasons = "", {}, set(), []
    usage, done, data, byte_count = None, False, [], 0
    for raw_line in response:
        byte_count += len(raw_line)
        if byte_count > 2_000_000:
            raise ValueError("oversized verification stream")
        line = raw_line.decode("utf-8").rstrip("\r\n")
        if line.startswith("data:"):
            data.append(line[5:].lstrip(" "))
        elif not line and data:
            payload = "\n".join(data)
            data = []
            if payload == "[DONE]":
                done = True
                break
            event = json.loads(payload)
            if not isinstance(event, dict) or "error" in event:
                raise ValueError("invalid completion stream")
            if event.get("model"):
                models.add(event["model"])
            if event.get("usage"):
                usage = event["usage"]
            for choice in event.get("choices", []):
                if reasons:
                    raise ValueError("completion choice arrived after its finish reason")
                if choice.get("index", 0) != 0:
                    raise ValueError("unexpected completion choice")
                delta = choice.get("delta", {})
                content += delta.get("content") or ""
                if delta.get("reasoning_content") or delta.get("reasoning"):
                    raise ValueError("unexpected reasoning")
                for call in delta.get("tool_calls", []):
                    index = call["index"]
                    if type(index) is not int or index < 0:
                        raise ValueError("invalid tool-call index")
                    target = calls.setdefault(
                        index,
                        {"id": "", "type": "function", "function": {"name": "", "arguments": ""}},
                    )
                    if call.get("id"):
                        if target["id"] and target["id"] != call["id"]:
                            raise ValueError("tool id changed")
                        target["id"] = call["id"]
                    function = call.get("function", {})
                    target["function"]["name"] += function.get("name", "")
                    target["function"]["arguments"] += function.get("arguments", "")
                if choice.get("finish_reason"):
                    reasons.append(choice["finish_reason"])
    if not done or data or len(reasons) != 1:
        raise ValueError("incomplete completion stream")
    if not isinstance(usage, dict) or any(
        type(usage.get(key)) is not int or usage[key] < 0
        for key in ("prompt_tokens", "completion_tokens")
    ):
        raise ValueError("complete nonnegative token usage required")
    return {
        "content": content,
        "tool_calls": [calls[index] for index in sorted(calls)],
        "models": sorted(models),
        "finish_reason": reasons[0],
        "usage": usage,
        "byte_count": byte_count,
    }


def verify_serving(
    *,
    model_dir,
    template,
    runtime_settings,
    base_url,
    headers,
    urlopen=urllib.request.urlopen,
    parity_checker=None,
    primer=None,
    local_tokenizer=None,
):
    artifact = load_model_artifact(model_dir)
    settings = validate_runtime(runtime_settings)
    parsed = urllib.parse.urlsplit(base_url)
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError("invalid inference base URL")
    base_url = base_url.rstrip("/")
    server = server_config(artifact, template)
    config = {"server": server, **settings}
    alias = model_alias(artifact)
    checks = {
        name: False
        for name in [
            "artifact_identity",
            "template_parity",
            "live_tokenize_parity",
            "tool_call",
            "stream",
            "structured_tool_arguments",
            "structured_answer",
            "readiness",
        ]
    }
    report = {
        "schema_version": 1,
        "kind": "ama_serving_verification",
        "candidate_id": artifact["candidate_id"],
        "checkpoint_path": artifact["checkpoint_path"],
        "model_artifact_sha256": artifact["artifact_sha256"],
        "serving_config_sha256": digest(config),
        "config": config,
        "endpoint": base_url,
        "model": alias,
        "fixture_sha256": digest(
            {
                "messages": FIXTURE,
                "tool": TOOL,
                "canary": CANARY,
                "structured_tool_args_fixture": STRUCTURED_TOOL_ARGS_FIXTURE,
                "structured_tool_args_schema": STRUCTURED_TOOL_ARGS_SCHEMA,
                "structured_answer_system": STRUCTURED_ANSWER_SYSTEM,
                "structured_answer_schema": STRUCTURED_ANSWER_SCHEMA,
            }
        ),
        "checks": checks,
        "observations": {},
    }
    try:
        tokenizer = None
        if parity_checker is None:
            from transformers import AutoTokenizer
            from ama_training.template_parity import check_template_parity

            tokenizer = (
                local_tokenizer
                if local_tokenizer is not None and not callable(local_tokenizer)
                else AutoTokenizer.from_pretrained(str(model_dir), local_files_only=True)
            )
            parity = check_template_parity(Path(template), tokenizer)
        else:
            parity = parity_checker(Path(template), Path(model_dir))
        report["observations"]["template_parity"] = parity
        checks["template_parity"] = parity.get("passed") is True
        if not checks["template_parity"]:
            raise _VerificationError(
                "template_parity_failed", "template parity failed before network probes"
            )
        prime = primer or prime_modal_endpoint
        try:
            attempts = prime(
                base_url=base_url, model=alias, headers=headers, timeout_seconds=285, urlopen=urlopen
            )
        except Exception as error:
            raise _VerificationError(
                "readiness_failed",
                "endpoint readiness probe failed",
                failure_type=type(error).__name__,
            ) from error
        checks["readiness"] = True
        report["observations"]["readiness_attempts"] = attempts
        request = urllib.request.Request(base_url + "/models", headers=headers)
        with urlopen(request, timeout=30) as response:
            models = {item["id"] for item in json.load(response)["data"]}
        checks["artifact_identity"] = {alias, server_alias(server)}.issubset(models)
        if not checks["artifact_identity"]:
            raise _VerificationError("artifact_identity_mismatch", "endpoint identity mismatch")
        report["observations"]["model_alias"] = alias
        report["observations"]["server_alias"] = server_alias(server)

        if local_tokenizer is not None:
            if callable(local_tokenizer):
                expected_tokens = local_tokenizer(Path(template), Path(model_dir), FIXTURE, [TOOL])
            else:
                expected_tokens = _local_tokenize(Path(template), local_tokenizer)
        elif tokenizer is not None:
            expected_tokens = _local_tokenize(Path(template), tokenizer)
        elif isinstance(parity.get("expected_tokens"), list):
            expected_tokens = parity["expected_tokens"]
        else:
            raise _VerificationError(
                "live_tokenize_failed", "local expected tokens unavailable for /tokenize parity"
            )
        if (
            not isinstance(expected_tokens, list)
            or not expected_tokens
            or not all(type(token) is int for token in expected_tokens)
        ):
            raise _VerificationError("live_tokenize_failed", "invalid local expected token IDs")
        tokenize_url = base_url.removesuffix("/v1") + "/tokenize"
        tokenize_req = urllib.request.Request(
            tokenize_url,
            data=json.dumps(
                {
                    "model": alias,
                    "messages": FIXTURE,
                    "tools": [TOOL],
                    "add_generation_prompt": True,
                }
            ).encode(),
            headers={**headers, "Content-Type": "application/json"},
            method="POST",
        )
        with urlopen(tokenize_req, timeout=30) as response:
            tokenize_payload = json.load(response)
        live_tokens = tokenize_payload.get("tokens") if isinstance(tokenize_payload, dict) else None
        if (
            not isinstance(live_tokens, list)
            or not live_tokens
            or not all(type(token) is int for token in live_tokens)
        ):
            raise _VerificationError("live_tokenize_failed", "invalid live /tokenize response")
        tokens_match = live_tokens == expected_tokens
        report["observations"]["live_tokenize_parity"] = {
            "passed": tokens_match,
            "expected_count": len(expected_tokens),
            "observed_count": len(live_tokens),
            "expected_tokens_sha256": digest(expected_tokens),
            "observed_tokens_sha256": digest(live_tokens),
        }
        checks["live_tokenize_parity"] = tokens_match
        if not tokens_match:
            raise _VerificationError(
                "live_tokenize_mismatch", "live /tokenize token IDs differ from parity template"
            )

        calls = settings["call_settings"]

        def complete(
            messages,
            *,
            tools=None,
            tool_choice="auto",
            response_format=None,
            include_usage=True,
        ):
            payload = {
                "model": alias,
                "messages": messages,
                "tools": [TOOL] if tools is None else tools,
                "tool_choice": tool_choice,
                "stream": True,
                "max_tokens": calls["maxOutputTokens"],
                "temperature": calls["temperature"],
                "seed": calls["seed"],
            }
            if include_usage:
                payload["stream_options"] = {"include_usage": True}
            if response_format is not None:
                payload["response_format"] = response_format
            if settings.get("reasoning_effort") is not None:
                payload["reasoning_effort"] = settings["reasoning_effort"]
            req = urllib.request.Request(
                base_url + "/chat/completions",
                data=json.dumps(payload).encode(),
                headers={**headers, "Content-Type": "application/json"},
                method="POST",
            )
            with urlopen(req, timeout=285) as response:
                try:
                    return read_completion_stream(response)
                except ValueError as error:
                    raise _VerificationError(
                        "stream_error",
                        "invalid completion stream",
                        failure_type=type(error).__name__,
                    ) from error

        first = complete(FIXTURE)
        if (
            first["finish_reason"] != "tool_calls"
            or len(first["tool_calls"]) != 1
            or first["models"] != [alias]
        ):
            raise _VerificationError(
                "tool_call_probe_failed", "expected exactly one streamed tool call"
            )
        call = first["tool_calls"][0]
        try:
            arguments = json.loads(call["function"]["arguments"])
        except json.JSONDecodeError as error:
            raise _VerificationError("tool_contract_invalid", "invalid tool call JSON") from error
        if (
            not call["id"]
            or call["function"]["name"] != TOOL["function"]["name"]
            or not isinstance(arguments, dict)
            or set(arguments) != {"query"}
            or not isinstance(arguments["query"], str)
            or not arguments["query"].strip()
        ):
            raise _VerificationError("tool_contract_invalid", "invalid tool contract")
        assistant_tool_turn = {"role": "assistant", "content": None, "tool_calls": [call]}
        tool_result_message = {
            "role": "tool",
            "tool_call_id": call["id"],
            "name": call["function"]["name"],
            "content": json.dumps(
                {
                    "available": True,
                    "content": "LanternNote's verification label is " + CANARY,
                }
            ),
        }
        second = complete([*FIXTURE, assistant_tool_turn, tool_result_message])
        tool_args_turn = complete(
            STRUCTURED_TOOL_ARGS_FIXTURE,
            tools=[TOOL],
            tool_choice="none",
            response_format=STRUCTURED_TOOL_ARGS_SCHEMA,
            include_usage=True,
        )
        try:
            parsed_tool_args = json.loads(tool_args_turn["content"])
        except json.JSONDecodeError:
            parsed_tool_args = None
        checks["structured_tool_arguments"] = (
            tool_args_turn["finish_reason"] == "stop"
            and not tool_args_turn["tool_calls"]
            and tool_args_turn["models"] == [alias]
            and isinstance(parsed_tool_args, dict)
            and set(parsed_tool_args) == {"query"}
            and isinstance(parsed_tool_args["query"], str)
            and bool(parsed_tool_args["query"].strip())
            and not _has_leak_marker(tool_args_turn["content"])
            and not _has_leak_marker(parsed_tool_args["query"])
        )
        # Omit stream_options here to prove --enable-force-include-usage is active on the server.
        answer_turn = complete(
            [
                {"role": "system", "content": STRUCTURED_ANSWER_SYSTEM},
                FIXTURE[1],
                assistant_tool_turn,
                tool_result_message,
            ],
            tools=[TOOL],
            tool_choice="none",
            response_format=STRUCTURED_ANSWER_SCHEMA,
            include_usage=False,
        )
        try:
            parsed_answer = json.loads(answer_turn["content"])
        except json.JSONDecodeError:
            parsed_answer = None
        checks["structured_answer"] = (
            answer_turn["finish_reason"] == "stop"
            and not answer_turn["tool_calls"]
            and answer_turn["models"] == [alias]
            and isinstance(parsed_answer, dict)
            and set(parsed_answer) == {"answer"}
            and isinstance(parsed_answer["answer"], str)
            and bool(parsed_answer["answer"].strip())
            and CANARY in parsed_answer["answer"]
            and not _has_leak_marker(answer_turn["content"])
            and not _has_leak_marker(parsed_answer["answer"])
        )
        all_turns = [first, second, tool_args_turn, answer_turn]
        checks["tool_call"] = (
            second["finish_reason"] == "stop"
            and not second["tool_calls"]
            and CANARY in second["content"]
        )
        checks["stream"] = (
            all(turn["models"] == [alias] for turn in all_turns)
            and bool(second["content"].strip())
            and not any(_has_leak_marker(turn["content"]) for turn in all_turns)
            and all(isinstance(turn["usage"], dict) for turn in all_turns)
        )
        report["observations"]["turns"] = [
            {
                "finish_reason": turn["finish_reason"],
                "byte_count": turn["byte_count"],
                "content_sha256": digest(turn["content"]),
                "tool_call_count": len(turn["tool_calls"]),
            }
            for turn in all_turns
        ]
    except _VerificationError as error:
        report["failure_type"] = error.failure_type
        report["failure_code"] = error.code
    except Exception as error:
        # Provider messages and response bodies may contain private data.
        report["failure_type"] = type(error).__name__
        if isinstance(error, urllib.error.HTTPError):
            report["failure_code"] = "http_error"
        elif isinstance(error, (urllib.error.URLError, TimeoutError, OSError)):
            report["failure_code"] = "network_error"
        else:
            report["failure_code"] = "unexpected_error"
    if "failure_code" not in report and not all(checks.values()):
        if not checks["tool_call"]:
            report["failure_code"] = "tool_grounding_failed"
        elif not checks["stream"]:
            report["failure_code"] = "stream_check_failed"
        elif not checks["structured_tool_arguments"]:
            report["failure_code"] = "structured_tool_arguments_failed"
        elif not checks["structured_answer"]:
            report["failure_code"] = "structured_answer_failed"
        else:
            report["failure_code"] = "unexpected_error"
    report["passed"] = (
        "failure_type" not in report
        and "failure_code" not in report
        and all(checks.values())
    )
    return seal(report)


def main(argv=None):
    args = dict(item.split("=", 1) for item in (argv if argv is not None else sys.argv[1:]))
    if set(args) != {"model_dir", "template", "runtime_settings", "out"}:
        raise ValueError("required arguments: model_dir, template, runtime_settings, out")
    out = Path(args["out"]).resolve()
    if out.is_relative_to(Path(args["model_dir"]).resolve()):
        raise ValueError("verification reports must be outside the immutable model directory")
    report = verify_serving(
        model_dir=args["model_dir"],
        template=args["template"],
        runtime_settings=json.loads(Path(args["runtime_settings"]).read_text()),
        base_url=os.environ.get("AMA_INFERENCE_BASE_URL", ""),
        headers=parse_inference_headers(
            os.environ.get("AMA_INFERENCE_HEADERS"), os.environ.get("AMA_INFERENCE_API_KEY")
        ),
    )
    write(out, report)
    print(json.dumps({"passed": report["passed"], "checks": report["checks"], "report": str(out)}))
    if not report["passed"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
