#!/usr/bin/env node
/**
 * agentic-pi CLI entry point.
 *
 * Drives the Pi SDK in one-shot mode: reads a prompt from stdin, runs a single
 * turn against the configured model, streams Pi-native JSONL events to stdout,
 * and exits cleanly on `agent_end`.
 */

import { constants as osConstants } from "node:os";

import { readStdin, splitSecretsFrame } from "./stdin.js";
import { parseArgs, printHelp, type RunConfig } from "./args.js";
import { runOnce } from "./runner.js";
import { StdoutSink } from "./emitter.js";

async function main(): Promise<number> {
  const argv = process.argv.slice(2);

  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    printHelp();
    return 0;
  }

  const command = argv[0];
  if (command !== "run") {
    process.stderr.write(`agentic-pi: unknown command '${command}'\n`);
    printHelp();
    return 2;
  }

  let config: RunConfig;
  try {
    config = parseArgs(argv.slice(1));
  } catch (err) {
    process.stderr.write(`agentic-pi: ${(err as Error).message}\n`);
    return 2;
  }

  const sink = new StdoutSink();
  let prompt = await readStdin();
  if (config.stdinSecrets) {
    try {
      const frame = splitSecretsFrame(prompt);
      config.piEnv = frame.env;
      prompt = frame.prompt;
    } catch (err) {
      const { name, message } = err as Error;
      sink.write({ type: "fatal_error", error: { name, message } });
      process.stderr.write(`agentic-pi: ${message}\n`);
      await sink.flush();
      return 2;
    }
  }
  if (!prompt.trim()) {
    process.stderr.write("agentic-pi: empty prompt on stdin\n");
    return 2;
  }

  const stop = stopOnSignal();
  const code = await runOnce(config, prompt, {
    sink,
    onWarn: (msg: string) => process.stderr.write(`agentic-pi: ${msg}\n`),
    ownsProcessEnv: true,
    signal: stop.signal,
  });
  // process.exit() below drops anything still queued on a piped stdout, and
  // the run's last records (agent_end, usage_snapshot) are written after the
  // agent loop's own backpressure stops applying. drain() would not do here:
  // it only waits above the high-water mark, so smaller writes could be lost.
  await sink.flush();
  return stop.exitCode() ?? code;
}

/**
 * How long a signalled run gets to wind down (end the loop, close its MCP
 * servers, flush) before the process exits regardless. Under a container's
 * stop (SIGTERM, then SIGKILL ~10 s later) it must fit well inside that.
 */
const SIGNAL_GRACE_MS = 5_000;

/**
 * SIGTERM / SIGINT (a turn's timeout, a cancelled workflow, Ctrl-C) abort the
 * run instead of killing the process outright: the default action skips
 * session_shutdown, the only thing that stops stdio MCP servers, so they would
 * outlive the turn. A second signal, or the grace running out, exits at once —
 * pi-mcp's exit hook still signals any server left running.
 */
function stopOnSignal(): { signal: AbortSignal; exitCode(): number | undefined } {
  const controller = new AbortController();
  let caught: NodeJS.Signals | undefined;
  const codeFor = (s: NodeJS.Signals) => 128 + (osConstants.signals[s] ?? 0);
  const onSignal = (s: NodeJS.Signals) => {
    if (caught) process.exit(codeFor(s));
    caught = s;
    controller.abort();
    setTimeout(() => process.exit(codeFor(s)), SIGNAL_GRACE_MS).unref();
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  return { signal: controller.signal, exitCode: () => (caught ? codeFor(caught) : undefined) };
}

main().then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`agentic-pi: fatal: ${(err as Error).stack ?? err}\n`);
    process.exit(1);
  },
);
