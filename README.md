# Agent Reviewer

`Agent Reviewer` is a local code review workbench for agent-driven coding sessions.

It watches a target project directory, records each detected change into an isolated shadow Git repository, and renders the result in a web UI where you can inspect diffs and `accept` or `reject` changes.

The goal is simple: let tools like `Claude Code` or other coding agents modify a real local project, while keeping a separate review layer that does not pollute the original repository history.

## What It Does

- Registers a local project directory for review.
- Creates a separate shadow repository under local runtime state.
- Watches the project for file changes and turns those changes into reviewable Git diffs.
- Shows a review-oriented web UI with:
  - change ledger
  - GitHub-style file diffs
  - per-file diff filtering
  - change source metadata such as hook event, session, and tool name
- Supports:
  - `Accept`: mark a pending change as accepted
  - `Reject Latest`: reverse-apply the latest pending patch back to the working tree

## Why Shadow Git

This project does **not** write review history into the tracked project's original `.git` directory.

Instead, it keeps its own review state and shadow Git history under `runtime/`, so:

- the original branch and commit history stay untouched
- the working tree can still be reviewed incrementally
- review actions can be implemented independently from the source repository lifecycle

## Architecture

- `apps/web`
  React + Vite review UI
- `apps/api`
  Node.js API for project registration, watcher lifecycle, hook ingestion, and review actions
- `go/worker`
  Go worker for shadow repository sync, diff generation, and patch-based reject
- `hooks`
  Local hook sender scripts
- `scripts`
  Utility scripts such as Claude hook installation
- `runtime`
  Local generated state, project metadata, shadow repos, and Go cache

## Current Status

The current implementation is a working local MVP with real file watching and real diff generation.

Implemented:

- real filesystem watcher
- polling fallback when native recursive watching is unavailable
- real shadow Git repo per tracked project
- real patch generation through Git
- real `accept` / `reject latest` flow
- Claude Code hook ingestion endpoint
- file-oriented review UI

Current limitations:

- `reject` only supports the latest pending change
- diff rendering is optimized for review, not yet a full GitHub clone
- no persistence layer beyond local runtime files
- no auth, multi-user model, or remote deployment setup
- `codex` integration is not yet installed automatically; current hook installer targets Claude Code

## How It Works

1. Register a local project path in the UI.
2. The API creates a local state directory and initializes a shadow Git repository.
3. A watcher listens for file changes in the target project.
   It uses native file events when available and falls back to periodic scanning when recursive watch support is limited on the host platform.
4. When files change, the worker syncs them into the shadow repo and creates a review commit.
5. The UI polls review state and shows the new change in the ledger.
6. If Claude Code hooks are installed, the latest hook context is attached to subsequent changes.

## Getting Started

### Requirements

- Node.js 22+
- Go 1.24+

### Install

```bash
npm install
```

### Start the API

```bash
npm run dev:api
```

Default API address:

```text
http://127.0.0.1:8787
```

### Start the Web UI

```bash
npm run dev:web
```

Default web address:

```text
http://127.0.0.1:5173
```

### Register a Project

Open the web UI, click `Projects`, and register a directory such as:

```text
/absolute/path/to/project
```

The API also supports:

- `~`
- `~/path/to/project`
- relative paths

## Claude Code Hook Integration

To install local Claude Code hooks:

```bash
npm run install:claude-hooks
```

This adds command hooks to `~/.claude/settings.json` for:

- `SessionStart`
- `PostToolUse`
- `Stop`
- `SessionEnd`

Those hooks send event payloads to:

```text
http://127.0.0.1:8787/api/hooks/agent-cli
```

When hook events are available, the reviewer shows related metadata in the review UI:

- source
- hook event
- session id
- tool name

## Review Flow

Once a project is registered:

- the watcher starts automatically
- changes appear in the change ledger
- the right panel shows the selected change
- all files in the selected change are shown by default
- clicking a file filters the diff to that file only

## Local State

Generated runtime data is stored under:

```text
runtime/
```

This includes:

- tracked project metadata
- shadow repositories
- review state
- hook context
- Go build cache used by the local worker

This directory is local runtime state, not source code.

## Development Notes

- The web app is intentionally review-first: project management is secondary to the diff workspace.
- The worker uses Git to generate diffs and reverse patches instead of implementing a custom diff engine.
- Hook ingestion and filesystem watching are both supported; hook events enrich the detected change stream.

## Roadmap

- stronger reject / conflict handling
- better change grouping and session-aware batching
- richer diff interactions
- direct integration for more agent CLIs
- remote sync / team review workflows

## License

No license has been added yet.
