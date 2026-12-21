# Spec: usage ledger in a database + a dashboard (agent-bridge)

Decided by the user (2026-12-21): the usage records (docs/spec-usage-tracking.md) go into a database, and a dashboard
shows them visually. Decisions below are final. **One owner of the ledger: the database replaces the JSONL files; no
second store next to it. If something does not fit the code, stop and report the spec line and the code line.**

## 1. Storage (`src/usage.ts` stays the one owner)

- Node's built-in SQLite (`node:sqlite`, `DatabaseSync`; Node 22.17 is installed — no new npm dependency, do not run
  npm install). File: `<usage dir>/usage.sqlite` (the existing `usageDirectory()`, env `AGENT_BRIDGE_USAGE_DIR`).
- Silence only the SQLite `ExperimentalWarning` (a `process.on("warning")` filter or `emitWarning` override limited to
  that warning type and message); every other warning keeps its normal output.
- Table `runs`: one row per finished run, columns = the record fields of docs/spec-usage-tracking.md §1 plus
  `bridge_session`, `processed_timed`, `output_timed` (same names; TEXT for ids/timestamps, INTEGER for counts and
  ms, REAL for `cost_usd`, nullable where the field is nullable). `run_id` PRIMARY KEY; `INSERT OR REPLACE`
  (a run recorded twice keeps one row). Also store `day` (`YYYY-MM-DD`) and `week` (`YYYY-Www`, ISO, Monday) computed
  from `started_at` in its own offset at write time, with indexes on `day`, `week`, `caller_session`, `pi_session`,
  `model`.
- Schema version: `PRAGMA user_version = 1`; create the table and indexes on first open. WAL mode. Open lazily on the
  first write/read; one connection per process.
- **Migration:** on first open, if `<usage dir>/*.jsonl` exist, import every valid line (`INSERT OR IGNORE`), count
  skipped lines, then rename each imported file to `<name>.imported` (never delete). Log one stderr line with the
  counts.
- Write failures stay best effort exactly as today (stderr, the run is never broken).
- `usageReport` reads the database with SQL `GROUP BY` and keeps its exact output shape and semantics of
  docs/spec-usage-tracking.md §4 and its FIX-1 (order by `last_at` for run/session groups, separate `total`,
  `pi_session` total over grouped rows, speeds from timed sums only, `skipped_lines` → rename to nothing: corrupt
  lines can no longer exist; keep the key with 0 for compatibility).

## 2. Dashboard

- `npm run dashboard` → `node scripts/usage-dashboard.mjs` (plain ESM JS, no build step; it imports the built
  `dist/` code or reads the database itself through `node:sqlite` — pick the one that reuses `usageReport` from the
  bundle without duplicating the SQL; if the bundle cannot be imported as a library, add a second esbuild entry
  `dist/usage-lib.js` from `src/usage.ts` in the `build` script).
- A local HTTP server on `127.0.0.1` only, port from `AGENT_BRIDGE_DASHBOARD_PORT`, default `8097`; prints the URL.
  Routes: `GET /` the page; `GET /api/usage?group_by=…&from=…&to=…&backend=…&caller_session=…&limit=…` = the
  `usageReport` result as JSON (validation errors → 400 with the message). Nothing else; no writes.
- One self-contained page (`scripts/usage-dashboard.html`, read by the server): inline CSS and JS, **no CDN, no
  external fonts or libraries**; charts drawn as inline SVG by small hand-written functions.
- Layout, top to bottom:
  1. **Filter row:** date range (presets 7 / 30 / 90 days + custom from/to), backend (all / pi / claude), model.
     Changing a filter refetches; the URL query keeps the state.
  2. **Stat tiles (hero numbers):** for the range — tokens processed, tokens generated, runs, average generation
     speed (tok/s, timed calls only), cost USD (only when > 0). Large number, small label, no chart inside a tile.
  3. **Tokens per day:** two separate bar charts stacked vertically, same x axis (days): processed per day, generated
     per day (different magnitudes → never one dual-axis chart). Bars thin, 4 px rounded tops anchored to the
     baseline, 2 px gap between bars; when a backend filter is "all", bars stacked by backend with a 2 px surface gap
     between segments and a legend.
  4. **Speed over time:** a line chart, one line per model (≤ 4 lines; more models fold into "Other"), y =
     generation tok/s per day; a second small line chart for prefill tok/s. 2 px lines, ≥ 8 px markers, lines named
     at their ends when ≤ 4.
  5. **Sessions table:** `group_by=caller_session` rows: session, first/last time, runs, models, processed,
     generated, gen tok/s, cost; sortable by clicking a header; click a row → a second table below with that
     session's runs (`group_by=run` filtered by `caller_session`).
  6. **Weeks table:** `group_by=week` rows.
- Interaction: hover on a bar / point shows a tooltip (date, value with thousands separators, model/backend); line
  charts a vertical crosshair + tooltip for the hovered day; hit targets larger than the marks. Every chart has a
  "table" toggle that shows its data as an HTML table (accessibility).
- Colour (data-viz method, reference palette): categorical slots in fixed order per entity (backend or model), never
  cycled, colour follows the entity not its rank: light `#257de0, #f47230, #00b894, #f2a600`, dark `#338ced, #e76624,
  #00a888, #d28e05`; surfaces light `#ffffff` / dark `#191919`; text light `#191919` / `#666666`, dark `#efefef` /
  `#9c9c9c`; grid and axes recessive (light grey, 1 px). Text never in a series colour. Dark mode: CSS custom
  properties with `prefers-color-scheme` plus a theme toggle (`data-theme`) that wins both ways. System font stack.
- Empty range → a friendly "no runs in this range" state, no broken charts.

## 3. Tests

- `scripts/test-usage.mts`: switch every ledger check from reading JSONL to reading the database (a small helper);
  keep all existing cases and mutations green; add: migration of two JSONL files (one corrupt line) → rows imported,
  counts, files renamed `.imported`, a second open imports nothing; `INSERT OR REPLACE` of the same run_id keeps one
  row; `day`/`week` columns for a Sunday and the next Monday; the ExperimentalWarning filter does not swallow another
  warning.
- `scripts/test-dashboard.mts`: start the server on a free port with a temp usage dir holding known rows; `GET /` →
  200, HTML, contains no `http://` or `https://` URLs except none (no external resources); `GET /api/usage?group_by=day`
  → the same JSON as `usageReport` for that range; a bad `group_by` → 400; the server binds 127.0.0.1 only.
- Mutations: write to JSONL instead of the DB (tests reading the DB fail); week starting Sunday in the SQL/day-week
  columns; the API ignoring `from`/`to`.
- **Live look:** after the tests, start the dashboard against a temp dir seeded with ~40 runs over 3 weeks, 2
  backends, 3 models, 4 sessions, and save a screenshot? — you have no browser in this mode: instead fetch `/` and
  `/api/usage` for each group and report the sizes; the lead looks at the page in the browser.

## 4. Docs, version

README "Usage": the database file, migration, `npm run dashboard`, the URL, the port variable. AGENTS.md: one bullet.
`MCP_VERSION` and `package.json` to 2.4.0.

## 5. Checks

`npm run build`; `npx tsx scripts/test-usage.mts`; `npx tsx scripts/test-dashboard.mts`; the existing
`test-profiles`, `test-model-limit`, `test-concurrency`, `test-pi-model`, `AGENT_BRIDGE_DEPTH=0 npx tsx
scripts/test-heartbeat.mts`.

## FIX-1 (after the lead's review and a live look, 2026-12-21). Decisions final.

Storage (`src/usage.ts`):
1. `new DatabaseSync(file, { timeout: 2000 })` (busy timeout: two MCP processes or the dashboard at once must wait,
   not lose a row). Write `PRAGMA user_version = 1` only when it reads 0; a higher value is left as is (log once).
2. Load `node:sqlite` lazily inside `openDatabase` (a `createRequire` require there), so the server starts on any
   Node; a missing module is a caught open error like any other (stderr once, no ledger). Keep `engines` as is.
3. Migration never breaks the open: per-file try/catch (log and continue); each file imported in one
   `BEGIN`/`COMMIT`; rename after the commit to a unique `<name>.imported-<unix ms>`; already renamed files are not
   re-read; a `<name>.jsonl` that reappears (an older bridge still writing) is imported again — `INSERT OR IGNORE`
   makes that safe.

Dashboard server (`scripts/usage-dashboard.mjs`):
4. Accept only a `Host` header equal to `127.0.0.1:<port>` or `localhost:<port>` (else 403) — DNS-rebinding guard.
5. Validation errors → 400; any other error (e.g. SQLITE_BUSY) → 503 with a short message.
6. If `dist/usage-lib.js` is missing, print "run npm run build first" and exit 1; README says so too.

Page (`scripts/usage-dashboard.html`), from the live look:
7. Colours: categorical slots by a stable order of the series shown (sorted by total generated tokens, ties by name),
   never by a hash; no two shown series share a slot; more than 4 series → the 4 largest + "Other" (by volume, not
   alphabetical). Backends: pi slot 1, claude slot 2, always.
8. Speed charts: connect each series' points with a 2 px line (gaps bridged; no point on days without data); the
   hover tooltip lists each series' nearest point at or before the hovered day, with its date; direct labels at the
   line ends only when they do not overlap (else the legend only, never both); the plot uses the full width.
9. Axes: "nice" ticks (1, 2, 5 × 10^n steps; 4-6 ticks), integers on token axes, at most one decimal on speed axes;
   thousands separator a thin space.
10. Bars: width 60 % of the day slot, min 4 px, max 24 px.
11. Numbers: cost always 2 decimals; speed 1 decimal; table timestamps as DD.MM.YYYY HH:mm local; the models column
    left-aligned and wrapping.
12. Session drill-down: the selected row highlighted, the runs panel with a top margin and a heading, runs newest
    first; the page does not jump (scroll the panel into view smoothly).
13. A chart's table view replaces the chart (toggle), shows only rows with data, compact columns (date, series, value)
    left to right.
14. Empty range: one message at the top; charts and tables collapse (no repeated messages, no bare headings).
15. The Model filter lists only the selected backend's models; changing the backend resets an incompatible model.

Tests: busy timeout (one connection holds BEGIN IMMEDIATE; a write from a second waits and succeeds after the commit
within the timeout); a failing rename during migration is logged and the ledger still records; a reappearing jsonl is
imported; Host guard 403; the 503 path. For the page: put the slot assignment, tick and number-format functions in a
small module the page and a test can both load (e.g. `scripts/usage-dashboard-lib.mjs` served at `/lib.mjs`, still no
external URLs) and unit-test them. Mutations: no busy timeout; migration error rethrown; Host guard off; hash colours.
