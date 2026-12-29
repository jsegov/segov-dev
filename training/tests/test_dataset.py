"""Dataset-builder tests. These run real renderers/tokenizers (no Tinker API
key needed): the Qwen tests use the cached HF tokenizer; the tml_v0 tests
exercise the tml_renderers package installed via the inkling extra.
"""

import json
from pathlib import Path
import subprocess

import pytest
from tinker_cookbook.renderers import ToolCall, TrainOnWhat
from tinker_cookbook.supervised.types import ChatDatasetBuilderCommonConfig

from ama_training.dataset import (
    AmaTraceDatasetBuilder,
    InMemorySupervisedDataset,
    convert_message,
)
from ama_training.split import make_split

VERSION = "testversion"

MANIFEST = {
    VERSION: {
        "version": VERSION,
        "instructions": "You are Jonathan's terminal assistant. Answer as Jonathan.",
        "tool_declarations": [
            {
                "name": "search_work_context",
                "description": "Search work docs.",
                "inputSchema": {
                    "type": "object",
                    "properties": {"query": {"type": "string"}},
                    "additionalProperties": False,
                },
            }
        ],
        "call_settings": {},
    }
}

TOOL_ROW = {
    "conversation_id": "synth-00",
    "turn": 1,
    "system_prompt_version": VERSION,
    "model": "teacher",
    "messages": [
        {"role": "user", "content": "USERQUESTIONALPHA what did you build?"},
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {
                    "id": "call_1",
                    "type": "function",
                    "function": {
                        "name": "search_work_context",
                        "arguments": '{"query": "QUERYARGBRAVO"}',
                    },
                }
            ],
        },
        {
            "role": "tool",
            "tool_call_id": "call_1",
            "name": "search_work_context",
            "content": '{"result": "TOOLRESULTCHARLIE"}',
        },
        {"role": "assistant", "content": "FINALANSWERDELTA: I built a pipeline."},
    ],
}


@pytest.fixture(scope="module")
def export_dir(tmp_path_factory):
    root = tmp_path_factory.mktemp("verified-dataset-export")
    exporter = Path(__file__).resolve().parents[1] / "export" / "export-traces.mjs"
    rows = [
        {
            "id": "row-00",
            "conversation_id": "synth-00",
            "turn": 1,
            "system_prompt_version": VERSION,
            "model": "teacher",
            "response_model": "teacher-v1",
            "finish_reason": "stop",
            "input_messages": [
                {"role": "user", "content": "USERQUESTIONALPHA what did you build?"}
            ],
            "response_messages": [
                {
                    "role": "assistant",
                    "content": [
                        {
                            "type": "tool-call",
                            "toolCallId": "call_1",
                            "toolName": "search_work_context",
                            "input": {"query": "QUERYARGBRAVO"},
                        }
                    ],
                },
                {
                    "role": "tool",
                    "content": [
                        {
                            "type": "tool-result",
                            "toolCallId": "call_1",
                            "toolName": "search_work_context",
                            "output": {"type": "json", "value": {"result": "TOOLRESULTCHARLIE"}},
                        }
                    ],
                },
                {"role": "assistant", "content": "FINALANSWERDELTA: I built a pipeline."},
            ],
            "created_at": "2026-01-01T00:00:00Z",
        },
        {
            "id": "row-01-t1",
            "conversation_id": "synth-01",
            "turn": 1,
            "system_prompt_version": VERSION,
            "model": "teacher",
            "response_model": "teacher-v1",
            "finish_reason": "stop",
            "input_messages": [{"role": "user", "content": "USERQUESTIONALPHA hello?"}],
            "response_messages": [{"role": "assistant", "content": "FIRSTREPLYECHO hi."}],
            "created_at": "2026-01-01T00:00:01Z",
        },
        {
            "id": "row-01-t2",
            "conversation_id": "synth-01",
            "turn": 2,
            "system_prompt_version": VERSION,
            "model": "teacher",
            "response_model": "teacher-v1",
            "finish_reason": "stop",
            "input_messages": [
                {"role": "user", "content": "USERQUESTIONALPHA hello?"},
                {"role": "assistant", "content": "FIRSTREPLYECHO hi."},
                {"role": "user", "content": "USERFOLLOWUPFOX more?"},
            ],
            "response_messages": [{"role": "assistant", "content": "SECONDREPLYGOLF sure."}],
            "created_at": "2026-01-01T00:00:02Z",
        },
        *[
            {
                "id": f"row-{index:02d}",
                "conversation_id": f"synth-{index:02d}",
                "turn": 1,
                "system_prompt_version": VERSION,
                "model": "teacher",
                "response_model": "teacher-v1",
                "finish_reason": "stop",
                "input_messages": [{"role": "user", "content": f"Synthetic question {index}"}],
                "response_messages": [{"role": "assistant", "content": f"Synthetic reply {index}"}],
                "created_at": f"2026-01-01T00:00:{index:02d}Z",
            }
            for index in range(2, 10)
        ],
    ]
    script = """
import {writeSnapshot,buildDataset,digest} from EXPORTER
import fs from 'node:fs'
const [dir, rowsJson, manifestJson] = process.argv.slice(1)
const rows = JSON.parse(rowsJson)
const prompts = JSON.parse(manifestJson)
writeSnapshot(rows, prompts, dir + '/snapshot')
const reviews = JSON.parse(fs.readFileSync(dir + '/snapshot/review-manifest.template.json'))
for (const row of rows) {
  Object.assign(reviews.rows[row.id], {
    decision: 'approved',
    family_id: 'family-' + row.conversation_id,
    reason: 'Reviewed synthetic dataset row.',
  })
}
const fingerprints = {
  schema_version: 1,
  dataset_sha256: 'eval',
  selection_dataset_sha256: 'selection-suite',
  final_dataset_sha256: 'final-suite',
  question_sha256: [],
  family_ids: [],
}
const policy = {
  schema_version: 1,
  corpus_class: 'synthetic',
  allowed_models: ['teacher'],
  allowed_response_models: ['teacher-v1'],
  allowed_prompt_versions: Object.keys(prompts),
  conversation_prefixes: ['synth-'],
  evaluation_fingerprints_sha256: digest(fingerprints),
}
for (const [name, data] of Object.entries({reviews, policy, fingerprints})) {
  fs.writeFileSync(dir + '/' + name + '.json', JSON.stringify(data))
}
buildDataset({
  snapshotDir: dir + '/snapshot',
  reviewsPath: dir + '/reviews.json',
  policyPath: dir + '/policy.json',
  fingerprintsPath: dir + '/fingerprints.json',
  outDir: dir + '/dataset',
})
""".replace("EXPORTER", json.dumps(exporter.as_uri()))
    subprocess.run(
        [
            "node",
            "--input-type=module",
            "-e",
            script,
            str(root),
            json.dumps(rows),
            json.dumps(MANIFEST),
        ],
        check=True,
        capture_output=True,
        text=True,
    )
    dataset = root / "dataset"
    split = make_split(dataset / "dataset-manifest.json", dataset / "split-manifest.json")
    assert split["assignments"]["synth-00"] == "train"
    assert split["assignments"]["synth-01"] == "train"
    return dataset


def make_builder(export_dir, filename, model_name, renderer_name, train_on_what, **kwargs):
    return AmaTraceDatasetBuilder(
        file_path=str(export_dir / filename),
        manifest_path=str(export_dir / "prompt-manifest.json"),
        dataset_manifest_path=str(export_dir / "dataset-manifest.json"),
        split_manifest_path=str(export_dir / "split-manifest.json"),
        common_config=ChatDatasetBuilderCommonConfig(
            model_name_for_tokenizer=model_name,
            renderer_name=renderer_name,
            max_length=None,
            batch_size=2,
            train_on_what=train_on_what,
        ),
        **kwargs,
    )


def decode_regions(builder, conversation):
    """Return (decoded trained region, decoded full example) via AmaTraceDatasetBuilder.render."""
    model_input, weights = builder.render(conversation)
    tokens = model_input.to_ints()
    flags = weights.tolist()
    assert len(tokens) == len(flags)
    trained = [t for t, w in zip(tokens, flags) if w > 0]
    assert trained, "no trained tokens"
    return builder.tokenizer.decode(trained), builder.tokenizer.decode(tokens)


def select_conversations(conversations):
    return {
        "tool": next(c for c in conversations if any("tool_calls" in m for m in c)),
        "plain": next(
            c
            for c in conversations
            if any("SECONDREPLYGOLF" in (m.get("content") or "") for m in c)
        ),
    }


class TestConvertMessage:
    def test_assistant_tool_calls_become_objects(self):
        message = convert_message(TOOL_ROW["messages"][1])
        assert message["content"] == ""
        (tool_call,) = message["tool_calls"]
        assert isinstance(tool_call, ToolCall)
        assert tool_call.function.name == "search_work_context"
        assert json.loads(tool_call.function.arguments) == {"query": "QUERYARGBRAVO"}

    def test_tool_message_keeps_id_and_name(self):
        message = convert_message(TOOL_ROW["messages"][2])
        assert message == {
            "role": "tool",
            "content": '{"result": "TOOLRESULTCHARLIE"}',
            "tool_call_id": "call_1",
            "name": "search_work_context",
        }

    def test_system_role_rejected(self):
        with pytest.raises(ValueError, match="unsupported role"):
            convert_message({"role": "system", "content": "x"})


class TestQwenConstruction:
    MODEL = "Qwen/Qwen3.5-4B"
    RENDERER = "qwen3_5_disable_thinking"

    @pytest.fixture(scope="class")
    @classmethod
    def builder(cls, export_dir, qwen_tokenizer):
        return make_builder(
            export_dir,
            "ama-traces-qwen.jsonl",
            cls.MODEL,
            cls.RENDERER,
            TrainOnWhat.LAST_ASSISTANT_TURN,
        )

    @pytest.fixture(scope="class")
    @classmethod
    def conversations(cls, builder):
        train, test = builder()
        assert test is not None
        assert len(test.conversations) == 1
        assert len(train.conversations) == 9
        return select_conversations(train.conversations)

    def test_prefix_carries_system_prompt_and_tools(self, conversations):
        prefix_message = conversations["tool"][0]
        assert prefix_message["role"] == "system"
        assert "terminal assistant" in prefix_message["content"]
        assert "search_work_context" in prefix_message["content"]

    def test_last_turn_masking(self, builder, conversations):
        trained, full = decode_regions(builder, conversations["tool"])
        # The whole tool loop is one assistant turn: call + final answer train.
        assert "FINALANSWERDELTA" in trained
        assert "QUERYARGBRAVO" in trained
        # Prompt, user text, and tool observations never take loss.
        assert "USERQUESTIONALPHA" not in trained
        assert "TOOLRESULTCHARLIE" not in trained
        assert "terminal assistant" not in trained
        # ...but they are all present in the rendered example.
        assert "USERQUESTIONALPHA" in full
        assert "TOOLRESULTCHARLIE" in full

    def test_multiturn_last_turn_only(self, builder, conversations):
        trained, _ = decode_regions(builder, conversations["plain"])
        assert "SECONDREPLYGOLF" in trained
        assert "FIRSTREPLYECHO" not in trained

    def test_render_parity_with_generation_prompt(self, builder, conversations):
        # The supervised example must start with exactly the tokens
        # build_generation_prompt produces for the same prefix, so the model
        # trains on the distribution it sees at inference.
        conversation = conversations["plain"]
        model_input, _ = builder.render(conversation)
        generation = builder.renderer.build_generation_prompt(conversation[:-1])
        supervised_tokens = model_input.to_ints()
        generation_tokens = generation.to_ints()
        assert supervised_tokens[: len(generation_tokens)] == generation_tokens


class TestTmlConstruction:
    MODEL = "thinkingmachines/Inkling-Small"
    RENDERER = "tml_v0"

    @pytest.fixture(scope="class")
    @classmethod
    def builder(cls, export_dir, inkling_tokenizer):
        return make_builder(
            export_dir,
            "ama-traces-inkling.jsonl",
            cls.MODEL,
            cls.RENDERER,
            TrainOnWhat.ALL_ASSISTANT_MESSAGES,
        )

    @pytest.fixture(scope="class")
    @classmethod
    def conversations(cls, builder):
        train, test = builder()
        assert test is not None
        assert len(test.conversations) == 1
        assert len(train.conversations) == 8
        return select_conversations(train.conversations)

    def test_prefix_uses_tool_declare_role(self, conversations):
        roles = [m["role"] for m in conversations["tool"][:2]]
        assert "tool_declare" in roles

    def test_all_assistant_messages_train(self, builder, conversations):
        trained, full = decode_regions(builder, conversations["plain"])
        # Collapsed construction: every assistant message takes loss once.
        assert "FIRSTREPLYECHO" in trained
        assert "SECONDREPLYGOLF" in trained
        assert "USERQUESTIONALPHA" not in trained
        assert "USERFOLLOWUPFOX" not in trained
        assert "USERQUESTIONALPHA" in full

    def test_tool_loop_masks_observations(self, builder, conversations):
        trained, _ = decode_regions(builder, conversations["tool"])
        assert "FINALANSWERDELTA" in trained
        assert "QUERYARGBRAVO" in trained
        assert "TOOLRESULTCHARLIE" not in trained


class TestDatasetMechanics:
    def test_partial_final_batch_is_included(self):
        conversations = [[{"role": "user", "content": f"prompt-{index}"}] for index in range(5)]
        dataset = InMemorySupervisedDataset(
            conversations=conversations,
            batch_size=2,
            to_datum=lambda conversation: conversation,
        )

        assert len(dataset) == 3
        assert dataset.get_batch(2) == conversations[4:]

    def test_set_epoch_deterministic(self):
        conversations = [[{"role": "user", "content": f"prompt-{index}"}] for index in range(10)]
        a = InMemorySupervisedDataset(
            conversations=conversations,
            batch_size=10,
            to_datum=lambda conversation: conversation,
        )
        b = InMemorySupervisedDataset(
            conversations=conversations,
            batch_size=10,
            to_datum=lambda conversation: conversation,
        )
        a.set_epoch(seed=0)
        b.set_epoch(seed=0)
        epoch_zero = a.get_batch(0)
        assert epoch_zero == b.get_batch(0)
        assert sorted(epoch_zero, key=lambda c: c[0]["content"]) == sorted(
            conversations, key=lambda c: c[0]["content"]
        )
        a.set_epoch(seed=1)
        b.set_epoch(seed=1)
        epoch_one = a.get_batch(0)
        assert epoch_one == b.get_batch(0)
        assert epoch_one != epoch_zero
