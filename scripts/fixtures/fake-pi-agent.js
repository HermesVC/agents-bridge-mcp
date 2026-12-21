#!/usr/bin/env node
// A fake `pi --mode rpc` for scripts/test-heartbeat.mts: a scripted event timeline on stdout,
// no model, no stdin needed. The bridge reads it exactly like the real Pi's RPC stream.
// ESM because package.json has "type": "module"; runs.ts spawns it as `<node> <bin>` (bin ends in .js).
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");

emit({ type: "message_start", message: { role: "assistant", content: [] } });
emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "Let me look at the file." } });
emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Starting the checks. " } });
emit({ type: "tool_execution_start", toolCallId: "tc-read", toolName: "read", args: { path: "src/heartbeat.ts" } });
await sleep(1200);
emit({
  type: "tool_execution_end", toolCallId: "tc-read", toolName: "read",
  result: { content: [{ text: "file contents" }] }, isError: false, durationMs: 1200,
});
emit({ type: "tool_execution_start", toolCallId: "tc-grep", toolName: "grep", args: { pattern: "heartbeat" } });
await sleep(800);
emit({
  type: "tool_execution_end", toolCallId: "tc-grep", toolName: "grep",
  result: { content: [{ text: "3 matches" }] }, isError: false, durationMs: 800,
});
emit({ type: "tool_execution_start", toolCallId: "tc-ls", toolName: "ls", args: { path: "." } });
await sleep(300);
emit({
  type: "tool_execution_end", toolCallId: "tc-ls", toolName: "ls",
  result: { content: [{ text: "a.ts b.ts" }] }, isError: false, durationMs: 300,
});
emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "All three checks passed." } });
if ((process.env.FAKE_PI_SCENARIO ?? "normal") === "loop") {
  // (the same tool call three times in a row: loop_suspect must fire and the heartbeat turn to "attention")
  for (let i = 0; i < 3; i++) {
    emit({ type: "tool_execution_start", toolCallId: `tc-loop-${i}`, toolName: "read", args: { path: "loop.ts" } });
    await sleep(250);
    emit({
      type: "tool_execution_end", toolCallId: `tc-loop-${i}`, toolName: "read",
      result: { content: [{ text: "loop.ts" }] }, isError: false, durationMs: 250,
    });
  }
}
// (linger: the run must stay alive so the heartbeat scheduler gets a chance to fire; the test cancels it)
await sleep(Number(process.env.FAKE_PI_LINGER_MS ?? 60_000));
emit({
  type: "message_end",
  message: { role: "assistant", content: [{ type: "text", text: "Done." }], usage: { input: 120, output: 40 }, stopReason: "stop" },
});
emit({ type: "agent_settled" });