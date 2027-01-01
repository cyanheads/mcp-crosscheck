# mcp-crosscheck

**Visibility:** public
**GitHub Issues:** yes — run `gh issue list` before starting; file what you don't fix
**Releases:** yes — version bump, dated changelog, annotated tag, GitHub Release
**Gate:** `bun run devcheck`
**Ships to:** npm, on release

A CLI and library that runs real MCP clients against a target server and diffs each client's **rendered** tool surface against the server's own `tools/list`. Deterministic: no model inference, no non-loopback provider traffic, no API keys.

Published to npm as `mcp-crosscheck` (unscoped — never add a scope on any surface). Apache-2.0, public repo, Node ≥22, Bun for development.

## Stack and gates

TypeScript strict ESM, Bun for dev, Biome for lint/format, `bun test` for tests, `tsc` for the build.

```sh
bun install
bun run devcheck   # the gate — run before declaring any work complete
```

`devcheck` (`scripts/devcheck.ts`) runs Biome with `--write --error-on-warnings`, typecheck, build, the full test suite, a check that the current version has its changelog file, `changelog:check`, the `dist/cli.js` shebang check, and a check that `dist/launch-target.js` was built. Warnings are failures. Run it raw — it auto-fixes formatting, so filtering its output hides what it changed.

Runtime code under `src/` must stay Node-compatible; Bun-only APIs belong in tests and `scripts/`.

## Architecture

| Path | Role |
|:--|:--|
| `src/cli.ts` | Flag parsing, stderr progress, stdout report. Exit codes: 0 pass, 1 findings/runtime failure, 2 usage error, 3 a client never started and nothing else failed; an interrupted run cleans up, then ends by its signal |
| `src/run.ts` | Orchestration: ground truth → canary preflight → each adapter → baseline reconciliation → report |
| `src/ground-truth.ts` | The server's own surface, captured with the official MCP TypeScript SDK client |
| `src/target.ts`, `src/launch-target.ts` | How a stdio target starts (command and arguments as given, SDK default environment plus `--env`, the caller's cwd), and the launcher every client runs in its place from a spec file in the run's scratch directory |
| `src/schema.ts` | JSON Schema → the comparable `RenderedTool` / `RenderedProperty` model. Both sides normalize through here |
| `src/invariants.ts` | Pure comparison. `fail` = breaks agents in the wild; `info` = recorded degradation |
| `src/baseline.ts` | Strict v1 baseline parse, reconcile, atomic write |
| `src/adapters/` | One file per client, registered in `index.ts`, the one list of adapters. `inspector` and `mcpo` run by default; the agent CLIs are opt-in and capture-only |
| `src/adapters/capture-adapter.ts` | The flow every capture-only adapter runs through; an adapter supplies its source, configuration, command line, reader, and rename rule. Beside it: `client-source.ts` (npx prime or installed executable), `capture-environment.ts` (isolated environment and loopback fence), `model-intercept.ts` (the loopback model stand-in, which refuses all proxied traffic), `captured-tools.ts` (reading tools out of a request) |
| `src/util/exec.ts` | The `Exec` seam every adapter spawns through — the reason failure paths are testable without real clients |
| `tests/fixture-server/` | Bundled adversarial MCP server (stdio + streamable HTTP) the E2E suite runs against |

Ground truth and every rendered surface flow through the same normalizer. A diff only means something if both sides flatten identically — change `schema.ts` and you change both sides at once.

## Conventions

- Types are the documentation. Discriminated unions over bare strings; `RuleId` and `FindingEvidence` are the stable machine contract, `detail` is human prose and never an identity source.
- A finding's identity is `adapter + rule + path + evidence`. Baselines persist exactly that, so any change to evidence shape is a baseline-compatibility change.
- New invariant → new `RuleId` + `FindingEvidence` variant + a `RULE_FOR_KIND` row in `baseline.ts`, or the baseline round-trip rejects it. A rule that reads the advertised surface alone joins `GroundTruthRuleId` instead and gets no row: its notes are reported once, under `groundTruth.findings`, as info, and never baselined. Typecheck then requires its key in `GROUND_TRUTH_RULES`.
- Adapters never call a model, never log in, and never reach a non-loopback endpoint. An adapter that cannot expose a surface without model traffic is out of scope.
- Committed client request fixtures carry only the parser-relevant declaration payload, never a raw capture. A validated client capture that changes updates its parser coverage and adds a dated measurement to `docs/adapters.md`.
- Header values are redacted from the free text of crosscheck-owned diagnostics and reports — not from raw captures or server echoes. Say so rather than implying full redaction. Rule ids, paths, evidence, names, and versions are never redacted: a short value such as `on` would rewrite the machine contract and every baseline written from it.
- `--artifacts` output is local-sensitive. Never commit or attach it.

## Verification is local

There are no GitHub Actions workflows and none should be added. `devcheck` runs on the maintainer's machine where the toolchain lives; a second, weaker copy in CI fails on environment drift and produces a red badge for green code. A `ci.yml` arriving in a diff is a finding to strip, not infrastructure to inherit.

## Issues

Read `skills/report-issue-local/SKILL.md` before `gh issue create`. Every issue is assigned to `cyanheads` at creation.

Labels: primary `bug` / `enhancement` / `documentation`; area `engine` (invariant engine and schema comparison), `adapter` (client adapters), `ops` (auth, baselines, running-server usage), `test-infra` (fixture server, E2E suite); cross-cutting `regression`, `performance`, `security`, `breaking-change`, `surplus-token-idea`.

Community files live in `.github/`: `CONTRIBUTING.md` (issues are the contribution path), `CODE_OF_CONDUCT.md`, `SECURITY.md`, and the issue forms. `scripts/issue-forms.test.ts` pins the forms and the contributing guide's links to them, so a renamed form or heading fails the suite.

## Releasing

Version lands in `package.json` and a matching `changelog/<major.minor>.x/<version>.md`, based on `changelog/template.md`. `CHANGELOG.md` is the index `bun run changelog:build` generates from those files — never edit it by hand. devcheck fails when the version has no file or the index is out of sync.

## Publishing

Every release goes through a gated release PR — "Release PR mode", mode `gated` — run by three skills in order, each a separate agent:

1. `skills/git-wrapup/SKILL.md` commits the stack and release metadata on `release/<version>`, pushes the branch, opens the PR, and stops.
2. `skills/release-pr-review/SKILL.md` reviews the whole PR and lands any fixes as ordinary commits on the branch.
3. `skills/release-and-publish/SKILL.md` fast-forwards `main`, pushes the annotated tag cut on the reviewed head, publishes to npm, creates the GitHub release, and closes the resolved issues.

## Decisions on record

- **Info tier for output-schema drift.** A dropped output field can mislead a model about a result but drops no argument, so it never fails a run.
- **Latest floats by default.** Adapters resolve their newest release unless pinned, and every run records the version it actually exercised — the drift being measured is a moving target.
- **`claude-code` and `goose` pins are exact-match, not install directives.** The adapter exercises the installed executable; a mismatched pin reports `adapter-broken` rather than silently testing a different client.
- **Exit 3 is only for a client that never started.** `neverStarted` marks a missing runner, a refused spawn, a failed install, or an installed version that is not the pinned one: the cases a server cannot cause. A client that started and then died stays exit 1, because a schema it cannot convert can kill it (mcpo 0.0.20 and `$ref: "#"`). When an adapter cannot tell the two apart, it leaves the mark off, so a gate never blames the machine for a server's failure. Inspector and mcpo read a failed install from stderr, which a stdio target writes to as well, so the launcher records that it ran and `run.ts` then drops the mark.
- **Every client starts the target through one launcher.** Clients each apply `env`, `cwd`, and arguments their own way (Inspector rewrites `-e` and argv, Codex writes TOML keys, mcpo hands over its own environment), so a diff measured how the target launched as much as how the client rendered it. Handing every client the same launcher command line, with ground truth's exact launch in its spec, makes the launch identical by construction instead of by per-client escaping.
- **A captured client's proxy is the intercept that refuses it.** Clients open connections of their own at startup, so an isolated configuration alone does not keep them on loopback. The proxy variables reach every client the same way and need no privileges or platform sandbox. Refused traffic can change what a client renders (Claude Code fetches the feature flags that decide its schema rewriting, so its adapter stores them), so an adapter's fenced capture is compared with an unfenced one, on older releases of the client too.
- **`cross-spawn` stays on the major the MCP SDK depends on (7.x).** Ground truth starts the target through the SDK's stdio transport, which spawns with `cross-spawn`; the launcher must use the same spawner or launch parity is no longer by construction. 8.x also needs Node 22.13, above the `engines` floor. The `^7.1.2` floor excludes the releases affected by GHSA-w3gc-668g-rf8f (Windows command injection), since `package.json` is what consumers resolve from.
- **The `Exec` seam is a test seam, not an abstraction layer.** It carries exactly the two calls `exec.ts` offers and should not grow to hide process details.
- **Branch `required` never becomes an unconditional requirement.** A requirement inside an `anyOf`/`oneOf` branch holds only when that branch applies, so the normalizer excludes it by construction.
- **`allOf` members merge structure, not values.** A member's `properties`, `required`, and `additionalProperties: false` belong to the level; its constraints, description, and type do not, because `allOf` combines them by conjunction and a merged value would make `constraint-altered` report an artifact of the merge rule. A one-member `allOf` is the exception: it is no conjunction but exactly its member, so the member also supplies values, with the wrapper's own keywords layered on top the way `$ref` siblings are. `{allOf: [{$ref}], description}` is the draft-7 and older-pydantic encoding of a described `$ref`.
