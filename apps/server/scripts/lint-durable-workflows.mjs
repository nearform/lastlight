#!/usr/bin/env node
/**
 * Lint rules for durable workflow code (#435, Phase 1 PR 2). Three rules a
 * reviewer should never have to check by hand, because breaking any of them
 * is a replay bug that tests on the happy path do not show:
 *
 *   no-catch-step            Never catch a step failure in workflow code
 *                            (design rule 2). OpenWorkflow records only
 *                            COMPLETED attempts, so a failure that workflow
 *                            code catches runs again on every later replay.
 *                            Flags a `try { … }` with a `catch` whose block
 *                            calls the kernel, and `.catch(…)` /
 *                            `.then(_, onRejected)` / `Promise.allSettled` over
 *                            a kernel call. `try … finally` is fine.
 *   deterministic-step-name  A step name is the memo key, so it must come out
 *                            the same on every replay (design rule 1). Flags a
 *                            name argument that calls `Date.now`, `new Date`,
 *                            `Math.random`, `performance.now`, `randomUUID` or
 *                            `process.hrtime`.
 *   abort-signal             A `ctx.step` body that does long-running work
 *                            (`fetch`, a child process, a timer, an agent or
 *                            command run) must use the `signal` the step is
 *                            given, or a cancel or timeout leaves it running
 *                            (decision 24).
 *
 * "The kernel" is a method call on a value whose TYPE is `WorkflowContext` or
 * `DurableSandboxSession` (from `lastlight-workflow-engine/durable`), so it
 * does not matter what the variable is called.
 *
 * Escape hatch, for a deliberate exception: a comment on the line above,
 * `// durable-lint-allow <rule>: <why>`.
 *
 * Same TS 7 compiler-API shape as `lint-floating-promises.mjs` (read its
 * header for why that surface is `typescript/unstable/*`).
 *
 *   node scripts/lint-durable-workflows.mjs <project-dir | tsconfig.json path>...
 */
import { API } from "typescript/unstable/sync";
import {
  isArrowFunction,
  isBindingElement,
  isCallExpression,
  isFunctionExpression,
  isIdentifier,
  isNewExpression,
  isObjectBindingPattern,
  isPropertyAccessExpression,
  isTryStatement,
} from "typescript/unstable/ast/is";
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const KERNEL_TYPES = new Set(["WorkflowContext", "DurableSandboxSession"]);
const KERNEL = new Set(["step", "effect", "agent", "bash", "approval", "notify", "sleep", "admit", "parallel", "sandboxSession"]);
const NAMED = new Set(["step", "effect", "agent", "bash", "approval", "notify", "sleep", "admit", "sandboxSession"]);
const NONDETERMINISTIC = /^(Date\.now|Math\.random|performance\.now|(crypto\.)?randomUUID|process\.hrtime(\.bigint)?)$/;
const LONG_RUNNING = /^(fetch|spawn|exec|execFile|execSync|execa|setTimeout|setInterval)$|\.(runAgent|runCommand|spawn|exec|execFile)$/;

const projectDirs = process.argv.slice(2);
if (projectDirs.length === 0) {
  console.error("usage: lint-durable-workflows.mjs <project-dir>...");
  process.exit(2);
}

const walk = (node, visit) => {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
};
const some = (node, pred) => {
  let hit = false;
  walk(node, (n) => {
    if (!hit && pred(n)) hit = true;
  });
  return hit;
};
const calleeText = (call) => call.expression.getText().replace(/\s+/g, "");

const api = new API({ cwd: process.cwd() });
let total = 0;

/** Files already linted through an earlier project (a tsconfig.*.json that pulls in src/ again). */
const seen = new Set();

for (const arg of projectDirs) {
  // A project dir (its tsconfig.json) or a tsconfig file itself, e.g.
  // tsconfig.workflows.json for the built-ins outside src/.
  const isConfig = arg.endsWith(".json");
  const dir = isConfig ? dirname(arg) : arg;
  const root = resolve(dir);
  const configPath = isConfig ? resolve(arg) : join(root, "tsconfig.json");
  if (!existsSync(configPath)) {
    console.error(`no ${isConfig ? arg : "tsconfig.json"} under ${dir}`);
    process.exit(2);
  }
  const snapshot = api.updateSnapshot({ openProjects: [configPath] });
  const project = snapshot.getProject(configPath);
  if (!project) {
    console.error(`could not load project ${configPath}`);
    process.exit(2);
  }
  const { program, checker } = project;

  /** A method call on WorkflowContext / DurableSandboxSession. */
  const kernelMethod = (node) => {
    if (!isCallExpression(node) || !isPropertyAccessExpression(node.expression)) return undefined;
    const method = node.expression.name.getText();
    if (!KERNEL.has(method)) return undefined;
    const type = checker.getTypeAtLocation(node.expression.expression);
    const names = [type?.symbol?.name, type?.aliasSymbol?.name, type?.getSymbol?.()?.name].filter(Boolean);
    return names.some((n) => KERNEL_TYPES.has(n)) ? method : undefined;
  };
  const callsKernel = (node) => some(node, (n) => kernelMethod(n) !== undefined);

  for (const fileName of program.getSourceFileNames()) {
    if (fileName.endsWith(".d.ts") || fileName.includes("node_modules") || !fileName.startsWith(root)) continue;
    if (seen.has(fileName)) continue;
    seen.add(fileName);
    const sf = program.getSourceFile(fileName);
    if (!sf) continue;
    const lines = sf.text.split("\n");

    const report = (node, rule, message) => {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart());
      if (line > 0 && lines[line - 1].includes(`durable-lint-allow ${rule}`)) return;
      console.error(`${dir}/${relative(root, fileName)}:${line + 1}  [${rule}] ${message}`);
      total++;
    };

    walk(sf, (node) => {
      // ── no-catch-step ──
      if (isTryStatement(node) && node.catchClause && callsKernel(node.tryBlock)) {
        report(node, "no-catch-step", "a `try` with a `catch` around a step: a caught step failure re-runs on every replay. Return failures as values, or let the run fail.");
      }
      if (isCallExpression(node) && isPropertyAccessExpression(node.expression)) {
        const name = node.expression.name.getText();
        const handlesRejection = name === "catch" || (name === "then" && node.arguments.length >= 2);
        if (handlesRejection && callsKernel(node.expression.expression)) {
          report(node, "no-catch-step", `\`.${name}(…)\` handling a step's rejection: a caught step failure re-runs on every replay.`);
        }
        if (calleeText(node) === "Promise.allSettled" && node.arguments.some(callsKernel)) {
          report(node, "no-catch-step", "`Promise.allSettled` over steps swallows their failures; use `ctx.parallel`, which settles every lane and re-throws.");
        }
      }

      const method = kernelMethod(node);
      if (!method) return;

      // ── deterministic-step-name ──
      const nameArg = NAMED.has(method) ? node.arguments[0] : undefined;
      if (nameArg) {
        const bad = some(nameArg, (n) =>
          (isCallExpression(n) && NONDETERMINISTIC.test(calleeText(n))) ||
          (isNewExpression(n) && n.expression.getText() === "Date"),
        );
        if (bad) report(nameArg, "deterministic-step-name", `the name of \`.${method}(…)\` changes between executions; derive it from the input, an item id or an iteration.`);
      }

      // ── abort-signal ──
      if (method === "step") {
        const fn = node.arguments[1];
        if (fn && (isArrowFunction(fn) || isFunctionExpression(fn))) {
          const longRunning = some(fn.body, (n) => isCallExpression(n) && LONG_RUNNING.test(calleeText(n)));
          if (longRunning) {
            const param = fn.parameters[0];
            const bound = !param
              ? []
              : isObjectBindingPattern(param.name)
                ? param.name.elements.filter(isBindingElement).map((e) => e.name.getText())
                : [param.name.getText()];
            const used = bound.some((b) => some(fn.body, (n) => isIdentifier(n) && n.getText() === b));
            if (!used) {
              report(fn, "abort-signal", "this step does long-running work but never uses its `signal`; pass it on so a cancel or a timeout stops the work.");
            }
          }
        }
      }
    });
  }
  snapshot.dispose();
}

api.close();

if (total > 0) {
  console.error(`\n${total} durable workflow lint error(s). See scripts/lint-durable-workflows.mjs for each rule and its escape hatch.`);
  process.exit(1);
}
console.log("durable workflows: clean");
