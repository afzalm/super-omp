# Super OMP: Architecture Analysis & FreeHand Integration Strategy

> **Goal:** Combine **OMP** (`super-omp`)—a high-performance TypeScript/Bun + Rust multi-provider agent harness—with **FreeHand** (`enhancer/FreeHand-0.1.5`)—a local-first human workbench, desktop shell, and workspace organizer—into a unified **Super OMP** platform, building on OMP's existing daemon, session, worktree, prediction, and secret subsystems without duplicating them.

---

## First milestone: FreeHand workflow on OMP

Super OMP starts with the coding workflow. `workflow.freehand: true` adds FreeHand-inspired guidance at OMP's shared session prompt builder. It works with the session's selected model and tools, including a shell-only run using `--tools bash`. OMP's existing mounted command catalog supports on-demand MCP and tool help through `tools.commands` and `tools.commandDocs`. The user can also opt into OMP's experimental notes-backed context windows separately with `compaction.experimentalContextManagement`.

The first comparison should hold the model, effort, tool allowlist, and tasks fixed and toggle `workflow.freehand`. Record accepted task outcomes, elapsed time, tool calls, and input and output tokens. Compare the default toolset against Bash-only in a separate run so that tool availability and workflow guidance can be evaluated independently.

Run `bun run super-omp` to load the workflow for one session. After tool calls OMP attaches a hidden usage update to the next model request. It reads the same session statistics as OMP, marks incomplete token counts, and skips the stop boundary so it cannot extend a completed run. FreeHand's editable transcript remains a separate design question. Evaluate OMP's notes-backed context windows first and verify provider replay, tool-call/result pairing, and persisted session history for any new context controls.

The phases below cover the workbench in dependency order. Workflow evaluation can proceed independently of that work.

---

## 1. Executive Summary

| Dimension | OMP (`super-omp`) | FreeHand (`0.1.5`) | Super OMP (Target) |
| :--- | :--- | :--- | :--- |
| **Core Strength** | Deep agent harness, 60+ providers, ~80k LoC Rust natives, LSP/DAP, subagent swarms, Mnemopi memory, Snapcompact, per-user daemon (`src/daemon/`), prediction (`src/predict/`), secret obfuscation (`src/secrets/`), TUI/RPC/ACP | Organized human workbench: Web UI, Electron Desktop, project/worktree grouping, per-turn file snapshots with 3-way line-level undo, diff-to-composer review, isolated user PTY/web preview, repo trust gate | OMP's engine, providers, daemon, and Rust runtime powering a unified TUI + Local Web Workbench (`omp web`) + Electron Desktop app |
| **Runtime** | Bun (`>= 1.4.4`), TypeScript (`^7.0.2`), Rust N-API (`crates/`) | Python (`3.9+` runtime / `3.10+` CLI), vanilla JS/CSS/HTML, Electron (`^45`) | **Bun + TypeScript + Rust N-API** backend; **React 19 / Vite** workbench (`packages/workbench-web` sharing `collab-web` / `pi-wire`) + **Electron** shell (`packages/desktop`) |
| **Primary Surfaces** | Terminal TUI (`pi-tui`), Print (`-p`), SDK, RPC (`--mode rpc`), ACP (`omp acp`), Collab Guest (`collab-web`) | Terminal TUI (`prompt_toolkit`/`rich`), Local Web (`freehand web`), Electron Desktop (`desktop/`), ACP (`freehand acp`) | All OMP surfaces **plus** `omp web` (local workbench HTTP/WS bridge backed by OMP's daemon) and `Super OMP Desktop` |
| **Organization Model** | Session JSONL/SQL, `session-pins.json`, `session-worktree` / `omp wt`, `omp gc`, `session-leases` | Projects, No-project isolated workspaces, parent-grouped worktrees, soft-delete Trash, Activity Center, SQLite UI state | Unified Project/Workspace/Worktree workbench extending OMP's existing pins, worktrees, leases, and `omp gc` |

---

## 2. How OMP (`super-omp`) Is Built

OMP is a Bun monorepo (`package.json`, workspaces `packages/*` and `python/robomp/web`) combining a TypeScript agent/UI layer with a ~80k LoC Rust native workspace (`crates/`).

### 2.1 Workspace Packages (`packages/`)

- **`@oh-my-pi/pi-coding-agent` (`packages/coding-agent`)**: Primary CLI (`bin: omp` → `src/cli.ts`), SDK (`src/sdk.ts`), and runtime orchestrator.
  - **Entry Modes**: Interactive TUI (`src/modes/interactive-mode.ts`), Print (`src/modes/print-mode.ts`), RPC over stdio NDJSON (`src/modes/rpc/rpc-mode.ts`), ACP (`src/modes/acp/`), and single-binary worker host re-entry (`declareWorkerHostEntry()` in `src/cli.ts`).
  - **Per-User Modular Daemon (`src/daemon/`)**: Already runs as a single background worker (`DAEMON_WORKER_ARG` = `__omp_worker_daemon`) with hello/token auth, IPC tunnels, idle exit, live in-place `upgrade` re-exec, and 14 registered modules in `src/daemon/modules/index.ts` (`lsp`, `disasm`, `blob`, `infer`, `speech`, `predict`, `agents`, `mutex`, `provider-slots`, `mcp`, `transcripts`, `perf`, `judgment`, `session-leases`).
  - **Existing Session, Workspace & Maintenance Primitives**:
    - `src/session/session-pins.ts` — cross-process locked `~/.omp/session-pins.json` pinning.
    - `src/session/session-workspace.ts` — multi-directory `SessionWorkspace` (`cwd` + `directories`).
    - `src/session/session-worktree.ts`, `src/worktree/`, `src/commands/worktree.ts` (`omp worktree` / `omp wt`) — managed Git + `ovnfs` + `crates/iso` worktrees.
    - `src/session/user-turn-rewind.ts` & `src/tools/checkpoint.ts` — **conversation-level** rewind and investigation checkpoints (does *not* rewind working-tree files).
    - `src/session/sql-session-storage.ts`, `src/session/transcript-index.ts`, `src/session/session-listing.ts` — Bun.SQL storage adapter and indexed listing.
    - `src/commands/gc.ts` (`omp gc`) — dry-run/apply disk maintenance (`--blobs`, `--archive`, `--wal`, `--stale`, `--compress`, `--strip`, `--json`).
    - `src/activity/index.ts` — transcript/subagent activity feed; `src/daemon/modules/session-leases.ts` — live session ownership & move coordination.
    - `src/predict/` & `crates/predict` (`src/daemon/modules/predict.ts`, `omp predict`) — next-turn/prompt prediction.
    - `src/secrets/` — secret detection, placeholder obfuscation, and `tool-io-transform.ts` / `provider-stream.ts` redaction.
    - `src/web/` — web search & fetch subsystem (note: directory name is already taken).
  - **Built-in Tools (`src/tools/`)**: `read` (archive/PDF/SQLite/binary), `write`, `edit` (hashline patches in `src/edit/`), `ast_edit`, `ast_grep`, `grep`, `glob`, `resolve`, `bash` (in-process Rust bash 5.3 + PTY), `eval` (persistent Python/Bun JS kernels), `lsp` (14 ops), `debug` (28 DAP ops), `security_scan`, `task` (subagents/worktrees), `todo`, `ask`, `browser`, `computer`, `web_search`, `gh`/`gl`, `checkpoint`/`rewind`, memory tools (`retain`, `recall`, `reflect`, `memory_edit`), and `learn`/`manage_skill`.
  - **Internal URLs (`src/internal-urls/`)**: Transparent scheme resolution (`git://`, `pr://`, `mcp://`, `memory://`, `session://`, `skill://`, `conflict://`, `rule://`, `security://`, `ssh://`, `vault://`, etc.).
  - **Extensibility (`src/extensibility/` & `src/capability/`)**: `ExtensionAPI` lifecycle hooks and unified discovery across `.omp`, `.claude`, `.codex`, `.opencode`, `.agents`, `AGENTS.md`, and `CLAUDE.md`.
- **`@oh-my-pi/pi-agent-core` (`packages/agent`)**: Core ReAct loop (`src/agent.ts`, `src/agent-loop.ts`), append-only context, live steering (`src/live-steering.ts`), speculative execution, compaction, and replay policy.
- **`@oh-my-pi/pi-ai` (`packages/ai`) & `@oh-my-pi/pi-catalog` (`packages/catalog`)**: 60+ LLM providers, OAuth/auth broker, fallback chains, and declarative KDL model/provider policy (`packages/catalog/src/compat/rules/` → `rules.json` via `bun run gen:compat`) with 9 intent-based model roles.
- **`@oh-my-pi/pi-tui` (`packages/tui`)**: Reactive JSX terminal UI over Tern Surface Protocol (TSP) or terminal rows.
- **`@oh-my-pi/pi-natives` (`packages/natives`) + Rust Crates (`crates/`)**: N-API native addon covering `crates/shell` (bash 5.3 + `crates/builtins`), `crates/vcs`, `crates/iso`, `crates/diff`, `crates/edit`, `crates/ast`, `crates/vfs`, `crates/xfs`, `crates/voice`, `crates/predict`, and `crates/natives`.
- **`@oh-my-pi/collab-web` (`packages/collab-web`) & `@oh-my-pi/pi-wire` (`packages/wire`)**: React 19 browser guest client (`src/app.tsx`, `src/tool-render/`, `src/trace-render/`), local WebSocket relay, and standalone HTML export viewer.
- **`@oh-my-pi/pi-mnemopi` (`packages/mnemopi`)**, **`@oh-my-pi/snapcompact` (`packages/snapcompact`)**, **`@oh-my-pi/pi-metaharness` (`packages/metaharness`)**, **`@oh-my-pi/omp-stats` (`packages/stats`)**: Local memory, bitmap-frame compression, benchmark runner, and observability dashboard.

---

## 3. How FreeHand (`enhancer/FreeHand-0.1.5`) Is Built

FreeHand is a local-first Python + vanilla Web + Electron workbench designed around a minimal model-facing core paired with a highly organized human-facing workspace.

### 3.1 Layered Architecture

```mermaid
flowchart TB
    Desktop["desktop/ (Electron 45 Shell)<br/>Native menus, Dock attention, notices, 0600 draft recovery"]
    WebUI["src/freehand/web/ (Zero-build HTML/CSS/JS)<br/>Workbench, Split Diffs, Files, Git, xterm PTY, Live Preview"]
    Daemon["src/freehand/daemon.py + server.py<br/>Background HTTP/SSE server on 127.0.0.1 + token auth"]
    Control["src/freehand/control.py + workbench.py + snapshots.py + gitflow.py<br/>Turn driver, SQLite state, private git-object snapshots, Git/PR flows"]
    Runtime["src/freehand/runtime/ (Stdlib-only Python 3.9+)<br/>agent.py, providers.py, calltrace.py, wsclient.py, shellenv.py"]

    Desktop -->|"spawns & connects"| Daemon
    WebUI <-->|"HTTP + SSE"| Daemon
    Daemon --> Control
    Control --> Runtime
```

### 3.2 Key Modules & Capabilities

1. **Minimalist Stdlib Core (`src/freehand/runtime/`)**:
   - `agent.py`: Single-tool (`bash` with required `description`) ReAct loop, per-turn resource meter, and self-editable `transcript.json`.
   - `calltrace.py`: Lossless external log of raw requests, responses, and context edits.
   - `wsclient.py`: WebSocket mid-turn steering (`response.steer`) for OpenAI Responses API.
   - `shellenv.py`: `shell_environment_policy` scrubbing `*KEY*`/`*SECRET*`/`*TOKEN*` before `bash` subprocesses start.
2. **Project, Workspace & Session Organization (`workbench.py`, `workbench_state.py`, `session.py`)**:
   - **Projects vs. No-Project Workspaces**: Sessions without a folder get an isolated `~/.freehand/workspaces/<session-id>/` directory and can be **copied or moved** into a real project folder (move is blocked while other sessions or Trash still reference the workspace; neither action rewrites existing model context).
   - **Parent-Grouped Git Worktrees**: Worktrees under `~/.freehand/worktrees/` stay listed under their parent project in the sidebar; dirty worktrees are never force-removed.
   - **Session Lifecycle**: Pinning, `F2` rename, archiving, `Cmd/Ctrl-K` global search, **soft-delete Trash** (`~/.freehand/trash/`, restoring or permanently deleting after typing the session ID; deleting a chat never deletes workspace files), **Activity Center** (running, failed/stopped, unread), disk/owner inspector, and SQLite (`workbench.sqlite3`, mode `0600`) for sequence-numbered draft merges (96 MB cap) and UI preferences.
3. **Per-Turn Private File Snapshots & Line-Level Undo (`snapshots.py`)**:
   - Captures start and end snapshots per turn in a private git-object repo (`~/.freehand/snapshots/`) without touching `.git` index/branches (excludes `.gitignore`, >1 MB files, `node_modules`/`.venv`).
   - **3-way line-level attribution**: Reverts only agent-changed lines newest-turn-first, keeping subsequent human edits (`Keeps your changes`), flagging same-line/binary/symlink/agent-created-then-edited conflicts (`Overwrites your changes`), preserving a safety copy on **Revert anyway** (`Put them back`), and refusing one-click undo if another session overlapped in the same folder.
4. **Integrated Workbench Panels (`web/workbench.js`, `web/panels.js`, `gitflow.py`, `terminals.py`, `html_preview.py`)**:
   - **Changes & Review-to-Composer**: Per-turn changed-file header chips, Split/Wrap diff views, and attaching file references, selected lines, and review comments into the composer draft (never auto-sent).
   - **Files, Artifacts & Workspace Overview**: Full project file tree + session data tree, modified filter, recent-modified sort, symlink-boundary enforcement, project scripts menu, external editor launch (`VS Code`, `Cursor`, `Windsurf`, `Zed` at `file:line`), read-only previews (code, Markdown Source/Rendered, images, PDF up to 30 MB, CSV/TSV up to 2 MB / 1,000×100, source-only HTML/SVG), and native OS actions.
   - **Git Panel & Quick Flow**: Status, working-tree/staged diffs (with external diff drivers and `textconv` disabled), per-file stage/unstage, commit, commit inspection, branch switch/create/merge/safe-delete, fast-forward-only pull, safe push (no force push), stash, conflict indicator, and one-click PR creation (`gh` or GitHub compare URL).
   - **Multi-Tab User PTY Drawer (`Cmd/Ctrl-J`)**: Daemon-persisted xterm terminals (3,000-line scrollback, CJK, true color; no HTML/OSC clipboard execution; never sent to model; opening a terminal with no chat creates an empty session without calling the model).
   - **Origin-Isolated Web Preview (`html_preview.py`)**: Separate loopback hostname/origin for user-started dev servers, refusing FreeHand's own port and blocking top-level iframe navigation, with desktop/mobile width toggles.
5. **Security, Trust, Settings & Desktop (`session.py`, `mcp.py`, `desktop/`)**:
   - **Per-Repo Trust Gate**: Explicit first-open trust prompt before loading repo `AGENTS.md`/`CLAUDE.md` or project skills; opening a folder never runs `.git/config` hooks/commands.
   - **Settings & Service Health**: Unified Settings (General, Appearance/i18n/density, remappable Shortcuts synced with desktop menus, Models/Connections, Context, Tools/Skills/MCP, Data/Usage/Workspaces/Trash, Service Health with copyable diagnostics, draft export, and backup-before-reset for invalid configs).
   - **CLI-First MCP**: `freehand mcp tools` / `freehand mcp call` via `bash` without inflating model tool schemas.
   - **Electron Desktop (`desktop/`)**: Thin native shell with `⌘N`/`⌘O`/`⌘K`/`⌘,` menus, Dock attention, custom top-right completion notices + chime (`notice.js`), `0600` write-ahead draft recovery (`recovery.js`), and channel-based `electron-updater` (`updates.js`) guarded against active turns/PTYs.

---

## 4. Feature Gap Analysis: Reusing OMP vs. Porting FreeHand

| Capability | Current OMP Subsystem to Reuse | Missing FreeHand Feature to Add | Target in Super OMP |
| :--- | :--- | :--- | :--- |
| **Background Daemon** | `src/daemon/` (`__omp_worker_daemon`, `server.ts`, 14 modules, idle exit, `upgrade`) | HTTP/SSE/WS workbench transport + loopback token auth | Add `workbench` daemon module (`src/daemon/modules/workbench.ts`) or loopback HTTP bridge attached to `DaemonClient` (no second competing daemon) |
| **Local Web Workbench** | `packages/collab-web` (React 19, `tool-render/`, `trace-render/`), `@oh-my-pi/pi-wire` | Full local coding UI (sidebar, Changes/Files/Git/Preview panels, terminal drawer, Settings) | New `packages/workbench-web` sharing renderers with `collab-web`, served by `omp web` |
| **Desktop App** | Compiled `omp` binary (`scripts/ci-release-build-binaries.ts`) | Electron shell (`desktop/`), native menus, Dock badge, notices, `0600` recovery, updater | New `packages/desktop` (inside existing `packages/*` workspace) wrapping `omp web --background` |
| **Projects, Pins & Workspaces** | `src/session/session-pins.ts`, `src/session/session-workspace.ts`, `src/session/session-listing.ts` | Project registry, No-project isolated workspaces (`~/.omp/workspaces/<id>`), copy/move migration, soft-delete Trash | `src/workbench/store.ts` (`bun:sqlite` + `installSqliteLockShim()`) coordinating with existing pins & session listing |
| **Worktrees** | `src/worktree/`, `src/session/session-worktree.ts`, `omp worktree`/`wt` (`crates/iso`, `ovnfs`) | Parent-project sidebar grouping, UI create/switch/merge/PR flow, dirty-worktree guard | Extend `src/worktree/` metadata + expose via Workbench API |
| **Storage & GC** | `src/commands/gc.ts` (`omp gc` with `--blobs`, `--archive`, `--wal`, `--stale`, `--json`) | Workspace/Trash/Snapshot disk & owner inspector, safe cleanup of unreferenced workspaces | Extend `omp gc` + `src/cli/gc-cli.ts` rather than creating a second GC tool |
| **Activity Center** | `src/activity/index.ts`, `src/daemon/modules/session-leases.ts` | Cross-project running / failed-stopped / unread session list with open, stop, mark-read | Combine `session-leases` live status + unread/stop markers in `src/workbench/activity.ts` |
| **Turn Undo (Files)** | `src/session/user-turn-rewind.ts` & `src/tools/checkpoint.ts` (conversation-only), `crates/vcs`, `crates/diff` | Per-turn private git-object file snapshots + 3-way line attribution + overlap guard + "Put them back" safety copy | New `src/snapshots/` module backed by `@oh-my-pi/pi-natives/vcs` and `crates/diff` |
| **Diff Review-to-Composer** | TUI diff blocks | Split/Wrap diffs, per-turn changed-file chips, line/file review comments → composer draft | Workbench Web UI + draft attachment schema in `src/workbench/store.ts` |
| **Prompt Suggestions** | `src/predict/`, `crates/predict`, `src/daemon/modules/predict.ts` (`omp predict`) | Grey-text next-question prediction in web composer | Wire Workbench composer directly to existing `predict` daemon module |
| **Secrets & Repo Trust** | `src/secrets/` (outbound obfuscation/redaction), `src/capability/` (auto-discovery) | Pre-spawn `shell_environment_policy` env scrubbing + explicit per-repo trust gate before loading repo `AGENTS.md`/skills | Add `src/session/repo-trust.ts` gating `src/capability/` + `shell_environment_policy` in `src/tools/bash.ts` / `crates/shell` |
| **User Terminal Drawer** | `crates/shell` PTY infrastructure | Multi-tab user PTYs (`Cmd/Ctrl-J`) persisted in daemon, isolated from model, safe xterm rendering | Expose user PTY unit in daemon + xterm panel in `packages/workbench-web` |
| **Minimal / CLI-MCP Mode** | Full toolset + `src/mcp/` + `packages/metaharness` | `omp mcp tools`/`call` CLI commands + optional low-scaffolding `bash`-only tool preset (avoiding `--profile`, which OMP reserves for config profiles!) | Add `omp mcp` CLI subcommands + tool-preset flag (e.g., `--tools bash` / `--harness minimal`) |

---

## 5. Integration Strategy for Super OMP

Super OMP should integrate FreeHand's organization and workbench capabilities **natively in TypeScript/Bun + Rust**, adhering to `AGENTS.md` conventions (`bun:sqlite`, `logger` instead of `console.*`, `@oh-my-pi/pi-natives/vcs` instead of raw `git` spawning, `workerHostEntry()` re-entry, `omp --smoke-test` validation, and zero path/flag collisions).

### Phase 1: Workbench State, Repo Trust & Env Hardening (`packages/coding-agent`)

1. **Workbench Metadata Store (`packages/coding-agent/src/workbench/store.ts`)**
   - Store workbench-only state in `~/.omp/workbench.sqlite3` (mode `0600`) via `bun:sqlite` (initialized after `installSqliteLockShim()` in `cli.ts`).
   - **Reuse, don't duplicate**: Read/write pinned IDs via `src/session/session-pins.ts` and session metadata via `src/session/session-listing.ts`; store only workbench additions in SQLite:
     - **Projects** (folder path, archived state, trust state, last active session, external editor preference).
     - **No-Project Workspaces** (`~/.omp/workspaces/<session-id>/`) with **Copy to project** and **Move files** migration (refusing move when other sessions or Trash entries still reference the workspace; never rewriting model context).
     - **Worktree Parent Mapping**: Associate worktrees from `src/worktree/` (`omp wt`) with their parent project path for grouped sidebar display.
     - **Soft-Delete Trash** (`~/.omp/trash/`): Move deleted session records to Trash without deleting workspace files; support restore and session-ID-confirmed permanent delete. Extend `omp gc` (`src/commands/gc.ts`) to inspect workspace/trash/snapshot owners and sizes.
     - **Sequence-Numbered Drafts & UI State**: Per-session draft text, completed attachments, and review comments merged with monotonic sequence numbers (preventing stale unload requests from clobbering newer edits) with a 96 MB cap and exportable recovery dump.
2. **Per-Repo Trust Gate (`packages/coding-agent/src/session/repo-trust.ts`)**
   - Gate `src/capability/` discovery of repo-local `AGENTS.md`, `CLAUDE.md`, `.omp/`, `.claude/`, `.codex/`, and `.agents/skills/` behind a persisted per-repo `trusted` / `untrusted` decision.
   - Ensure opening an untrusted folder executes nothing from it: no repo hooks, no `.git/config` diff drivers/`textconv` filters, and no repo-defined MCP servers unless explicitly trusted.
3. **Pre-Spawn `shell_environment_policy` (`src/tools/bash.ts` + `crates/shell`)**
   - Complement `src/secrets/` (outbound obfuscation) with an optional pre-spawn env filter that strips `*KEY*`, `*SECRET*`, and `*TOKEN*` variables before agent `bash` processes launch.

### Phase 2: Per-Turn Private File Snapshots & Line-Level Undo (`packages/coding-agent/src/snapshots/`)

1. **Private Git-Object Snapshot Repo (`~/.omp/snapshots/`)**
   - Hook into `AgentSession` turn start and turn end boundaries alongside existing conversation rewind (`src/session/user-turn-rewind.ts`).
   - Use `@oh-my-pi/pi-natives/vcs` and `crates/diff` (never hand-spawned `git`) with external diff drivers and `textconv` explicitly disabled (`--no-ext-diff`, `--no-textconv`, literal `--` pathspecs).
   - Respect `.gitignore`, skip files > 1 MB and common dependency/cache dirs (`node_modules`, `.venv`, `target`), and never touch the user's `.git` index or branches.
2. **3-Way Line-Level Attribution & Safety Guards**
   - Rewind newest turn first, reverting only agent-modified lines while preserving subsequent human edits (`Keeps your changes`).
   - Flag same-line edits, binary files, symlinks, and agent-created-then-user-edited files as `Overwrites your changes`; on **Revert anyway**, save a recovery snapshot so **Put them back** / next `/undo` restores the user's version.
   - Cross-check `src/daemon/modules/session-leases.ts` and turn timestamps to refuse one-click undo when another session overlapped in the same directory (directing users to worktrees).

### Phase 3: Local Workbench Daemon Bridge (`omp web` + `src/daemon/modules/workbench.ts`)

> **Important:** Do **not** place server files in `packages/coding-agent/src/web/` (already occupied by web search/fetch), and do **not** spawn a separate competing daemon process.

1. **CLI & Daemon Integration**
   - Add `web` command in `packages/coding-agent/src/commands/web.ts` and register it in `src/cli-commands.ts`.
   - Host the loopback HTTP/SSE/WS listener (`Bun.serve()` bound strictly to `127.0.0.1`) inside a new `workbenchModule` in `src/daemon/modules/workbench.ts` (registered in `src/daemon/modules/index.ts`), inheriting OMP's existing lock handover, idle shutdown, `upgrade` re-exec, and `omp --smoke-test` coverage.
   - Persist port/PID metadata in `~/.omp/web.json` (mode `0600`), require one-time URL token → `HttpOnly` origin-scoped session auth, and **refuse daemon restart while any model turn is active**.
2. **Workbench API Surface (`packages/coding-agent/src/workbench/server/`)**
   - **Sessions, Activity & Predict**: CRUD, fork, archive, pin (via `session-pins.ts`), global search (`transcript-index.ts`), live turn streaming (`@oh-my-pi/pi-wire`), steering/queueing, Activity Center (`session-leases.ts`), and composer grey-text suggestions (delegated to existing `predictModule`).
   - **Files, Scripts & Previews**: Project tree + session workspace tree (modified filter, recent-modified sort), strict symlink-boundary enforcement (never traverse outside root, never overwrite export destinations), `package.json` / project script discovery, external editor launch (`VS Code`, `Cursor`, `Windsurf`, `Zed` at `file:line`), and read-only previews (code, Markdown, images, PDF ≤ 30 MB, CSV/TSV ≤ 2 MB / 1,000×100, source-only HTML/SVG).
   - **Git Quick Flow (`src/workbench/gitflow.ts`)**: Built on `@oh-my-pi/pi-natives/vcs` — status, working-tree/staged diffs (`--no-ext-diff --no-textconv`), per-file stage/unstage, commit, commit inspection, branch switch/create/merge/safe-delete, fast-forward-only pull, safe push (never force-push), stash, conflict detection, worktree create/remove (refusing dirty worktrees), and one-click PR creation (`gh` or compare URL).
   - **User PTY Drawer**: Multi-tab daemon-managed PTYs via `crates/shell` exposed over WebSocket; persists across tab/window reloads, isolated from model context, never interprets HTML/OSC clipboard sequences, and creates an empty session without calling the model when opened from the start page.
   - **Origin-Isolated Web Preview**: Separate loopback hostname/port proxy for user-started local dev servers; refuses Super OMP's own daemon port, isolates cookies/storage, and blocks top-level iframe navigation.

### Phase 4: Unified Web Workbench UI (`packages/workbench-web`)

- Create `packages/workbench-web` (React 19 + Tailwind v4 + Lucide + KaTeX, reusing `tool-render/` and `trace-render/` from `packages/collab-web` and wire types from `@oh-my-pi/pi-wire`).
- **Core Views**:
  1. **Sidebar**: New conversation, Search (`Cmd/Ctrl-K`), Activity Center (running/failed/unread), Pinned, No-project Conversations, and Projects (with nested Worktrees).
  2. **Header & Composer**: Session menu, Workspace overview (Files, Changes chip synced to active turn checkpoint, Terminal, Open in editor, Git actions, Project scripts), Side panel toggle, OMP 9-role model selector with bundled icons, grey-text `predict` suggestions, `@file`/`/` completion, image paste, `Enter` to steer vs. `Cmd/Ctrl-Enter` to queue.
  3. **Right-Side Panels**:
     - **Changes**: Split/Wrap diffs, per-file folding, line/file selection → **Add Review Comment to Composer** (unsent until submit), and one-click turn Undo preview (`Keeps your changes` / `Overwrites your changes` / `Put them back`).
     - **Files**: Tree + modified/recent filters + tabbed read-only previews + native OS actions.
     - **Git**: Quick status, stage/unstage, commit, branch/worktree picker, Merge into…, Push, Create PR.
     - **Preview**: Origin-isolated iframe with Desktop/Mobile width toggles and Open-in-browser link.
  4. **Bottom Terminal Drawer (`Cmd/Ctrl-J`)**: Multi-tab xterm emulator connected to daemon user PTYs.
  5. **Unified Settings Modal**: General, Appearance (font/density/i18n), Remappable Shortcuts (synced with Desktop menus), Models/Providers, Context, Tools (MCP/Skills), Data (Usage, Workspaces, Trash), and Service Health (diagnostics, draft export, backup-before-reset for invalid configs, daemon restart).

### Phase 5: Electron Desktop App (`packages/desktop`)

- Add `packages/desktop` (inside root `package.json`'s existing `packages/*` workspace glob) porting `enhancer/FreeHand-0.1.5/desktop/`:
  - Spawns/attaches to `omp web --background` using OMP's compiled standalone binary (`scripts/ci-release-build-binaries.ts`) instead of PyInstaller.
  - Native menus (`⌘N`, `⌘O`, `⌘K`, `⌘,`), folder picker IPC (`preload.js`), macOS titlebarless window + Dock attention.
  - **`0600` Write-Ahead Draft Recovery**: Local replay queue for unacknowledged UI/draft mutations if the daemon restarts.
  - **Background Turn Notifications**: Custom top-right notice cards + subtle Web Audio chime on completion while unfocused.
  - **Guarded Auto-Updates**: `electron-updater` (`stable`/`preview`) that defers restarts while turns or PTYs are active.

### Phase 6: Optional Minimal Harness & CLI-MCP Ergonomics

- **CLI-First MCP (`omp mcp tools` / `omp mcp call`)**: Expose OMP's existing `src/daemon/modules/mcp.ts` via CLI subcommands so low-scaffolding runs can call MCP servers from `bash` without inflating tool schemas.
- **Minimal Tool Preset (`--harness minimal` or `--tools bash`)**: *Never use `--profile`* (reserved by `src/cli.ts` for config/agent directory profiles). Provide an optional `bash`-only low-scaffolding preset with optional lossless call trace for `packages/metaharness` benchmarks and lean-context workflows.
- **Cross-Harness Stats (`omp stats`)**: Optionally extend `packages/stats` to compare 7-day token usage alongside local Codex/Claude Code logs (matching `freehand stats`).

---

## 6. Recommended Execution Order & Verification Gates

1. **Milestone 1 (Workbench Store, Trust & Hardening)**: `src/workbench/store.ts`, `src/session/repo-trust.ts`, `shell_environment_policy`, and `omp gc` workspace/trash integration. Verify with `bun check` and unit tests for trust gating, draft sequence merges, and symlink/trash safety.
2. **Milestone 2 (Per-Turn File Snapshots & Line-Level Undo)**: `src/snapshots/` via `@oh-my-pi/pi-natives/vcs` and `crates/diff`. Verify 3-way attribution (`Keeps your changes`, `Overwrites your changes`, `Put them back`, multi-session overlap refusal, `--no-ext-diff --no-textconv`).
3. **Milestone 3 (Daemon Workbench Module & `omp web`)**: `src/daemon/modules/workbench.ts`, `src/commands/web.ts`, Git quick-flow, user PTYs, and origin-isolated preview proxy. Verify with `omp --smoke-test` and HTTP/WS auth & isolation tests.
4. **Milestone 4 (Web Workbench UI)**: `packages/workbench-web` sharing `collab-web` renderers. Verify end-to-end flows (diffs, review-to-composer, files, Git, PTY drawer, Settings, `Cmd/Ctrl-K`).
5. **Milestone 5 (Electron Desktop & Packaging)**: `packages/desktop` bundling the compiled `omp` binary with write-ahead recovery, notices, and update-guard tests.
