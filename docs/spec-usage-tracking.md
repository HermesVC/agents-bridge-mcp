# Spec: token usage tracking (agent-bridge)

Decided by the user (2026-12-21): track per run how many tokens were processed (prompt) and generated, and how fast,
for both backends (pi and claude); report grouped by day, by week and — most important — by session: the caller's
session (the chat that delegated) and the Pi session (`session` of a run). One owner of the ledger; no new mechanism
next to the existing run log. **If something here does not fit the code, stop and report the spec line and the code
line.**

## 1. What is recorded (one owner: new `src/usage.ts`)

One JSON line per **finished run** (done, error, cancelled, timed_out) appended to `logs/usage/<YYYY-MM>.jsonl`
(`logs/` is already gitignored; create the folder on first write; a write failure is logged to stderr and never
breaks the run — the same "best effort" rule as `persist()` in `runs.ts`). Fields:

| Field | Meaning |
|---|---|
| `run_id`, `backend`, `model` | as the run knows them (`model` = the resolved model; null if unknown) |
| `profile` | the work profile id of that model (`safeProfile(backend, model).profile`), null if none |
| `caller_session` | see §2 |
| `pi_session` | the run's Pi `session` id (`--session-id`); null when the run had none |
| `access`, `status` | `read`/`edit`; final status |
| `started_at`, `ended_at` | ISO with the local offset; `wall_ms` = their difference |
| `calls` | model calls (assistant messages) |
| `input`, `cache_read`, `cache_write`, `output` | summed over the calls, from each call's usage (pi: `input`, `cacheRead`, `cacheWrite`, `output`; claude: `input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `output_tokens`) |
| `processed` | `input + cache_write` — the prompt tokens the model actually computed (cache reads are not recomputed) |
| `context_peak` | as today |
| `prefill_ms`, `generate_ms` | summed over the calls where timing is known (§3); 0 otherwise |
| `timed_calls` | how many calls had timing |
| `cost_usd` | claude only (`total_cost_usd` of its result); null for pi |

Both run paths record: background runs (`src/backends/runs.ts`, at `finish()`), and synchronous `agent_ask`
(`src/agent-tools.ts` after `b.run`, from `AgentRunResult.usage`). `agent_review` is a run too and records the same
way as `agent_ask`.

## 2. Caller session

- At server start `src/usage.ts` creates `BRIDGE_SESSION = <local date-time>-<pid>` (e.g. `2026-12-21T19-05-12-48120`):
  one MCP server process = one client chat (Claude Code starts one per chat); a restart of the MCP server starts a
  new one.
- `agent_start`, `agent_ask` and `agent_review` get an optional parameter `caller_session` (string, ≤ 200 chars): a
  label the caller may pass (e.g. its own chat id). The recorded `caller_session` is that label when given, else
  `BRIDGE_SESSION`. Also store `bridge_session` (always `BRIDGE_SESSION`) so both can be grouped.
- Document in `AGENT_GUIDELINES` (one sentence): pass `caller_session` to group runs by your chat across MCP restarts.

## 3. Timing (speed)

- Background pi runs (`runs.ts`, the RPC stream): per assistant message, `t_start` = the `message_start` event time,
  `t_first` = the first `message_update` with a `text_delta`, `thinking_delta` or tool-call delta, `t_end` =
  `message_end`. `prefill_ms += t_first - t_start`, `generate_ms += t_end - t_first`; a call without a first delta adds
  nothing and is not counted in `timed_calls`. Use the bridge's own clock (`Date.now()` on receipt).
- Background claude runs: the stream has whole messages only; record no timing (`timed_calls` 0).
- Synchronous `agent_ask` / `agent_review` (stdout parsed at the end): no timing.
- Speeds are derived in reports, never stored: `prefill_tok_s = processed_timed / (prefill_ms/1000)`,
  `gen_tok_s = output_timed / (generate_ms/1000)`, where `*_timed` are the sums over the timed calls only (record
  `processed_timed` and `output_timed` too).

## 4. Reporting tool `agent_usage`

`agent_usage({ group_by, from?, to?, backend?, caller_session?, limit? })`:
- `group_by`: `"day" | "week" | "caller_session" | "bridge_session" | "pi_session" | "model" | "run"`.
  Day and week by the local time zone of `started_at`; week = ISO week (Monday start), key `YYYY-Www`.
- `from` / `to`: `YYYY-MM-DD` (inclusive, local); default: the last 30 days. Read only the monthly files the range
  needs.
- Each row: the key, `runs`, `calls`, `input`, `cache_read`, `cache_write`, `processed`, `output`, `wall_ms`,
  `prefill_tok_s`, `gen_tok_s` (null when no timed calls), `cost_usd` (sum, null when none), and for session groups
  `first_at`, `last_at`, `models` (distinct), `backends` (distinct). Rows sorted by key descending (newest first);
  `limit` default 50. Plus a `total` row.
- `pi_session` grouping skips runs without one; say how many were skipped.
- A corrupt line is skipped and counted in `skipped_lines`; never fail the whole report for it.

## 5. Tests (`scripts/test-usage.mts`, `npx tsx scripts/test-usage.mts`)

Use a temp folder for the ledger (`src/usage.ts` takes the folder from an env var `AGENT_BRIDGE_USAGE_DIR`, default
`<ROOT>/logs/usage`). Cases:
1. record two runs with known usage → the monthly file holds two lines with the exact fields;
2. `processed = input + cache_write`; pi and claude field names mapped;
3. timing: a fake pi stream (reuse `scripts/fixtures/fake-pi-agent.js` style or feed `onPiEvent` directly if the class
   allows) with message_start / first delta / message_end at controlled times → `prefill_ms`, `generate_ms`,
   `timed_calls`; a call without a delta is not timed;
4. reports: day, week (a Sunday and the next Monday fall in different weeks), caller_session (a label vs the default
   bridge session), pi_session (runs without one skipped and counted), model; speeds from timed sums only; totals;
5. a corrupt line → `skipped_lines: 1`, the rest reported;
6. a write failure (dir is a file) → the run still finishes, an error goes to stderr.
Every expected value is seeded differently first. Mutations: count cache_read into processed; week starting Sunday;
speed from all calls instead of timed calls only.

## 6. Docs, version

README: a short "Usage" section (what is recorded, where, `agent_usage`, `caller_session`). AGENTS.md: one bullet under
"Отладка" (the ledger path). `MCP_VERSION` and `package.json` to 2.3.0.

## 7. Checks

`npm run build`; `npx tsx scripts/test-usage.mts`; the existing `test-profiles`, `test-model-limit`, `test-concurrency`,
`test-pi-model`, and `AGENT_BRIDGE_DEPTH=0 npx tsx scripts/test-heartbeat.mts`.

## FIX-1 (after the lead's review, 2026-12-21). Decisions final.

1. **Pi prefill start** (`src/backends/runs.ts`, Pi timing): Pi emits `message_start` only after the HTTP response
   headers, and llama-server sends them after the prompt is processed, so `message_start` → first delta is ~0. Start
   the call's clock at the `turn_start` event (emitted before the request is prepared); keep `message_start` only as
   a fallback when no `turn_start` came since the previous `message_end`. If the stream has no `turn_start` at all
   (check the RPC events the code already logs; Pi's agent-loop emits it), stop and report.
2. **First-token markers** (Pi): the first `message_update` whose `assistantMessageEvent.type` is any of
   `text_start`, `text_delta`, `thinking_start`, `thinking_delta`, `toolcall_start`, `toolcall_delta`, `toolcall_end`.
3. **Claude background usage counted once per model call** (`runs.ts`, claude events): Claude Code writes one
   `assistant` event per content block with the same `message.id` and the same `usage`. Count `calls` and add
   `usage` once per distinct `message.id` (the last `usage` seen for an id wins; events without an id count as their
   own call). The fake/test stream must include two blocks of one message.
4. **Model for claude and pi**: background claude takes the model from the `system` `init` event (`rec.model`) when
   the run had no explicit model; sync claude from the keys of the result's `modelUsage` (first key) when none was
   given; background pi falls back to `message_end`'s `message.model` when the resolved model is null.
5. **Report order and totals** (`src/usage.ts`): for `run`, `caller_session`, `bridge_session`, `pi_session` sort rows
   by `last_at` (newest first; `run` uses its `ended_at`); day/week/model stay by key descending. Return the total as
   a separate `total` object, not as a row (no clash with a key named "total"); for `pi_session` the total covers the
   grouped rows only and `skipped_pi_sessions` reports the rest.
6. **Small**: a `caller_session` that is empty after trim counts as absent (→ `BRIDGE_SESSION`). A synchronous run
   whose `b.run` throws is recorded with `status: "error"`, zero usage, then the error is returned as before.
7. **Tests** (`scripts/test-usage.mts`): `turn_start`-based prefill with a pause before `message_start`; a tool-call-only
   reply (`toolcall_start` first) is timed; two claude `assistant` events of one `message.id` count once; claude model
   from `init`; sort by `last_at` for `run`/sessions with keys whose alphabetical order differs; `pi_session` total
   equals the sum of its rows; empty `caller_session`; a throwing sync run is recorded. Mutations: start at
   `message_start` again; count claude events per block; total over all records for `pi_session`.
