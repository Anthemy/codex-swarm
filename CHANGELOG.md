# Changelog

All notable changes to `codex-swarm` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.6.0] - 2026-12-15

Initial public open-source release of `codex-swarm`.

### Added
- **Zero-Daemon Single-Process Stdio MCP Server (`dist/mcp-server.js`)**: Coordinates OpenAI Codex CLI and Desktop sessions over `codex app-server` v2 (`stdio://` or `ws://`) with lazy startup and clean `stdin` EOF teardown.
- **Attached Persistent Worker Threads**: `thread/fork(attachToSource: true)` worker lifecycle with three dynamic tools (`swarm`, `post_message`, `read_board`), zero-token idle parking, `skills` attachment (`SkillUserInput`), and configurable `mcp_allowlist`.
- **Relational SQLite WAL Store (`state-v3.sqlite`)**: Built-in `node:sqlite` (`DatabaseSync`) storage with indexed recipient lookups, incremental `read_board` byte-budget pagination, piggybacked `unread_mentions`, and offline CLI inspection (`list`, `export`, `board`, `watch`, `clean`).
- **Adaptive Workspace Isolation & Batch Primitives**:
  - `inherit` + `owned_paths` glob lease conflict detection, sandbox `writableRoots` narrowing, and post-turn `fileChange`/diff auditing.
  - `share` Git worktrees with automatic Git-ignored dependency junctions (`node_modules`, `.venv`, `venv`) and `branch` standalone clones.
  - Batch `add{members}`, gated batch `merge{names, acceptance_cmd}` with atomic rollback, and batch `kill{names | all_workers}` with dirty-worktree archival (`refs/swarm-archive/...`).
- **Adversarial Verification & Reliability Engine**: Built-in Adversarial Verifier Protocol for read-only reviewers, bounded `AppServerClient` startup retries, in-place `thread/settings/update` model hot-swap, `steer`/`interrupt` delivery modes, and zero-token `DeterministicMonitor`.
- **Bilingual Web Board & Terminal Watch**: Session-local `127.0.0.1` HTTP+SSE Web UI with Overview, Discussion Board, Members, Hive/Mentions Graph playback, offline read-only SQLite fallback, and live English / Simplified Chinese (`EN` / `中文`) switching, alongside reconnecting `codex-swarm watch`.
- **Cross-Platform Installer & Doctor**: Backup-safe `~/.codex/config.toml` patching and `$swarm` skill sync via `codex-swarm install`, `uninstall`, and `doctor`.
- **Open-Source Repository Infrastructure**: Apache-2.0 `LICENSE`, English & Simplified Chinese READMEs, architecture guide, GitHub Actions CI/Release workflows, issue/PR templates, Dependabot, `CONTRIBUTING.md`, and `SECURITY.md`.
