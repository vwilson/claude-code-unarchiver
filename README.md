# Claude Code Unarchiver

Claude Code Unarchiver is a small Electron app that finds archived Claude Desktop
Code sessions and restores them to the sidebar. It changes only
`isArchived: true` to `false`, using a same-directory atomic replacement that
preserves the JSON file's formatting and basic filesystem metadata.

The row menu can also open the session JSON, reveal it in the file manager, open
the matching Claude Code transcript, restore a missing Claude worktree, or
request a short AI summary.

## Requirements

- Windows is the primary supported platform. The inferred macOS and Linux
  session locations are not yet verified.
- Node.js `>=22.12.0 <25` and npm 10 or newer are supported for development.
- The app is pinned to Electron 43.2.0.
- Summarization requires a current `claude` CLI on `PATH`. The CLI must support
  `--safe-mode`, `--tools=`, `--setting-sources=`,
  `--no-session-persistence`, and the other isolation flags used by the app.

## Install and run

```console
npm ci
npm start
```

Useful development commands:

```console
npm test          # Node test suite
npm run check     # syntax checks plus tests
npm run pack      # unpacked Electron packaging smoke test
npm run dist      # Windows portable executable
npm audit         # full installed dependency audit
```

The portable build is written beneath `dist/`.

## What the app reads and writes

- Session records:
  `<appData>/Claude/claude-code-sessions/**/local_*.json`
- Claude Code transcripts:
  `~/.claude/projects/<encoded-cwd>/<cliSessionId>.jsonl`

Archived session records are validated one at a time. Invalid JSON, `null`,
arrays, primitives, wrong field types, and invalid timestamps are skipped or
normalized without preventing valid sessions from loading.

Unarchiving preserves:

- minified, tab-indented, or space-indented JSON;
- LF or CRLF line endings;
- the presence or absence of a trailing newline; and
- the original basic file mode (and ownership where the platform permits it).

The replacement is written to a random sibling temporary file and renamed over
the original. Lock-related rename failures are retried once. POSIX ACLs, extended
attributes, and Windows DACLs are not exposed portably by Node's filesystem API,
so those platform-specific metadata classes cannot be guaranteed across inode
replacement.

## Restoring a worktree

The row menu offers **Restore worktree** only when a session records a branch
and a path beneath `<repo>/.claude/worktrees`. Restoration is always an explicit
action; unarchiving never recreates a worktree automatically.

Before running Git, the main process rereads the canonically confined session
JSON and verifies that the repository exists, the local branch still exists,
the target is strictly inside the repository's Claude worktree directory, and
the entire target path is absent. Existing directories and link escapes are
refused so possible unsaved files are never overwritten. If Git retains a stale
registration for that exact missing path, only that entry is removed—there is
no repository-wide `git worktree prune`. Git output and execution time are
bounded, and repository hooks are disabled for the restore operation. A normal
Git checkout can still invoke repository-configured content filters, so restore
worktrees only for repositories you trust.

## Security boundaries

The renderer is sandboxed with context isolation enabled and Node integration
disabled. It receives a narrow preload API, creates session content with
`textContent`, and runs under the Content Security Policy in `index.html`.

Additional privileged-process checks are applied at the sinks:

- Every IPC call must come from the current window's main frame at the exact
  packaged `index.html` URL.
- Top-level navigation is limited to that exact URL. Popups are always denied;
  valid HTTP(S) links may be handed to the system browser.
- Session file operations resolve the target and verify it remains inside the
  resolved sessions root.
- Transcript IDs must be canonical lowercase UUID v4 values.
- Both direct and fallback transcript lookup resolve the candidate with
  `realpath`, require a regular file, and verify it remains beneath the resolved
  `~/.claude/projects` root. This rejects traversal, sibling-prefix paths, and
  symlink or junction escapes.

## Summarization privacy and limits

Summarize sends extracted user/assistant transcript text to the Claude service
configured for the local `claude` CLI. Do not use it on a transcript whose
contents you are unwilling to transmit to that service.

Transcript text is treated as untrusted model input. The subprocess:

- runs in a dedicated neutral directory;
- enables Claude Code safe mode;
- disables built-in tools, slash commands, Chrome integration, settings
  sources, and configured MCP servers;
- uses a non-interactive permission mode; and
- disables Claude session persistence.

Transcript-derived text is sent only through the child process's standard input.
It is never placed in the executable name, command arguments, environment, or
working directory.

Extraction is incremental rather than a whole-file read:

- individual JSONL lines over 1 MiB are skipped;
- only plain text from user and assistant turns is included;
- output is limited to 200,000 JavaScript characters;
- when truncated, one third of the budget retains the beginning and two thirds
  retains the end, including a visible truncation marker;
- stdout and stderr are capped independently at 64 KiB; and
- the subprocess is terminated after two minutes.

These bounds prevent a large transcript, very long JSONL line, or misbehaving
CLI from growing the Electron main process without limit.

## Architecture

- `main.js` owns Electron lifecycle, window creation, IPC registration, editor
  detection, and orchestration.
- `preload.js` exposes the renderer's narrow IPC bridge.
- `renderer.js` and `renderer-utils.js` own the sandboxed UI.
- `lib/session-store.js` validates session rows and performs format-preserving
  atomic updates.
- `lib/worktree-restorer.js` validates and recreates an explicitly requested
  missing Git worktree.
- `lib/transcript-paths.js` validates and confines transcript discovery.
- `lib/transcript-extractor.js` incrementally builds bounded summary input.
- `lib/summarizer.js` launches and supervises the isolated Claude subprocess.
- `lib/security.js` contains navigation and IPC sender policy.
- `test/` covers malformed records, formatting, path escapes, navigation,
  subprocess failures, and memory limits with Node's built-in test runner.

Any runtime source added under `lib/` is included by the packaging allowlist in
`package.json`.

## Dependency and release maintenance

Runtime and build dependencies use exact versions, and `package-lock.json` is
committed. `.npmrc` omits optional peer tooling that is not used by the portable
target; in particular, the Squirrel installer chain is outside this project's
build path. The EJS override selects its patched release for the packaging
toolchain. Electron Builder 27.0.0-alpha.6 is intentionally pinned because the
current v26 dependency graph retains known build-chain advisories; every update
is gated by the packaging smoke test.

For a dependency or release update:

1. Review `npm outdated` and upstream Electron/Electron Builder release notes.
2. Change the intended exact versions in `package.json`.
3. Run `npm install` to regenerate `package-lock.json`.
4. Run `npm audit`, `npm run check`, and `npm run pack`.
5. Exercise the packaged app against copied session fixtures before publishing.
6. Commit `package.json` and `package-lock.json` together.

CI repeats clean installation, syntax/tests, audit, and packaging on every pull
request. A scheduled audit and Dependabot configuration provide continuing
vulnerability and update checks.
