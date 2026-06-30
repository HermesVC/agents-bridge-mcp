import { parseAgentPrintOutput } from "../src/parse-agent-output.ts";

const sample = `{"type":"result","subtype":"success","is_error":false,"result":"hello plan","session_id":"abc"}`;
const parsed = parseAgentPrintOutput(sample);
console.assert(parsed.text === "hello plan", "parse failed");
console.assert(parsed.sessionId === "abc", "session failed");
console.assert(parseAgentPrintOutput("").text === "", "empty failed");
console.log("parse-agent-output: ok");
