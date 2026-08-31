# Codex Project Titles

## Motivation

Codex displays historical threads from different projects in one list. When several projects are active, natural-language titles alone make it difficult to identify each thread's workspace or its order within that project.

## Solution

This VS Code extension reads threads for the current workspace through the official Codex App Server `thread/list` method, then uses `thread/name/set` to add the project name and a sequence number, for example: `[rhythm-gpui #01] Fix baseline drift`.

The default format is `[{project} #{seq}] {title}`. The extension also supports `{seqRaw}`, `{date}`, `{time}`, and `{branch}`. Historical threads from the current workspace can be selected and given an exact name. Automatic scans preserve manual names; only an explicit **Prefix Existing Threads** command reapplies the prefix.

## Installation

Codex Project Titles requires VS Code 1.95 or newer and a `codex` executable available to the VS Code extension host.

The repository includes a prebuilt VSIX at `output/codex-project-titles.vsix`. Install it from the command line:

```bash
code --install-extension output/codex-project-titles.vsix
```

Use `--force` when reinstalling the same version. You can also open the Extensions view, choose **Views and More Actions (...) → Install from VSIX...**, and select the package.

To build the VSIX from source:

```bash
npm ci
npm run check
npm run package:vsix
```

## Implementation Approach

- App Server is the sole authority for threads and titles; the extension never writes directly to Codex's private JSONL or SQLite data.
- A locked, atomically written state file allocates project sequence numbers without collisions between VS Code windows.
- Pending intents are persisted before renaming. Expiring claims, retry backoff, and recovery logic handle crashes, timeouts, and concurrent completion.
- Source titles, applied titles, and manual-name ownership are tracked separately so repeated scans remain idempotent and preserve user-assigned names.
- Automatic scans read only recent threads from the current workspace. Historical batch processing is paginated, and filesystem watchers only wake the scanner.
- Thread-state fields are centrally validated and checked across modules through JavaScript type checking.

## Limitations

- Codex does not expose a targeted sidebar-refresh API for third-party extensions, and App Server `thread/name/updated` notifications are only visible to the connection that performed the rename. A name can be persisted successfully without immediately updating an existing sidebar row. This extension does not open the sidebar or reload the window automatically.
- Codex does not expose a public thread-creation event. Detection therefore relies on filesystem wake-up hints and periodic polling rather than a strictly real-time trigger.
- Automatic processing is limited to non-ephemeral threads returned by App Server whose `cwd` belongs to the current workspace and whose source and update time match the configured filters.
- The extension can change thread names but cannot alter the Codex sidebar's grouping, sorting, or other UI structure.
- `{branch}` requires a Git repository in the thread directory. The value is empty when the branch cannot be read.
