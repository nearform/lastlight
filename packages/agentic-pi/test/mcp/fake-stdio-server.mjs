// A minimal MCP server over stdio (newline-delimited JSON-RPC), for tests.
// Tools: echo {text}, env {name} (reads its OWN environment), fail (isError).
// Writes its pid to $FAKE_MCP_PID_FILE so a test can prove it was stopped.
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.env.FAKE_MCP_PID_FILE) writeFileSync(process.env.FAKE_MCP_PID_FILE, String(process.pid));

const tools = [
  { name: "echo", description: "Echo text back", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
  { name: "env", description: "Read an env var", inputSchema: { type: "object", properties: { name: { type: "string" } } } },
  { name: "fail", description: "Always fails", inputSchema: { type: "object", properties: {} } },
];

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function call(name, args) {
  if (name === "echo") return { content: [{ type: "text", text: String(args.text ?? "") }] };
  if (name === "env") return { content: [{ type: "text", text: process.env[args.name] ?? "<unset>" }] };
  return { content: [{ type: "text", text: "boom" }], isError: true };
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  switch (msg.method) {
    case "initialize":
      return reply(msg.id, {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "fake-stdio", version: "1.0.0" },
      });
    case "tools/list":
      return reply(msg.id, { tools });
    case "tools/call":
      return reply(msg.id, call(msg.params.name, msg.params.arguments ?? {}));
    case "ping":
      return reply(msg.id, {});
    default:
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } })}\n`,
      );
  }
});
// stdin closing is pi's first stop signal; exit on it like a real server —
// unless told to behave like one that doesn't (a wrapper that outlives its
// pipes), which then only stops when it is signalled.
if (process.env.FAKE_MCP_IGNORE_STDIN_END) {
  process.stdin.on("end", () => undefined);
  setInterval(() => undefined, 60_000);
} else {
  process.stdin.on("end", () => process.exit(0));
}
