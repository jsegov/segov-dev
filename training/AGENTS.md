# training/AGENTS.md

Applies to `training/` (extending root `AGENTS.md`).

## Test-Ownership Rules

1. **No production bypass flags for tests**: Never add `allow_unverified_*` or forbidden legacy fields (`test_size`) to production `chz` configs (`AmaTraceDatasetBuilder`). Build real verified exports through `export-traces.mjs` and `make_split` instead.
2. **Isolate negative controls with `match=` and complete valid sibling fields**: Every `pytest.raises(...)` negative test (especially SSE stream parsing in `verify_serving.py`, tool-pairing validation in `dataset.py`, and release gates in `release.py`) must supply valid surrounding fields (`finish_reason`, `usage`, `done`, sealed hashes) and an explicit `match=` regex (or specific subclass like `json.JSONDecodeError`) so deleting the guarded branch cannot silently pass via a downstream `ValueError`.
3. **Never generate expected values from the subject**: Do not compute expected question fingerprints with `export-traces.mjs` helpers or parametrize leak-marker checks over imported `verify_serving.LEAK_MARKERS`; state independent expectations directly from the cross-package contract.
4. **Test through the public owner boundary**:
   - Render supervision/parity checks through `AmaTraceDatasetBuilder.render()`, not `builder.renderer.build_supervised_example(...)`.
   - Test Inkling collapse and branch selection through `buildDataset()`, not private `resolveRows()`.
   - Test `validate.main` against real `run_preflight` and populated `tmp_path` default log directories (not mock validation loops), checking both `limit=1` and `limit=20` so final-partition skipping is always exercised.
   - Test `training/export/normalize.mjs` (tool-call conversion, Rule-2 tool-result reordering, reasoning/`providerOptions` stripping, `toolResultContent` variants, unknown roles) and `release.py` behavioral score thresholds (`0.85` overall / `0.75` category in both selection and final promotion) directly.
5. **Exercise every clause named in a test**: Multi-clause test names (e.g. `..._selection_and_final`, `..._claim_final_or_be_silently_promoted`, `..._ignores_default_log_dir`, `..._earlier_context`) must include assertions that fail if any named clause regresses.
6. **Keep per-file Pytest runtime under 5s**: Reuse session-scoped fixtures (`verified_export`, `qwen_tokenizer`, `inkling_tokenizer` in `training/tests/conftest.py`, and the session-scoped template copy in `test_release.py`) rather than spawning Node or repeating dual-`fsync` writes and tokenizer loads per test.
