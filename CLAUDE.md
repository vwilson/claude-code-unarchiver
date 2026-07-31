# CLAUDE.md

## Project

Claude Code Unarchiver is a Windows-first Electron app that lists archived
Claude Desktop Code sessions and restores them by changing
`isArchived: true` to `false`. Secondary actions open session files and
transcripts or summarize a transcript through the external `claude` CLI.

## Commands

```console
npm ci
npm start
npm test
npm run check
npm run pack
npm run dist
```

Node `>=22.12.0 <25` is supported. Dependencies are exact and the lockfile is
committed. Keep `package.json` and `package-lock.json` in sync.

## Architecture

- `main.js`: Electron lifecycle, trusted IPC registration, editor detection, and
  orchestration.
- `preload.js`: narrow `window.api` bridge.
- `renderer.js` / `renderer-utils.js`: sandboxed UI and resilient formatting.
- `lib/security.js`: navigation and IPC sender policy.
- `lib/session-store.js`: session validation and atomic unarchive writes.
- `lib/worktree-restorer.js`: validated, bounded Git worktree restoration.
- `lib/transcript-paths.js`: UUID validation and realpath-confined transcript
  discovery.
- `lib/transcript-extractor.js`: bounded incremental JSONL extraction.
- `lib/summarizer.js`: isolated Claude CLI invocation and process supervision.
- `test/`: Node built-in test suite.

The renderer must not gain Node access. Continue using `createElement` and
`textContent`, never `innerHTML`.

## Filesystem roots

- `SESSIONS_ROOT`:
  `<appData>/Claude/claude-code-sessions`
- `PROJECTS_ROOT`:
  `~/.claude/projects`

Every privileged path must be revalidated in the main process. Lexical
`startsWith` checks are insufficient: use `realpath` plus `path.relative`
containment and require the expected file type.

Transcript IDs are canonical lowercase UUID v4 values. Validate before any
filesystem call, and return only the canonical in-root transcript path.

## IPC and navigation

Every channel is registered through the centralized trusted-handler wrapper.
Calls must come from the current window's main frame at the exact
`pathToFileURL(index.html).href`. New channels must use the same wrapper.

The application window may navigate only to that exact URL. Deny all popups and
open only parsed HTTP(S) URLs externally.

## Session writes

Unarchive must retain all of these properties:

- schema validation before mutation;
- same-directory random temporary file and atomic rename;
- one lock-related rename retry;
- minified/tabs/space indentation;
- LF versus CRLF;
- trailing-newline presence; and
- basic file mode/ownership where supported.

Keep per-file scan parsing, validation, and row construction inside one fault
boundary so a malformed record cannot reject the entire list operation.

## Worktree restoration

Restoration is explicit and must reread all repository, worktree, and branch
values from the canonically confined session JSON. Require an absent target
strictly beneath the real repository's `.claude/worktrees` directory and a
verified local branch. Never overwrite an existing path, follow a link escape,
or run repository-wide `git worktree prune`; remove only an exact stale
registration. Keep Git argv shell-free, disable hooks, cap output, and retain a
bounded timeout/termination lifecycle.

## Summarization

Transcript text is untrusted and may contain prompt injection. The invocation
must keep safe mode, no tools, no settings sources, strict/no MCP configuration,
disabled slash commands and Chrome integration, non-interactive permissions,
neutral working directory, and no session persistence. Transcript-derived text
must appear only on stdin.

Do not regress the 1 MiB JSONL line limit, 200,000-character head/tail budget,
independent 64 KiB stdout/stderr caps, two-minute timeout, or single-settlement
error handling.

## Packaging

`build.files` is an allowlist. Runtime files outside the existing `lib/**/*`
pattern must be added explicitly. Tests and development scripts should not ship.
