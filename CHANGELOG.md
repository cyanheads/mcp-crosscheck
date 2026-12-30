# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-12-30 · ⚠️ Breaking

Exit status 3 for a client that never started, so a gate can tell a broken machine from a failing server

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-12-25

Opt-in adapters for Gemini CLI, OpenCode, Crush, GitHub Copilot CLI, and Goose, and Codex and Claude Code no longer connect beyond loopback during a capture

## [0.3.1](changelog/0.3.x/0.3.1.md) — 2026-12-25

An interrupted run kills its client processes and removes its scratch directory, and error excerpts end on the line that names the error

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-11-15 · ⚠️ Breaking · 🛡️ Security

A stdio target starts the same way under ground truth and every client, and new rules report renamed tools and captures that could not be read

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-09-26 · ⚠️ Breaking

Every --json run prints one versioned document, caller mistakes exit 2 before any process starts, and new rules report altered constraints, altered descriptions, and excluded properties

## [0.1.0](changelog/0.1.x/0.1.0.md) — 2026-08-13

Launch release with Windows process support, a contributor guide, and secret-safe GitHub issue forms

## [0.0.5](changelog/0.0.x/0.0.5.md) — 2026-08-13

Streamable HTTP targets accept request headers, and versioned baseline files classify findings as new, acknowledged, or stale

## [0.0.4](changelog/0.0.x/0.0.4.md) — 2026-08-13

Opt-in Claude Code adapter, plus findings for lost nested required names, collapsed nested output objects, and changed types

## [0.0.3](changelog/0.0.x/0.0.3.md) — 2026-08-09

Comparison goes past root properties to nested objects, array elements, fields declared only in anyOf/oneOf branches, and output schemas

## [0.0.2](changelog/0.0.x/0.0.2.md) — 2026-08-09

Bundled MCP fixture server with schemas designed to break converters, and an end-to-end suite that runs the real CLI against it

## [0.0.1](changelog/0.0.x/0.0.1.md) — 2026-08-09

Initial release: runs MCP Inspector, mcpo, and Codex CLI against a server and diffs the tools each one renders against tools/list
