import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { ROOT } from "./backends/agents-config.js";
import { safeProfile } from "./profiles.js";
import type { AgentAccess, AgentRunResult } from "./backends/types.js";

type SqliteValue = string | number | null;
type SqliteRow = Record<string, SqliteValue>;
interface SqliteStatement {
  run(...params: SqliteValue[]): { changes: number };
  all(...params: SqliteValue[]): SqliteRow[];
  get(...params: SqliteValue[]): SqliteRow | undefined;
}
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

// Require SQLite only after installing the narrowly scoped warning filter; Node emits this warning on import.
const sqliteWarningMarker = "__agentBridgeSqliteWarningFilter";
if (!(process as unknown as Record<string, unknown>)[sqliteWarningMarker]) {
  const originalEmitWarning = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
    const options = args[0] as string | { type?: string } | undefined;
    const type = typeof options === "string" ? options : options?.type;
    const message = warning instanceof Error ? warning.message : String(warning);
    if (type === "ExperimentalWarning" && message === "SQLite is an experimental feature and might change at any time") return;
    Reflect.apply(originalEmitWarning, process, [warning, ...args]);
  }) as typeof process.emitWarning;
  (process as unknown as Record<string, unknown>)[sqliteWarningMarker] = true;
}
/** One MCP server process represents one client chat unless the caller supplies its own label. */
export const BRIDGE_SESSION = (() => {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}-${process.pid}`;
})();

export type UsageStatus = "done" | "error" | "cancelled" | "timed_out";
export type UsageGroupBy = "day" | "week" | "caller_session" | "bridge_session" | "pi_session" | "model" | "run";
export type UsageTime = number | string | Date;

export interface UsageInput {
  run_id?: string;
  backend: string;
  model?: string | null;
  caller_session?: string;
  pi_session?: string | null;
  access: AgentAccess;
  status: UsageStatus;
  started_at: UsageTime;
  ended_at: UsageTime;
  calls?: number;
  input?: number;
  cache_read?: number;
  cache_write?: number;
  output?: number;
  context_peak?: number;
  prefill_ms?: number;
  generate_ms?: number;
  timed_calls?: number;
  processed_timed?: number;
  output_timed?: number;
  cost_usd?: number | null;
  /** Raw backend usage; canonical fields above take precedence when both are supplied. */
  usage?: Record<string, number>;
}

export interface UsageRecord {
  run_id: string;
  backend: string;
  model: string | null;
  profile: string | null;
  caller_session: string;
  bridge_session: string;
  pi_session: string | null;
  access: AgentAccess;
  status: UsageStatus;
  started_at: string;
  ended_at: string;
  wall_ms: number;
  calls: number;
  input: number;
  cache_read: number;
  cache_write: number;
  output: number;
  processed: number;
  context_peak: number;
  prefill_ms: number;
  generate_ms: number;
  timed_calls: number;
  processed_timed: number;
  output_timed: number;
  cost_usd: number | null;
}

export interface UsageRow {
  key: string;
  runs: number;
  calls: number;
  input: number;
  cache_read: number;
  cache_write: number;
  processed: number;
  output: number;
  wall_ms: number;
  prefill_tok_s: number | null;
  gen_tok_s: number | null;
  cost_usd: number | null;
  first_at?: string | null;
  last_at?: string | null;
  models?: Array<string | null>;
  backends?: string[];
}

export interface UsageReport {
  group_by: UsageGroupBy;
  from: string;
  to: string;
  rows: UsageRow[];
  total: UsageRow;
  skipped_lines: number;
  skipped_pi_sessions: number;
}

export interface UsageReportOptions {
  group_by: UsageGroupBy;
  from?: string;
  to?: string;
  backend?: string;
  caller_session?: string;
  /** Dashboard-only exact model filter; "unknown" addresses rows whose model is null. */
  model?: string;
  /** Dashboard-only exclusion used to aggregate the line chart's "Other" series without changing report shape. */
  exclude_models?: string[];
  limit?: number;
}

export interface SyncUsageOptions {
  run_id?: string;
  access: AgentAccess;
  caller_session?: string;
  started_at: UsageTime;
  ended_at: UsageTime;
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

/** Format in the process's local zone, including its numeric offset rather than always emitting UTC. */
export function localIsoTime(value: UsageTime): string {
  const date = value instanceof Date ? value : new Date(value);
  const ms = date.getTime();
  if (!Number.isFinite(ms)) throw new Error(`invalid usage timestamp: ${String(value)}`);
  const offset = -date.getTimezoneOffset();
  const sign = offset < 0 ? "-" : "+";
  const absoluteOffset = Math.abs(offset);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}${sign}${pad(Math.floor(absoluteOffset / 60))}:${pad(absoluteOffset % 60)}`;
}

function timeMs(value: UsageTime): number {
  const ms = value instanceof Date ? value.getTime() : typeof value === "number" ? value : new Date(value).getTime();
  if (!Number.isFinite(ms)) throw new Error(`invalid usage timestamp: ${String(value)}`);
  return ms;
}

function localDateKey(value: UsageTime): string {
  const date = new Date(timeMs(value));
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Ledger timestamps carry their local offset; keep that calendar date across process timezone changes. */
function timestampDateKey(value: UsageTime): string {
  if (typeof value === "string") {
    const match = /^(\d{4}-\d{2}-\d{2})T/.exec(value);
    if (match) return match[1];
  }
  return localDateKey(value);
}

function dateFromKey(key: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!match) throw new Error(`invalid usage date "${key}"; expected YYYY-MM-DD`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day, 12);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    throw new Error(`invalid usage date "${key}"; expected YYYY-MM-DD`);
  }
  return date;
}

function addDays(key: string, days: number): string {
  const date = dateFromKey(key);
  date.setDate(date.getDate() + days);
  return localDateKey(date);
}

/** ISO week: Monday is day one, and the week belongs to the year containing its Thursday. */
function isoWeekKey(value: UsageTime): string {
  const [inputYear, month, inputDay] = timestampDateKey(value).split("-").map(Number);
  const date = new Date(Date.UTC(inputYear, month - 1, inputDay));
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const year = date.getUTCFullYear();
  const yearStart = new Date(Date.UTC(year, 0, 1));
  const week = Math.ceil(((date.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${year}-W${pad(week)}`;
}

function numberValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function rawNumber(raw: Record<string, number>, key: string): number {
  return numberValue(raw[key]);
}

function rawCost(raw: Record<string, number>): number | null {
  const value = raw.total_cost_usd;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function usageDirectory(): string {
  return process.env.AGENT_BRIDGE_USAGE_DIR?.trim() || path.join(ROOT, "logs", "usage");
}

const RUN_COLUMNS = [
  "run_id", "backend", "model", "profile", "caller_session", "bridge_session", "pi_session",
  "access", "status", "started_at", "ended_at", "wall_ms", "calls", "input", "cache_read",
  "cache_write", "output", "processed", "context_peak", "prefill_ms", "generate_ms", "timed_calls",
  "processed_timed", "output_timed", "cost_usd", "day", "week",
] as const;

let database: SqliteDatabase | null = null;
let databaseDirectory: string | null = null;
let schemaVersionWarningLogged = false;

function insertStatement(operation: "INSERT OR REPLACE" | "INSERT OR IGNORE"): string {
  const placeholders = RUN_COLUMNS.map(() => "?").join(", ");
  return `${operation} INTO runs (${RUN_COLUMNS.join(", ")}) VALUES (${placeholders})`;
}

/** Import each old JSONL file independently; a bad file must not block the ledger or later files. */
function migrateJsonl(db: SqliteDatabase, directory: string): void {
  let files: string[];
  try {
    files = fs.readdirSync(directory).filter((name) => name.endsWith(".jsonl")).sort();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try { process.stderr.write(`[agent-bridge] usage migration failed: ${message}\n`); } catch { /* Diagnostics are best effort. */ }
    return;
  }
  if (!files.length) return;
  let insert: SqliteStatement;
  try {
    insert = db.prepare(insertStatement("INSERT OR IGNORE"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try { process.stderr.write(`[agent-bridge] usage migration failed: ${message}\n`); } catch { /* Diagnostics are best effort. */ }
    return;
  }
  let imported = 0;
  let skipped = 0;
  let renamed = 0;
  for (const name of files) {
    const file = path.join(directory, name);
    let inTransaction = false;
    const importText = (text: string): void => {
      db.exec("BEGIN");
      inTransaction = true;
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const record = parseRecord(line);
        if (!record) {
          skipped++;
          continue;
        }
        imported += insert.run(...recordValues(record)).changes;
      }
      db.exec("COMMIT");
      inTransaction = false;
    };
    try {
      // Import only whole lines: a write in progress may end the first read mid-line; the tail pass takes the rest.
      const content = fs.readFileSync(file);
      const complete = content.lastIndexOf(0x0a) + 1;
      importText(content.subarray(0, complete).toString("utf8"));
      // A reappearing source file gets a fresh name; INSERT OR IGNORE makes duplicate rows harmless.
      let stamp = Date.now();
      let importedFile = `${file}.imported-${stamp}`;
      while (fs.existsSync(importedFile)) importedFile = `${file}.imported-${++stamp}`;
      fs.renameSync(file, importedFile);
      renamed++;
      // An older bridge may have appended lines between the read and the rename; renamed files are never read
      // again, so import that tail now.
      const after = fs.readFileSync(importedFile);
      if (after.length > complete) importText(after.subarray(complete).toString("utf8"));
    } catch (error) {
      if (inTransaction) {
        try { db.exec("ROLLBACK"); } catch { /* Preserve the original migration error. */ }
        inTransaction = false;
      }
      // Another process migrating the same directory already took this file.
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      const message = error instanceof Error ? error.message : String(error);
      try { process.stderr.write(`[agent-bridge] usage migration failed for ${name}: ${message}\n`); } catch { /* Diagnostics are best effort. */ }
    }
  }
  if (renamed || imported || skipped) {
    try {
      process.stderr.write(`[agent-bridge] usage migration: imported ${imported} rows, skipped ${skipped} lines, renamed ${renamed} files\n`);
    } catch {
      // Migration diagnostics must not make a best-effort ledger write fail.
    }
  }
}

/** Release the active connection so embedders and tests can remove a temporary ledger on Windows. */
export function closeUsageDatabase(): void {
  if (!database) return;
  const current = database;
  database = null;
  databaseDirectory = null;
  current.close();
}

/** Keep one active connection; changing the test/embedding usage directory reopens it lazily. */
function openDatabase(): SqliteDatabase {
  const directory = usageDirectory();
  if (database && databaseDirectory === directory) return database;
  if (database) {
    try {
      database.close();
    } finally {
      database = null;
      databaseDirectory = null;
    }
  }
  // Require SQLite only when the ledger is first used, keeping server startup compatible with older Node versions.
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
    DatabaseSync: new (file: string, options: { timeout: number }) => SqliteDatabase;
  };
  fs.mkdirSync(directory, { recursive: true });
  const opened = new DatabaseSync(path.join(directory, "usage.sqlite"), { timeout: 2000 });
  try {
    // The constructor's timeout option is silently ignored before Node 22.16; the pragma works on every version.
    opened.exec("PRAGMA busy_timeout = 2000;");
    opened.exec("PRAGMA journal_mode = WAL;");
    const version = numberValue(opened.prepare("PRAGMA user_version").get()?.user_version);
    if (version === 0) opened.exec("PRAGMA user_version = 1;");
    else if (version > 1 && !schemaVersionWarningLogged) {
      schemaVersionWarningLogged = true;
      try { process.stderr.write(`[agent-bridge] usage schema version ${version} is newer than supported version 1\n`); } catch { /* Diagnostics are best effort. */ }
    }
    opened.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        backend TEXT NOT NULL,
        model TEXT NULL,
        profile TEXT NULL,
        caller_session TEXT NOT NULL,
        bridge_session TEXT NOT NULL,
        pi_session TEXT NULL,
        access TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT NOT NULL,
        wall_ms INTEGER NOT NULL,
        calls INTEGER NOT NULL,
        input INTEGER NOT NULL,
        cache_read INTEGER NOT NULL,
        cache_write INTEGER NOT NULL,
        output INTEGER NOT NULL,
        processed INTEGER NOT NULL,
        context_peak INTEGER NOT NULL,
        prefill_ms INTEGER NOT NULL,
        generate_ms INTEGER NOT NULL,
        timed_calls INTEGER NOT NULL,
        processed_timed INTEGER NOT NULL,
        output_timed INTEGER NOT NULL,
        cost_usd REAL NULL,
        day TEXT NOT NULL,
        week TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS runs_day_idx ON runs(day);
      CREATE INDEX IF NOT EXISTS runs_week_idx ON runs(week);
      CREATE INDEX IF NOT EXISTS runs_caller_session_idx ON runs(caller_session);
      CREATE INDEX IF NOT EXISTS runs_pi_session_idx ON runs(pi_session);
      CREATE INDEX IF NOT EXISTS runs_model_idx ON runs(model);
    `);
    database = opened;
    databaseDirectory = directory;
    migrateJsonl(opened, directory);
    return opened;
  } catch (error) {
    try {
      opened.close();
    } catch {
      // Preserve the original initialization error.
    }
    if (database === opened) {
      database = null;
      databaseDirectory = null;
    }
    throw error;
  }
}

/** Append one finished run. Profile and ledger errors are data, never a reason to fail the run. */
export function recordUsage(input: UsageInput): UsageRecord {
  const startedMs = timeMs(input.started_at);
  const endedMs = timeMs(input.ended_at);
  const model = input.model?.trim() || null;
  let profile: string | null = null;
  try {
    profile = safeProfile(input.backend, model).profile;
  } catch {
    // safeProfile normally contains its errors; keep the ledger best effort even if config loading fails unexpectedly.
  }

  const raw = input.usage ?? {};
  const isPi = input.backend === "pi";
  const inputTokens = input.input ?? rawNumber(raw, isPi ? "input" : "input_tokens");
  const cacheRead = input.cache_read ?? rawNumber(raw, isPi ? "cacheRead" : "cache_read_input_tokens");
  const cacheWrite = input.cache_write ?? rawNumber(raw, isPi ? "cacheWrite" : "cache_creation_input_tokens");
  const output = input.output ?? rawNumber(raw, isPi ? "output" : "output_tokens");
  const rawCalls = rawNumber(raw, "calls");
  // Synchronous Claude exposes num_turns instead of the background stream's assistant-message count.
  const calls = input.calls ?? (rawCalls || rawNumber(raw, "num_turns"));
  const cost = isPi
    ? null
    : input.cost_usd !== undefined
      ? input.cost_usd
      : rawCost(raw);

  const record: UsageRecord = {
    run_id: input.run_id ?? randomUUID(),
    backend: input.backend,
    model,
    profile,
    caller_session: input.caller_session?.trim() || BRIDGE_SESSION,
    bridge_session: BRIDGE_SESSION,
    pi_session: isPi ? input.pi_session ?? null : null,
    access: input.access,
    status: input.status,
    started_at: localIsoTime(startedMs),
    ended_at: localIsoTime(endedMs),
    wall_ms: endedMs - startedMs,
    calls,
    input: inputTokens,
    cache_read: cacheRead,
    cache_write: cacheWrite,
    output,
    processed: inputTokens + cacheWrite,
    context_peak: input.context_peak ?? rawNumber(raw, "context_peak"),
    prefill_ms: input.prefill_ms ?? rawNumber(raw, "prefill_ms"),
    generate_ms: input.generate_ms ?? rawNumber(raw, "generate_ms"),
    timed_calls: input.timed_calls ?? rawNumber(raw, "timed_calls"),
    processed_timed: input.processed_timed ?? rawNumber(raw, "processed_timed"),
    output_timed: input.output_timed ?? rawNumber(raw, "output_timed"),
    cost_usd: cost,
  };

  try {
    openDatabase().prepare(insertStatement("INSERT OR REPLACE")).run(...recordValues(record));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      process.stderr.write(`[agent-bridge] usage write failed: ${message}\n`);
    } catch {
      // A broken stderr must not turn a best-effort log write into a failed agent run.
    }
  }
  return record;
}

/** Record the stdout-parsed synchronous path; its backend result has no per-call timing stream. */
export function recordSyncUsage(backend: string, result: AgentRunResult, options: SyncUsageOptions): UsageRecord {
  return recordUsage({
    ...options,
    backend,
    model: result.model ?? null,
    pi_session: backend === "pi" ? result.sessionId ?? null : null,
    status: result.timedOut ? "timed_out" : result.ok ? "done" : "error",
    usage: result.usage,
    prefill_ms: 0,
    generate_ms: 0,
    timed_calls: 0,
    processed_timed: 0,
    output_timed: 0,
  });
}

type ReportRecord = Pick<UsageRecord,
  "run_id" | "backend" | "model" | "caller_session" | "bridge_session" | "pi_session" | "started_at" | "ended_at"
>;

function reportKey(record: ReportRecord, groupBy: UsageGroupBy): string | null {
  switch (groupBy) {
    case "day":
      return timestampDateKey(record.started_at);
    case "week":
      return isoWeekKey(record.started_at);
    case "caller_session":
      return record.caller_session;
    case "bridge_session":
      return record.bridge_session;
    case "pi_session":
      return record.pi_session;
    case "model":
      return record.model ?? "unknown";
    case "run":
      return record.run_id;
  }
}

function isSessionGroup(groupBy: UsageGroupBy): boolean {
  return groupBy === "caller_session" || groupBy === "bridge_session" || groupBy === "pi_session";
}

/** Keep the stored timestamp offset when deriving the two calendar columns. */
function recordValues(record: UsageRecord): SqliteValue[] {
  return [
    record.run_id, record.backend, record.model, record.profile, record.caller_session, record.bridge_session,
    record.pi_session, record.access, record.status, record.started_at, record.ended_at, record.wall_ms,
    record.calls, record.input, record.cache_read, record.cache_write, record.output, record.processed,
    record.context_peak, record.prefill_ms, record.generate_ms, record.timed_calls, record.processed_timed,
    record.output_timed, record.cost_usd, timestampDateKey(record.started_at), isoWeekKey(record.started_at),
  ];
}

function parseRecord(line: string): UsageRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const strings = ["run_id", "backend", "caller_session", "bridge_session", "started_at", "ended_at", "access", "status"];
  if (strings.some((key) => typeof raw[key] !== "string")) return null;
  if (raw.access !== "read" && raw.access !== "edit") return null;
  if (!["done", "error", "cancelled", "timed_out"].includes(raw.status as string)) return null;
  for (const key of ["model", "profile", "pi_session"]) {
    if (raw[key] !== null && typeof raw[key] !== "string") return null;
  }
  const numbers = [
    "wall_ms", "calls", "input", "cache_read", "cache_write", "output", "processed", "context_peak",
    "prefill_ms", "generate_ms", "timed_calls", "processed_timed", "output_timed",
  ];
  if (numbers.some((key) => typeof raw[key] !== "number" || !Number.isFinite(raw[key] as number))) return null;
  if (raw.cost_usd !== null && (typeof raw.cost_usd !== "number" || !Number.isFinite(raw.cost_usd))) return null;
  try {
    timeMs(raw.started_at as string);
    timeMs(raw.ended_at as string);
  } catch {
    return null;
  }
  return raw as unknown as UsageRecord;
}

interface ReportFilter {
  where: string;
  params: SqliteValue[];
}

const SUM_FIELDS = [
  "calls", "input", "cache_read", "cache_write", "output", "processed", "wall_ms", "timed_calls",
  "prefill_ms", "generate_ms", "processed_timed", "output_timed",
] as const;

function reportFilter(options: UsageReportOptions, from: string, to: string, piOnly = false): ReportFilter {
  const clauses = ["day >= ?", "day <= ?"];
  const params: SqliteValue[] = [from, to];
  if (options.backend) {
    clauses.push("backend = ?");
    params.push(options.backend);
  }
  const caller = options.caller_session?.trim();
  if (caller) {
    clauses.push("caller_session = ?");
    params.push(caller);
  }
  if (options.model) {
    if (options.model === "unknown") clauses.push("model IS NULL");
    else {
      clauses.push("model = ?");
      params.push(options.model);
    }
  }
  if (options.exclude_models?.length) {
    const excluded = options.exclude_models;
    const named = excluded.filter((model) => model !== "unknown");
    const excludeUnknown = excluded.includes("unknown");
    const conditions: string[] = [];
    if (named.length) {
      const placeholders = named.map(() => "?").join(", ");
      conditions.push(`(model IS NULL OR model NOT IN (${placeholders}))`);
      params.push(...named);
    }
    if (excludeUnknown) conditions.push("model IS NOT NULL");
    clauses.push(conditions.join(" AND "));
  }
  if (piOnly) clauses.push("pi_session IS NOT NULL AND pi_session <> ''");
  return { where: clauses.join(" AND "), params };
}

function groupExpression(groupBy: UsageGroupBy): string {
  switch (groupBy) {
    case "day": return "day";
    case "week": return "week";
    case "caller_session": return "caller_session";
    case "bridge_session": return "bridge_session";
    case "pi_session": return "pi_session";
    case "model": return "COALESCE(model, 'unknown')";
    case "run": return "run_id";
  }
}

function aggregateSelection(groupBy?: UsageGroupBy): string {
  return [
    ...(groupBy ? [`${groupExpression(groupBy)} AS report_key`] : []),
    "COUNT(*) AS runs",
    ...SUM_FIELDS.map((field) => `COALESCE(SUM(${field}), 0) AS ${field}`),
    "COUNT(cost_usd) AS cost_count",
    "SUM(cost_usd) AS cost_usd",
  ].join(", ");
}

function speed(timedCalls: number, milliseconds: number, tokens: number): number | null {
  if (timedCalls === 0 || milliseconds <= 0) return null;
  return tokens / (milliseconds / 1000);
}

function rowFromAggregate(raw: SqliteRow, key: string): UsageRow {
  const value = (field: string) => numberValue(raw[field]);
  const timedCalls = value("timed_calls");
  const prefillMs = value("prefill_ms");
  const generateMs = value("generate_ms");
  return {
    key,
    runs: value("runs"),
    calls: value("calls"),
    input: value("input"),
    cache_read: value("cache_read"),
    cache_write: value("cache_write"),
    processed: value("processed"),
    output: value("output"),
    wall_ms: value("wall_ms"),
    prefill_tok_s: speed(timedCalls, prefillMs, value("processed_timed")),
    gen_tok_s: speed(timedCalls, generateMs, value("output_timed")),
    cost_usd: value("cost_count") > 0 ? value("cost_usd") : null,
  };
}

function readReportRecords(db: SqliteDatabase, filter: ReportFilter): ReportRecord[] {
  return db.prepare(`
    SELECT run_id, backend, model, caller_session, bridge_session, pi_session, started_at, ended_at
    FROM runs WHERE ${filter.where}
    ORDER BY rowid
  `).all(...filter.params) as unknown as ReportRecord[];
}

function addMetadata(row: UsageRow, records: ReportRecord[], groupBy: UsageGroupBy): void {
  if (!isSessionGroup(groupBy)) return;
  const ordered = [...records].sort((a, b) => timeMs(a.started_at) - timeMs(b.started_at));
  row.first_at = ordered[0]?.started_at ?? null;
  row.last_at = ordered[ordered.length - 1]?.started_at ?? null;
  row.models = [...new Set(records.map((record) => record.model))].sort((a, b) => String(a).localeCompare(String(b)));
  row.backends = [...new Set(records.map((record) => record.backend))].sort();
}

function groupRecords(records: ReportRecord[], groupBy: UsageGroupBy): Map<string, ReportRecord[]> {
  const groups = new Map<string, ReportRecord[]>();
  for (const record of records) {
    const key = reportKey(record, groupBy);
    if (key === null) continue;
    const group = groups.get(key) ?? [];
    group.push(record);
    groups.set(key, group);
  }
  return groups;
}

/** Read and aggregate the SQLite ledger; JSONL is only a one-time migration source. */
export function usageReport(options: UsageReportOptions): UsageReport {
  const today = localDateKey(Date.now());
  const to = options.to ?? today;
  const from = options.from ?? addDays(to, -29);
  dateFromKey(from);
  dateFromKey(to);
  if (from > to) throw new Error(`usage from date ${from} is after to date ${to}`);

  const db = openDatabase();
  const baseFilter = reportFilter(options, from, to);
  const filter = options.group_by === "pi_session" ? reportFilter(options, from, to, true) : baseFilter;
  const skipped = options.group_by === "pi_session"
    ? db.prepare(`SELECT COUNT(*) AS count FROM runs WHERE ${baseFilter.where} AND (pi_session IS NULL OR pi_session = '')`)
      .get(...baseFilter.params)
    : undefined;
  const skippedPiSessions = numberValue(skipped?.count);
  const needsRecords = isSessionGroup(options.group_by) || options.group_by === "run";
  const records = needsRecords ? readReportRecords(db, filter) : [];
  const groups = groupRecords(records, options.group_by);
  const expression = groupExpression(options.group_by);
  const rows = db.prepare(`
    SELECT ${aggregateSelection(options.group_by)}
    FROM runs WHERE ${filter.where}
    GROUP BY ${expression}
    ORDER BY ${expression} DESC
  `).all(...filter.params).map((raw) => rowFromAggregate(raw, String(raw.report_key)));

  for (const row of rows) addMetadata(row, groups.get(row.key) ?? [], options.group_by);
  if (options.group_by === "run") {
    const lastByRun = new Map<string, number>();
    for (const record of records) {
      const ended = timeMs(record.ended_at);
      lastByRun.set(record.run_id, Math.max(lastByRun.get(record.run_id) ?? -Infinity, ended));
    }
    rows.sort((a, b) => (lastByRun.get(b.key) ?? -Infinity) - (lastByRun.get(a.key) ?? -Infinity) || b.key.localeCompare(a.key));
  } else if (isSessionGroup(options.group_by)) {
    rows.sort((a, b) => {
      const last = (row: UsageRow) => row.last_at ? timeMs(row.last_at) : -Infinity;
      return last(b) - last(a) || b.key.localeCompare(a.key);
    });
  } else {
    rows.sort((a, b) => b.key.localeCompare(a.key));
  }

  const totalRaw = db.prepare(`SELECT ${aggregateSelection()} FROM runs WHERE ${filter.where}`).get(...filter.params);
  const total = rowFromAggregate(totalRaw ?? {}, "total");
  addMetadata(total, records, options.group_by);
  const limit = options.limit ?? 50;
  return {
    group_by: options.group_by,
    from,
    to,
    rows: rows.slice(0, Math.max(0, Math.floor(limit))),
    total,
    skipped_lines: 0,
    skipped_pi_sessions: skippedPiSessions,
  };
}

/** Alias with the verb used by the MCP tool description. */
export const reportUsage = usageReport;
