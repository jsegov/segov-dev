import io
import json
import pytest

from ama_training.provenance import digest, file_hash, seal, verify, write
from ama_training.serving_identity import (
    build_server_command,
    load_model_artifact,
    model_alias,
    server_alias,
    server_config,
)
from ama_training.verify_serving import (
    CANARY,
    read_completion_stream,
    validate_runtime,
    verify_serving,
)

SETTINGS = {
    "call_settings": {"maxOutputTokens": 1024, "temperature": 0, "seed": 1, "maxRetries": 0}
}


def model_files(tmp_path):
    root = tmp_path / "model"
    root.mkdir()
    for name in ["config.json", "tokenizer_config.json", "model.safetensors"]:
        (root / name).write_text("fixture")
    artifact = seal(
        {
            "schema_version": 1,
            "kind": "ama_model_artifact",
            "candidate_id": "candidate",
            "checkpoint_path": "tinker://test/sampler_weights/10",
            "format": "merged",
            "files": {p.name: file_hash(p) for p in root.iterdir()},
        }
    )
    write(root / "artifact-manifest.json", artifact)
    template = tmp_path / "template.jinja"
    template.write_text("template")
    return root, template, artifact


def test_serving_command_uses_verified_identity_and_exact_parser_settings(tmp_path):
    root, template, artifact = model_files(tmp_path)
    command = build_server_command(root, template)
    assert model_alias(artifact) in command
    # vLLM reports the first served name in every completion, regardless of alias requested.
    assert command[command.index("--served-model-name") + 1] == model_alias(artifact)
    assert server_alias(server_config(artifact, template)) in command
    assert command[command.index("--tool-call-parser") + 1] == "qwen3_xml"
    assert command[command.index("--reasoning-parser") + 1] == "qwen3"
    assert json.loads(command[command.index("--default-chat-template-kwargs") + 1]) == {
        "enable_thinking": False
    }
    assert "--enable-force-include-usage" in command
    assert "--enable-auto-tool-choice" in command
    assert command[command.index("--safetensors-load-strategy") + 1] == "prefetch"
    (root / "model.safetensors").write_text("changed weights")
    with pytest.raises(ValueError, match="artifact file changed"):
        build_server_command(root, template)


def sse(events, done=True):
    data = "".join("data: " + json.dumps(event) + "\r\n\r\n" for event in events)
    if done:
        data += "data: [DONE]\r\n\r\n"
    return io.BytesIO(data.encode())


def _make_fake_server(
    artifact,
    template,
    *,
    first_text="",
    final_text=CANARY,
    live_tokens=(101, 102, 103),
    tool_args_json='{"query":"LanternNote architecture"}',
    answer_json=None,
    omit_answer_usage=False,
    calls=None,
):
    alias = model_alias(artifact)
    answer_payload = (
        json.dumps({"answer": f"LanternNote uses {CANARY}."})
        if answer_json is None
        else answer_json
    )

    def open_url(request, timeout):
        if calls is not None:
            calls.append(request)
        if request.full_url.endswith("/models"):
            return io.BytesIO(
                json.dumps(
                    {
                        "data": [
                            {"id": alias},
                            {"id": server_alias(server_config(artifact, template))},
                        ]
                    }
                ).encode()
            )
        if request.full_url.endswith("/tokenize"):
            payload = json.loads(request.data)
            assert payload["model"] == alias
            assert payload["add_generation_prompt"] is True
            assert len(payload["tools"]) == 1
            return io.BytesIO(json.dumps({"tokens": list(live_tokens)}).encode())
        payload = json.loads(request.data)
        assert payload["max_tokens"] == 1024
        assert payload["model"] == alias
        response_format = payload.get("response_format")
        if response_format is not None:
            schema_name = response_format["json_schema"]["name"]
            assert payload["tool_choice"] == "none"
            assert len(payload["tools"]) == 1
            if schema_name == "ama_tool_arguments":
                return sse(
                    [
                        {
                            "model": alias,
                            "choices": [
                                {"delta": {"content": tool_args_json}, "finish_reason": "stop"}
                            ],
                            "usage": {"prompt_tokens": 15, "completion_tokens": 8},
                        }
                    ]
                )
            assert schema_name == "ama_answer"
            assert "stream_options" not in payload
            assert payload["messages"][2]["role"] == "assistant"
            assert payload["messages"][2]["content"] is None
            event = {
                "model": alias,
                "choices": [{"delta": {"content": answer_payload}, "finish_reason": "stop"}],
            }
            if not omit_answer_usage:
                event["usage"] = {"prompt_tokens": 35, "completion_tokens": 12}
            return sse([event])
        if len(payload["messages"]) == 2:
            return sse(
                [
                    {
                        "model": alias,
                        "choices": [
                            {
                                "delta": {
                                    "content": first_text,
                                    "tool_calls": [
                                        {
                                            "index": 0,
                                            "id": "call",
                                            "function": {
                                                "name": "search_personal_context",
                                                "arguments": '{"query":',
                                            },
                                        }
                                    ],
                                }
                            }
                        ],
                    },
                    {
                        "choices": [
                            {
                                "delta": {
                                    "tool_calls": [
                                        {"index": 0, "function": {"arguments": '"architecture"}'}}
                                    ]
                                },
                                "finish_reason": "tool_calls",
                            }
                        ]
                    },
                    {"choices": [], "usage": {"prompt_tokens": 20, "completion_tokens": 10}},
                ]
            )
        assert payload["messages"][2]["role"] == "assistant"
        assert payload["messages"][2]["content"] is None
        assert CANARY in payload["messages"][-1]["content"]
        return sse(
            [
                {
                    "model": alias,
                    "choices": [{"delta": {"content": final_text}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 40, "completion_tokens": 10},
                }
            ]
        )

    return open_url


@pytest.mark.parametrize(
    "first_text,final_text,expected,expected_code",
    [
        ("", CANARY, True, None),
        ("", "ungrounded answer without label", False, "tool_grounding_failed"),
        ("", CANARY + "\ud800", False, "unexpected_error"),
        ("<think>PRIVATE_REASONING</think>", CANARY, False, "stream_check_failed"),
    ],
)
def test_serving_requires_observed_identity_tool_grounding_and_complete_stream(
    tmp_path, first_text, final_text, expected, expected_code
):
    root, template, artifact = model_files(tmp_path)
    calls = []
    open_url = _make_fake_server(
        artifact, template, first_text=first_text, final_text=final_text, calls=calls
    )

    result = verify_serving(
        model_dir=root,
        template=template,
        runtime_settings=SETTINGS,
        base_url="https://inference.example/v1",
        headers={"Authorization": "Bearer PRIVATE_TOKEN"},
        urlopen=open_url,
        parity_checker=lambda *_: {"passed": True},
        primer=lambda **_: 1,
        local_tokenizer=lambda *_: [101, 102, 103],
    )
    assert result["passed"] is expected
    verify(result, "ama_serving_verification")
    assert result["serving_config_sha256"] == digest(result["config"])
    if expected:
        assert all(result["checks"].values())
        assert "failure_type" not in result
        assert "failure_code" not in result
    else:
        assert result["failure_code"] == expected_code
        if expected_code == "tool_grounding_failed":
            assert result["checks"]["tool_call"] is False
        elif expected_code == "stream_check_failed":
            assert result["checks"]["stream"] is False
    assert len(calls) == 6
    assert calls[1].full_url == "https://inference.example/tokenize"
    serialized = json.dumps(result)
    assert "PRIVATE_TOKEN" not in serialized
    assert "PRIVATE_REASONING" not in serialized
    assert CANARY not in serialized


def test_validate_runtime_rejects_numeric_zero_and_accepts_none():
    assert validate_runtime(SETTINGS) == SETTINGS
    assert validate_runtime({**SETTINGS, "reasoning_effort": "none"})["reasoning_effort"] == "none"
    assert validate_runtime({**SETTINGS, "reasoning_effort": None})["reasoning_effort"] is None
    for bad_effort in (0, 0.0, 0.5, False, True, "low", "minimal"):
        with pytest.raises(ValueError, match="non-thinking serving template"):
            validate_runtime({**SETTINGS, "reasoning_effort": bad_effort})


def test_live_tokenize_mismatch_rejected_before_completions(tmp_path):
    root, template, artifact = model_files(tmp_path)
    calls = []
    open_url = _make_fake_server(artifact, template, live_tokens=(101, 999, 103), calls=calls)

    result = verify_serving(
        model_dir=root,
        template=template,
        runtime_settings=SETTINGS,
        base_url="https://inference.example/v1",
        headers={},
        urlopen=open_url,
        parity_checker=lambda *_: {"passed": True},
        primer=lambda **_: 1,
        local_tokenizer=lambda *_: [101, 102, 103],
    )
    assert not result["passed"]
    assert result["checks"]["live_tokenize_parity"] is False
    assert result["failure_code"] == "live_tokenize_mismatch"
    assert [req.full_url for req in calls] == [
        "https://inference.example/v1/models",
        "https://inference.example/tokenize",
    ]


def test_live_tokenize_uses_local_tokenizer_object_and_handles_root_base_url(tmp_path):
    root, template, artifact = model_files(tmp_path)
    calls = []
    open_url = _make_fake_server(artifact, template, live_tokens=(7, 8, 9), calls=calls)

    class FakeTokenizer:
        def apply_chat_template(
            self,
            messages,
            *,
            tools,
            chat_template,
            tokenize,
            add_generation_prompt,
            enable_thinking,
        ):
            assert tokenize is False
            assert add_generation_prompt is True
            assert enable_thinking is False
            assert chat_template == "template"
            assert len(tools) == 1
            return "rendered-prompt"

        def encode(self, text, *, add_special_tokens):
            assert text == "rendered-prompt"
            assert add_special_tokens is False
            return [7, 8, 9]

    result = verify_serving(
        model_dir=root,
        template=template,
        runtime_settings=SETTINGS,
        base_url="https://inference.example",
        headers={},
        urlopen=open_url,
        parity_checker=lambda *_: {"passed": True},
        primer=lambda **_: 1,
        local_tokenizer=FakeTokenizer(),
    )
    assert result["passed"] is True
    assert result["checks"]["live_tokenize_parity"] is True
    assert calls[1].full_url == "https://inference.example/tokenize"


@pytest.mark.parametrize(
    "kwargs,expected_code",
    [
        ({"tool_args_json": '{"query": "   "}'}, "structured_tool_arguments_failed"),
        ({"tool_args_json": "not-json"}, "structured_tool_arguments_failed"),
        ({"answer_json": '{"answer": "missing label"}'}, "structured_answer_failed"),
        ({"answer_json": '{"wrong": "x"}'}, "structured_answer_failed"),
        ({"omit_answer_usage": True}, "stream_error"),
    ],
)
def test_structured_probes_and_forced_usage_failures(tmp_path, kwargs, expected_code):
    root, template, artifact = model_files(tmp_path)
    open_url = _make_fake_server(artifact, template, **kwargs)

    result = verify_serving(
        model_dir=root,
        template=template,
        runtime_settings=SETTINGS,
        base_url="https://inference.example/v1",
        headers={},
        urlopen=open_url,
        parity_checker=lambda *_: {"passed": True},
        primer=lambda **_: 1,
        local_tokenizer=lambda *_: [101, 102, 103],
    )
    assert not result["passed"]
    assert result["failure_code"] == expected_code


@pytest.mark.parametrize(
    "marker",
    (
        "<think",
        "</think",
        "<tool_call",
        "<function=",
        "<parameter=",
        "<|im_start|",
        "<|im_end|",
        "<THINK",
    ),
)
def test_widened_leak_markers_rejected(tmp_path, marker):
    root, template, artifact = model_files(tmp_path)
    open_url = _make_fake_server(artifact, template, final_text=f"Answer {CANARY} {marker} leak")

    result = verify_serving(
        model_dir=root,
        template=template,
        runtime_settings=SETTINGS,
        base_url="https://inference.example/v1",
        headers={},
        urlopen=open_url,
        parity_checker=lambda *_: {"passed": True},
        primer=lambda **_: 1,
        local_tokenizer=lambda *_: [101, 102, 103],
    )
    assert not result["passed"]
    assert result["checks"]["stream"] is False
    assert result["failure_code"] == "stream_check_failed"


def test_failure_code_is_static_and_never_leaks_raw_exception_details(tmp_path):
    import urllib.error

    root, template, _ = model_files(tmp_path)

    def fail_http(req, timeout):
        raise urllib.error.HTTPError(
            req.full_url, 500, "SUPER_SECRET_PROVIDER_BODY_TOKEN", None, None
        )

    result = verify_serving(
        model_dir=root,
        template=template,
        runtime_settings=SETTINGS,
        base_url="https://inference.example/v1",
        headers={},
        urlopen=fail_http,
        parity_checker=lambda *_: {"passed": True},
        primer=lambda **_: 1,
        local_tokenizer=lambda *_: [101, 102, 103],
    )
    assert not result["passed"]
    assert result["failure_type"] == "HTTPError"
    assert result["failure_code"] == "http_error"
    assert "SUPER_SECRET_PROVIDER_BODY_TOKEN" not in json.dumps(result)


def test_template_failure_stops_before_any_model_request(tmp_path):
    root, template, _ = model_files(tmp_path)

    def forbidden(**_):
        raise AssertionError("must not call model")

    result = verify_serving(
        model_dir=root,
        template=template,
        runtime_settings=SETTINGS,
        base_url="https://inference.example/v1",
        headers={},
        primer=forbidden,
        parity_checker=lambda *_: {"passed": False},
    )
    assert not result["passed"]
    assert not any(result["checks"].values())
    assert result["failure_code"] == "template_parity_failed"


def test_identity_mismatch_stops_before_tool_calls(tmp_path):
    root, template, _ = model_files(tmp_path)
    urls = []

    def open_url(req, timeout):
        urls.append(req.full_url)
        return io.BytesIO(b'{"data":[{"id":"ama"}]}')

    result = verify_serving(
        model_dir=root,
        template=template,
        runtime_settings=SETTINGS,
        base_url="https://inference.example/v1",
        headers={},
        urlopen=open_url,
        primer=lambda **_: 1,
        parity_checker=lambda *_: {"passed": True},
    )
    assert not result["passed"]
    assert not result["checks"]["artifact_identity"]
    assert result["failure_code"] == "artifact_identity_mismatch"
    assert urls == ["https://inference.example/v1/models"]


@pytest.mark.parametrize("mutation", ["changed", "extra", "missing"])
def test_model_identity_rejects_modified_or_unlisted_files(tmp_path, mutation):
    root, _, _ = model_files(tmp_path)
    if mutation == "changed":
        (root / "model.safetensors").write_text("changed")
    elif mutation == "extra":
        (root / "extra.safetensors").write_text("new shard")
    else:
        (root / "model.safetensors").unlink()
    with pytest.raises(ValueError):
        load_model_artifact(root)


@pytest.mark.parametrize(
    "events,done,match",
    [
        (
            [
                {
                    "choices": [{"delta": {"content": "complete"}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 1, "completion_tokens": 1},
                }
            ],
            False,
            "incomplete completion stream",
        ),
        (
            [
                {
                    "choices": [{"delta": {"content": "partial"}}],
                    "usage": {"prompt_tokens": 1, "completion_tokens": 1},
                }
            ],
            True,
            "incomplete completion stream",
        ),
        (
            [
                {"error": "PRIVATE_PROVIDER_FAILURE"},
                {
                    "choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 1, "completion_tokens": 1},
                },
            ],
            True,
            "invalid completion stream",
        ),
        (
            [
                {
                    "choices": [
                        {"delta": {"reasoning_content": "private"}, "finish_reason": "stop"}
                    ],
                    "usage": {"prompt_tokens": 1, "completion_tokens": 1},
                }
            ],
            True,
            "unexpected reasoning",
        ),
        (
            [
                {
                    "choices": [{"delta": {"reasoning": "private"}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 1, "completion_tokens": 1},
                }
            ],
            True,
            "unexpected reasoning",
        ),
        (
            [{"choices": [{"delta": {"content": "answer"}, "finish_reason": "stop"}]}],
            True,
            "complete nonnegative token usage required",
        ),
    ],
)
def test_incomplete_or_unsafe_provider_stream_cannot_pass(events, done, match):
    with pytest.raises(ValueError, match=match):
        read_completion_stream(sse(events, done))


@pytest.mark.parametrize(
    "usage",
    [
        None,
        {},
        {"prompt_tokens": 1},
        {"prompt_tokens": True, "completion_tokens": 1},
        {"prompt_tokens": -1, "completion_tokens": 1},
    ],
)
def test_serving_rejects_missing_or_invalid_token_usage(usage):
    with pytest.raises(ValueError, match="token usage"):
        read_completion_stream(
            sse(
                [
                    {
                        "choices": [{"delta": {"content": "answer"}, "finish_reason": "stop"}],
                        "usage": usage,
                    }
                ]
            )
        )


def test_serving_rejects_content_after_finish():
    with pytest.raises(ValueError, match="after its finish"):
        read_completion_stream(
            sse(
                [
                    {"choices": [{"delta": {"content": "answer"}, "finish_reason": "stop"}]},
                    {"choices": [{"delta": {"content": "late content"}}]},
                ]
            )
        )
