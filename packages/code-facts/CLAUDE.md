# `lastlight-code-facts` — the deterministic layer

Program analysis of a pull request, emitted as JSON. No model spend, no network
(unless you ask for `--stage`), and no dependency on the rest of the workspace.
It is the substrate every later phase of the PR-review evidence pipeline reasons
over — see
[`docs/plans/deterministic-pr-levers.md` → code-facts](../../docs/plans/deterministic-pr-levers.md#code-facts-wp1-and-hardening-wp1b)
(WP1) and
[its design-review decisions](../../docs/plans/deterministic-pr-levers.md#decisions).

```bash
lastlight-facts all --repo . --base main --head HEAD --out facts.json
lastlight facts constants --repo . --base main       # same code, via the CLI
```

## Why it lives here, and why it is published

**It ships inside the `lastlight` CLI** (design review §D1). That reads like a
packaging choice and is really a measurement one: the eval harness defaults to
`--sandbox none` — in-process, on the host — **rejects** `docker`/`smol` because
they break the in-process GitHub mock, and `gondolin` needs `/dev/kvm`, which
`sandbox-preflight.ts` refuses on darwin. So **no eval configuration on a Mac can
see `/opt/lastlight/`**, and a toolchain that existed only in the sandbox image
would be a pipeline nobody could measure.

Being a dependency of a **published** package forces this one to be published
too: `pnpm pack` rewrites `workspace:*` to a concrete version, and npm cannot
resolve a version that was never published. Hence a seventh npm package, against
WP1's original "private: true" — that line was written when delivery was
image-only, which §D1 reversed. The `lastlight` CLI grew ~22 MB installed as a
result (measured, on darwin-arm64; §D1 estimated ~15 MB and did not size
`@ast-grep/napi`'s platform binary). The Python/Go/Java grammars add ~14 MB more
(every platform's prebuilt `parser.so` ships in each package; see "Language
tiers"). The sandbox images need no change for them: they vendor this package
through the CLI's `pnpm deploy` bundle, which carries its prod dependencies,
prebuilds included.

It is a **leaf**: no `workspace:*` dependencies in either direction, like
`agentic-pi`. That is why `log.ts` re-declares the `LoggerPort` shape instead of
importing it from `lastlight-workflow-engine` — the interface is structurally
identical, so `logger("code-facts")` from core passes straight in, and vendoring
this package into the sandbox image never drags the workspace along.

## The two loudness surfaces — read this before changing an extractor

The failure mode this package is engineered against is **a tool that cannot see
the sources and reports success anyway**. dependency-cruiser refused to parse
TS >= 7 and *exited 0*, so the import-boundary gate went green while seeing
nothing (root `CLAUDE.md`). A silently-empty obligation list is that bug with a
green pipeline.

But "fail loud" cannot mean "fail the run". `crons/check-prs-awaiting-review.yaml` re-dispatches
every thirty minutes, and `assessedHeadShaByWorkflow` is populated from
**SUCCEEDED runs only** (`pr-decisions.ts` ~line 918, whose comment records a
1260-execution / $1.30-an-hour incident). A phase that exits non-zero fails the
run, records nothing, and is retried forever.

So loudness lives in **two places** and they are not the same place:

| Surface | Who reads it | Contract |
|---|---|---|
| **Exit code** | a human, and this package's own tests | `0` trustworthy · `2` could not run · `3` degraded |
| **The envelope** | a workflow phase | `coverage` + `degraded[]` + the toolchain stamp, on **every** document including the failures |

`--never-fail` is the phase wrapper (§D12): it catches the failure, writes the
envelope with `coverage: "none"` and a populated `degraded[]`, and **returns 0**.
Locked decision 6's actual requirement is that *an empty obligation list and an
unavailable analyser must never be indistinguishable* — the envelope satisfies
that completely. **The exit code was never what made it loud.**

`tests/fail-loud.test.ts` is the gate on both halves. Do not weaken it.

### `--never-fail` covers thrown errors, **not** a dead process

Measured, not assumed: `--never-fail` is an **in-process `try`/`catch`**, so it
covers every failure that raises — a missing binary, an unparseable tsconfig, a
directory that is not a git repo. It cannot cover a process that dies.

```
not a git repo, --never-fail   → exit 0,   coverage:"none" envelope written   ✓
process death,  --never-fail   → exit 134, NO envelope                        ✗
```

Three ways to reach the second row, and the newest arrived with the new engine:
an OOM (raising `--max-files` past what the heap can hold; the default ceiling
degrades gracefully instead, which is why it exists), a segfault in the
`@ast-grep/napi` native binary, and — **verified by reading `typescript`'s
`dist/api/syncChannel.js`** — a `spawn()` with **no `'error'` listener**, so a
`tsgo` executable that cannot be run emits an unhandled `'error'` on the next
tick and kills the node process outright. `resolveTsgoBinary()` pre-flights it
(`accessSync(X_OK)`) and passes the resolved path back in as `tsserverPath`, so
the path checked is the path spawned — **a narrowing, not a guarantee**: a binary
that passes `X_OK` and dies during exec still takes the process down. That
executable arrives as an npm `optionalDependency`
(`@typescript/typescript-<platform>-<arch>`; 20 declared, one installed), so an
image that does not install its own gets a `typescript` that imports fine and a
`tsgo` that does not exist.

**So the caller must own the fallback.** The workflow phase catches at the shell
— `lastlight-facts all … || <write a fallback envelope>` — because a wrapper
inside the crashing process is not a guarantee. Anything that raises this
package's memory ceiling without that catch in place re-opens the 30-minute
re-dispatch loop §D12 exists to close.

Both rows of that table are executable: `tests/fail-loud.test.ts` pins the first
and `tests/oom.test.ts` the second (a spawn under `--max-old-space-size=32`,
asserting a non-zero exit **and** that no file was written). The second one
exists so nobody closes the hole into a *false* guarantee — an
`uncaughtException` handler here would make the docs read as though the envelope
were always written, and the shell-level catch that is the actual guarantee
would quietly get dropped.

## The compiler — the TS 7 premise expired, and the rule that survived it

**TypeScript 7 does have a programmatic compiler API.** `typescript@7.0.2`
exports `./unstable/sync`; the engine behind it is the Go compiler, spawned as a
**child process** over a synchronous pipe, with the JS side as a client. WP1's
locked decision — *"`tsgo` is CLI + LSP only"* — was true when it was written
(2026-08-20) and is false now. The argument, the measurements, the gates and the
end state live in [`docs/plans/fact-engine/`](../../docs/plans/fact-engine/README.md).

**Where the tree was at `7602ef47`, and where it is going.** The seam
(`src/tsgo.ts`) is committed and `facts` + `contracts` are ported onto it in
`src/tsgo-extractors.ts` behind **`--engine tsgo`**, a measurement flag whose
default was still `ts-morph` at that commit. The end state — `ts-morph` gone, and
with it the shared file budget, `--max-projects`, `--resolution` and the base
worktree — is specified in
[`02-migration.md`](../../docs/plans/fact-engine/02-migration.md) and was
**landing while this was written**, so treat every mechanism named below as
scheduled for deletion and **read the tree, not this file, for what is still
there**. What survives the swap is not the machinery, it is the epistemics:
`null` ≠ `[]`, a tier is not a coverage, an empty result is never a pass.

Three rules, not negotiable:

1. **`src/tsgo.ts` is the only module that may import `typescript/unstable/*`.**
   It owns the compiler LIFECYCLE and no policy — no file budget, no project
   cap, no tier. `project.ts` decides *which* tsconfigs and *which* orphan files
   are worth opening; the seam is told and obeys. The one bound it does own is
   lifetime: a watchdog process (`armChildDeadline`) kills the compiler child
   after `LASTLIGHT_FACTS_TSGO_TIMEOUT_MS` (default 5 min), because the API is
   synchronous and no timer in this process can fire mid-request. The input
   bounds a PR head cannot lift — a tsconfig read only as a regular file of at
   most 1 MiB, at most 2,000 changed files / 64 MiB and 32 projects per
   snapshot, never a symlinked changed file — live in `discoverTsgoTargets`
   (`overBudget`, named in `degraded[]`).
2. **Never resolve `typescript` from the repo under review.** Unchanged from
   WP1, and now the *more* important half, because the engine **is**
   `typescript`: a resolve that walked into the target repo would run an
   arbitrary compiler pinned by an arbitrary lockfile against the code it is
   supposed to be auditing. Hence the **exact** pin (`"typescript": "7.0.2"`, a
   real dependency, not a caret — the API is namespaced `unstable/` and a caret
   is an unpinned compiler in a package whose job is reproducible documents).
   Verified 2026-08-22: `typescript/lib/getExePath.js` resolves the platform
   executable from its own `import.meta.url` and never consults `cwd`, so
   `new API({ cwd: repo })` cannot pull a compiler out of the target. Assert it
   anyway — `tests/compiler-isolation.test.ts` is the gate, with comments
   stripped first so the doc comments that *name* the forbidden shape do not
   trip it.
3. **This engine's silences are louder than its failures.** A tsconfig that will
   not parse does **not** throw: `updateSnapshot` hands back a project built from
   a *recovered* configuration and demotes the parse failure to
   `getConfigFileParsingDiagnostics()`. A tsconfig that does not exist is simply
   absent from `getProjects()`, and a shorter list looks like nothing at all.
   Both are locked decision 6's exact shape. `src/tsgo.ts` detects both,
   **excludes** the project rather than degrading it, and records
   `tsconfig-unparsable` / `tsconfig-absent` in `failures[]` beside the
   `degraded[]` prose. Compare projects asked for against projects returned,
   every run.

The **`tsgo --lsp --stdio` fallback tier** that used to be rule 3 is not what
shipped and is not planned. A file under no tsconfig gets a real checker from
`openFiles` → tsgo's **inferred project** (default compiler options — no
`paths`, no `strict`, nothing the repository configured — so it is named in
`degraded[]`: analysed is better than skipped, and it is not the same answer).
The one query with no API equivalent is `getImplementations`; an LSP session
sharing the snapshot is the plausible route and is an **open** spike item
(G-impl). Until it is answered, `SymbolFact.implementations` is **`null` plus a
`degraded[]` entry naming the engine** — never `[]`, which would assert that an
exported interface has no implementers anywhere.

### Measured: the two engines agree, and one is 3–10x faster

`scripts/engine-ab.mts`, this repo at `HEAD~1..HEAD`, one engine per run,
compared as **sets** rather than counts — a run that loses eight symbols and
gains eight reads as flat:

| | `ts-morph` | `tsgo` |
|---|---|---|
| `facts` symbol set / reference sites | 44 / 138 | **44 / 138**, nothing on either side only |
| `contracts` keys / `consumersOutsideDiff` | 13 / 32 | **13 / 32**, identical |
| `facts` wall clock | 2034 ms | **642 ms** (3.2x) |
| `contracts` wall clock | 3661 ms | **1405 ms** (2.6x) |
| the same two at `--resolution full` | 5704 / 10485 ms | 594 / 1523 ms (**9.6x** / **6.9x**) |
| `selfcheck`'s three exit conditions, recomputed in-script | OK | OK |

One commit of one repo, and the last row is a reimplementation of the check
rather than `pnpm selfcheck` itself — evidence toward the spike's G1/G2, not a
substitute for either.

**Two things that table does not say, and one of them is a correction.**

- **It is not a memory result, and this swap must never be sold as one.**
  `SANDBOX_MEMORY_LIMIT` went to **8g** on 2026-08-22, so there is no ceiling
  left to fit, and `01-spike.md`'s G4 was withdrawn from a gate to a reported
  number the same day. The **79 MB** figure `scripts/engine-bench.mjs` prints
  for tsgo is `process.memoryUsage.rss()` of the **node client**, and the
  compiler is a child process it does not count; the ts-morph column is
  in-process and counts everything. The number that includes the child is
  recorded in `src/run.ts`: **~600 MB per open snapshot plus ~200 MB of node**,
  on this repo — which is why `contracts` drains the base view to plain strings
  and disposes it *before* opening the head one, rather than holding two. The
  case for the swap is that it deletes mechanisms and is faster.
- **The two printers are not identical.** `TsgoFailureReason` prints its union
  members in a different ORDER on each engine, which is why the `printed
  SIGNATURES` set diverges by one entry while the contract KEY set does not.
  Harmless while both sides of a `contracts` comparison come from the same
  engine — and a standing reason never to compare a stored ts-morph `before`
  against a fresh tsgo `after`. Cause 3 of WP1's *227 deltas of which one was
  real* (`canonicalType` over re-printed type text) is the one cause the new
  engine does **not** remove.

### The overlay's base view is NOT the worktree's, and a dirty tree makes them disagree

Its own heading because it generalises, and because it is a silent-wrongness
shape rather than a crash.

- `withWorktree` (the ts-morph path) materialises **base blobs for every file**.
- `buildBaseOverlay` (the tsgo path) serves **base blobs for the CHANGED files**
  and returns `undefined` for everything else, which the engine's three-valued
  `readFile` means *fall through to the real filesystem* — the **working tree**.
  That is the point: one tree, one `node_modules`, ~24 ms instead of a second
  checkout, and the ranking skew a temp worktree introduces cannot arise.

**They agree exactly when the checkout is clean at head, and only then.**
Measured on this repo while `src/schema.ts` was modified in the working tree but
absent from the `HEAD~1..HEAD` changed set: ts-morph reported a `changed` delta
on `project.ts#languageBreakdown` — whose return type names the `engine` enum
`schema.ts` declares — and tsgo did not, 14 deltas against 13, in the
`--resolution full` arm of `scripts/engine-ab.mts`. The overlay never overrode
`schema.ts`, so the base view read the *edited* bytes and both sides matched.
Neither engine is wrong about the tree it was shown; they were shown different
trees.

This **inherits and widens** the backlog item in
[the `deterministic-pr-levers.md` backlog](../../docs/plans/deterministic-pr-levers.md#backlog) —
*"`facts`/`contracts` read head from the filesystem while the changed set comes
from git"*. That caveat was about head; the overlay makes it true of the **base**
view as well, for every file the diff did not touch.

**Open, not fixed.** What it wants is a loud `degraded[]` entry whenever the
working tree is dirty: the document claims to be about `baseSha..headSha`, and a
dirty tree makes it partly a claim about somebody's uncommitted edits. No such
check exists in `src/` today (verified 2026-08-22). Serving head blobs through
the same overlay closes the other half and is cheap for the first time — it was
a second worktree before.

## Language tiers

| Tier | Available | Extractors |
|---|---|---|
| 1 | TS/JS with a resolvable project | all, `resolution: "type-aware"` — plus, on a MIXED diff, the Python/Go/Java files' symbols at `resolution: "name-match"` beside them (and a `degraded[]` entry saying so) |
| 2 | TS/JS whose project load failed, **or a diff whose only source files are Python / Go / Java** | `deps`, `patterns`, `coverage`, `facts` at `resolution: "name-match"`, and `constants` for **TS/JS only** (ast-grep, **no reference set A**) |
| 3 | any other language (Ruby, Kotlin, Rust, …) | `deps`, `patterns`, `coverage` |

Tier 2 and 3 emit `coverage: "degraded"` and a populated `degraded[]` naming what
is missing. **Silence is the failure mode we are engineering against.** Python,
Go and Java are tier 2 and **never tier 1**: there is no type-checker for them
here, only name matching.

`constants` stays TS/JS-only on purpose (`CONSTANTS_FAMILIES` in
`constants.ts`): both the changed-constant scan and the literal sweep are scoped
to the `tsjs` family, so a new grammar cannot widen `hardCodedDuplicates` on a
mixed repo, and a TS constant's set B is byte-identical to what it was. A diff
with Python/Go/Java files in it gets a `constants` `degraded[]` entry naming
them. The Go and Java descriptors carry `const` / `static final` rows ready for
the day that is measured; Python has none (no immutability syntax).

## `resolution` — the syntactic engine, and what it is worth

`src/syntactic.ts` is a second reference engine: one pass over the git-enumerated
file set producing `declarations`, `references` and `literals` keyed by NAME.
It drives tier-2 `facts`, which used to emit nothing at all. Every symbol it
produces carries `resolution: "name-match"` beside `nameAmbiguity` (distinct
declaration sites in the repo binding that name); tier 1 carries
`resolution: "type-aware"` and `nameAmbiguity: null` — nobody looked, because
building it costs a repo-wide parse a type-resolved run has no use for.

It is fed by `src/langs/`: a `LanguageDescriptor` is a TABLE of tree-sitter node
kinds (declarations, constants, references, literals, the call kind, import
kinds) plus predicates (`isExported`, `isTestPath`, and an optional `calleeOf`).
**Not a plugin system** — `register.ts` is a literal array: `tsjs.ts` (the three
grammars `@ast-grep/napi` bundles) plus `python.ts`, `go.ts`, `java.ts`.

- **A declaration rule is still data.** Beyond `kind` / `nameField` /
  `qualifyBy` / `nameKinds` / `topLevelOnly`, five optional columns cover what the
  new languages needed, each absent on every TS/JS row so that output is
  byte-identical: `parentKinds` (Java's `variable_declarator` is a field only
  under `field_declaration`), `memberOf` (Python's `function_definition` is a
  `method` only directly inside a `class_definition`; Java's method is an
  `interface-method` inside an interface), `receiver` (Go's
  `func (s *Service) Run()` qualifies as `Service.Run` from the receiver's
  `type_identifier`), `refineKind` (Go's `type_spec` is `struct` / `interface` /
  `type` by its `type` field) and `extendToParent` (a Python decorator block is
  part of the function's range, so a hunk that only changes `@login_required`
  maps to the function).
- **`family` is the name-matching boundary.** `tsjs` for the three TS/JS
  grammars, one each for the rest. References and `nameAmbiguity` never cross a
  family (a Python `run` is not a Go `Run`), and the repo-wide index lists only
  the families the diff DECLARED something in — so a TS-only diff lists exactly
  the files it always did, and its `--max-files` truncation point cannot move.
- **Kinds per language** (from each grammar's `src/node-types.json`): calls are
  `call` / `call_expression` / `method_invocation` (Java's callee is
  `object.name`, hence `calleeOf`); `isExported` is no leading underscore and
  not inside a function (Python, dunders count as public), an upper-case first
  letter (Go), a `public` modifier or an interface member (Java); `isTestPath`
  is `test_*.py` / `*_test.py` / `tests/` / `conftest.py`, `_test.go`,
  `src/test/` or `*Test.java`. `tests/langs-dynamic.test.ts` asserts every kind
  a table names exists in its grammar (`supportedKinds(...).rejected` empty) —
  ast-grep refuses a whole rule over one unknown kind, which is a silently
  empty scan.

**The three new grammars are DYNAMIC** (`src/langs/dynamic.ts`):
`@ast-grep/lang-python` / `-go` / `-java`, registered through `@ast-grep/napi`'s
`registerDynamicLanguage` — the same tree-sitter runtime, not a second one. Each
package is a prebuilt `parser.so` per platform (linux x64/arm64, darwin
x64/arm64, windows x64) plus a registration record; its `postinstall` only logs
when the prebuild matches, so installs with lifecycle scripts off work
(verified on `node:24-slim` arm64 + amd64 and `node:24-alpine` arm64). ~14 MB
installed together (python 5.9, java 4.9, go 3.0). Three properties of the API
shaped the module, each measured on napi 0.45.2:

- **A bad `libraryPath` does not throw — it panics the Rust side and ABORTS the
  process** (`GetLibPath(NotFound)`, uncatchable, no envelope). So every library
  is preflighted: it must exist, and `process.dlopen` must map it —
  `Module did not self-register` is the success signal (the loader mapped it; it
  is simply not a Node addon). Anything else is that language's failure reason.
- **Registration is once per process**: a second call is silently IGNORED. So
  there is exactly one call, carrying every grammar that passed preflight, made
  lazily on the first parse that needs one (a TS-only run never pays for it).
- **Someone else may have registered first**, making ours the ignored call — so
  each grammar is then PROBED with a real parse before it counts as loaded.

A grammar that fails is **loud and scoped**: its files count as unparsed, the
`facts` `degraded[]` gets one entry NAMING the language and the reason,
`files[].analysed` is `false`, and `languages[].parsedFiles` stays honest (it
is an actual parse, so it reads 0). `forceGrammarUnavailable` is the test seam;
it deliberately does not touch the process-global native registration.

Per-file entry points for consumers outside the index: `scanDeclarations(path,
source)` (every named declaration, or `null` when no grammar claims the path or
it did not parse) and `scanImportLines(path, source)` (the lines the
descriptor's `importKinds` occupy).

**`nameAmbiguity` is DATA, never a filter.** This layer generates hypotheses and
the seeder ranks them; filtering here would delete evidence nothing downstream
could recover.

`scripts/name-match-gate.ts` is the measurement that justifies any of it: it
runs BOTH engines over the same symbols in a tier-1 repo and diffs the reference
sets. Measured (`--repo ../..` at the WP1 commit; cal.com and sentry-greptile
from the Martian corpus):

| case | recall | precision, whole repo | precision, own program | ambiguity 1 → 2-3 → 4-10 |
|---|---|---|---|---|
| this repo | **99.2%** | 20.5% | **85.7%** | 90% → 73% → 57% |
| sentry-greptile-5 | 93.0% | 25.5% | 26.3% | 53% → 24% → 4% |
| cal-com-11059 | 80.4% | 9.0% | 23.2% | 100% → 7% → n/a |
| cal-com-10967 | 94.6% | 3.1% | 29.0% | 53% → 20% → 12% |

Three things that are load-bearing and were each measured, not assumed:

- **Recall is the good news and it is nearly free**: 93–99% on three of four
  cases. A name-matched set essentially never MISSES a type-resolved reference.
  What it misses is aliases — `import Foo from "./bar.js"` where the class is
  `Bar`, which name matching cannot see at all (cal-com-11059: 7 class symbols,
  9 real references, 0 found).
- **Precision is dominated by SCOPE, not by ambiguity.** Restricting the match
  to the declaration's own program takes this repo from 20.5% to 85.7% — because
  tier 1's reference queries never leave their own program either, so a hit in a
  sibling package is not a false positive, it is a reference ts-morph was never
  in a position to find. On the two cal.com cases the same correction is worth
  only ~20 points, and there the imprecision is real.
- **MEMBERS are where it fails.** `LoggerPort.error`, `Visualize.yAxis`,
  `handler` (nameAmbiguity **145** on cal.com) offer hundreds of sites for one
  or two real ones. Module-level names hold up: `interface` and `type` score
  100%, `variable` 97%, `function` 87% on this repo.

The cost line: tier-2 `all` on sentry-greptile-5 is **1.75 GB / 13.6 s** against
the same case at tier 1 (3.15 GB / 24.5 s), so the new work stays under the tier
it substitutes for. `constants` is unchanged to the
byte and to the megabyte — A/B'd on this repo, 7,992 hits both ways, 406 MB both
ways — because `interestingKinds` asks the parser only for the node kinds the
caller's sink can use, and the literal sweep's sink asks for four.

## ONE PROGRAM PER TSCONFIG, the shared budget, the memory — why they exist

**Everything in this section is cost management for a JavaScript type-checker,
and [`02-migration.md`](../../docs/plans/fact-engine/02-migration.md) deletes it.**
The measurement record is kept compressed rather than dropped, because each
mechanism was bought with a bug and the *reasoning* outlives the mechanism.

**The rule that outlives all of it: the tier is not the coverage.** A program
that loads is not a diff that was analysed. `loadProject` returns **a group per
tsconfig the diff touches**, not one project for the diff, because when it
returned one the corpus measured what that cost: over 50 real PRs, **58 of 8,514
changed files were analysed — 0.7%**, with `grafana-90939` reporting **tier 1**
on 1 file of 142. Every run carried the shortfall in `degraded[]`, so this was
never a loudness bug: the package was honest, and blind. Measured on this repo's
WP1 commit, `pnpm selfcheck`: **1 of 31 analysable changed files → 30 of 31**,
across 4 programs; `cal-com-22532` went `0/12 → 12/12`. Whatever the engine,
**the per-file answer must survive** — `EngineSnapshot.lookup()` returning
`null`, or `LoadedProject.narrowed`, is how a consumer can still tell which
changed files a program actually held. **Reference queries stay inside their own
program**, which is correct rather than a limitation: over-claiming a reference
set would be worse than under-claiming it in the two extractors (`constants`,
`contracts`) whose output is an ABSENCE claim. Both engines produce the same set
today — 138 reference sites either way on this repo at `HEAD~1..HEAD`.

Three mechanisms, compressed, each with what removes it:

- **The file budget, ALLOCATED rather than spent** (`maxFiles` as a TOTAL,
  `unserved`, `allowanceFor`, `selectNeighbourhood`). One shared ceiling across N
  programs shipped first-come-first-served, which starves any monorepo diff
  spanning several packages: on `prreview__sentry-greptile-5` a single 7,230-file
  tsconfig over the 6,000 ceiling meant **0 of 69 changed `.tsx` files analysed**.
  The fix RESERVES every changed file before any group spends, and admits an
  over-allowance group **partially** — its changed files plus as much
  neighbourhood as fits — instead of refusing it wholesale. sentry went from
  producing nothing to a full tier-1 document (69 of 69, 112 symbols, 20
  contracts), and to **identical output at `--max-files 3000`**, because what
  buys the coverage is the reserve, not the ceiling. Two consequences were the
  whole point and both are epistemic rather than budgetary: **a narrowed
  program's reference sets are a LOWER BOUND**, said in those words in
  `degraded[]` — no *"appears nowhere else"* reading is available from a narrowed
  group, which matters most to `constants` — and **a file the diff DELETED gets
  its own reason, not a coverage-gap one**, because it is absent at head and no
  program can hold it. *Removed by:* one snapshot holding every project, so there
  is no per-group glob to size and nothing to narrow.
- **Pre-sizing every group BEFORE anything is parsed** (`globCandidates` from
  `git ls-files`, `tsConfigCandidates` from `getParsedCommandLineOfConfigFile`).
  Letting ts-morph glob the repo root and checking the count afterwards took
  `pnpm selfcheck` from 774 MB to **4.5 GB** of peak RSS — for a program rejected
  on the next line for being over the ceiling. The tsconfig half had the same bug
  and kept it a release longer: **112 ms and 211 MB to LIST** sentry's 7,230
  files against **3.6 s and 1.29 GB to compile them**, count them, find them over
  budget and throw the whole program away. *Removed by:* there being nothing left
  to size.
- **`--resolution` and the `node_modules` closure.** `--max-files` bounds the
  ROOT list, and the checker follows bare specifiers one layer below it: measured
  on a **3-file** diff of this repo, ts-morph held 637 source files while the
  underlying `ts.Program` held **9,647 — 8,947 of them from `node_modules`**,
  7,374 `.d.ts`. Neither `skipFileDependencyResolution` nor `types: []` stops it,
  so the same commits cost 0.9–1.3 GB on a bare tree and ~3.5 GB installed, with
  one ordinary 31-file PR **OOMing at 4.3 GB — exit 134, no document, and a
  leaked `git worktree` in `$TMPDIR` because the `finally` never ran**. That is
  the whole reason `--resolution` exists (`full` · `changed` · `none`, default
  `changed`; `workspace` and `hop` were built, measured and cut as dominated).
  It is not free, and the cost lands in `contracts`: with resolution blocked an
  externally-typed signature renders `any` (`z.infer<typeof S>` → `z.infer<any>`)
  on **61 of 168** entries, so a delta between two external types that both print
  `any` would be MASKED. *Removed by:* the tsgo path resolving every specifier,
  which makes the tier inapplicable rather than answered — **whether the Go
  compiler's `node_modules` cost behaves the same way has not been measured on
  any tree** ([`01-spike.md`](../../docs/plans/fact-engine/01-spike.md)'s G4,
  second half). `src/resolution.ts`'s deletion was conditioned on that
  measurement; if the file is gone from the tree and no installed-tree number is
  written down, the condition was skipped rather than met, and that is worth
  knowing before the next OOM.

Three readings of the retired per-extractor memory table survive it, because
they are about shape rather than about ts-morph. **`all` peaks at the MAX of its
parts, not their sum** — the extractors share the one head program `contracts`
needs anyway, so *"run them sequentially and release between them"* is the same
peak plus a second program build. **`contracts` is the whole cost**, because it
is the only extractor that materialises a second tree; the overlay is exactly the
removal of that tree, and what it changes about the *answer* is the dirty-tree
section above. And **peak tracks REPO size, not diff size** — `grafana-106778`
peaks at **2449 MB off a fourteen-file diff**, which is why no diff-scoped lever
ever reached it.

**What this means for a workflow phase, and none of it has changed.** The review
workspace is a pre-clone with **no install**, which is why `all` fits. Nothing in
this package enforces that, and **a `prepare` step that installs dependencies —
to produce the coverage artifact `coverage` reads, say — is what re-arms the
OOM.** The shell-level catch is not optional (see `--never-fail` above); neither
is keeping the install out of the tree `lastlight-facts` is pointed at.

### `engine` + `languages[]` — silence, made machine-checkable

`degraded[]` is prose. The envelope also carries two fields a consumer can
*compare*:

```json
"engine": "none",
"languages": [{ "id": "go", "changedFiles": 31, "parsedFiles": 0, "engine": "none" }]
```

A Go PR that produced nothing now says so in a shape **no clean run can ever
take**: a language was recognised, thirty-one files of it changed, and nothing
parsed one of them. Measured on the real corpus before the Java grammar landed —
keycloak `37429` read `[properties 45/0, java 2/0, xml 1/0]`; Java now reads
`2/2` on `ast-grep`, and the rows no engine reads (`properties`, `xml`) keep
`engine: "none"`. A language with a descriptor gets `engine: "ast-grep"` on its
row whatever the run's engine was — a `.py` file in a tier-1 TS run is not a
file tsgo failed to read.

- `id` comes from the extension (`languageIdOf`); a language nobody thought
  about falls back to its bare extension rather than vanishing.
- `parsedFiles` means **this run obtained a syntax tree**, in every tier:
  membership of the compiled program on tier 1, ast-grep actually parsing on
  tier 2. Not "declared parsable".
- Deletions are excluded from `changedFiles` — a file absent at head cannot be
  parsed, and counting it would manufacture the exact signal these fields exist
  to make trustworthy.
- `engine` is `"none"` for a `deps`-only run, which loads no project at all. The
  tier can be 1 while the engine is `"none"`; that is accurate, not a bug.

## The extractors

| Command | What it answers |
|---|---|
| `facts` | which hunks changed each symbol, every reference site, implementations, callees, which tests touch it. `referencesInDiff` vs `referenceCount` is the most productive field: a symbol whose shape changed and whose references are mostly OUTSIDE the diff is the cross-file contract bug, invisible because each file reads correctly alone |
| `contracts` | signature / parameter / return / nullability / thrown-type delta for every changed export, base vs head, plus `consumersOutsideDiff`. The base tree is a `git worktree add --detach` into a temp dir on the ts-morph path and a virtual-FS **overlay on the same tree** on the tsgo one (see above — they are not the same base view) — **never** mutate the agent's working tree, which is reused across runs and read concurrently |
| `constants` | **references MINUS literals.** A = references to the identifier (the type-aware engine); B = occurrences of the literal value (ast-grep, and it stays there); report A, and `B \ A` as hard-coded duplicates. `sides` is a heuristic path partition and a hint for the seeder, never a finding. This is the `1587-r2` shape — the one gold finding the whole investigation converted |
| `deps` | manifest delta, import sites, and (with `--stage`) `npm pack` of changed runtime deps into `.lastlight/pr-review/deps/`. **The staging is the affordance fix, not a nicety** — the review workspace has no `node_modules`, so "open the library source" was structurally impossible. **Six ecosystems**, not one — see below |
| `patterns` | opengrep + gitleaks, scoped to the diff, normalised into `skills/security-review/SKILL.md`'s finding shape. **Evidence, not findings** — never posted directly |
| `coverage` | changed lines executed by zero tests, read from an **existing** report. It never runs a suite. istanbul · lcov · JaCoCo · Cobertura · Go coverprofile · SimpleCov |
| `all` | one envelope, every payload — what a workflow phase writes. With `--stage-diff` it also writes the **staged diff** (`.lastlight/pr-review/diff/`), an index plus one patch per changed file. See below |
| `prepare` | **not an extractor** — installs dependencies so a probe can be RUN, and writes `probes/env.json`. See below |
| `discharge` | each `survey` branch's exit gate — every obligation the family owns carries a `QUOTE` / `ABSENT` / `PARTIAL` / `PROBE` discharge in `hypotheses/<family>.jsonl`. Degrades to the `test -s` floor on an unreadable `obligations.json` **or** on `contract: "minimal"`. See below |
| `probe-plan` | which hypotheses `falsify` owes a verdict on — the gate's own `requiresProbe` set, ranked and capped at `--max-probes`, written to `probes/plan.json` + `probes/plan.md`. See below |
| `probes` | the `falsify` loop's exit gate — every hypothesis that needed a probe (exactly `probes/plan.json`'s `selected` when a plan exists, else `requiresProbe` over every row) has a verdict, and every claim of evidence (`reproduced` / `corroborated` / `refuted`) has a transcript. Since issue #405 it also refuses `reproduced` on a **behavioural** claim (`isBehaviouralClaim` — a stated consequence live at head, derived from the evidence record) whose every command only reads code (`isReadOnlyCommand`, quote-aware) — that is `corroborated` — and reports transcripts borrowed from another hypothesis (`borrowedFrom`) without failing on them. `probeStrength()` is the one reader of what a verdict counts for |
| `findings` | the **conservation floor** — `--repair` only (the `reconcile` phase; the grading gate went with the adjudicator). See below. It also stamps each hypothesis-derived finding's **derived severity** (`finding-severity.ts`: evidence record + probe strength; the model's value kept as `declaredSeverity`) plus its **`rankEvidence`** (crosses a boundary / strongest probe / merged-hypothesis count, over non-refuted constituents), which the poster breaks severity ties on — the one derivation the evals read too (`buildSeverityIndex`) |
| `units` | the unit survey's INPUT — one unit per changed function/method, at most one module unit per file (its module-scope regions plus folded small functions), one `pr` unit for obligations no unit holds, each carrying the COMPLETE model request behind a run-constant shared prefix. See below |
| `units-ingest` | the unit survey's replies → `hypotheses/<family>.jsonl` rows of the existing shape, plus `units/ingest.json`. See below |
| `sites` | the `sites` review engine's deterministic steps: `--plan`, `--check <site-id>`, `--merge`, `--check-select`, `--finalize`. See below |
| `toolchain` | the manifest and what actually resolved |

Three fixes must not regress. Two are carried forward from v3 and live in
`deps.ts`: the tooling denylist is **exact-match, never an `^eslint` prefix**
(the prefix swallowed `eslint-plugin-require-extensions`, the package the
`1641-r2` gold lives in), and the import scan recognises
`createRequire(...)("pkg")`. The third is `contracts`'s **`@throws` type**:

- TypeScript parses `@throws {X} prose` as a `JSDocThrowsTag` and **lifts the
  braced type out into a separate `typeExpression`**, so `getCommentText()`
  returns only the description. The old code read the type off the comment and
  unwrapped it with `/^\{(.+?)\}.*$/` — a regex that therefore never matched,
  leaving the **first word of the prose**: `@throws {ValidationError} when the
  id is empty` recorded `["when"]`. Read `getTypeExpression()?.getTypeNode()`
  first; the comment-text path stays as the fallback for the un-braced spelling
  (`@throws Foo when …`), which is the only case it was ever right for. **The
  obvious tsgo mapping re-creates this bug**: `Checker.getJsDocTagsOfSymbol`
  returns `{ name, text? }` — a flat rendered string with no separate type
  expression, which is the exact shape that produced `["when"]`. The route that
  preserves the fix is the AST (`Node.jsDoc` + `isJSDocThrowsTag` +
  `JSDocThrowsTag.typeExpression`); if it turns out the wire protocol does not
  populate `jsDoc` on a resolved handle, `throws` degrades to `null` plus a
  `degraded[]` entry, never to `[]`.
- It matters twice, and the second half is the expensive one. `throws` is
  compared **raw** in `sameShape`, with no `canonicalType` pass — so editing the
  prose after a `@throws` moved the recorded "thrown type" and manufactured a
  phantom `changed` delta out of a comment edit. And `@throws {TypeError}` with
  no prose returned `[]`: an **absence claim about a throw that is documented in
  the source**, from the extractor whose whole output is absence claims.

### `rules/review.yaml` is FIVE languages, and it has to be run to be believed

The ruleset is six families — dynamic code execution, a shell command built by
interpolation, SQL built by interpolation, weak randomness feeding something
named like a secret, disabled TLS verification, disabled cookie protection —
plus JWT verification where the language has an exact spelling for "off". It
carries them across **typescript · javascript · java · go · python · ruby**
(identifiers verified against `opengrep --show-supported-languages` on the
pinned 1.27.1, not guessed), because 40 of the 50 PRs in the pr-review corpus
are not TypeScript and a TS-only ruleset hands four fifths of the measurement
set an empty envelope. One family becomes one rule per language: a pattern must
parse in every language a rule declares, and `new Function($X)` is not Python.

**`tests/rules.test.ts` is the guard, and the thing it guards against already
happened.** The seven-rule TypeScript set that shipped with WP1 was never valid
YAML — `- pattern: $JWT.verify(…, {..., algorithms: ["none"], ...})` is a plain
scalar containing `: `, which YAML rejects, so opengrep refused the **whole
config on every run**. The envelope was honest about it (a config error reaches
`degraded[]` the same as any other), but the finding list is empty either way,
and nobody looked because no machine that ran the suite had the binary. So the
test has two halves on purpose: a dependency-free lint for that exact YAML shape
that runs everywhere, and — skipped when the binary is absent — the real
opengrep over a fixture tree holding a **true positive and a near-miss true
negative for every rule**. A rule that fires on neither is not coverage; it
reads as coverage, which is worse.

Measured on the corpus after the fix, with both binaries installed: every case
runs `coverage: "full"` where it used to carry a YAML error, and the finding
count is **0 on ordinary PRs** — which is the honest answer for this rule set
and the reason per-family attribution, not a hit count, is what decides whether
the `security` family earns more rules.

### An observation, not a defect: a rename always lands in `degraded[]`

`contracts` treats `status === "renamed"` as `expectsBoth`, and the base tree
never has the new path — `changedPaths` takes the NEW side of an `R100` line,
which is the only side that exists at head. So the one-sided guard fires on
every renamed file: a `degraded[]` entry, no delta, and **a pure-rename PR
reports `coverage: "degraded"` by construction**.

That is the conservative direction and it is the right one — the alternative is
every export in the file reading as `added`, which is the 65-phantom-removal
shape the guard exists to prevent, and IRIS measured a half-mechanism seed as
*actively harmful* rather than merely useless. Write it down so nobody reads a
degraded rename as a bug and "fixes" it. Closing it properly means resolving the
old path (`git diff --find-renames` already knows it) and comparing across the
rename; that is a real improvement, not a correction.

### `deps` reads six ecosystems, and scopes the scan to the PR

`src/manifests.ts`: npm · go.mod · pom.xml · build.gradle[.kts] · Gemfile[.lock]
· pyproject.toml / requirements.txt. It reads what a manifest **declares**, at
the version it declares — no lockfile graph, no Gradle evaluation, no parent-POM
expansion. Per-ecosystem resolution semantics is a rabbit hole and the question
is only *"what did this PR change?"*.

Measured, and it is why the file exists: keycloak's root manifest is Maven and
discourse's is a Gemfile — **neither has a root `package.json`** — so `deps`
degraded outright on ~19 of 50 corpus cases; grafana (`npm`+`go.mod`) and sentry
(`npm`+`pyproject.toml`) were worse, because they degraded on *nothing* and
covered only the JS half.

- **Scope is touched-manifests PLUS the root.** Not every manifest in the tree
  (cal.com has 140 `package.json` files, and that delta is about the monorepo,
  not the PR); not the root alone (grafana changes `package.json` and `go.mod`
  in one PR). Each change carries `manifest` + `ecosystem`, and the payload
  carries `manifests[]` rather than a single `manifest`.
- **`scope` is folded onto npm's four names** so one array is comparable across
  a mixed PR. Maven `test`/`provided` and Gradle `test*` → dev; Bundler's
  `:development`/`:test` groups → dev; a python extra → optional.
- **`--stage` stays npm-only.** Everything else reports `stagedAt: null` plus
  ONE `degraded[]` entry per ecosystem — a degraded list with sixty identical
  lines in it is a list nobody reads.
- **A staged name must be an npm package name** (`isNpmPackageName`) and its
  version an exact semver: both come from the PR's manifest or lockfile and
  become a path under the stage dir and an `npm pack` argument (passed after
  `--`). Anything else is one `degraded[]` entry and `stagedAt: null`. `npm
  pack` runs with `--ignore-scripts` and from an empty scratch directory, so
  the checkout's own `.npmrc` (registry, `git`, script settings) is never read.
  The default stage dir lives inside the PR's checkout, so every component
  from the checkout root down to `<stage>/<name>` must be a real directory (a
  symlink anywhere is one `degraded[]` entry and nothing staged), and the
  unpack target's realpath must be the stage dir's own.
- Two traps worth keeping: go.mod's `// indirect` lines are **excluded** (they
  are the toolchain's pins, and including them buries the one line a human
  typed), and Maven `${property}` versions are resolved one level, because that
  is where a keycloak bump actually lands.

### `mutants` is CUT; `coverage` replaces it

Design review §D13. The `tests` family plausibly contributes one or two findings
across the whole gold set, which sits permanently inside §D6's detection floor —
so the ablation rung whose purpose was to decide whether mutation seeding earned
its keep could not have returned a readable answer. *"This changed line at
`src/auth.ts:73` is executed by zero tests"* is mechanical, needs no green
baseline, and costs one instrumented run rather than N mutation runs. Cutting it
also deleted `suite`, the longest wall-clock item in the pipeline. **If coverage
shows the `tests` family converts at all, mutation seeding becomes a
well-motivated follow-on** — a deferral with a trigger, not a rejection.

`coverage` here READS an artifact; producing one is WP4's `prepare`. The artifact
is read only as a regular file inside the checkout reached through no symlink
(the PR head can commit one pointing anywhere), and a parse failure is reported
by format and error name only, never the parser's message (V8's JSON errors
quote the input, and the reason reaches the model).

### `--stage-diff` — the range, written down once (lever f1)

`src/stage-diff.ts`. `all --stage-diff` writes `.lastlight/pr-review/diff/`:
`index.md` — one row per changed file with its status (A/M/D/R, and the base-side
path of a rename), its changed line ranges **in head coordinates**, and the patch
that holds its diff — plus one unified patch per changed file. The envelope
records what it did, on `stagedDiff`.

**It is a spend result and a correctness result, and the second is the bigger
one.** The five survey fan-out branches make ~93 bash calls per case; ~30 of them
re-derive ONE fixed merge-base range `facts.json` already holds, and surveys are
~75% of a case's spend. But each of those thirty is also a fresh chance to spell
the range two-dot, which is WP1b's bug 3 — the corpus number is 6,125 changed
files against 3 (`tests/merge-base.test.ts`). Writing it down converts a repeated
judgement into a read.

- **Never through a link.** The checkout is the PR head's tree, so
  `.lastlight` or any directory under it may be a committed symlink. Before the
  recursive delete (and before the failure-path index write) every component
  from the repo root down to the stage dir is lstat-checked; a symlink fails
  staging into `degraded[]`, and nothing is deleted or written.
- **The range is not re-derived here either.** `stageDiff` is handed the
  `changed`/`hunks` the run already computed and calls `git.unifiedDiff`, which
  goes through the same private `diffRange` as `changedPaths` and `diffHunks`.
  One `git diff` per run, full context (`-U3`, not `diffHunks`'s `-U0`) because a
  model reads it, `-M` so a rename stays a rename.
- **The filename escape is INJECTIVE, and it had to be.** `/` → `__` alone
  collides `src/auth/x.ts` with `src__auth/x.ts` — one patch overwrites the other
  and the index points two rows at one file. So `_` is escaped too (`_5f_`), as
  is everything outside `[A-Za-z0-9.-]`; a path long enough to overrun a 255-byte
  name limit truncates onto a `~<hash>` tail. `src/auth/index.ts` still reads as
  `src__auth__index.ts.patch`.
- **The index is never truncated; the patch BODIES are.** `MAX_STAGED_FILES`
  (400) and `MAX_PATCH_BYTES` bound bytes on disk. Every changed file still gets
  a row, with `patch: null` and a **NOT STAGED** cell, plus one aggregate
  `degraded[]` entry — a file missing from an index that claims to be complete is
  the omission this package exists to prevent.
- **Staging failure is `degraded` at MOST.** `stageDiff` never throws: a throw
  would reach `runWrapped` and turn a complete analysis into a `coverage: "none"`
  envelope saying nothing was analysed. It records a `degraded[]` entry naming
  what half of the document is unaffected, and it writes a **loud `index.md` at
  the same path**, because the brief points a survey there and a 404 reads as a
  deployment without the pipeline. It runs BEFORE the compiler opens, so the
  patches survive an extractor that later fails.
- **`null` ≠ `[]` ≠ absent**, one more time: `stagedDiff.files` is `null` when
  staging could not run, `[]` only when the range genuinely changed nothing, and
  the whole field is ABSENT when nobody asked.

The consumer side is `src/seed-render.ts`, which gives every family brief a
**Staged diff** section — the index, the patches this family's own obligations
point at, and exactly one prohibition — *"do not re-derive the range"* — beside
the affordance it is useless without: *"the patch is your STARTING POINT, not
your scope; you are in the FULL CHECKOUT"*. That second half is measured, not
manners. The first cut said *"read the staged patch INSTEAD OF running `git
diff`"* and over-suppressed: total survey bash calls fell **848 → 399** while the
eliminated range re-derivation accounts for only ~276 of it — ~170 greps,
whole-file reads and reference traces went with it, and internal recall fell
**21/25 → 12/25**. Access never changed (the staged diff sits INSIDE the
checkout); the framing narrowed the behaviour. Three
states, three paragraphs, and the section is **never silently omitted**: an
absent section reads to a survey as *"this deployment has no staged diff"*, which
is the *we could not look* / *we looked and it is clean* conflation everything
else here is built against. Every path it prints is **checkout-relative**, and
that is measured rather than stylistic — across three stored runs, 98 of 98
relative first-turn reads from a survey branch resolved and **0 of 27**
workspace-root-absolute ones did, because the only absolute path a branch holds
is its skill bundle, one directory ABOVE the checkout.

Opt-in, like `--stage` and for the same reason: this is one of the few things
here that touches the repository under review, and `pr-review.yaml`'s `facts`
phase is where the flag belongs — on the same invocation that resolved the base.

### `prepare` — the one command that WRITES to the tree

`src/prepare.ts`. It is not an extractor: it emits no envelope, resolves no
tier, takes no `--base`, and makes no claim about a commit range. It installs
dependencies when they are absent, optionally typechecks, optionally produces a
coverage artifact, and writes `.lastlight/pr-review/probes/env.json` — validated
against `ProbeEnvSchema`, so a downstream phase reads a field rather than
grepping stdout.

It lives here rather than at the `/opt/lastlight/code-facts/bin/prepare-tree.sh`
path WP4 originally spelled, because **nothing installs that path** and the eval
harness runs `--sandbox none` on the host where `/opt/lastlight/` does not
exist. As a subcommand it resolves through §D1's order like everything else.

Four things about it that are decisions, not implementation detail:

- **It is not a second CI.** `checksState` / `ciSection` are already in the run
  context; re-deriving red/green here duplicates a matrix build on one machine
  (locked decision 11). What execution buys is a *probe*, and a probe needs an
  install, not a test run.
- **Lifecycle scripts are OFF by default**, and this is the one cost WP4 never
  priced. An install runs `postinstall` from a **pull request head** — code the
  PR author wrote, on the operator's machine — and `pr-review`'s workspace has
  never installed anything, so this phase is the first thing that could. Neither
  reason to install needs the scripts: a package-extending `tsconfig` resolves
  off files. `--lifecycle-scripts` opts in, and `env.json` records which it was.
  "Scripts off" means **no repository-supplied code runs in the install**, which
  takes more than the scripts flag: pnpm gets `--ignore-pnpmfile` and
  `--config.manage-package-manager-versions=false`; yarn gets
  `--ignore-scripts` (yarn 1) or `--mode=skip-build` (berry, chosen only when
  `packageManager` pins `yarn@2+`) — measured: neither `YARN_ENABLE_SCRIPTS`
  nor `npm_config_ignore_scripts` stops the root package's own `postinstall`
  on either major — plus `YARN_IGNORE_PATH=1` against a repo `yarnPath` /
  `yarn-path`; a `.yarnrc.yml` that declares `plugins:` is refused outright
  (`install: "failed"`, said in `degraded[]`), since nothing turns plugin
  loading off. The file is PARSED as YAML (`yarnrcPluginsReason`), never
  matched line by line, so a flow mapping or a quoted/escaped key cannot hide
  the list; a file this parse might read differently from yarn (legacy
  header, parse error, duplicate key, anchor/alias/merge key, a non-scalar
  mapping key, non-mapping top level) refuses too. The environment also overrides the `.npmrc` keys that run code
  (`git`, `script-shell`, `node-options`; npm and pnpm rank `npm_config_*`
  above a project `.npmrc`) and sets `COREPACK_ENV_FILE=0` +
  `COREPACK_ENABLE_UNSAFE_CUSTOM_URLS=0`, because corepack otherwise reads
  `COREPACK_*` keys from a repo's `.corepack.env`. `--typecheck` runs the
  compiler this package ships (`compilerPaths()`, resolved from this module)
  over the tree's `tsconfig.json`, never one out of the tree, and says so in
  `degraded[]` (its diagnostics may differ from the repo's pinned
  `typescript`). The tree's own `node_modules/typescript` runs only with
  `--trust-tree` (`trustTree`: a head pushed by someone with write access to the
  base repository — never a fork), and never while
  `LASTLIGHT_FACTS_UNTRUSTED_TREE=1` is set. No compiler at all is
  `typecheck: "unavailable"`, never `clean`.
- **`--coverage` runs the repo's test suite**, which is the wall-clock item §D13
  deleted with `suite`. It is opt-in, it takes only a command the repo itself
  named (a `coverage` / `test:coverage` script, or `--coverage-cmd`), and it
  never guesses — because after a guessed fifteen-minute run that produced
  nothing, *"no command"* and *"no artifact"* would be the same row. A **red**
  suite still counts: coverage needs no green baseline, which is the whole
  reason it replaced `mutants`.
- **Every step distinguishes "could not" from "found nothing".** `typecheck`
  is `unavailable` — never `clean` — when there is no compiler or no root
  tsconfig; `coverage` is `absent` when a command ran and produced no readable
  report, which is what stands between the `tests` family and *"well tested"*.
  `installed` is read off the filesystem at the end rather than inferred from an
  exit code, because a failed install can leave a partial tree and
  `already-present` and `installed` are the same answer to the only question a
  later phase has.

**And it re-arms the memory question.** `facts` inherits whatever tree this
leaves — on every re-review too, since the cross-run refresh is deliberately
`git clean -fdx -e node_modules`. Peak RSS on an installed tree is **unmeasured**
for the tsgo engine (the compiler is a child process), so none of the older
figures in the plan transfer. The shell-level catch is not optional.

### `discharge` — the survey's gate, and the field the contract had no room for

`src/discharge.ts`, WP3. It is each `survey` branch's `until_bash`, so exit 0
closes that branch's loop and non-zero means iterate — the same contract as
`probes` and `findings`, and not wrapped by `--never-fail` for the same reason.
It reads `obligations.json` and `hypotheses/<family>.jsonl` and answers one
question: **did every obligation this family owns get a recorded discharge —
`QUOTE`, `ABSENT`, `PARTIAL` or `PROBE`?**

What it replaces is `test -s .lastlight/pr-review/hypotheses/<family>.jsonl`,
which **one line of any content passes**. Measured on
`prreview__skillspro-1587-r1` against 31 obligations: `state.jsonl` was a single
line listing ten obligation ids and discharging none of them, `security.jsonl`
one free-form line citing no obligation at all against three, `enforcement.jsonl`
nine rows against thirteen — and the gate passed all of them. Identical
obligation sets then produced 18 hypotheses on one run and 43 on the next. The
floor was one line; it should be N discharges. Same shape as the conservation
gate that passed falsely and the model-minted ids that collided: **an
instruction is not a mechanism.**

It reads through `src/hypotheses.ts`, exactly as `findings` and `probes` do, so
no two gates can disagree about which rows exist or which family a row belongs
to (the FILENAME's, never the row's self-report). A row may discharge one
obligation (`{"obligation": "O-014", "discharge": "ABSENT"}`) or several
(`{"obligations": [{"id": "O-014", "status": "QUOTE"}]}` — the shape a survey
chose on its own); the prose is never read, because scanning a `claim` string
for `O-014` would restore *"one line of any content passes"* through the back
door.

`null` ≠ `[]`, three ways, and the exit codes carry the distinction: **no file**
is *nobody looked* (exit 2, nothing to grade); an **empty file** is *looked,
recorded nothing* (exit 3 when anything is outstanding); a family marked **NOT
MEASURED** in `obligations.json` passes, with a note saying why, because failing
a family for the absence of the thing it audits is how a gate takes a run down.
A family with zero obligations passes too. Any non-zero means *iterate again* —
the 2/3 split is for the human reading the phase log, not two instructions.

Four decisions that are decisions:

- **With no readable `obligations.json` it DEGRADES to the `test -s` floor it
  replaces** — one parsed row passes — and says in its output that it graded
  nothing. `pr-review.yaml` runs `seed … || true` and a `coverage: "none"`
  envelope writes no document at all, so a gate demanding one would be
  unsatisfiable by the agent. That is WP3's original `$LL_FAMILY` bug exactly (a
  gate testing `hypotheses/.jsonl`, failing forever, burning every iteration),
  and it is the failure mode this file guards hardest against.
- **It degrades the same way on `contract: "minimal"`, and it is the same rule:
  never grade a contract the block did not ask for.** `seed --contract minimal`
  (`review.analysis.obligationContract`) renders the pre-2026-08-23 block — no
  `discharge` field on the prescribed row, no id checklist, no exemplar — as the
  CONTROL for that day's result. Measured compliance under exactly that block was
  **0/31, 0/34, 0/40**, so grading it would fail every family of every run over a
  field nobody was told to write. The mode is stamped into `obligations.json` by
  the seeder, so the block, the gate and the artifact read ONE field; a
  render-time flag would have let the first two disagree. `--ledger` says NOT
  APPLICABLE rather than reciting a contract the run never issued, and
  `renderDischargeCheck` suppresses the per-obligation todo list, whose detail
  line is imperative and would read as the failure the note is denying.
- **An unknown `--family` is the opposite case and stays fatal.** Nothing an
  agent writes can fix a misspelled or unset flag, so it breaks loudly at the
  wiring. An empty `--family` is refused at the CLI door.
- **The code is read case-insensitively, and `discharge` is accepted beside
  `status`.** A survey already wrote `status` unprompted; refusing a spelling
  the model reached for buys nothing but an iteration. The collision this
  creates is with the obligation's OWN `discharge: quote | probe | either`
  requirement field — which is why `seed-render.ts` now prints that field as
  **`expects:`**. The row's `discharge` is an ANSWER (one of the four codes);
  the obligation's is a REQUIREMENT (what it is *likely* answerable by), and
  `either` is not one of the four, so a model copying the label it just read
  landed `bad-code` and could not satisfy the gate however many iterations it
  spent. One word of separation removes that.
- **`--ledger` always exits 0.** Same reading, opposite audience: the gate
  answers the harness (*may the loop stop?*) with an exit code; the ledger
  answers the SURVEY (*what must I still answer?*) with a `[x]`/`[ ]` checklist
  of every obligation and its question, and inside an agent's own bash tool the
  gate's non-zero would read as a tool failure. Nothing in it is capped — a
  truncated checklist reproduces the omission it exists to prevent — and the
  outstanding list wraps.

The **gate command** does one write before grading, and it is not a
verdict: `normalizeFamilyIds` (`hypotheses.ts`) writes each row's canonical id
into its `id`, keeping the survey's own label as `declared_id`, so the raw file
and every reader agree on one id scheme (issue #405 — surveys label a
placeholder row `-000`, which put every label one below its canonical id and
sent an adjudicator's hand-written self-check "correcting" its citations into
collisions). Byte-preserving and idempotent; `--ledger` never writes.
`--ungraded` (the `spec` family, whose obligations are not in `obligations.json`) is that
rewrite plus the non-empty-file floor.

The check itself is **pure**: it reads two artifacts and writes nothing. There is no
`--repair` analogue here and there must not be — a machine that manufactured
discharges would be inventing the exact evidence the pipeline exists to demand,
and a survey's §D12 floor is the loop's own `max_iterations`. What it
deliberately does not do: read a quote, resolve a `path:line`, judge a claim, or
check that an `ABSENT` really is absent. It checks that the work was *recorded*,
per obligation.

The other half of the fix is in `src/seed-render.ts`, because the contract and
the mechanism must not be separable: the block's prescribed row shape now
carries `discharge` (and `failureScenario`), lists **every** id that needs one
(wrapped, never truncated), points the survey at `discharge --ledger`, and ends
with **one worked exemplar** — a real `PARTIAL` row from a real run, chosen
because the measured run discharged that obligation `QUOTE` against a line that
merely *mentions* the constant, looked perfectly discharged, and reported
nothing. `renderFamilyBlock` also never returns `""` any more: every seedable
family always gets a block, so a **missing** file means the seeder failed rather
than being confused with "nothing to say" or "the consumer looked in the wrong
place". `tests/seed-render.test.ts` parses the rendered exemplar back out and
feeds it to `checkDischarge`, so the emitted shape cannot drift out of the
gate's reading.

#### And then recall went to zero — `seed --contract full|minimal`

On the same comparator case (`prreview__skillspro-1587-r2`, `--repeats 3`) that
change took discharge compliance 0/33 → **33/33** *and* the union of matched gold
**4-of-5 → 0-of-5**, three repeats running, with half to two thirds of every
hypothesis becoming a *clean quote* — `QUOTE` with `failureScenario: null`, "I
found the line and it is fine" (23, 25 and 30 clean of 45, 48 and 46). Two
variables moved in one commit and the run cannot separate them: the obligations
may ask the **wrong question**, and making a wrong question mandatory turns
hunting into checklist-clearing (C1); and/or **reliable seeding itself suppresses
discovery** (C2 — the same commit stopped ~24% of survey branches losing their
seed entirely).

So both blocks live in `seed-render.ts`, selected by
`ObligationsDocument.contract` and driven by `review.analysis.obligationContract`
→ `lastlight-facts seed --contract`. `full` is the default and is byte-identical;
`minimal` is this file's block exactly as it stood at `5fa06da1^`, restored from
the diff rather than reimagined. Two deliberate exceptions, each named at its
site: the **never-empty rule holds under both**, because it is the DELIVERY half
of that commit and the control exists to hold delivery constant while the
question changes; and the per-obligation label goes back to `discharge:` under
`minimal`, because the `expects:` rename closes a trap that needs a row-level
`discharge` field to spring and `minimal`'s row has none.
`apps/server/src/engine/review-spec.ts` mirrors the same switch so the sixth
(`spec`) axis moves with its five siblings — as the same four removals, **not**
as a revert of that file to its own pre-change text, which carried `N/A` and no
row shape at all and would have corrupted the instrument rather than the
variable. `review-spec.test.ts` pins the two renderers against each other under
**both** contracts.

Two things that are true and are not obvious. **`minimal` is not "no discharge
contract"** — the four codes and *"Reading a file is not a discharge"* predate
the bug; what `minimal` removes is the three lines that made a code
*recordable*, which is why compliance measured zero under it. And **`--contract`
is refused rather than defaulted on an unrecognised value**: a typo'd control arm
that fell back to `full` would run, produce a number, and report it for an
experiment that never happened, which nothing downstream could detect.

#### `seed --mint` — the two D2 rules for defects the original rules cannot see

Every original minting rule requires references **outside** the diff, so a
defect wholly inside a new hunk is invisible to all four (the D2 finding:
`1667`'s `strictDryRun`, declared and solely referenced inside the diff, minted
nothing across five arms). `--mint <spec>` is a comma-list enabling two
additional rules, both **off when the flag is absent**:

- **`all-in-diff`** — `seedAllInDiff`: a `contract`-family obligation for a
  changed **runtime** symbol (`function|method|variable|class`; a pure type has
  no runtime line a caller can be surprised by) whose every reference is also
  inside the diff. The predicate compares the **uncapped counts**
  (`referencesInDiff === referenceCount`), never the capped `references[]`
  array, where `.every(r => r.inDiff)` can be vacuously true. Candidates are
  the in-diff reference sites; rank base `ALL_IN_DIFF_WEIGHT = 45` sits below
  `state` so these rank last inside the `contract` family and its ceiling
  truncates them first, auditable in `dropped[]`.
- **`registrations`** — `seedRegistrations`: a `security`-family obligation
  ordering the route/hook registrations a symbol makes, from the
  `registrations` fact (**tier-1 tsgo only**; tier 2 writes `null` = nobody
  looked, and `null ≠ []` as everywhere in this package). The extractor is
  deliberately conservative: `addHook`/`on`-style needs a string-literal arg,
  route verbs need a `/`-prefixed literal path, so `map.get("x")` and
  `emitter.on(handler)` never mint. Module-level registrations outside any
  declaration attach to no symbol — a known, documented limitation.

Like `--contract`, an unknown token is **refused (exit 2), never defaulted**,
and what was asked is stamped into the document (`minting: {allInDiff,
registrations}`) so an artifact read months later answers "which arm produced
this". Both rules widen GENERATION — the direction that has bought recall
before (locked decision 2) — and neither touches `seed-render.ts`.

#### Per-family ceilings — a pooled budget is a budget the loudest family eats

Truncation is **per family**, and `--max-obligations` is only the total
backstop over it:

| family | ceiling |
|---|---|
| `contract` | 12 |
| `enforcement` | 12 |
| `state` | 8 |
| `security` | 8 |
| `tests` | 8 |
| **`--max-obligations` (`review.analysis.maxObligations`)** | **48 — their sum** |

`FAMILY_CAPS` in `src/seed.ts`. Each family keeps its own obligations in the
existing global-rank order, truncated at its own ceiling; the backstop is
applied afterwards and drops the lowest-ranked across families only if the
post-cap total still exceeds it. At the shipped default it **cannot bind**, and
that is the point of the number — raising one ceiling stays a bounded act
instead of an unbounded one.

What a single pool did wrong, measured across the eight gate cases: `contract`
minted **89** obligations while `security` minted **3**, and 35 obligations went
into `dropped[]` carrying the words *"These are NOT 'checked'"* — so a family's
questions went unasked because a **different** family had a lot to say, which is
not what a ranking is supposed to mean. Two of `1667`'s five gold findings are
security-family.

`FAMILY_FLOOR = 5` / `applyFamilyFloors` was the first attempt and is
**superseded**: a reserve still competes inside one budget, so it displaced
`contract` slots on exactly the heavy-mint cases, and it is a suspect in the
recall regression measured after it landed. Two things make ceilings the right
shape rather than a bigger floor:

- **The cost is PER BRANCH, not per document.** Each family's obligations feed
  exactly one survey branch, so a pooled cap bounds the *sum* while the thing
  that actually costs money and context is the fattest single branch. A ceiling
  bounds that directly; a pool never did.
- **Cross-family ranking prices incommensurable things against each other.** A
  `contract` rank of 91 and a `security` rank of 41 are two points on a
  mechanism-CLASS ordering, not on one scale. Ranking *within* a family is
  meaningful; subtracting one family's questions from another's on the strength
  of those numbers is arithmetic nobody has evidence for.

Four properties, each pinned by `tests/seed.test.ts`:

- **A family's excess costs only that family.** `contract` 89 + `security` 3
  → 12 and 3. The same `security` count survives whether its neighbour minted 4
  or 400 — structural, not arbitrated.
- **An under-cap family is untouched.** No slot is reserved from anyone, so a
  family minting two gets two and gives up nothing.
- **Deterministic, and the document stays in rank order.** One pass over the
  globally-ranked list keeping each family's first `cap` entries, so the
  survivors come back in that same global order and one input yields a
  byte-identical document. The order lives in the ARRAY (and `rank`), never
  in the id: an obligation's id is `O-` + a 6-hex hash of what it is — family,
  the introducing site's path and quoted source (not its line), and its
  evidence types — with `-2`, `-3`… for a repeat (`assignObligationIds`). It
  used to be `O-<rank position>`, and since the id is printed in every survey
  request, one newly-minted obligation renumbered every one below it and busted
  the reply cache for units whose code had not changed.
- **The backstop binds only after the ceilings**, taking the lowest-ranked
  across families — the one place cross-family ranking still decides anything.

Nothing here is tuned; when a ceiling is measured to bind on something that
converts, this is the table that moves. The truncation is still counted once per
dropped obligation in `dropped[]` — **one reason per family**, naming that
family's ceiling, plus one for the backstop, so a reader comparing two families'
counts can tell *"little to say"* from *"truncated at its own ceiling"* — and the
coverage set is still sealed before any model call.

The sixth family, `spec`, has the same shape under a different owner: it is
seeded harness-side by WP0's `review-spec.ts` under its own
`review.analysis.maxSpecObligations`, and it is deliberately not in this table
because this package cannot see the PR body or the linked issue it comes from.

### `findings` — conservation, and the floor that makes it a mechanism

`src/findings.ts`, WP6c. Only `--repair` remains — the `reconcile` phase's
model-free floor under `site-finalize`. The grading gate described below was the
removed adjudicate phase's `until_bash`; the conservation rules it enforced are
what `--repair` still restores.

#### Identity is assigned at ingest, not minted by the model

`src/hypotheses.ts` is the one reader `findings`, `probes` and `sites` all go
through, so no two gates can disagree about which claims exist. Every row gets
**`<family>-NNN`** — the family from the FILENAME, the ordinal from its position
in an append-only file. Both halves were bought with a measurement on the first
real run (`prreview__skillspro-1587-r1`, 30 hypotheses, six families):

- **Collision.** `contract.jsonl` minted `H-001..H-005` and `security.jsonl`
  independently minted `H-001..H-003`. The old reader keyed a flat map on the
  string with first-write-wins, so the three security claims were **discarded on
  read**, and the gate reported `5/5 accounted for` and exited 0 while three
  hypotheses had never been adjudicated. **A gate that passes falsely is worse
  than no gate** — it converts an omission into a green light.
- **Absence.** Only **8 of 30** rows carried an `id` at all; the rest were
  free-form (`{claim, obligations}`, `{claim, producer_side, consumer_side}`, …).
  Conservation saw only the compliant subset, so **22 of 30 real claims were
  structurally invisible** — including every hypothesis about a gold finding that
  run missed. `probes` had the same hole from the other side: it gated on
  `typeof row.id === "string"`, which silently excused a free-form row from ever
  needing a probe, Criticals included.

Compliance was 27% on that run and reportedly 100% on the one before, which is
the tell: **an instruction is not a mechanism**, the same lesson §D11 records
about conservation itself. A model-minted id is still honoured, as an **alias** —
but only when unambiguous. An id two families minted resolves to NEITHER and is
reported as `ambiguous`, naming both claimants, because crediting whichever file
sorted first is precisely the silent mis-attribution above. Canonical ids always
beat aliases, so a row declaring `contract-001` from third position cannot
capture citations meant for the real first row.

Replayed against that run's kept workspace: `5/5 accounted for, exit 0` became
`2/30, exit 3` with the three collisions named — and `--repair` conserves all 30
across all six families.

It enforces one property: **every hypothesis id across `hypotheses/*.jsonl`
appears in `findings.json` with exactly one disposition** — carried by a finding
(`findings[].hypotheses[]`) or deleted by a `dropped[]` entry whose `refutedBy`
names a probe transcript **that exists on disk**. In neither list fails; in both
fails; a cited id no `.jsonl` ever declared fails *distinctly*, because
inventing provenance and losing it read the opposite way.

**Why it is a gate and not an instruction.** §D11 is blunt: an adjudicator
reading 30 hypotheses and writing 6 findings *"would have passed every gate in
this plan"* — which is v2, which worked mechanically and cost recall anyway
(micro-recall 1/25 → 2/25, precision canary regressed, cost 2.4×; BitsAI-CR
reproduced the trade independently at 54.5 → 67.1 precision for 45.5 → 39.8
recall). A unit test can check the plumbing; it cannot check a model's
compliance. This makes silent omission impossible by construction. It is also
what WP8 needs: *internal recall* and the auditable `internal` tier are not
computable unless every hypothesis has a recorded disposition.

Four decisions in it that are decisions, not implementation detail:

- **`--repair` is the §D12 FLOOR, and it never deletes.** Every uncovered
  hypothesis is appended at `tier: "internal"` — recorded, never posted —
  carrying its `family`, `obligation`, `claim` (as the body), `existingCode`,
  and a `path` derived from `bothEnds.introducedAt`. Every drop whose transcript
  is missing is **un-deleted**: the entry goes and the record comes back at
  `internal`. **An unjustified deletion becomes a recorded non-deletion**, which
  is the whole asymmetry of the work package expressed as code — and it means
  the floor can never be reached by dropping everything. It rewrites the file,
  exits 0, and is idempotent. A **duplicate** is reported and left alone: the
  gate cannot know which disposition was meant, and guessing is the deletion it
  exists to prevent.
- **A finding with no `hypotheses` field fails nothing.** Those are the shipped
  reviewer's own findings, which were never hypothesis-derived. Requiring the
  field would make them unpostable — a recall loss dressed as a conservation
  win. They are counted in a note, not audited.
- **No `hypotheses/*.jsonl` at all ⇒ it passes.** The pipeline being off is not
  a finding, and this must never fail a run for the absence of the thing it
  audits. The note says so, so that pass is never read as *"the adjudication was
  complete"*. A missing or unparseable `findings.json` is the separate failure,
  and it fails — the loop should get another iteration to write one. `--repair`
  **writes one when it is MISSING over a non-empty hypothesis set** (it used
  to refuse — *"a fabricated summary is a review nobody wrote"* — which was
  right while `review` always ran). With the pipeline on, `review` is skipped
  by default and `adjudicate` is the **only** writer, so an adjudicator that
  fails, times out or never writes the file left post-review failing *"could
  not read findings"*: red run, nothing posted, per-head dedup blank, and the
  30-minute sweep re-buying the whole pipeline on the same SHA forever. The
  written document says what it is — every hypothesis at `internal` (the row
  the floor writes for an uncovered one), `event: "COMMENT"`, a summary saying
  adjudication did not complete so nothing was weighed or posted inline, and an
  `incomplete: {phase: "adjudicate", reason}` marker. It is safe in every
  workflow shape: when `review` RAN, a missing file means it failed and
  post-review (`none_failed` on `review`) does not run. **Not** invented: a
  document when there are no hypotheses (nothing to conserve; post-review then
  fails loudly as before), and an UNREADABLE file is never overwritten —
  somebody wrote it.
- **`FindingsDocumentSchema` is LOOSE at every level** (`schema.ts`). The real
  contract lives in `apps/server/skills/pr-review/references/findings-schema.md`
  and the adjudicator writes a superset — `mechanism`, `bothEnds`, `evidence`.
  A schema that stripped unknown fields would turn the floor's rewrite into
  silent data loss: the gate would delete the evidence packet in the act of
  preserving the finding. `--repair` mutates the object parsed from disk, not
  the one zod handed back, so key order survives too. `dropped[].hypothesis` is
  `optional()` for a second reason — a required one would report a missing id as
  *"unparseable document"* (a zod dump instead of the actionable line the next
  iteration needs) **and** make the floor's pre-write validation throw on a
  document it was mid-rescue. A floor that can crash is not a floor. The same
  rule made the advisory string fields (`obligation`, `path`, `title`, `body`,
  `severity`, `family`, `existingCode`, `confidence`) **`.nullish()`** on
  2026-08-25: models write literal `null` for "nobody looked" — this package's
  own convention — and `.optional()` rejected it, so six of sixteen real
  adjudications were "unreadable" to the gate on `"obligation": null` alone,
  each buying a forced extra loop iteration *plus* a silently dead repair
  (`--repair` refuses an unreadable document).
- **The `internal[]` id-list is ACCEPTED, expanded by `--repair`, and
  deliberately not advertised to the adjudicator.** A document may carry a
  top-level `internal: ["contract-001", …]`; each entry credits exactly one
  disposition through the same `creditTo` path as a finding citation
  (duplicates, ambiguous model-minted ids and fabricated provenance fail the
  gate unchanged), and `--repair` materialises every resolvable entry into a
  full internal-tier row via `internalFinding()` — running **even on a
  satisfied document**, because post-review's disposition record, the pipeline
  stats and the internal-recall judge all read full rows. An unresolvable
  entry stays in the list, reported, never silently deleted. **Do not teach a
  prompt to use it.** It was prompted once (2026-08-25) and reverted the same
  day: with bare-id filing available the adjudicator bulk-filed internal and
  stopped promoting — posted findings fell from 5-8 to 1-3 per case and
  micro-recall collapsed on the live band. The full-row cost is the friction
  that makes the model look at each claim; the code support exists so a
  document that *arrives* with the list is conserved rather than rejected
  (`tests/findings.test.ts` pins all of it).

Output is capped at 20 named ids plus a `+N more`, on both the gap list and the
repair list. It goes into an agent's context, and *"3 hypotheses unaccounted
for"* without the ids cannot be acted on by the next iteration — being acted on
is the entire point.

### `units` / `units-ingest` — the unit survey's deterministic halves

`src/units.ts`, `src/units-render.ts`, `src/unit-response.ts`,
`src/units-ingest.ts`; the design and the file contract are
[`docs/plans/pr-review-units-sites.md`](../../docs/plans/pr-review-units-sites.md). Selected by
the `review.analysis` evidence pipeline, whose only survey it is. The
pipeline is `units` (bash) → `survey-units` (core, one `completeSimple` call per
unit) → `units-ingest` (bash); it replaced the five-branch agent `survey`
fan-out.
Everything here is deterministic and testable without a model; **core only does
the model I/O**, and does not depend on this package for it.

```bash
lastlight-facts units --dir .lastlight/pr-review --repo .        # → units.json
lastlight-facts units-ingest --dir .lastlight/pr-review          # → hypotheses/*.jsonl, units/ingest.json
```

- **The text and the changed lines come from git, never the working tree.** One
  `git diff` over the merge-base range (the same private `diffRange` as
  everything else) gives changed and removed lines; every shown line is `git
  show <headSha>:<path>`. `facts.json` supplies the shas and ENRICHMENT only —
  callers (reference sites, with the calling line's text) and callees — so a
  tier-3 envelope still gets a unit for every changed line, just no neighbours.
- **A unit is the OUTERMOST function-like declaration** holding a changed or
  removal line (functions, methods, `const f = () => …`, found with ast-grep on
  the head blob); a class is not a unit, its methods are. **Python, Go and
  Java** get the same through their descriptors: `scanDeclarations` on the
  head blob, keeping `function` / `method` / `constructor` /
  `interface-method` sites (a Python function nested in another is part of
  its parent; a decorator block is part of its function), named as `facts`
  names them (`Service.run`, Go's receiver-qualified `Service.Run`). Imports
  come from the descriptor's `importKinds` (`scanImportLines` — Go's whole
  `import ( … )` block, Python's parenthesised `from x import (…)`); TS/JS
  descriptors declare none, so that path is unchanged. A file whose grammar
  did not load or did not parse is surveyed as module regions, and a
  `degraded[]` entry names it (and the grammar's reason). Changed lines no
  symbol holds go into **at most one `module` unit per file**: every such
  region in head order (±3 context lines, regions closer than 3 lines merged),
  a `⋮` elision row between them. A small changed function (≤
  `SMALL_SYMBOL_LINES` = 15, no attached obligation) is **folded** into that
  module unit as one more region, shown whole — only after attachment, and not
  when it is its file's lone candidate (folding would save nothing). Its
  callers and callees survive because neighbours are computed from the symbols
  declared inside a unit's *cores* (the owned extents — a symbol body, a
  changed-line cluster, a folded function), while the *windows* (cores plus
  context) decide what is shown and which references are "inside". Measured on
  this repo's `cef8b22a`: 51 units / 457k chars → 24 / 307k (one test file had
  gone from 7 module units + 3 one-line helper units to 1). Lockfiles,
  binaries, minified bundles and files over `MAX_SCANNED_FILE_BYTES` are listed
  in `skipped[]`. Every changed file of ANY language (a shell script, a CI
  workflow, a Dockerfile, Rust…) skipped as unreadable, binary, minified or
  oversized — decided on content the PR author writes — also lands in
  `uncovered[]` and `degraded[]`, as does any changed file with head lines that
  ended up in no unit, any file with changed lines dropped over the unit
  ceiling, every deleted file, every lockfile skipped by name, and every
  change with no hunk (a pure rename, a mode change): `coverage: "full"` means
  every changed file in git's changed list has a unit. `changedPaths` reads
  `git diff --name-status -z`, so a non-ASCII path is the raw path, the same
  key as the patch map. `sites --finalize` never
  APPROVEs while `uncovered[]` is non-empty, `units.json` is missing or
  unreadable, or it is empty without `nothing to survey`
  (`unitsCoverageGap`).
- **Obligations attach by anchor**: the unit whose extent holds the symbol's
  `declaredAt` (a contract delta resolves to its symbol first), else its
  `introducedAt` line, else the first unit overlapping the symbol's changed
  hunks (a class obligation lands on the changed method), else the `pr` unit —
  which shows an excerpt at each anchor. Every obligation is in exactly one
  unit, whatever the cascade below does.
- **Line tags are the contract.** `L0042+|` changed, `L0042 |` unchanged, `-|`
  removed (untagged — it does not exist at head), each block under `FILE
  <path>`. The reply's `line` must be a tag; `requestLineTags` reads them back
  OUT of the request, so the ingest judges a reply against exactly what the
  model saw, and a row's quote text is the shown line — it always resolves.
  Every rendered line passes through `oneLine` (line breaks escaped, a CRLF
  `\r` dropped), so no PR-derived value — a constant's text, a path, a
  criterion — can start a `FILE` or `L0042` line, and a tag belongs only to
  the block it sits in. `units.json` records each unit's `tagsSha256`
  (`lineTagsDigest` of `modelLineTags`, built from the model, not the text);
  ingest uses a request's tags only when they hash to it, and otherwise
  locates nothing and says so.
- **The shrink cascade** holds each request to `--max-chars` (100 000): trim
  callers/callees/imports/candidates, then drop them, then — a module unit —
  spread its regions in order over as few units as fit at full context, then
  split any one region or symbol still too long into overlapping passes (each
  obligation to the piece owning its anchor).
  Every step marks the unit `truncated` and names itself in `degraded[]`.
  `--max-units` (150) is a spend bound: past it the lowest-priority units are
  dropped by name and their obligations move to the `pr` unit. It is applied
  twice: to the drafts before the cascade, and again to what is actually
  surveyed — after the passes and the family split below, keeping one slot
  for the `pr` unit — because one oversized symbol can split into many calls.
  Core's `survey-units` also reads at most `MAX_SURVEY_UNITS` (150) units,
  whatever the document lists.
- **A large unit is surveyed once per family** (units-v6). A symbol or module
  unit owning more than `FAMILY_SPLIT_CHANGED_LINES` (40) touched lines
  (`--family-split-lines`) becomes one unit per asked family — same source,
  imports and neighbours; a request asking ONLY that family, carrying ONLY its
  obligations (spec obligations ride with the `spec` sibling) and taking only
  its defects. Ids `<parent id>-<family>` (inside core's `SAFE_UNIT_ID`), with
  `family` + `splitOf` on the unit; every obligation still lands exactly once;
  the `pr` unit never splits; `--max-units` bounds the units after the split
  too (see above).
  Measured reason: the v5 replay audit (Haiku 4.5, 8 cases × 2 arms, 3/50 gold)
  had defects/unit flat at 0.31–0.41 whatever the size and 81% of 100+-line
  units answering `[]`.
- **Deterministic, and the ids are IDENTITIES, not positions**: units ordered
  by file then line; a unit's id is `u-` + a 6-hex hash of its re-review `key`
  (`unitBaseIds`), `-p<n>` for pass `n` of a split unit, `-<family>` for a
  family sibling (`x2`… / `-d2` only on a hash or identity collision). The id
  is printed in the request and the survey's reply cache keys on the request's
  hash, so positional `u-NNN` made one new unit early in file order renumber
  every unit after it — measured on nearform/unwind-next#15's re-review, 205
  of 214 units re-asked with ten files changed. A unit's obligations render in
  id order, so a re-rank never reorders a request either.
  `requestSha256` = sha256 of the request, and no sha or timestamp inside a
  request, so an unchanged unit renders byte-identically across pushes.
  `UNITS_PROMPT_VERSION` (now `units-v7`: breadth — every defect a changed
  line causes or makes reachable, only the NOT FINDINGS categories kept out,
  no bar, no count prior — plus v6's verdict claims, required consequence and
  family split) is bumped whenever the rendering changes.
- **Shared prefix first — for the provider's prefix cache.** `request` =
  `UNITS_SHARED_PREFIX` + the unit-specific part. The prefix (~7.4k chars: task,
  line-tag legend, the ALWAYS-asked families, NOT FINDINGS, evidence record,
  response shape, generic rules, ending `=== THIS UNIT ===`) carries **no** unit
  id, count, file or per-unit family subset, so it is byte-identical across
  every unit of every run; `units.json` records it as `sharedPrefix` +
  `sharedPrefixSha256`. Anything that varies by unit goes AFTER the separator —
  including a conditional family (`tests`, asked only with a `tests`
  obligation). The prefix holds no `L<n>` tag or `FILE` header, so
  `requestLineTags` reads only the unit's part. `tests/units.test.ts` pins all
  of it.
- **An answer's claim is a verdict, and "no control" owes a consequence.** The
  request asks for the model's own verdict sentence (never the obligation
  restated) and a non-null `consequence` whenever `control_site` is `none` or
  the control is advisory/bypassable. Ingest checks the checkable half: an
  entry with no holding control (`control_site` none/unknown or `authority:
  "advisory"`) and a null consequence is listed in the unit's
  `consequenceGaps` with a warning in `units/ingest.json` — the row is written
  as the model wrote it (conservation holds, nothing derived moves). v5 audit:
  48% of 482 answers restated the question, 89% had a null consequence, 198
  with `control_site: "none"`.
- **Unprompted `code_change` defects are demoted IN CODE, by the typed
  field** (units-v7). A defect entry (not an obligation answer) whose
  `evidence.trigger` is `code_change` is not written to `hypotheses/`; it is
  recorded in full (label, family, claim, file, line, evidence, `reason:
  "code_change"`) in the unit's `demoted` list in `units/ingest.json`, with a
  document-level `demotedCount`. An obligation's answer is **never** demoted —
  every obligation still gets exactly one row, whatever its trigger — and no
  prose or regex filter exists. Measured reason (8 skillspro cases × 2 arms,
  50 gold): v1 ("over-produce") credited 11/50; 320 of its 764 unprompted
  defects were `code_change` and none was credited, while the input/state/
  unknown defects carried 8. v4–v6's DEFECT BAR asked the model to hold such
  defects back and credited gold fell to 6, 3, then 5–6 — breadth drives
  recall, so the request asks for everything and ingest removes the one
  typed noise class.
- **The reply carries no `severity`, no `needsProbe`, no discharge code** —
  `UnitResponseBodySchema` is `{unitId, answers[], defects[]}`, each entry
  `{obligation?, family, claim, file?, line, evidence}` with the survey-pass
  evidence record typed strictly. The row's `discharge` is
  `deriveVerdict(evidence).discharge`.
- **Nothing is silently dropped.** A missing, `ok: false`, stale (its
  `requestSha256` is not the unit's) or unparseable reply, an invalid entry,
  or an obligation the reply skipped each still yields a row: `discharge:
  "PROBE"`, the claim saying the survey could not answer it (keeping whatever
  the model did write), and evidence with `control_site: "unknown"` — a value
  no model is offered — which derives to a probe at `Minor`. An invalid line
  keeps the row and loses only its location. A measured family with no
  obligation gets one placeholder row saying what happened (no hypothesis, or
  could not look), so its gate never reads "surveyed nothing". Then every
  family's `discharge` gate runs over the ingested set and lands in
  `units/ingest.json`.
- **Spec obligations come from `spec-obligations.json`** — core's
  `SpecObligationSet` (`review-spec.ts`), written before `units` runs
  (`--spec <file>`, default `<dir>/spec-obligations.json`). Each attaches to
  ONE unit: the first candidate FILE (best match first) that has any unit,
  and within it the unit holding the most touched lines (ties → earliest);
  no candidate with a unit ⇒ the `pr` unit. One unit, never several, because
  every obligation is asked exactly once. They render under OBLIGATIONS as
  `S-n · family spec · asked in <source>` with the criterion, the candidate
  files and the question; `units.json` records them as `specObligations`, and
  ingest resolves `S-n` against THAT list (not the file) — what the model was
  asked. Answers become `hypotheses/spec.jsonl` rows in the agent spec
  survey's shape: `obligation: "S-n"`, `bothEnds.introducedAt` = the source
  (`issue #12` / `the PR body`), and a `path`. An absent file is still a
  `degraded[]` entry (so `units` exits 3 then); a malformed one — bad JSON,
  wrong shape, repeated ids — is a `degraded[]` entry and no spec obligation,
  never a crash. `discharge --family spec` stays `--ungraded`: graded, it
  would read `obligations.json`, where `spec` is NOT MEASURED, and grade
  nothing.
- **The reply rule is ONE rule, shared with core.** `findUnitObject(raw,
  unitId)` finds the reply (every balanced top-level `{…}` span, string-aware,
  an unclosed `{` skipped and scanning continued, fence bodies too; the first
  whose `unitId` matches, else one level of nesting) and
  `isUsableUnitReply(obj, unitId)` accepts it (`unitId` matches, `answers` and
  `defects` are arrays). The `survey-units` handler applies the same two
  before calling a unit `ok` and caching it, and its test copies
  `tests/unit-reply.test.ts`'s case table verbatim — a reading the handler
  cached that ingest calls `invalid` would be wrong forever.
- **An unanswered row declares `needsProbe: true`** — the only row ingest
  stamps it on (missing / failed / stale / invalid unit, or an obligation a
  partial reply skipped or garbled, or one no unit carried). `requiresProbe`
  reads the raw field (or a Critical), never the derivation, and unknown
  evidence derives to Minor, so without the stamp `falsify` owed no verdict on
  the rows that most need one. `requiresProbe` itself is untouched — deriving
  there would move the agent-survey baseline mid-experiment.
- **The shell fallback document validates.** `pr-review.yaml`'s `fallback()`
  prints `baseSha`/`promptVersion`/`responseSchema: null` and no `skipped` /
  `sharedPrefix`; `UnitsDocumentSchema` accepts exactly that for a
  `coverage: "none"` document with empty `units` (`FallbackUnitsDocumentSchema`,
  built by `fallbackUnitsDocument(reason, headSha)`), and requires every field
  otherwise. Ingest reads an empty document as `unitsState: "not-surveyed"`
  (nobody looked — reason propagated, exit 3) unless its reason starts with
  `NOTHING_TO_SURVEY` (`"nothing-to-survey"`, a clean answer).
- Exit codes: `units` 0 full or nothing to survey (`coverage: "none"`, said
  why), 3 degraded, 2 missing input (a `coverage: "none"` document is still
  written); `units-ingest` 0 all answered and every gate passes, 3 otherwise
  (rows still written), 2 unreadable `units.json` (rows still written for every
  obligation). `--never-fail` flattens both to 0, like every deterministic
  phase.

### `probe-plan` — which rows `falsify` owes, decided in code

`src/probe-plan.ts`. The decision used to live in the falsify prompt — *probe
every row with `"needsProbe": true` and every row with `"severity": "Critical"`*
— and a unit-survey row never carries a `severity` field: it is DERIVED
(`severityOf`, `survey-verdict.ts`). The gate derives it and the prompt could
not, so measured 2026-09-27 the gate owed 21 rows on `1587-r1` and falsify wrote
one verdict.

- **The owed set is the gate's.** `requiresProbe` (a derived Critical, or a raw
  `needsProbe: true`) over every row, then ranked on the evidence record only —
  Critical first, then a survey's own ask, then discharge `ABSENT` > `PARTIAL` >
  `QUOTE`, then declaration order — and cut at `--max-probes`
  (`review.analysis.maxProbes`, `null` = no cap). A deterministic tiebreak, not
  a quality model; the micro-falsify eval is what should move the cap.
- **One list, two readers.** `probes/plan.md` (the selected records, verbatim,
  in rank order) is what falsify reads; `probes/plan.json` is what the `probes`
  gate owes — exactly `selected`, so it cannot owe a row the agent was never
  shown.
- **No plan ⇒ the old owed set.** `checkProbes` falls back to `requiresProbe`
  over every row (an older workflow, a replayed workspace), which is why the
  phase runs `--never-fail`: a failure costs the cap, never a probe. Exit 0 =
  plan written, 2 = it could not be.

### `clusterSites` — rows grouped into sites (library only)

`src/site-cluster.ts`. The proposed replacement for row-level admission
(`docs/plans/pr-review-units-sites.md`): a site is a run of rows in one file
whose anchor lines sit within `window` (default 20) of their neighbour, single
linkage, **across families**; ranked by support (rows in the site), then
strongest derived severity, then declaration order. The anchor is a row's first
quote with a path and line, else `bothEnds.introducedAt` — never claim prose.
An unanchored row is its own site; every row lands in exactly one.

- **Why support, why across families.** The $0 screen
  (`apps/evals/scripts/cluster-screen.ts`, 16 fixtures, 14 gold) at ±20: 0 gold
  collisions, 9 / 12 of 14 gold in each case's top 5 / 10 sites, against 7 of
  14 kept by `top:40`. Splitting by family (`byFamily`, kept as the ablation)
  halves it; severity-first is worse because unit-survey severity is nearly
  flat.
- **A low rank is not a deletion.** Both gold outside the top 20 are lone rows —
  the cost of any vote.
- **`planProbeSites`** turns sites into a falsify plan: the top `topSites`
  sites by support, then every row `planProbes` (capped at `maxProbes`) selects
  that no top site holds, as a single-row site (`origin: "owed"`) — which keeps
  today's Critical / survey-asked probes and is the only way a lone row reaches
  the oracle. Every row is in at most one site, so sites can run in parallel
  with one verdict writer per row. Each site carries its own `ProbePlan`
  (rows the gate would not owe get reason `site`); `union` is what the gate
  checks. `renderProbePlan(plan, set, site)` opens a per-site `plan.md` with
  the site and the ask to label rows with a `claim`; `writeProbePlanFiles`
  writes any prepared plan.
- **`planProbeSites` is not wired in**: no CLI verb, no phase. Measured through
  `micro-falsify --plan sites:<k>`. `clusterSites` itself IS wired — through
  `sites --plan` (below), with `voters: "unit"`, `maxSpan: 60` and test-file
  sites demoted.

**Options from the paid site pilot** (all off by default, so the screen numbers
above still describe the default plan; `planProbeSites` takes the same ones):

- **`voters: "row" | "unit"`** (default `"row"`). Votes echo — 12 rows from one
  unit in one pilot site, and a family-split unit re-reads the same lines up to
  six times. Every `Site` now carries `voters` (distinct voters) beside
  `support` (rows); `"unit"` ranks on voters, then rows, then severity, then
  declaration order. Distinct voters ranked about as well (8.7 vs 9 of 14 gold
  in the top 5) and cannot be inflated by one chatty unit. A voter is a row's
  `unitId`; pass `units` (`units.json`'s `{ id, splitOf }`) to collapse split
  siblings to their `splitOf` — rows carry only `unitId`, and the
  `<splitOf>-<family>` id format is deliberately not parsed. A row with no
  `unitId` is its own voter.
- **`maxSpan`** (default `null`). Single linkage chains: the pilot's `site-001`
  ran lines 1–125 of one file on 38 rows. A run whose span (last − first line)
  would pass `maxSpan` starts a new site.
- **`skipPath`** (e.g. `isTestPath` from `project.ts`, the per-language
  test-file heuristic). 3 of the pilot's top 10 sites were `*.test.ts` files.
  Skipped rows form no site and are listed in `SitePlan.skipped`, so
  `sites` ∪ `skipped` still holds every row once. In `planProbeSites` a skipped
  row that `planProbes` owes still gets its own `owed` site — skipping changes
  ranking, never drops a Critical.
- **`demotePath`** (the `sites` engine passes `isTestPath`). A matching site
  still forms but ranks after every other site, in its own vote order; a site
  never spans files, so it is wholly demoted or not. It replaced `skipPath` in
  `sites --plan` (2026-09-29): at a fixed cap, test sites ranked with the rest
  displaced better ones (H3 audit: top 5 + tests 15 gold-mapped rows in a site,
  tests skipped 16), but skipping them left slots empty on a PR with few sites
  and lost the gold Martian files against test code. Demoted, they take only
  free slots, so coverage cannot fall below the skip plan's.

**Per-site investigator inputs.** Rows only choose WHICH sites to look at; the
investigator gets the site plus short leads and writes the findings.

- **`siteLeads(site, set)`** → `{ leads, withoutSubject }`. One lead per
  distinct `evidence.subject` (trimmed; merged by lowercase + collapsed
  whitespace), carrying every row id and the min anchor line; ordered by rows
  desc, then line. Only the typed `evidence.subject` is read — claim prose
  echoes and would anchor the investigator on the survey's framing. Rows with
  no subject are listed in `withoutSubject`.
- **`renderSiteBrief(site, set, { leads })`** — data-only markdown: site id,
  path, line range, rows/voters, then the numbered leads
  (`subject (family, Lnn, N rows)`) or a line saying none are given. The
  prompt carries the instructions, so a with/without-leads arm differs in the
  lead list alone.

### `sites` — the sites review engine's deterministic steps

`src/site-review.ts`, exported from `index.ts`. With `review.analysis` on,
pr-review runs `site-plan` → `site-review` (a dynamic fan-out over `sites/branches.json`) → `merge` →
`select` → `site-finalize` after the unit survey — the only review engine
(docs/plans/pr-review-units-sites.md). Every step but the investigators and `select` is this
command. The rows stop being the items the review weighs and become a VOLUME
signal: where many independent units pointed is where an investigator looks.

- **`--plan`** (`site-plan`): `clusterSites` over the hypothesis rows
  (distinct-unit votes, window 20, `maxSpan` 60; test-file sites rank after
  every other site — `clusterSites`' `demotePath: isTestPath` — so they fill only
  the slots code sites leave free, counted as `testSites`), top 5 →
  `sites/plan.json`, one brief per slot, `sites/site-001.md` … (`--top`
  1–8 / `--window` override), and **`sites/branches.json`** — the
  `{ items: [{ id, pair? }] }` manifest `site-review` fans out over through
  `branches_from:`. Only sites actually formed get a slot, so there are no empty
  slots and no `empty` line. **`--pair`** puts a second investigator on every
  selected site: slot `<id>-b` (`pairSiteId`) re-briefs it, marked `pairOf` in
  the plan and `pair: true` in the manifest, which the workflow's
  `branch.model` template turns into `models.review-site-pair`; `--merge`'s
  proximity groups then propose the two investigators' duplicates. It clears
  `sites/` first. Each brief ends with the slot's assignment: the site id, the one
  file it writes (`sites/<id>.findings.jsonl`) and how many probed suspicions
  a `none` needs (`noneChecksRequired`: 1 for a site of ≤ 3 rows, else 2).
- **`--check <site-id>`** (each branch's `until_bash`): 1–3 grounded findings,
  each with `importance` `must-fix | worth-mentioning | nit`; or a `none` whose
  `checked` list carries enough suspicions each answered by an EXECUTED command
  (`isExecutionCommand` — falsify's `isReadOnlyCommand` classifier, so the two
  gates agree on what a read is); or `empty` on a slot the plan left empty.
  This gate moved here from `apps/evals/src/site-review.ts` (which re-exports
  it), so the replay and the pipeline run the same code; `requireImportance`
  is on in the pipeline and off for the replay's older prompts.
- **`--merge`** (`merge`, `output_var: siteMerge`): pools every slot's
  findings as `F1…Fn` with an excerpt, and PROPOSES cross-site duplicate
  groups (same file, lines within ±10) — it cannot decide "same defect", no
  rule reads prose. Writes `sites/merged.json` + `merged.md`; stdout is the
  select prompt's input.
- **`--check-select`** (`select`'s loop gate): conservation over
  `sites/selected.json` — every `F` id in exactly one item. A selection may
  merge and demote, never silently drop.
- **`--finalize`** (`site-finalize`): `findings.json` in the shape
  `post-review` reads — each item at its primary finding's path/line,
  `existingCode` = that line's text, severity must-fix → Important,
  worth-mentioning → Minor, a `nit` or an `alreadyRaised` item (select saw the
  point in the PR's prior discussion) filed at tier `internal`, category
  `defect` — an `alreadyRaised` must-fix still holds the APPROVE (raised is
  not answered); every hypothesis row id in `internal[]`, so `reconcile`'s
  conservation holds. A missing or invalid `selected.json` falls back to one
  item per pooled finding at the investigator's own importance, so a failed
  `select` still posts.

**Re-reviews (issue #429) — identity, risk, scope, gate, coverage.**

- `units` stamps every unit with `key` (`path::symbol`, `path::(module)`,
  `(pr)` — shared by passes and family siblings), `contentSha` (its own lines,
  never their numbers), `lineHashes`, `touched`, and a `risk` tier
  (`src/risk.ts`: `--risk-rules` first, then test paths `low`, then the
  built-in globs, then `medium`; raised at most once by a security/state
  obligation or fan-in ≥ 5). With `--prior` (default `prior-review.json` when
  present) each unit also gets a `delta` — `new` / `changed` / `affected` (a
  caller or callee sits in new/changed code) / `unchanged` — and the doc a
  `prior` stamp. No line-translation engine: identity is the key and the hash,
  so it survives a force-push.
- `sites --plan` **carries** the rows of `unchanged` units — and, on a
  re-review, rows with neither a unit nor a path (units-ingest's "no <family>
  hypothesis" placeholder, which otherwise formed a pathless site every round)
  (`SitePlan.carried`;
  `sites` ∪ `skipped` ∪ `carried` = every row) and weighs each site's vote by
  `RISK_WEIGHT` of its highest tier. Pair slots derive from primaries, so a
  carried site's pair goes with it.
- `sites --finalize` applies the gate per LINE (`anchorDelta` in
  `review-delta.ts`), not per unit: the unit delta only decides where to look.
  Measured on lastlight#424's real heads, a unit gate would have posted 12 of
  16 late Minors (new files are one module unit; fix-induced findings come
  through cross-file data flow); the line gate withholds all 16, and the lines
  it calls new per push track git's added lines. A line's hash is 132 bits of
  sha256 over its path, its trimmed text and its nearest non-trivial
  neighbours (never its number), because the line's text is the PR author's to
  choose: a crafted or copied line must not read as reviewed. `prior-review.json`
  carries `lineHashFormat: 2`; `files` without it (a ledger from before) are not
  read, so they can never match and every finding on them reads as new. It also
  writes `review-coverage.json` (`src/review-coverage.ts`). Risk globs (repo-
  settable) are matched by `globMatch` — a regex-free, segment-wise port of
  core's `generated-paths.ts`; a glob over 256 characters never matches.

Exit codes: the two gates are loop conditions — 0 satisfied, 3 iterate again,
never flattened by `--never-fail`. The three steps are 0, or 2 on a thrown
error (`--never-fail` flattens that to 0).

## `toolchain.json` — the single source of truth

Design review §D3. Three consumers: the image builds read versions and
digests from it (`sandbox-base.Dockerfile` and the agent `Dockerfile`, through
`apps/server/deploy/fetch-pinned.sh`), this package probes and **stamps** what resolved into
every envelope, and the eval preflight refuses on a mismatch.

The npm-resolved engines are deliberately **not** in it: `package.json` +
`pnpm-lock.yaml` are the stronger pin, and a second hand-maintained copy is the
drift the file exists to prevent. Their resolved versions are stamped from the
installed packages instead. **That covers the `tsgo` executable too** — it is an
npm `optionalDependency` resolved by `getExePath()` relative to the installed
`typescript` package, not a binary downloaded from a release URL, so it belongs
in the bundled-version stamp and not in `binaries` with a fabricated `sources`
entry. What it does need is the same guard WP1c wrote for the native grammars:
**probe that the executable exists and fail loud at probe time**, because the
platform package is the one thing about this compiler that a `pnpm install` on
another OS can silently omit.

Binaries resolve `LASTLIGHT_<TOOL>_BIN` → `PATH` → `/opt/lastlight/bin/<tool>`
(§D1). `resolveFactsBin()` applies the same order to this CLI, under the name
§D1 gives it: **`LASTLIGHT_FACTS_BIN`**.

A version that resolves but does not match the manifest is stamped `mismatch`,
**not** treated as failure. The point is that the deviation is recorded, so
"which toolchain produced this scorecard?" stays answerable weeks later.

**`sources` is per-platform** (`linux-x64` · `linux-arm64` · `darwin-arm64` ·
`darwin-x64`, keyed exactly as `platformKey()` derives them from
`process.platform`/`process.arch`). It was one hardcoded linux/x86 URL per tool
— in the file whose third consumer *"refuses on a mismatch, printing the
commands to fix it"*, so on darwin it printed a command that could not work, on
the package that exists precisely so a Mac at `--sandbox none` can be measured.
Both streams publish darwin builds at the pinned versions
(`opengrep_osx_arm64`, `gitleaks_8.21.2_darwin_arm64.tar.gz`) — the manifest was
the limit, not the platform. **Verify an asset name against the real release
before writing it; do not guess.** `platformKey()` returns `null` on anything
else rather than defaulting to linux, because a wrong install command is worse
than an absent one: the operator runs it and it half-works. Every stamp records
which build the host wanted (`toolchain.binaries.<tool>.platform`), and the
manifest is at **schema version 2** because of the `source` → `sources` change.

`sandbox-base.Dockerfile` selects gitleaks on `TARGETARCH`, which is also what
unbreaks an arm64 image build.

**Every image download is pinned by digest here.** `sha256.<platform>` beside
`sources` (linux rows only — no image fetches darwin) for gitleaks, opengrep and
uv, and an `image` section for what the images download that this package never
probes (fnm, Docker's apt key, the Docker CLI package version).
`apps/server/deploy/fetch-pinned.sh` reads both and fails the build on a
mismatch; the Dockerfiles read versions from this file instead of repeating them
as ARGs. Bumping a version means replacing its digests in the same edit (the
`$comment` says how).

## Rules

- **Every diff is against the MERGE BASE, never the base branch's tip.**
  `base...head`, which is what GitHub's "Files changed" tab shows. Two-dot
  additionally contains every commit that landed on the base *branch* since the
  PR forked, and the author wrote none of it. This is a PRODUCTION shape, not a
  dataset artefact: the workflow reads `pull_request.base.sha` — the tip at event
  time — so a review against a busy base branch analysed thousands of untouched
  files and generated obligations about unrelated code. Measured across the
  50-PR Martian corpus, 9 of 50 cases diverge:

  | case | `base..head` | merge base |
  |---|---|---|
  | sentry-greptile-1 | 6125 files | 3 |
  | sentry-greptile-94376 | 1281 | 7 |
  | grafana-90939 | 142 | 1 |
  | keycloak-40940 | 82 | 4 |

  That first case alone was the corpus's only >90 s run (157.9 s) and its 2.7 GB
  peak-RSS ceiling. `prepare()` resolves the fork point ONCE and threads it
  through, so the envelope's `baseSha` records the commit actually compared —
  which matters because `contracts` materialises the base worktree from it, and
  comparing against the tip rather than the fork point is precisely the asymmetry
  that produces phantom deltas. With no merge base (unrelated histories, a
  shallow clone) the run degrades with a named `degraded[]` entry rather than
  falling back silently; `tests/merge-base.test.ts` is the guard on both halves.
- **`repo` is normalised to an ABSOLUTE path on the way in**, in `runExtractor`
  and again in `loadProject`. `--repo .` used to disable tsconfig discovery
  outright: `nearestUp` guards its walk on `dir.startsWith(repo)`, and
  `join(".", "apps/server/src/x.ts")` normalises the `./` away, so
  `"apps/server/src"` does not start with `"."` and the walk never ran. Every
  changed file was filed under *"covered by no tsconfig"* and the whole diff fell
  through to the **glob** fallback — no `strict`, no `jsx`, no `paths`. Measured
  on this repo at `c8530b83`: `--repo .` reported 31 files globbed against the
  absolute spelling's 1, and that is the spelling in the example at the top of
  this file. Named in `degraded[]` throughout, so it was a coverage bug and never
  a loudness one. `tests/multi-project.test.ts` pins both halves.
- **No `console.*` outside `cli.ts`.** Every module takes
  `log: LoggerPort = noopLogger`. `cli.ts` is a terminal entry point and is the
  exception.
- **Every document validates against its zod schema before it is written**
  (`run.ts`). A document that fails its own schema throws, which the wrapper
  turns into `coverage: "none"` — better than putting a malformed obligation set
  in front of the model.
- **Fixtures are real git repos with real commits** (`tests/helpers.ts`), not
  mocks. Every claim here is a claim about what `git diff` and a type-checker
  say; mocking either would let the claim be wrong while the test passed.
- **A bound is only a guard if you also pin the number it would be WITHOUT the
  fix.** `contracts` once reported 227 deltas of which one was real, and *every
  unit test passed throughout* — because no fixture was big enough to exhibit
  any of the causes. `tests/noise-floor.test.ts` pairs each ceiling with a floor
  measured on `makeMonorepoFixture()`, a ~40-file two-package repo carrying all
  three causes at once (asymmetric tsconfig, unresolvable externals, reordered
  type text). The floors are `toBeGreaterThan`, never exact values — an exact
  number is a snapshot. `withWorktree(…, { mirrorNodeModules: false })` exists
  for exactly that: it is how the mirror's value becomes a number.
- **`null` means NOBODY LOOKED; `[]` means looked, found none.** The founding
  distinction of this package, and it was being collapsed in the three fields
  that carry it. `ConstantFact.references` is `null` on tier 2 (there IS no set
  A) and an array on tier 1; `SymbolFact.implementations` is `null` for a kind
  the question does not apply to and for a query the language service threw on;
  **`ConstantFact.sides` is `null` whenever `references` is** — it is a partition
  OF that set, and it used to emit an all-zeros record built from a reference set
  that does not exist. `{server: 0}` from no data is indistinguishable from
  `{server: 0}` measured, and "zero server-side references" is the exact shape of
  the one gold finding this investigation ever converted, so a false one is
  expensive. `sideDefinitions` ships either way, so the partition stays
  auditable. Never write `?? []` on any of the three — that was the M6 bug, in
  the extractor that makes ABSENCE claims, and tier 2 is heading for ~80% of the
  corpus.
- **An extractor that stops early must say so.** `findLiteralOccurrences` returns
  a truncation flag beside the hits and `extractConstants` turns it into a
  `degraded[]` entry naming the ceiling, how many files were eligible and how
  many were read. It used to stop at `--max-files` with no record at all, so set
  B was an arbitrary filesystem-order PREFIX of the repo while the document
  looked complete — reachable on 20 of 50 corpus cases (sentry has 7,255
  analysable files at head against a 6000 default). An absence claim over a
  truncated file set is not weak, it is **unsound**.
- **THE FILE SET COMES FROM GIT, NOT FROM `readdirSync`** — `git.listFiles`, and
  every scan in this package goes through it. `git ls-tree -r -l -z <headSha>`
  for set B, `git ls-files` for the ts-morph glob fallback (which parses off
  disk, so it wants the working tree). Four things follow from that one change
  and each was a bug:
  1. **`.gitignore` is honoured by construction.** An ignored file is not in the
     tree. Nested `.gitignore` files, `.git/info/exclude` and global excludes
     come with it — none of which a flat denylist can see, and the two worst
     offenders on this monorepo were exactly those shapes.
  2. **The scan resolves at the head COMMIT.** `hardCodedDuplicates` is a list of
     `path:line` citations and the envelope stamps `headSha`; reading the working
     directory made every one of them a claim about the checkout instead, wrong
     and invisible whenever a reused review workspace was not at head.
  3. **Build output and vendored checkouts vanish.** Measured on this repo at
     `HEAD~1..HEAD`, one run over ten changed constants: **44,633 hard-coded
     duplicates → 4,201**, of which **41,079 came from
     `apps/server/data/sandboxes/**`** — cloned review workspaces, gitignored,
     under a name no denylist would ever have carried. (The 2,663 figure that
     motivated the stage-0 denylist widening was one constant of the ten; it is
     now 319.) Peak RSS 2.24 GB → 0.82 GB, wall clock 12.6 s → 3.3 s.
  4. **The ceiling meant something again** — the repo-root glob went from 9,399
     files, over the 6000 ceiling and therefore *dropped* whole, to 731 and
     loading. (That half dies with the ceiling; the first three do not.)
  `isIgnoredPath` survives as a **residual** denylist, not the mechanism: the
  committed `dist/`, the vendored `third_party/`, a checked-in `*.min.js`. It is
  also the only filter the walk fallback has. Paired with a 512 KB size ceiling
  (free — `ls-tree -l` reports the blob size, so an oversized bundle is never
  read) and `looksMinified` for a bundle under an innocent path.
- **The walk fallback is NAMED.** When git cannot enumerate (not a repo, an
  unresolvable ref, a partial clone) the old `readdirSync` walk still runs, so
  the package does not hard-require a git repo where it never did — but
  `FileListing.reason` is populated and `extractConstants` puts it in
  `degraded[]`. Walk-tier output honours no `.gitignore` and describes the
  checkout rather than a commit; a consumer that read it as tree-tier output
  would be over-trusting it, which is the same mistake as reading tier 2 as
  tier 1.
- **Known, not fixed: `facts` and `contracts` still read HEAD off the
  filesystem** while their changed set comes from git. On a workspace that is not
  at `headSha` they analyse one tree and cite another. On the tsgo path this is
  **wider**, because the overlay's base view falls through to the working tree
  for every file the diff did not touch — see the dirty-tree section above, which
  is where the `degraded[]` entry this wants is written up. A deferral with a
  trigger, not an oversight.
- **The CLI's import of this package must stay dynamic.** A vendored compiler
  (ts-morph, ~14 MB) or a spawned one (`typescript` + its ~26 MB platform binary)
  must never be on `lastlight login`'s startup path. The second is worse than the
  first, not better.

## `pnpm selfcheck` — the census against a real commit

`scripts/selfcheck.ts` runs `all` against this repo (`--base` defaults to
`HEAD~1`) and prints the delta census: **how much of the diff was analysed and by
which programs**, counts by change type, the top 20 symbols by
`consumersOutsideDiff`, the tier, every `degraded[]` reason, and the wall clock.
It exits non-zero on a `removed` delta with no deletion or rename in the diff, on
more than 40 contract deltas **that could be phantom**, or past 90 s (AC6).

**It cross-checks against git — `git show`, `git diff --name-status`, `git diff
-U0` — never against a compiler**, which is what makes it a valid referee for an
engine swap. An oracle built from the same machinery as the thing under test
cannot see a plausible-and-wrong answer, because both halves are wrong in the
same direction.

That qualifier is not a relaxation. The ceiling was calibrated when the loader
compiled one tsconfig for the whole diff and therefore analysed 1 of this repo's
31 changed source files; one program per tsconfig analyses 30 of 31 and the raw
count went to **220 — every one of them an `added` export in an `added` file**,
which is trivially true and cannot be a phantom. A ceiling that a COVERAGE fix
trips is a ceiling measuring the wrong thing, so it now counts `changed`,
`removed`, and `added`-in-a-pre-existing-file. On the 227-delta commit that
motivated the guard, that count would have been 227.

**Not in CI, deliberately** — `actions/checkout` defaults to `fetch-depth: 1`,
so `HEAD~1` does not exist on a runner. Run it before you change an extractor.
`--tsconfig` is now the escape hatch it reads as, not the routine workaround it
used to be: it FORCES one program for the whole diff — which is what the loader
did on every run before, and what made the "analysed" line above read 1 of 31 —
and it also **disables the glob fallback**, because a caller that named a project
did not ask for one to be quietly globbed around it.
