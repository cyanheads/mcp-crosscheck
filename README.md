<div align="center">
  <h1>mcp-crosscheck</h1>
  <p><b>Test the tool schema your MCP clients actually see.</b></p>
  <p>Run real clients against your server and diff their rendered tool surface against <code>tools/list</code>. No LLM calls.</p>
</div>

<div align="center">

[![npm](https://img.shields.io/npm/v/mcp-crosscheck?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/mcp-crosscheck) [![Node](https://img.shields.io/badge/Node-%E2%89%A522-339933.svg?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE)

</div>

---

An MCP server can advertise a valid JSON Schema and still break after a client converts it to OpenAPI or a function schema. `mcp-crosscheck` captures ground truth with the official [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk), runs real clients against the same server, and reports how their rendered schemas differ.

## Quick start

```sh
# stdio server
npx mcp-crosscheck -- node ./dist/index.js

# running streamable-http server
npx mcp-crosscheck --http https://example.com/mcp

# authenticated streamable-http server
npx mcp-crosscheck --http https://example.com/mcp --header 'Authorization: Bearer dummy'

# verify one safe tool call with exact arguments
npx mcp-crosscheck --canary 'echo_message={"message":"probe"}' -- node ./dist/index.js

# choose the clients, opt-in agent CLIs included
npx mcp-crosscheck --adapters inspector,mcpo,codex,claude-code,gemini -- node ./dist/index.js
```

Requires Node 22 or newer. The mcpo adapter also requires [`uv`](https://docs.astral.sh/uv/) on `PATH`.
Windows support is verified on Node 22.24.0 with every client except Goose: the built CLI over stdio and streamable HTTP, a server that never answers, and Ctrl-C mid-run, with no process or scratch file left behind.

Exit codes: `0` pass, `1` findings or runtime failure, `2` usage error, `3` a client never started and nothing else failed. A client never started when its runner is missing, the system refused to launch it, its install failed, or the installed version is not the pinned one, none of which the server can cause; a client that started and then died exits `1`. Ctrl-C, SIGTERM, or a closed terminal (SIGHUP) stops the running client, removes the run's scratch files, and ends with the signal's own status (`130`, `143`, `129`).

## What it catches

| Tier | Findings |
|:--|:--|
| **fail** | Missing tools or input properties; input properties a rendered `additionalProperties: false` excludes; empty request bodies; properties that lose their advertised type information or change their explicit type; descriptions rendered missing or blank; lost `required` markers; adapter launch, MCP handshake, or canary failures; client output crosscheck cannot read, such as a capture that does not parse or that runs past the capture limit; a `tools/list` walk that stops before the server's last page |
| **info** | Tool names a client rewrites, hashes, or shortens, matched to the advertised tool and compared under its name; dropped constraints such as `enum`, `minimum`, and `pattern`, or changed constraint values; truncated or rewritten descriptions; ignored root `anyOf`/`oneOf`; missing, untyped, or explicitly retyped `outputSchema` fields; a root `$schema` naming a dialect the MCP TypeScript SDK v2 client does not recognize (anything but 2020-12, 2019-09, draft-07, and draft-06; it rejects every call to a tool whose `outputSchema` declares one); a tool definition that clients on `@modelcontextprotocol/sdk` 1.x reject, such as a boolean property schema or a non-object `outputSchema` root, which makes them reject the whole `tools/list` result |

Input checks recurse through nested objects and array items, including fields declared in `allOf` members and `anyOf`/`oneOf` branches. When an adapter exposes a result model, output-schema drift stays informational because it can mislead a model about a result but does not drop an argument.

Comparison is bounded in depth: a property more than seven levels below a tool's root (or its `outputSchema` root) is not compared. Where that cuts off fields the schema still declares, the report names the deepest compared path under `groundTruth.depthLimitedPaths`. A `$ref` that loops back to a schema already on the path is not listed: that schema was compared where it first appeared.

Some checks read the advertised surface alone, such as the `$schema` dialect or a tool definition SDK 1.x rejects. Their notes are the same for every client, so they appear once, under `groundTruth.findings` and in a ground-truth block above the adapters. They count toward the info total, never fail a run, and are never written to a baseline. A tool SDK 1.x rejects is still captured and compared like any other, and a boolean property schema compares as an untyped property.

Ground truth follows `tools/list` pagination for up to 100 pages. The walk stops early when a `nextCursor` repeats a cursor already sent, or when the page cap is reached with a `nextCursor` still unfollowed. It never requests a page twice. The report then names the reason and page count under `groundTruth.truncation`, and the run fails even with no findings, because tools past the pages read were never compared.

The optional canary uses one tool and the exact arguments you provide. Crosscheck first calls it through the official MCP SDK client, listing `tools/list` up to the page that advertises the tool, so the SDK checks the result's `structuredContent` against the tool's `outputSchema`. If the server fails that call, the run stops with exit `1` before any adapter starts; a canary naming a tool the server does not advertise is a usage error, exit `2`. Otherwise the call is repeated through each adapter that supports calls. Crosscheck never invents a tool call.

## Adapters

| Adapter | Default | Targets | What is captured |
|:--|:--:|:--|:--|
| [MCP Inspector](https://github.com/modelcontextprotocol/inspector) | yes | stdio, HTTP | Verbatim `tools/list` plus an optional canary call |
| [mcpo](https://github.com/open-webui/mcpo) | yes | stdio, HTTP | Generated OpenAPI document plus an optional POST canary |
| [Codex CLI](https://github.com/openai/codex) | no | stdio, HTTP | Converted function schemas from a local provider intercept; capture-only |
| [Claude Code](https://docs.anthropic.com/en/docs/claude-code) | no | stdio, HTTP | Converted input schemas from an isolated local base-URL intercept; capture-only |
| [Gemini CLI](https://github.com/google-gemini/gemini-cli) | no | stdio, HTTP | Converted function declarations from a local provider intercept; capture-only |
| [OpenCode](https://github.com/anomalyco/opencode) | no | stdio, HTTP | Converted function schemas from a local provider intercept; capture-only |
| [Crush](https://github.com/charmbracelet/crush) | no | stdio, HTTP | Converted function schemas from a local provider intercept; capture-only |
| [GitHub Copilot CLI](https://github.com/github/copilot-cli) | no | stdio, HTTP | Converted input schemas from a local bring-your-own-key provider intercept; capture-only |
| [Goose](https://github.com/aaif-goose/goose) | no | stdio, HTTP | Converted function schemas from a local OpenAI-compatible intercept; capture-only |

`--adapters` takes `inspector`, `mcpo`, `codex`, `claude-code`, `gemini`, `opencode`, `crush`, `copilot`, and `goose`.

The capture-only clients run with a clean environment, a throwaway `HOME`, a dummy key, and a model endpoint on loopback. They stop once the request carrying the tools is captured, without logging in or contacting a model service. Their proxy variables point at that same endpoint, which refuses everything else, so the update checks and telemetry a client attempts at startup do not leave the machine. HTTP header values reach them only through environment variables, never through a config file or a command line.

Package-backed clients (all but Claude Code and Goose) resolve their latest release by default: an unpinned run settles the release once, spawns exactly that one for every invocation, and the report names it. If a release-age limit in your npm or uv configuration rules the latest release out, an unpinned run takes the newest one within it. The npm ones among the capture-only clients are installed into your npm cache first, with your npm configuration, and then run offline from there. Two installs are larger than an npm package: Crush downloads its binary from the project's GitHub release, and Copilot CLI unpacks about 350 MB for each release into the package cache your own Copilot CLI uses.

Claude Code and Goose exercise the installed `claude` (on Windows, the native installer's `claude.exe`) and `goose`, and report their actual version. A pin for either is an exact requirement: the adapter reports `adapter-broken` without launching when the installed version differs.

Some clients give up on a slow server sooner than `--timeout` allows, with no setting to change it: Inspector and OpenCode after 60 s, Crush and Goose after 10 s. That is reported as a handshake failure, because it is what the client does with that server.

For an HTTPS server behind a private certificate authority, set `NODE_EXTRA_CA_CERTS` for ground truth and the Node-based clients, and `SSL_CERT_FILE` as well for Codex and Crush. Name a bundle there that also holds the public authorities, since some Node builds then trust nothing else and npm cannot reach its registry.

See [adapter profiles and frozen measurements](docs/adapters.md) for the tested versions, each client's limits, and schema evidence. Pin versions when you need a fixed comparison:

```sh
mcp-crosscheck --pin mcpo=0.0.20 -- node ./dist/index.js
```

## CLI

```
mcp-crosscheck [flags] -- <command> [args...]     # stdio
mcp-crosscheck --http <url> [flags]               # streamable HTTP
```

| Flag | Purpose |
|:--|:--|
| `--adapters <a,b,c>` | Select adapters. Default: `inspector,mcpo`. |
| `--canary '<tool>={json}'` | Round-trip one safe tool with exact arguments. |
| `--env <K=V>` | Add an environment variable to the stdio server, the same for ground truth and every client. Variables from your shell do not reach it. Repeatable; stdio only. |
| `--header <Name: value>` | Add an HTTP target header. Repeatable; `--http` only. |
| `--pin <name=version>` | Pin an adapter version. Repeatable, once per adapter. |
| `--mcpo-with <spec>` | Add an `uvx --with` constraint for mcpo. Repeatable. mcpo 0.0.20 and older also run with `mcp<2` and `fastapi<0.145`; an entry naming either package replaces that default. |
| `--artifacts <dir>` | Save ground truth, raw adapter captures, and `report.json`. |
| `--timeout <seconds>` | Set the per-stage timeout, from `0.001` to `2147483.647` (the Node timer limit). Default: `120`. |
| `--baseline <file>` | Acknowledge matching reviewed rendering drift from a strict v1 baseline. |
| `--update-baseline` | Replace entries for selected adapters that completed a safe comparison. Requires `--baseline`. |
| `--json` | Write exactly one JSON document to stdout: the report, or an error document when the run ends without one. Progress stays on stderr. |
| `-h`, `--help` | Print CLI usage. |
| `-V`, `--version` | Print the package version. |

Header names are unique case-insensitively. Values are removed from the free text crosscheck writes: finding details, adapter status and canary details, progress lines, and error messages. Structured fields keep their values, so a short value such as `on` never rewrites a rule id or a baseline entry. Those fields are the target URL, server and tool names, rule ids, paths, evidence, and versions. The command line itself can be visible through shell history or process inspection. Inspector and mcpo also receive headers in child-process arguments. Use dummy credentials in tests when possible.

Every `--json` document carries `reportVersion: 1`. Besides the per-adapter results, a report's `groundTruth` block carries `findings` (notes about the advertised surface itself), `depthLimitedPaths` (where comparison stopped at the depth limit), and `truncation`: `null` when `tools/list` was read to its last page, otherwise `{ "pagesRead": n, "reason": "cursor-repeated" | "page-cap" }`. `pass` is true only when `failCount` is `0` and `truncation` is `null`. `summary` splits `failCount` in two: `clientFailCount` for clients that never started, and `serverFailCount` for everything else. A run that ends without a report prints `{ "reportVersion": 1, "error": { "kind": "usage" | "runtime", "message": "…" } }` and exits `2` for `usage` or `1` for `runtime`; an interrupted run prints a `runtime` one and ends with its signal's status. The message is redacted like every other diagnostic. JSON mode applies whenever `--json` is passed as a flag, even when other flags fail to parse; a `--json` after the `--` separator belongs to the server command. `--help` and `--version` always print text.

## Baselines

A baseline acknowledges rendering drift you have reviewed. It does not suppress adapter startup, handshake, capture, canary, ground-truth, or run failures.

```sh
# create or refresh reviewed entries after an eligible run
mcp-crosscheck --baseline ./crosscheck-baseline.json --update-baseline -- node ./dist/index.js

# later runs fail only on new rendering drift
mcp-crosscheck --baseline ./crosscheck-baseline.json -- node ./dist/index.js
```

Updates replace entries only for selected adapters that returned a surface; unselected entries stay intact. Any selected runtime or canary failure, or a truncated `tools/list` walk, leaves the file byte-for-byte unchanged. A truncated run also reports no stale entries, since tools past the pages read were never compared. A successful update is reconciled against the new file immediately, so accepted findings do not make the update command fail. Stale entries are informational and remain in read-only mode until the next eligible update.

An entry records a finding's identity: its adapter, rule, path, and evidence, never its wording. Findings that share an identity share one entry; a dotted tool or property name can make two paths alike. Entries are sorted by code unit, so a rewrite produces the same bytes on every machine.

## Programmatic API

```ts
import { runCrosscheck } from 'mcp-crosscheck';

const report = await runCrosscheck({
  adapters: ['inspector', 'mcpo'],
  target: { kind: 'stdio', command: 'node', args: ['./dist/index.js'], env: {} },
});

console.log(report.pass, report.failCount);
```

A stdio target starts the same way for ground truth and for every client. Clients start a small
launcher in its place, and the launcher runs the target with its command and arguments as given,
in the invoking process's current directory, with the MCP SDK's default environment plus each
`env` value and nothing else from the invoking shell. A relative path resolves against the
directory crosscheck runs from. The clients themselves run from a scratch directory, so local
manifests cannot shadow the selected client. The launcher reads the target's environment from a
file only the current user can read, inside that directory, which is removed when the run ends.
A client killed before it can stop the target leaves the launcher to stop it.

Caller mistakes reject with `CrosscheckUsageError` before any process starts: an unknown or
repeated adapter name, a pin for an unknown adapter or a blank pin, an HTTP target URL that is not
`http:` or `https:`, or a `timeoutMs` outside 1 to 2147483647.

Pass an `AbortSignal` as `signal` to end a run early: the running client's processes are killed, the
scratch directory is removed, no baseline is written, and the call rejects with the signal's reason.
Once the last client has finished, an abort changes nothing and the report is returned.

The package also exports the ground-truth capture, schema normalizers, comparison engine, adapter parsers, and report renderers.

## Development

```sh
bun install
bun run devcheck
```

Issues are the contribution path. See [CONTRIBUTING.md](.github/CONTRIBUTING.md) for filing a bug, feature, or adapter request, and for the opt-in client lanes; report vulnerabilities privately per [SECURITY.md](.github/SECURITY.md).

All `--artifacts` output is local-sensitive. `ground-truth.json` and `mcpo.openapi.json` can contain server-controlled data; the raw `<adapter>.request.json` of a capture-only client can also contain prompt, session, path, and client metadata. Exact header-value redaction applies to the free text of crosscheck-owned diagnostics and reports, not to their structured fields, arbitrary server echoes, or raw captures.

The default suite is hermetic. Set `CROSSCHECK_E2E_NETWORK=1` to exercise Inspector and mcpo at their current releases, or `CROSSCHECK_E2E_<NAME>=1` for one capture-only client, such as `CROSSCHECK_E2E_CODEX=1`. The [contributing guide](.github/CONTRIBUTING.md#reproducing-from-source) lists them.

## License

Apache 2.0. See [LICENSE](./LICENSE).
