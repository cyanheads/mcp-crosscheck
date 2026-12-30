# Adapter profiles and measurements

An adapter profile describes behavior that is stable in the harness source. A dated measurement records what one client version rendered in a frozen fixture. A successful connection or handshake proves only that the adapter ran; a measured surface requires a captured request or document plus a parser test.

Measurements are historical evidence, not claims about newer upstream releases.

## Capture-only clients

Codex CLI, Claude Code, Gemini CLI, OpenCode, Crush, GitHub Copilot CLI, and Goose have no command that prints the tools they would send, so crosscheck starts each one with a prompt and its model endpoint on loopback, and reads the first request that carries tools. They share this:

| Setting | Behavior |
|:--|:--|
| Environment | Nothing is inherited but `PATH` and, for an HTTPS target, your certificate settings (below). `HOME` and `TMPDIR`, with their Windows names `USERPROFILE`, `TEMP`, and `TMP`, are throwaway directories inside the run's scratch directory. Header values of an HTTP target are in generated `MCP_CROSSCHECK_TARGET_HEADER_<n>` variables. What a client gets beside these is in its own profile |
| Loopback fence | Clients open connections of their own at startup: to release checks, model catalogs, and telemetry. `HTTP_PROXY`, `HTTPS_PROXY`, and `ALL_PROXY`, in both cases, name the loopback intercept, which refuses every connection it is asked to forward. `NO_PROXY` lists loopback and the HTTP target's own host, so those stay direct. The fence holds for a client that honors these variables, as all seven were measured to do; it is not a network sandbox. The target never sees it |
| Private certificate authorities | For an HTTPS target, `NODE_EXTRA_CA_CERTS`, `NODE_USE_SYSTEM_CA`, `SSL_CERT_FILE`, and `SSL_CERT_DIR` pass from your environment to the client, a relative path as the absolute one it names from your directory. Measured on macOS with a server signed by a private authority: Claude Code, Gemini CLI, OpenCode, and Copilot CLI connect with `NODE_EXTRA_CA_CERTS`, as ground truth does; Codex and Crush need `SSL_CERT_FILE`, on a bundle that holds the public authorities too, or npm loses its registry. Goose there trusts the system keychain alone |
| npm packages | One `npx -y <package>@<version> --version` prime runs in your environment and installs the release in your npm cache. The launch then runs offline from there, with the cache, registry, and release-age limit (`before`, `min-release-age`) of your npm configuration and nothing else from your `.npmrc`; npm still reads a machine-wide npmrc. An unpinned run takes the registry's latest release, or, when your release-age limit rules that one out, the newest release within the limit. A prime that fails is `adapter-broken`, and so is a setting npm will not give: a registry for the package's own scope whose URL holds credentials or a GUID |
| Protocol revision | Ground truth is captured on the 2025-11-25 protocol. Measured over stdio on 2026-12-25 with a server that speaks both, Codex, Claude Code, Crush, Copilot CLI, and Goose open with 2026-07-28, and Gemini CLI and OpenCode with the older one. A server that lists different tools on each then shows differences, such as `tool-missing`, that the client did not make (#57) |
| Slow servers | A client's own limit on starting a server follows `--timeout` where the client has a setting for it. Where it has none, the profile names the limit, and so does the `handshake-failure` detail |
| Renamed tools | Compared under the advertised name and reported as `tool-renamed`, with how the name changed: `sanitized` (characters replaced), `hashed` (a digest added to keep it unique or within a limit), or `shortened` (cut to a limit without one) |

## MCP Inspector

### Profile

| Setting | Behavior |
|:--|:--|
| Selection | Default |
| Targets | stdio and streamable HTTP |
| Capture | Runs `tools/list` through the Inspector CLI and normalizes the returned MCP schemas |
| Executable | `npx` on `PATH` (it ships with npm, part of Node.js), launched without a shell. A missing `npx` is `adapter-broken` naming what provides it; any other spawn failure, such as an argument list the OS refuses (`E2BIG`), is `adapter-broken` with the spawn error |
| Canary | Optional `tools/call` with exact user-supplied arguments |
| HTTP headers | Repeats Inspector's `--header 'Name: value'` for each configured target header |
| Version | An unpinned run asks npm for the latest version once (Inspector has no safe `--version` invocation) and spawns `@modelcontextprotocol/inspector@<that version>` for `tools/list` and the canary alike, so a globally installed copy of another release never runs in its place. When your npm release-age limit (`before`, `min-release-age`) refuses that version, `npm pack @modelcontextprotocol/inspector@latest --dry-run` names the newest release within the limit and both spawn that one. If the lookup fails, both spawn `@latest` and `resolvedVersion` is null. A pin is spawned as `@<pin>`, and one outside the limit is `adapter-broken` |
| Slow servers | Inspector 2.x stops connecting to a server after 15 s by default, so 2.x runs get `--connect-timeout 0`, which leaves the wait to `--timeout`. The MCP SDK inside it still ends the `initialize` request at 60 s and no flag changes that, so a server that needs longer is `handshake-failure` whatever `--timeout` says. Releases before 2.0.0 have neither the default nor the flag |
| Target launch | Inspector receives only the launcher command line, with no `-e` flags and none of the target's own arguments; the launcher starts the target with ground truth's command, arguments, environment, and working directory. Inspector itself runs from the scratch directory with the caller's environment |
| Failures | A timeout is `handshake-failure`; an `npx` that never started is `adapter-broken`; a non-zero exit is `adapter-broken` when npm could not install the client, which leaves npm's error as the last thing on stderr, and `handshake-failure` otherwise, even when the target is itself an `npx` command whose npm error Inspector passes on; an exit-0 output that does not parse is `capture-failure`, naming its byte count or the capture limit and never its text |
| Output | Preserves an advertised `outputSchema` from `tools/list` |

Inspector receives HTTP header values in its process arguments. They may be visible to local process inspection even though crosscheck removes exact values from its own diagnostics and reports.

### Dated measurements

| Date | Client | Evidence | Reproduction constraint | Measured surface |
|:--|:--|:--|:--|:--|
| 2026-08-09 | MCP Inspector 2.1.0 | Pinned network lane in `tests/e2e/inspector.test.ts`; no raw Inspector fixture | Pin `inspector=2.1.0` | `tools/list` passed through the normalizer with zero findings against the fixture. On 2.x the canary uses `--tool-args-json`; a pinned pre-2.0.0 client falls back to string-only `--tool-arg` and skips canaries containing a non-string or empty-string value. |
| 2026-11-15 | MCP Inspector 2.1.0, 2.8.0, 0.16.5, and 2.15.0 (unpinned latest) | Launch-parity cases in the network lane of `tests/e2e/inspector.test.ts`; no raw Inspector fixture | `--env`, a bare relative target path, target arguments `--flag x -e y`, string-only canary (0.16.5 sends it with `--tool-arg`) | Each run completed `ok` with zero findings and a passing canary. The fixture recorded four starts per run (ground truth, its canary, Inspector's `tools/list` and canary), each with ground truth's environment names, `HOME`, working directory, and argument tail; a variable exported in the shell but not passed with `--env` reached none. |
| 2026-12-25 | MCP Inspector 2.20.0 | Network lane in `tests/e2e/inspector.test.ts`; no raw Inspector fixture | Unpinned; the lane also runs pins 2.1.0, 2.8.0, and 0.16.5 | Zero findings against the bundled fixture. The canary and launch-parity cases passed. |
| 2026-12-25 | MCP Inspector 2.20.0, 2.8.0, 2.1.0, 1.0.9, and 0.16.5 | Local runs; no fixture | A stdio server that starts after 20 s, `--timeout 150`; one that starts after 70 s on 2.20.0 | The 20 s server passed on all five. The 70 s one was `handshake-failure`: `Request timed out after 1m00s (initialize)`. |
| 2026-12-30 | MCP Inspector 2.21.0 and 2.17.0 | Local runs; no raw Inspector fixture | Unpinned, over stdio and HTTPS; 2.17.0 is what `min-release-age=30` left | Zero findings against the bundled fixture. Over HTTPS, a relative `NODE_EXTRA_CA_CERTS` reached Inspector. |

## mcpo

### Profile

| Setting | Behavior |
|:--|:--|
| Selection | Default |
| Targets | stdio and streamable HTTP |
| Capture | Starts the OpenAPI proxy and takes the first `openapi.json` response as the surface; mcpo registers every tool route before uvicorn accepts a connection. A non-2xx answer is `handshake-failure` naming the status; a body that is not an OpenAPI document is `capture-failure` with its byte count |
| Executable | `uvx` on `PATH` (it ships with uv). A missing `uvx` is `adapter-broken` naming uv; any other spawn failure is `adapter-broken` with the spawn error. `uvx` installs and starts mcpo in one command, so an exit before mcpo serves counts as a client that never started only when uv's own error is the first thing on stderr and mcpo never started the target |
| Canary | Optional POST with exact user-supplied arguments |
| HTTP headers | Passes one JSON header map through mcpo's `--header` before its target separator. On Windows, mcpo expands `%NAME%`, `$NAME`, and `$$` in its arguments, so a header value or URL that holds one reaches the server changed |
| Version | An unpinned run has `uvx --from mcpo@latest` install the release once, under your own uv settings (the package index and `exclude-newer` among them), reads its version, and spawns `mcpo@<that version>`, so a `uv tool install`-ed copy of another release never runs in its place; a failed lookup spawns `mcpo@latest` and reports a null `resolvedVersion`. A pin is spawned as `mcpo@<pin>` |
| Dependency constraints | A run of mcpo 0.0.20 or older adds `--with mcp<2` (Python `mcp` 2.x removed `streamablehttp_client`, which mcpo 0.0.20 imports) and `--with fastapi<0.145` (FastAPI 0.145.0 removed `FastAPI(**extra)`, and mcpo 0.0.20 passes `ssl_certfile`). Later releases get no default: 0.0.21 declares `mcp<2` itself and runs on current FastAPI. A `--mcpo-with` entry whose PEP 503-normalized name is `mcp` or `fastapi` replaces that default; any other entry is added alongside. The progress log names the defaults in force |
| Target launch | mcpo receives the launcher command line after its `--` separator and hands it mcpo's whole environment; the launcher replaces that with ground truth's. mcpo itself runs from the scratch directory with the caller's environment |
| Output | Parses a generated response model when the OpenAPI document contains one |

The mcpo child argument contains the configured values. Its raw `mcpo.openapi.json` artifact is server-controlled and remains local-sensitive.

### Dated measurements

| Date | Client | Evidence | Reproduction constraint | Measured surface |
|:--|:--|:--|:--|:--|
| 2026-08-09 | mcpo 0.0.20 | `tests/fixtures/mcpo-openapi.json`, `tests/fixtures/ground-truth.json`, and `src/adapters/mcpo.test.ts` | Run with `--mcpo-with 'mcp<2'`; this is an environment constraint, not a property of mcpo 0.0.20 | Form-model `$ref`s preserved the tested tool descriptions, property types, required fields, nested requests, and generated response models. The comparison recorded dropped `enum` and numeric bounds. The fixture has no root input union or advertised `outputSchema`, so it does not measure root-input-union handling or end-to-end output-schema fidelity. |
| 2026-09-26 | mcpo 0.0.20 | Local `--artifacts` capture against a stdio scratch server; no new frozen fixture | Run with `--mcpo-with 'mcp<2'` | A root input schema composed only of `allOf` members generated `requestBody: null`, recorded as `empty-request-body`. A root-recursive schema whose array items use a whole-document `$ref: "#"` stopped mcpo at startup with `KeyError: '#'`, recorded as `adapter-broken`. A map property with `additionalProperties: {type: 'string'}` rendered as `additionalProperties: true`, recorded as `constraint-altered`. A property written as a one-member `allOf` around an `enum` `$ref` rendered with its description but no type or `enum`, recorded as `property-untyped` and `constraint-dropped`. |
| 2026-11-15 | mcpo 0.0.20 (unpinned latest) | Network lane in `tests/e2e/mcpo.test.ts` | No `--mcpo-with`; the default constraints resolved mcp 1.30.0 and FastAPI 0.144.0 on Python 3.14 | The default run completed `ok` with six tools and a passing canary. A parity run recorded three target starts (ground truth, its canary, mcpo's one session), each matching ground truth's launch. |
| 2026-12-25 | mcpo 0.0.23 | `tests/fixtures/mcpo-0.0.23-openapi.json` and `src/adapters/mcpo.test.ts` | Bundled fixture, no `--mcpo-with`; resolved mcp 1.30.0 and FastAPI 0.168.4 on Python 3.14 | Every advertised constraint survived: `enum`, `const`, numeric bounds, `minLength`, `maxLength`, and `maxItems`, nested fields included. Two findings remain, both on root unions: `union_modes` recorded as `anyof-ignored`, and `branch_only_fields`, whose fields are declared only inside `anyOf` branches, as `empty-request-body` (fail). The response model kept every advertised output field. |
| 2026-12-25 | mcpo 0.0.20 to 0.0.23 | Local `--artifacts` captures of the bundled fixture and of the 2026-09-26 shapes; no new frozen fixture | One pinned run per release and server | 0.0.21 is the first release to keep `enum` and `const`, so `typed_edges.kind` and `typed_edges.version` are no longer `property-untyped`; 0.0.22 is the first to keep numeric bounds, lengths, and `maxItems`. From 0.0.21 a schema whose array items are `$ref: "#"` no longer stops mcpo at startup, but its items render with no type, recorded as `property-untyped` and `empty-request-body` on `tree.children[]`. The other three 2026-09-26 shapes render the same on all four releases: a root of only `allOf` members as `requestBody: null`, a typed map as `additionalProperties: true`, and a one-member `allOf` around an `enum` `$ref` with no type. |
| 2026-12-25 | mcpo 0.0.23 | Local run; no new frozen fixture | A stdio server that starts after 70 s, `--timeout 150` | `ok` with six tools: mcpo has no limit of its own below that. |
| 2026-12-30 | mcpo 0.0.24 and 0.0.22 | Local runs; no new frozen fixture | Unpinned, bundled fixture; 0.0.22 is what `UV_EXCLUDE_NEWER=2026-11-30` left. 0.0.24 resolved mcp 1.30.0 and FastAPI 0.170.8 on Python 3.14 | 0.0.24 gave the same two findings as 0.0.23: `anyof-ignored` on `union_modes` and `empty-request-body` on `branch_only_fields`. |

## Codex CLI

### Profile

| Setting | Behavior |
|:--|:--|
| Selection | Opt-in |
| Targets | stdio and streamable HTTP |
| Capture | Runs `codex exec` under a throwaway `HOME`/`CODEX_HOME` whose loopback provider (`wire_api = "responses"`) captures the first request carrying a non-empty `tools` array. An `mcp__*` namespace entry or `mcp__target__` entry that does not parse is `capture-failure`, named in the detail. A capture with no MCP tools is an empty surface: `ok` against a server that lists none, `handshake-failure` when ground truth lists tools. Codex exits when the server cannot start, which is `handshake-failure` quoting its reason |
| Executable | `npx` on `PATH`, launched without a shell. A missing `npx` is `adapter-broken` naming what provides it; any other spawn failure is `adapter-broken` with the spawn error |
| Canary | None; capture-only |
| Version | The pin; otherwise `npm view @openai/codex version`; otherwise, or when your release-age limit rules that release out, what `npx -y @openai/codex@latest --version` prints. The launch names the spec the prime installed |
| Environment | `CODEX_HOME`, beside the shared capture environment. The prime gets it too, because Codex writes there even to print its version |
| Target launch | The `[mcp_servers.target]` table carries only the launcher command line, with no `env` table; the launcher starts the target with ground truth's command, arguments, environment, and working directory |
| Slow servers | The target is `required`, so Codex holds its first model request until the server has listed its tools. `startup_timeout_sec`, 30 s by default, follows `--timeout`. Releases before 0.99.0 ignore `required`, so a run pinned to one can still miss the tools of a slow server |
| HTTP target | URL-only targets use `url`. Configured headers use generated `MCP_CROSSCHECK_TARGET_HEADER_<n>` names in `env_http_headers`; values exist only in the isolated child environment |
| Tool names | Modeled by `codexToolRenames`, a port of `normalize_tools_for_model_with_prefix` (rust-v0.169.0): each Unicode scalar outside `[A-Za-z0-9_]` becomes `_`; every member of a group that sanitizes alike, and any name that does not fit 128 bytes beside `mcp__target__`, gets `_<12 hex of sha1(raw identity)>`, retried with an attempt counter until unique, in UTF-8 byte order of raw identity. A renamed tool is compared under its advertised name and reported as `tool-renamed` |
| Output | Captures input `parameters` only and exposes no rendered output surface |

The Codex launch inherits no ambient auth, provider-selection, proxy, or user-config variables and reads no user `.npmrc`; the prime is the run's one install. Crosscheck does not place header values in TOML, Codex argv, reports, or the captured model request; raw captures remain local-sensitive.

### Dated measurements

| Date | Client | Evidence | Reproduction constraint | Measured surface |
|:--|:--|:--|:--|:--|
| 2026-08-09 | Codex CLI 0.147.0 | `tests/fixtures/codex-request.json`, `tests/fixtures/ground-truth.json`, and `src/adapters/codex.test.ts` | Throwaway `CODEX_HOME` and loopback Responses provider | The `mcp__target` namespace preserved the tested names, descriptions, types, required fields, and `enum`. The comparison recorded dropped numeric bounds. The capture has no rendered output-schema surface. |
| 2026-08-13 | Codex CLI 0.147.0-alpha.6.5 | Protected HTTP lane in `tests/e2e/codex.test.ts`, the frozen request parser fixture, and adapter config tests | Clean child environment, throwaway `HOME`/`CODEX_HOME`, environment-backed target header, and loopback Responses provider | The protected streamable HTTP fixture produced six MCP declarations. Comparison recorded six info-only constraint drops, matching the stdio fixture shape. The capture has no rendered output-schema surface. |
| 2026-11-15 | Codex CLI 0.169.0 | Opt-in lane in `tests/e2e/codex.test.ts` | `CROSSCHECK_E2E_CODEX=1`; fixture server, `--env` names `MY.VAR`, `A B`, and `Q"X`, an empty server (`MCP_FIXTURE_TOOLS='[]'`), and the protected HTTP fixture | The fixture, launch-parity, empty-server, and protected HTTP cases passed on two runs; the target started with ground truth's environment names and argument tail. A fourteen-name server (sanitize collisions, the 128-byte bound, an attempt-counter retry, code-point order) produced eleven `tool-renamed` findings that `codexToolRenames` predicts and no `tool-missing`. |
| 2026-12-25 | Codex CLI 0.180.0 | Opt-in lane in `tests/e2e/codex.test.ts` | `CROSSCHECK_E2E_CODEX=1`; same cases as 0.169.0 | The fixture rendered with six info-only constraint drops: numeric bounds, `minLength`, `maxLength`, `maxItems`, and `const`; `enum` survived. The launch-parity, empty-server, and protected HTTP cases passed. |
| 2026-12-25 | Codex CLI 0.180.0 | Opt-in lane in `tests/e2e/codex.test.ts` and local runs; no new frozen fixture | A server that takes 35 s to start, `--timeout 90`; fenced and unfenced captures | The 35 s server was captured. Unfenced, Codex contacted `github.com`, `api.github.com`, and `chatgpt.com`; fenced, only loopback. |

## Claude Code

### Profile

| Setting | Behavior |
|:--|:--|
| Selection | Opt-in |
| Targets | stdio and streamable HTTP |
| Capture | Runs the installed `claude` executable with isolated `HOME` and `CLAUDE_CONFIG_DIR`, `--bare`, one strict MCP config, dummy auth, and a loopback base URL; captures the first request carrying a non-empty `tools` array. An `mcp__target__` entry that does not parse is `capture-failure`, named in the detail. A capture with no MCP tools is an empty surface: `ok` against a server that lists none, `handshake-failure` when ground truth lists tools |
| Executable | `claude` on `PATH`, launched without a shell. On Windows that means the native installer's `claude.exe`: an npm global install provides only a `claude.cmd` shim, and a missing executable is `adapter-broken` with that explanation. A launch that never started is `adapter-broken` naming the spawn error (`claude-code could not start — …`) |
| Canary | None; capture-only |
| Version | Resolves `claude --version`. A `claude-code` pin must exactly match the installed version; a mismatch is `adapter-broken` and the client is not launched |
| Environment | `CLAUDE_CONFIG_DIR`, a dummy `ANTHROPIC_API_KEY`, the loopback `ANTHROPIC_BASE_URL`, `MCP_TIMEOUT`, and `MCP_CROSSCHECK_TARGET_URL` (HTTP targets only), beside the shared capture environment |
| Feature flags | Claude Code fetches feature flags from Anthropic at startup and keeps the last values in `.claude.json`. Two of them decide its rendering: `tengu_mcp_normalize_root_combinators` flattens a root `anyOf`, `oneOf`, or `allOf` into properties, and `tengu_mcp_drop_invalid_tool_schemas` leaves a tool with an invalid schema out of the request. The fence refuses the fetch, so the adapter writes both into the throwaway `.claude.json` with the value installs hold, on for every server. A flag Anthropic changes later needs a new release of the adapter |
| Target launch | `mcpServers.target` carries only the launcher command line, with no `env` block; the launcher starts the target with ground truth's command, arguments, environment, and working directory |
| HTTP target | `type: "http"`, with the URL and every header value as `${NAME}` references to environment variables; neither is in the config file or argv. Claude Code expands a URL once, so one holding `${HOME}` arrives unchanged. It expands a header value twice, so a value containing `${NAME}` or `${NAME:-default}` would arrive changed: that is a usage error (exit 2) that names the header and never its value |
| Slow servers | `MCP_TIMEOUT`, 30 s by default, follows `--timeout` |
| Tool names | Modeled by `claudeCodeToolRenames`: each UTF-16 unit outside `[a-zA-Z0-9_-]` becomes `_`, and a name beginning `claude.ai ` also has its underscore runs collapsed and trimmed. A name longer than 128 units once prefixed with `mcp__target__` is dropped, and of names that render alike the first in `tools/list` order wins and the rest are dropped; a dropped tool reports as `tool-missing` with the reason. The order of those two drops is inferred from the minified client. A renamed tool is compared under its advertised name and reported as `tool-renamed` |
| Output | Parses exact `mcp__target__<tool>` entries from `description` and `input_schema`; native tools are ignored and no output surface is exposed |

Full `claude-code.request.json` artifacts can contain prompt, session, and client metadata. They are written only when an artifacts directory is selected and should remain local and sensitive.

### Dated measurements

| Date | Client | Evidence | Reproduction constraint | Measured surface |
|:--|:--|:--|:--|:--|
| 2026-08-13 | Claude Code 2.1.231 | `tests/fixtures/claude-code-request.json` and `src/adapters/claude-code.test.ts` | Isolated `HOME`/`CLAUDE_CONFIG_DIR`, `--bare --strict-mcp-config --mcp-config … --print ping`, and loopback `POST /v1/messages?beta=true` | Flat MCP entries carried `description` and `input_schema` with no output surface. Against the bundled fixture, root `anyOf` branches were flattened into properties, and the descriptions of the two root-union tools, `union_modes` and `branch_only_fields`, were replaced by an `Input constraint: Provide parameters for at least one of: …` summary (recorded as two `rewritten` description changes). The other exercised descriptions, types, required names, nested schemas, and constraints survived. |
| 2026-09-26 | Claude Code 2.1.283 | Opt-in lane in `tests/e2e/claude-code.test.ts` against the installed client, plus a local capture of one long-description tool; no new frozen fixture | Same as 2.1.231 | The bundled fixture rendered as on 2.1.231: all six tools, root `anyOf` flattened, and the two root-union descriptions replaced. A 4,712-character tool description was cut to its first 2,048 characters with `… [truncated]` appended, recorded as a `truncated` description change; a 4,716-character property description survived whole. |
| 2026-11-15 | Claude Code 2.1.325 | Opt-in lane in `tests/e2e/claude-code.test.ts` against the installed client | `CROSSCHECK_E2E_CLAUDE_CODE=1`; fixture server, `--env` launch parity, an empty server (`MCP_FIXTURE_TOOLS='[]'`) | The fixture, launch-parity, and empty-server cases passed; the target started with ground truth's environment names and argument tail. An eight-name server produced three `tool-renamed` findings and two `tool-missing` drops (a collision loser and a name over 128 units once prefixed), each as `claudeCodeToolRenames` predicts. |
| 2026-12-25 | Claude Code 2.1.358 | Opt-in lane in `tests/e2e/claude-code.test.ts` against the installed client | `CROSSCHECK_E2E_CLAUDE_CODE=1`; same cases as 2.1.325 | The bundled fixture rendered as on 2.1.231: root `anyOf` flattened, the two root-union descriptions replaced, everything else intact. The launch-parity and empty-server cases passed. |
| 2026-12-25 | Claude Code 2.1.358 | Opt-in lane in `tests/e2e/claude-code.test.ts` and local runs; no new frozen fixture | The header-protected fixture over HTTP; servers that take 35 s over stdio and HTTP, `--timeout 90`; HTTP servers that drop the client or answer it 401 | HTTP rendered as stdio does: six tools, two `description-altered` and two `anyof-ignored`. Both 35 s servers were captured in 35.4 s. The dropped and the refused connection were `handshake-failure`. |
| 2026-12-25 | Claude Code 2.1.283, 2.1.318, 2.1.340 (Windows), 2.1.358 (macOS) | Local captures; no new frozen fixture | A server with 41 varied input schemas, captured on an open network and behind the fence with both feature flags stored | Every MCP entry was byte-identical between the two. 33 of the 41 tools were sent, with root unions flattened. Left out: an unknown `type`, a non-array `enum`, a negative `minLength`, a boolean `exclusiveMinimum`, an array-form `items`, a repeated `required` name, an 80-character property name, and a property name holding a space and a `$`. |

## Gemini CLI

### Profile

| Setting | Behavior |
|:--|:--|
| Selection | Opt-in |
| Targets | stdio and streamable HTTP |
| Capture | Runs `gemini --skip-trust --debug -p ping` under a throwaway `HOME`/`GEMINI_CLI_HOME` with a dummy API key and `GOOGLE_GEMINI_BASE_URL` on the loopback intercept. A routing request without tools goes to `:generateContent` first; the capture is the `:streamGenerateContent` request after it, whose `tools[].functionDeclarations[]` carry each schema as `parametersJsonSchema`. An `mcp_target_` declaration that does not parse is `capture-failure`, named in the detail. A capture with no MCP tools is an empty surface: `ok` against a server that lists none, `handshake-failure` quoting the reason Gemini CLI printed when ground truth lists tools |
| Executable | `npx` on `PATH`, launched without a shell |
| Canary | None; capture-only |
| Version | The pin; otherwise the registry's latest, or the newest release within your release-age limit. The prime runs with `GEMINI_CLI_HOME` set, because Gemini CLI writes there even to print its version |
| Environment | Beside the shared capture environment: `GEMINI_CLI_HOME`, `GEMINI_CLI_SYSTEM_SETTINGS_PATH` and `GEMINI_CLI_SYSTEM_DEFAULTS_PATH` on files that do not exist, so the machine's settings and policies are not read, `GEMINI_API_KEY`, `GOOGLE_GEMINI_BASE_URL`, and the variables the settings refer to |
| Tool policy | A user policy allows every tool. Headless, Gemini CLI denies what it would ask a user about and leaves a denied tool out of the request: every MCP tool, and, even on a server with `trust: true`, one named like a denied built-in (`write_file`, `run_shell_command`, `replace`, `web_fetch`, `activate_skill`). An interactive session sends them all |
| Startup limit | `mcpServers.target.timeout` follows `--timeout`; Gemini CLI's default is 10 minutes. It holds its first request until the server has connected or failed |
| Target launch | `mcpServers.target` carries only the launcher command line, with no `env`; the launcher starts the target with ground truth's command, arguments, environment, and working directory |
| HTTP target | `type: "http"` with the URL and one `$MCP_CROSSCHECK_TARGET_HEADER_<n>_ESCAPED` reference for each header; values exist only in the client's environment. Gemini CLI expands `$NAME`, `${NAME}`, and `${NAME:-default}` in every setting, and expands header values a second time, so each `$` in a URL, header value, or argument is passed in a form that arrives unchanged. So is each `%` in a header value on Windows, where Gemini CLI also expands `%NAME%` |
| Tool names | Modeled by `geminiToolRenames`, a port of `generateValidName` (`packages/core/src/tools/mcp-tool.ts`, v0.74.1): each UTF-16 unit outside `[A-Za-z0-9_\-.:]` becomes `_` (`sanitized`), and a name longer than 63 characters with its `mcp_target_` prefix, so longer than 52 without it, keeps its first and last 30 characters around `...` (`shortened`). Of the names that render alike, the last in `tools/list` order wins and the rest are `tool-missing` with that reason. A tool that renders as `ask_user` is also `tool-missing`: Gemini CLI turns its built-in of that name off outside an interactive session, and every tool of that name with it |
| Added parameter | Gemini CLI adds `wait_for_previous` to every tool's properties, over one the server declared. The adapter removes it before comparing |
| Output | Captures input schemas only and exposes no rendered output surface |

Limits:

- Gemini CLI reads only the first page of `tools/list`. On a server that pages its list, every tool past the first page is `tool-missing`.
- Before 0.70.0, Gemini CLI cannot connect to any HTTP server from inside the capture when it runs on Node 26 (measured 0.61.0 to 0.69.0 on 26.15.1): it answers with `Unexpected content type: null` once `NO_PROXY` is set, as the capture sets it. The run is a `handshake-failure` that says so. stdio is not affected.
- A server that declares `wait_for_previous` itself has it overwritten by Gemini CLI. The run fails with `property-missing` at `<tool>.wait_for_previous`, or `empty-request-body` when it is the tool's only property.
- Raw `gemini.request.json` holds the prompt and the workspace path, and is local-sensitive.

### Dated measurements

| Date | Client | Evidence | Reproduction constraint | Measured surface |
|:--|:--|:--|:--|:--|
| 2026-12-25 | Gemini CLI 0.74.1 | `tests/fixtures/gemini-request.json`, `src/adapters/gemini.test.ts`, and the opt-in lane in `tests/e2e/gemini.test.ts` | `CROSSCHECK_E2E_GEMINI=1`; Node 26.15.1; bundled fixture over stdio and the protected HTTP fixture, with `$` in its header value and URL | Six tools over both transports with one finding: `type: ["string", "null"]` rendered as `type: "string", nullable: true`, recorded as `property-retyped` (fail) at `typed_edges.nullable_note`. Every other type, description, constraint, required field, and root union survived. The tool entries were byte-identical with and without the loopback fence. |
| 2026-12-25 | Gemini CLI 0.74.1 | Local `--artifacts` captures; the names are pinned in `src/adapters/gemini.test.ts` | 21 awkward names, pairs that render alike in both listing orders, tools named like built-ins, and a list paged four tools at a time | `geminiToolRenames` predicted all 21 names. Of two names that render alike the last listed was sent, in either order. With `trust: true` alone, `write_file`, `run_shell_command`, `replace`, `activate_skill`, `web_fetch`, and `ask_user` were left out; with the allow-all policy only `ask_user` was, and an interactive session sent all six. Tools past the first page were not sent. |
| 2026-12-25 | Gemini CLI 0.61.0 to 0.73.0 | Local pinned runs; no new frozen fixture | Node 26.15.1; one run per release over HTTP, and 0.61.0 and 0.73.0 over stdio | Over HTTP, 0.61.0, 0.64.0, and 0.66.0 to 0.69.0 got no tools from a healthy server, and 0.70.0, 0.72.1, and 0.73.0 got all six. Over stdio, 0.61.0 and 0.73.0 rendered the fixture as 0.74.1 does. |

## OpenCode

### Profile

| Setting | Behavior |
|:--|:--|
| Selection | Opt-in |
| Targets | stdio and streamable HTTP |
| Capture | Runs `opencode run --model crosscheck/stub ping` with one provider, `@ai-sdk/openai-compatible` on the loopback intercept, and captures the first Chat Completions request carrying a non-empty `tools` array. The title request sent beside it has none. A `target_` entry that does not parse is `capture-failure`, named in the detail. A capture with no MCP tools is an empty surface: `ok` against a server that lists none, `handshake-failure` when ground truth lists tools |
| Executable | `npx` on `PATH`, launched without a shell. A missing `npx` is `adapter-broken` naming what provides it; any other spawn failure is `adapter-broken` with the spawn error |
| Canary | None; capture-only |
| Version | The pin; otherwise `npm view opencode-ai version`; otherwise, or when your release-age limit rules that release out, what `npx -y opencode-ai@latest --version` prints. The launch names the spec the prime installed |
| Install | The package links its platform binary from an install script, which npm 12 skips by default, so the `--version` prime sets `npm_config_allow_scripts=opencode-ai`. npx reuses a copy it already holds: one that npm 12 installed without the script is `adapter-broken`, and the detail names the `npm cache npx` commands that find and delete it |
| Environment | The prime and the launch both get `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, and `XDG_STATE_HOME` in the throwaway `HOME`, because OpenCode creates its directories there even for `--version`; the prime's temp directory is there too. The launch adds `OPENCODE_DISABLE_MODELS_FETCH=1`, which stops the provider catalog request to `models.opencode.ai`, and `OPENCODE_DISABLE_PROJECT_CONFIG=1`, which stops it reading configuration and instructions from the working directory's ancestors. npm's offline mode also ends the plugin install OpenCode attempts on every start |
| Configuration | The whole configuration is JSON in `OPENCODE_CONFIG_CONTENT`; no file is written. OpenCode replaces `{env:NAME}`, then `{file:path}`, in that text before parsing it. The brace that would open either is written as `\u007b`, so a URL, a header value, or a path that holds one arrives unchanged and no file is read |
| Target launch | `mcp.target.command` is the launcher command line; the launcher starts the target with ground truth's command, arguments, environment, and working directory |
| HTTP target | `{"type": "remote", "oauth": false}` with the URL and the header values. The values are only in the client's environment, never in a file, its arguments, or a report |
| Slow servers | `mcp.target.timeout` follows `--timeout`, in milliseconds. The MCP SDK inside OpenCode also ends the `initialize` request at 60 s and no setting changes that, so a server that needs longer is `handshake-failure` whatever `--timeout` says. The detail names the limit |
| Tool names | Modeled by `opencodeToolRenames`, a port of `sanitize` and `toolName` (`packages/opencode/src/mcp/catalog.ts`, v1.19.6): each UTF-16 unit outside `[a-zA-Z0-9_-]` becomes `_`, after the prefix `target_`, with no length limit. Of names that render alike, OpenCode keeps the last in `tools/list` order; the others are `tool-missing`. A renamed tool is compared under its advertised name and reported as `tool-renamed` |
| Output | Captures input `parameters` only and exposes no rendered output surface |

Limits:

- The capture shows the schemas OpenCode sends a generic OpenAI-compatible provider. The changes it makes for particular providers and model ids (OpenAI, Azure, Gemini, Kimi) are not exercised.
- A machine-level managed OpenCode configuration is merged whatever the isolated home.

### Dated measurements

| Date | Client | Evidence | Reproduction constraint | Measured surface |
|:--|:--|:--|:--|:--|
| 2026-12-25 | OpenCode 1.19.6 | `tests/fixtures/opencode-request.json`, `src/adapters/opencode.test.ts`, and the opt-in lane in `tests/e2e/opencode.test.ts` | `CROSSCHECK_E2E_OPENCODE=1`; bundled fixture over stdio and header-protected HTTP, macOS | Six tools over both transports. Descriptions, nested schemas, every constraint, and root `anyOf` are verbatim. The root is forced to `type: "object"` and `additionalProperties: false`, so `branch_only_fields`, whose properties exist only inside `anyOf` branches, accepts no valid input: two `property-excluded` fails, `by_id` and `by_name`. The same capture without the proxy fence had identical tool entries. |
| 2026-12-25 | OpenCode 1.19.6 | Local runs; no new frozen fixture | A 21-name server listing `a.b` before `a_b`; servers that start after 3, 35, and 70 s; npm 12.2.3 | 20 of 21 tools arrived, `a.b` was missing, and `opencodeToolRenames` predicts every name. With `--timeout 90` the 35 s server was captured; with `--timeout 120` the 70 s one was not. The install and the capture passed on npm 12 from an empty cache. |

## Crush

### Profile

| Setting | Behavior |
|:--|:--|
| Selection | Opt-in |
| Targets | stdio and streamable HTTP |
| Capture | Runs `crush run --quiet --data-dir <dir> --model crosscheck/stub ping` with one `openai-compat` provider on the loopback intercept, and captures the first Chat Completions request carrying a non-empty `tools` array. Its title requests have none. An `mcp__target__` entry that does not parse is `capture-failure`, named in the detail. A capture with no MCP tools is an empty surface: `ok` against a server that lists none, `handshake-failure` when ground truth lists tools |
| Executable | `npx` on `PATH`, launched without a shell. A missing `npx` is `adapter-broken` naming what provides it; any other spawn failure is `adapter-broken` with the spawn error |
| Canary | None; capture-only |
| Version | The pin; otherwise `npm view @charmland/crush version`; otherwise, or when your release-age limit rules that release out, what `npx -y @charmland/crush@latest --version` prints. The launch names the spec the prime installed |
| Install | The package downloads its platform binary from the matching GitHub release and checks its SHA-256: in its install script, or at the first start where npm skips install scripts (npm 12). The `--version` prime runs outside the fence and covers both, so the launch needs no network |
| Environment | `CRUSH_GLOBAL_CONFIG`, `CRUSH_GLOBAL_DATA`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, and `XDG_CACHE_HOME` are in the throwaway `HOME` for the prime and the launch. The configuration turns off metrics and provider updates. Crush checks `api.github.com` for a new release at start and has no setting against it; the fence refuses that connection |
| Configuration | A `crush.json` in the throwaway `HOME`. Crush expands the command, each argument, the URL, and each header value as shell here-document text, `$(command)` included, so crosscheck writes every `\`, `$`, and backtick in them with a backslash. Each arrives unchanged and nothing in it runs |
| Target launch | `mcp.target` carries only the launcher command line; the launcher starts the target with ground truth's command, arguments, environment, and working directory |
| HTTP target | `{"type": "http"}` with the URL. Configured headers name generated `MCP_CROSSCHECK_TARGET_HEADER_<n>` variables; the values exist only in the isolated child environment. Crush leaves out a header whose value is empty |
| Slow servers | Crush sends its first request 10 s after it starts (`InitWaitBudget`), whatever the server's `timeout` says, and leaves out a server that is not ready. That is `handshake-failure`, and the detail names the limit |
| Tool names | Modeled by `crushToolRenames`, a port of `Tool` (`internal/mcpname/mcpname.go`, v1.2.1) for the prefix `mcp__target__`: characters outside `[a-zA-Z0-9_-]` become `_`, runs of `_` collapse to one, and `_` is trimmed from the ends (`x` when nothing is left). When that changes the name, or the whole name passes 64 characters, the name is cut to fit and ends in `__<6 hex of sha256("target\0<tool>")>`. No name is dropped. A renamed tool is compared under its advertised name and reported as `tool-renamed` |
| Output | Captures input `parameters` only and exposes no rendered output surface |

Limits:

- Crush reads only the first page of `tools/list`. On a server that pages its list, every tool past the first page is `tool-missing`.
- A system-wide `/etc/crush/crush.json` is merged whatever the isolated home.

### Dated measurements

| Date | Client | Evidence | Reproduction constraint | Measured surface |
|:--|:--|:--|:--|:--|
| 2026-12-25 | Crush 1.2.1 | `tests/fixtures/crush-request.json`, `src/adapters/crush.test.ts`, and the opt-in lane in `tests/e2e/crush.test.ts` | `CROSSCHECK_E2E_CRUSH=1`; bundled fixture over stdio and header-protected HTTP, macOS | Six tools over both transports. Crush sends only each schema's root `properties` and `required`, so root unions are lost: `empty-request-body` (fail) on `branch_only_fields`, whose properties exist only inside `anyOf` branches, and `anyof-ignored` (info) on `union_modes`. Property constraints are verbatim. The same capture without the proxy fence had identical tool entries. |
| 2026-12-25 | Crush 1.2.1 | Local runs; no new frozen fixture | A 21-name server listing both `a.b` and `a_b`; servers that start after 3, 8, and 35 s; npm 12.2.3 | All 21 tools arrived, 13 of them hashed, and `crushToolRenames` predicts every name. The 3 s and 8 s servers were captured; the 35 s one was not, with `--timeout 90`. The install and the capture passed on npm 12 from an empty cache. |
| 2026-12-25 | Crush 1.1.0 | Local run; no new frozen fixture | Pin `crush=1.1.0`; bundled fixture over stdio | The same six tools and two findings as 1.2.1. |

## GitHub Copilot CLI

### Profile

| Setting | Behavior |
|:--|:--|
| Selection | Opt-in |
| Targets | stdio and streamable HTTP |
| Capture | Runs `copilot -p ping --allow-all-tools --disable-builtin-mcps --additional-mcp-config @<file>` against a loopback provider (`COPILOT_PROVIDER_TYPE=openai`) and captures the first Chat Completions request carrying a non-empty `tools` array. A `target-` entry that does not parse is `capture-failure`, named in the detail. A capture with no MCP tools is an empty surface: `ok` against a server that lists none, `handshake-failure` when ground truth lists tools |
| Executable | `npx` on `PATH`, launched without a shell. A missing `npx` is `adapter-broken` naming what provides it; any other spawn failure is `adapter-broken` with the spawn error |
| Canary | None; capture-only |
| Version | The pin; otherwise `npm view @github/copilot version`; otherwise, or when your release-age limit rules that release out, what `npx -y @github/copilot@latest --version` prints. The launch names the spec the prime installed. `COPILOT_AUTO_UPDATE=false` in both, because Copilot otherwise runs a newer release it finds in its package cache |
| Environment | The launch gets throwaway `HOME`, `COPILOT_HOME`, and `TMPDIR`, `PATH`, the loopback fence, `COPILOT_OFFLINE=true`, `COPILOT_MCP_TOOL_CACHE=false`, a placeholder provider key, the generated header variables (HTTP targets only), and the npm settings every npx launch gets. The prime gets the throwaway `COPILOT_HOME` too, since `--version` makes a log directory there |
| Package cache | Each release unpacks once, about 350 MB, under `pkg/<platform>/<version>` in `COPILOT_PKG_CACHE_HOME`, else `COPILOT_CACHE_HOME`, else `~/Library/Caches/copilot` (macOS), `%LOCALAPPDATA%\copilot` (Windows), or `${XDG_CACHE_HOME:-~/.cache}/copilot`, which is where the caller's own Copilot CLI keeps it. A run removes no other release. It is stopped by a kill, so it leaves two lock files of a few bytes in its release's directory |
| Startup limit | The server's `timeout` follows `--timeout`. Copilot takes anything under 60 s as 60 s, so a shorter `--timeout` ends the run first |
| Target launch | The `mcpServers.target` entry carries only the launcher command line, with no `env`; the launcher starts the target with ground truth's command, arguments, environment, and working directory. `deferTools: "never"` keeps a long tool list in the request |
| HTTP target | Header values are `${MCP_CROSSCHECK_TARGET_HEADER_<n>}` references, which Copilot expands once from the isolated child environment. It expands `$NAME`, `${NAME}`, and `${NAME:-default}` in a URL too, so each `$` in the target's URL is written as a reference to a variable that holds one, and the URL arrives unchanged |
| Tool names | Modeled by `copilotToolRenames`. The rewriting is that of `app.js` in `@github/copilot` 1.0.63, the last release published as plain JavaScript; the order and the clashes are measured on 1.0.129. `@` becomes `-`; each dot-separated label with a non-ASCII character becomes `xn--` and its Punycode, with no case folding or normalization; every other character outside `[A-Za-z0-9_-]`, dots included, becomes `-`. In UTF-8 byte order of the advertised names, a name past 64 characters with `target-` is cut to 64, then numbered from 2 while the result is taken. A name that fits is never numbered: of names that render alike, Copilot sends only the last in that order, and each of the others is `tool-missing`. A renamed tool is compared under its advertised name and reported as `tool-renamed` |
| Output | Captures input `parameters` only and exposes no rendered output surface |

Copilot moves the constraints it drops into the description as text (`{minLength: 1, maxLength: 200}`), and a root `anyOf` into the root schema's own description. The name rule is not documented by GitHub, so a release can change it without notice; a name outside the modeled rule is then `tool-missing`.

### Dated measurements

| Date | Client | Evidence | Reproduction constraint | Measured surface |
|:--|:--|:--|:--|:--|
| 2026-12-25 | Copilot CLI 1.0.129 | `tests/fixtures/copilot-request.json`, `src/adapters/copilot.test.ts`, and the opt-in lane in `tests/e2e/copilot.test.ts` | `CROSSCHECK_E2E_COPILOT=1`; bundled fixture over stdio, the header-protected fixture over HTTP, an empty server (`MCP_FIXTURE_TOOLS='[]'`), and a 150-tool server | Six tools over both transports, with eleven findings: five `constraint-dropped` (info; numeric bounds, `minLength`, `maxLength`, `maxItems`), `anyof-ignored` on both root unions (info), and `property-untyped` and `description-lost` (fail) on `branch_only_fields.by_id` and `by_name`, which render as `{}`. All 150 tools were in the request. The full `tools` array, built-ins included, was identical with and without the loopback fence. |
| 2026-12-25 | Copilot CLI 1.0.129 | Local `--artifacts` captures of four servers advertising 381 names; no new frozen fixture. The pinned names in `src/adapters/copilot.test.ts` come from them | Non-ASCII labels, all four Unicode full stops, emoji, control characters, names past the cut, clashes in every order, repeated names | `copilotToolRenames` predicts every name sent and every name left out. |
| 2026-12-25 | Copilot CLI 1.0.128 | Local `--artifacts` capture of a 21-name server | `--pin copilot=1.0.128`, with 1.0.129 also in the package cache | The pinned release ran, and sent the same names as 1.0.129. |

## Goose

### Profile

| Setting | Behavior |
|:--|:--|
| Selection | Opt-in |
| Targets | stdio, streamable HTTP |
| Capture | Runs the installed `goose run --no-session -t ping` under a throwaway `HOME` and `GOOSE_PATH_ROOT`, with the loopback intercept as its OpenAI host; captures the first Chat Completions request carrying a non-empty `tools` array. A `target__` entry that does not parse is `capture-failure`, named in the detail. A capture with no `target__` tool is an empty surface: `ok` against a server that lists none, `handshake-failure` when ground truth lists tools, quoting the reason Goose prints for a server it could not start |
| Executable | `goose` on `PATH` (Homebrew: `block-goose-cli`; the Homebrew formula named `goose` is an unrelated database migration tool). Measured on 1.64.0. A Goose too old for `goose run --no-session`, such as 1.0.5, is `adapter-broken` quoting its own usage error |
| Canary | None; capture-only |
| Version | Resolves `goose --version`, asked with the throwaway `GOOSE_PATH_ROOT` because that command writes a log. A `goose` pin must exactly match the installed version; a mismatch is `adapter-broken` and the client is not launched |
| Environment | The launch gets the throwaway `HOME` and `GOOSE_PATH_ROOT`, `GOOSE_PROVIDER=openai`, a placeholder `GOOSE_MODEL` and `OPENAI_API_KEY`, the loopback `OPENAI_HOST`, `GOOSE_DISABLE_KEYRING=1`, `GOOSE_TELEMETRY_ENABLED=false`, `PATH`, the loopback fence, and the generated header variables (HTTP targets only) |
| Target launch | `config/config.yaml` under `GOOSE_PATH_ROOT`, written as JSON, names one extension, `target`. For stdio it carries only the launcher command line. For HTTP, `uri` and `headers` are references to variables: header values are in the environment only, and the URL is in the extension's own `envs`. Goose expands `$NAME` and `${NAME}` once, so a URL or header value that holds either arrives unchanged |
| Tool names | Modeled by `gooseToolRenames`, a port of `provider_safe_tool_name` (`crates/oi-kit-agent/src/mcp/lease.rs`, 1.64.0): a name that is not `[a-zA-Z0-9_-]{1,64}` once prefixed with `target__` becomes its first 55 characters with the others replaced by `_`, then `_` and 8 hex digits of the prefixed name's BLAKE3. Of names that render alike, which takes a tool advertised under another's hashed name, the first in `tools/list` order wins; a name holding a Unicode Tag character (U+E0000 to U+E007F) is dropped. A dropped tool reports as `tool-missing` with the reason; a renamed one is compared under its advertised name and reported as `tool-renamed` |
| Output | Parses `target__<tool>` functions from `description` and `parameters`. Goose's 17 built-in tools are prefixed with another extension's name (`apps__`, `extensionmanager__`) or sent bare (`shell`, `edit`), and are ignored. No output surface is exposed |

Limits:

- Goose waits 10 s for the answer to its first request, `server/discover`, over stdio and HTTP alike, and drops a server that takes longer, whatever `--timeout` says. The `handshake-failure` detail names the limit. `--timeout` does set the limit on `tools/list`.
- Goose drops a tool whose input or output schema holds a Unicode Tag character in a property name or a value; from descriptions and titles it only strips them. The drop reports as `tool-missing` without a reason, because the rename model sees names only.
- An HTTP server that accepts ground truth but answers Goose with a 401 and offers OAuth sign-in makes Goose open a browser (from its source; not measured).
- Goose also reads a machine-wide `/etc/goose/config.yaml` (`%PROGRAMDATA%\goose\config.yaml` on Windows), and no variable turns that off.

### Dated measurements

| Date | Client | Evidence | Reproduction constraint | Measured surface |
|:--|:--|:--|:--|:--|
| 2026-12-25 | Goose 1.64.0 (macOS arm64) | `tests/fixtures/goose-request.json`, `src/adapters/goose.test.ts`, and the opt-in lane in `tests/e2e/goose.test.ts` | `CROSSCHECK_E2E_GOOSE=1`; fixture server, `--env` launch parity, an empty server, the protected HTTP fixture, a server that dies under Goose, and a twelve-name server | All six tools rendered over both transports with one finding: `type: ["string", "null"]` became `"string"`, a `property-retyped` fail at `typed_edges.nullable_note`. The twelve-name server produced seven `tool-renamed` findings and two `tool-missing` drops, each as `gooseToolRenames` predicts. |
| 2026-12-25 | Goose 1.64.0 (macOS arm64) | Local runs; no frozen fixture | Fixture started after a delay, `--timeout 90` for the longest | Servers that took 3 s and 9 s rendered all six tools. One that took 35 s over stdio, and one that answered after 14 s over HTTP, were dropped: `handshake-failure`, `uncorrelated error response: expected id 1, error response carried 0`. |
| 2026-12-25 | Goose 1.64.0 (macOS arm64) | Local fenced and unfenced captures of the fixture | Same configuration, with and without the loopback fence | The 23 tool entries were identical. Unfenced, Goose downloaded its model catalog from `models.dev`; fenced, its only connections were on loopback, and it did not wait on the refused one. |

## Updating measurements

Every fixture re-capture or new frozen adapter fixture adds a dated row naming the client version, fixture, parser test, and reproduction constraint. Committed request fixtures keep only the parser-relevant payload. Complete raw requests belong only in an explicitly selected local artifacts directory because they may contain volatile or sensitive client metadata.

Target headers do not change that boundary. Crosscheck removes exact configured values from its statuses, findings, human/JSON reports, and persisted `report.json`. Raw ground-truth and adapter captures can contain arbitrary server echoes or transformed values, so the entire artifacts directory remains local-sensitive.
