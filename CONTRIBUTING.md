# Contributing

Thanks for helping improve Codex Project Titles.

## Development setup

Use Node.js 22 or newer and install the exact locked dependencies:

```bash
npm ci
```

Before opening a pull request, run:

```bash
npm run check
```

To create a local installation bundle after the checks pass:

```bash
npm run package:vsix
```

The generated file is `output/codex-project-titles.vsix`. It is kept in Git as the repository's directly installable artifact.

## Change guidelines

- Keep changes focused and preserve existing title, sequence, and recovery behavior unless the
  change explicitly updates that contract.
- Add or update tests for stable behavior changes.
- Do not commit `node_modules/`, `.serena/`, unrelated `.vsix` files, logs, credentials, or local Codex data. The designated `output/codex-project-titles.vsix` artifact is the exception.
- Do not write directly to Codex's private SQLite state. Thread names must go through the supported
  Codex app-server API.
- Keep `README.md` accurate when behavior or limitations change.

By submitting a contribution, you agree that it is licensed under this project's MIT license.
