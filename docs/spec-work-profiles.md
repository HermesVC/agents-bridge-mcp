# Spec: per-model work profiles (agent-bridge)

Status: decided by the user (2026-12-21): the Claude-side skill becomes a thin wrapper; how to work with a local
model (task size, what not to delegate, prompt lines, what to re-check) is a **work profile per model**, served by
the bridge. Profile texts are written by the lead and already exist: `profiles/mistral-5-nano.md`,
`profiles/qwen4.md`, `profiles/default.md`. This spec is the mechanism only.

**No new mechanism next to an existing one; if something here does not fit the code, stop and report the spec line and
the code line.** The working tree has an uncommitted heartbeat feature (`git diff`, ~330 lines in `src/backends/runs.ts`,
`agents-config.ts`, `agent-tools.ts`, README, AGENTS.md, config): keep it intact; your changes go on top. Do not commit.

## 1. Configuration (`agents.config.json`, typed in `src/backends/agents-config.ts`)

A new optional key in a backend's config, used now only by `pi`:

```json
"profiles": {
  "dir": "profiles",
  "rules": [
    { "match": "nemochonk", "profile": "mistral-5-nano" },
    { "match": "mistral",   "profile": "mistral-5-nano" },
    { "match": "qwen4",     "profile": "qwen4" }
  ],
  "default": "default"
}
```

- `dir`: relative to the repository root (the folder of `package.json`; resolve it the way the code already finds
  the repo root — look for an existing helper first), or absolute.
- A rule matches when `match` is a case-insensitive substring of the resolved model id (`resolvePiModel().model`,
  `"provider/id"`). First matching rule wins. No match, or no model resolved → `default`.
- Absent `profiles` key → no profile (fields below are `null`, `agent_profile` says so); nothing else changes.
- Add the block above to `agents.config.json` (the `pi` backend) and one line to its `_comment` array explaining it.
  `agents.local.json` overlays (the existing merge) may override it; do not edit any `agents.local*.json`.

## 2. Resolution (`src/profiles.ts`, new, one owner)

`export async function resolveProfile(backendId: string): Promise<ResolvedProfile | null>`:
- reads the backend config on every call (the config may change under us, as `resolvePiModel` does);
- for `pi`: model from `resolvePiModel()`; for other backends: model = the configured `model` (may be empty);
- returns `{ backend, model: string | null, profile: string, file: string, text: string, matchedRule: string | null }`
  where `file` is the absolute path and `text` the file content read on every call (editing a profile needs no
  rebuild);
- missing file → throws `Error("profile file not found: <path>")`; an unknown backend → throws like the other tools.
- `null` when the backend has no `profiles` config.

## 3. MCP surface (`src/agent-tools.ts`)

- New tool `agent_profile({ backend? })` (default backend as the other tools): returns
  `{ backend, model, profile, matched_rule, file, text }`, or `{ backend, profile: null, note: "no profiles configured
  for this backend" }`. Errors through the existing `errorResult`.
- `agent_health`: each backend entry gains `profile: <id> | null` (no text). Keep the existing fields and order;
  append the key.
- `agent_start` and `agent_ask` results gain `profile: <id> | null` (the profile of the model the run uses) — append,
  change nothing else.
- `AGENT_GUIDELINES` (the server instructions): add one short paragraph: "Each local model has a work profile (task
  size, what not to delegate, lines every prompt must carry, what to re-check). Call `agent_profile` once per session
  before the first run and follow it."
- Bump `MCP_VERSION` (`src/version.ts`) minor.

## 4. Tests (`scripts/test-profiles.mts`, run with `npx tsx scripts/test-profiles.mts`, model on `test-pi-model.mts`)

Fake server for `/v1/models` and a temp config via `AGENT_BRIDGE_CONFIG`, as `test-pi-model.mts` does. Cases:
1. served id `nemochonk-nano` → profile `mistral-5-nano`, `matched_rule` `nemochonk`, `text` = the file content;
2. `Qwen4-35B-A3B` (upper case) → `qwen4`;
3. no rule matches (`some-other-model`) → `default`;
4. two rules match → the first;
5. server down / no model → `default`;
6. `profiles` absent → `null`;
7. rule pointing to a missing file → the error message names the path;
8. editing the profile file between two calls → the second call returns the new text (no cache);
9. `agent_profile` and `agent_health` through the MCP layer if `scripts/test-mcp-stdio.mjs` shows a way to call
   tools in-process; otherwise test `resolveProfile` only and say so.
Each expected value is first seeded with something different. Mutations to prove (apply, run, revert): match
case-sensitively; last rule wins; cache the text.

## 5. Docs

- `README.md`: a short section "Work profiles" (what, config block, `agent_profile`, how to add a model).
- `AGENTS.md` (Russian map): one bullet under "Конфиги" pointing to `profiles/` and the config key.

## 6. Checks and report

`npm run build` must succeed; run `npx tsx scripts/test-profiles.mts` and the existing `npx tsx scripts/test-pi-model.mts`
and `npx tsx scripts/test-heartbeat.mts`. Do not restart or reload any MCP client. Final report: `git status --short`,
one line per change, test output verbatim, the mutation table with observed results.

## FIX-1 (after the lead's review, 2026-12-21). Decisions final.

1. **A profile never breaks a run or health.** Split `src/profiles.ts`:
   - `profileForModel(backendId, model: string | null): ResolvedProfile | null` — synchronous, no HTTP: reads the
     config, validates the `profiles` block (an object with a string `dir`, an array `rules` of `{ match: non-empty
     string, profile: non-empty string }`, a string `default`; anything else → `throw new Error("invalid profiles
     config in <config file>: <what>")`), matches, reads the file (missing → the existing error).
   - `resolveProfile(backendId, modelOverride?)` = resolve the model as today, then `profileForModel` (used only by
     `agent_profile`, which may throw).
   - `safeProfile(backendId, model)` → `{ profile: string | null, profile_error?: string }`: calls `profileForModel`,
     catches any error into `profile_error`. Used by the three callers below.
2. **No extra model lookups.** `agent_health`: profile from `safeProfile(id, health.model ?? null)` (pi's health
   already resolved the model); an error goes to `profile_error` of that backend entry, never to the whole result.
   `agent_ask`: profile from `safeProfile(id, r.model ?? null)` after the run (the model the run used). `agent_start`:
   drop the `profile` field (it returns at once; the profile is in `agent_profile` / `agent_health`). Remove every
   other `resolveProfile` call from these three tools.
3. **One repo root.** Export the existing root from `src/backends/agents-config.ts` (`export const ROOT` or a
   `repoRoot()` function — whichever matches its style) and use it in `profiles.ts`; delete the duplicate.
4. **Docs.** README "Work profiles" and the AGENTS.md bullet: say that with `AGENT_BRIDGE_CONFIG` set, the `profiles`
   block must be in that file (it replaces `agents.config.json`); `agent_start` has no profile field. Versions:
   `package.json` and README headers to 2.2.0, matching `MCP_VERSION`.
5. **`.gitignore`:** add `agents.local.json.bak-*`.
6. **Tests (`scripts/test-profiles.mts`):** non-pi backend uses its configured model; unknown backend throws;
   malformed block (missing `rules`; a rule without `match`; `dir` not a string) → `profileForModel` throws the
   "invalid profiles config" message and `safeProfile` returns `{ profile: null, profile_error }` with that text;
   missing profile file → `safeProfile` returns the path in `profile_error`; drop the vacuous seeds at :41-42 and
   :90-91 (seed each expected value with a different real value instead). Mutations: `safeProfile` rethrows; the
   validation accepts a rule without `match`.
7. Do not touch the pre-existing changes in `agents.config.json` (absolute paths, `maxConcurrent`, comments) — they
   are the user's earlier uncommitted work; leave them for the user.
