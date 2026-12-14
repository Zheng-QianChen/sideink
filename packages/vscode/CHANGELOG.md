# Changelog

## 0.9.0

- Rebranded cleanly to **Sideink** (`.sideink/` & `_sideink/` unified cross-client Protocol v2 with idempotent migration from `.md-review/` and `.markreview/`).
- Upgraded `rejectHunk` to live-validated minimal-range `WorkspaceEdit` (preserving cursor, folds, and concurrent edits).
- Moved thread/figure caches in-memory for zero synchronous disk I/O during typing; split baselines from content-addressed gzipped checkpoints (`local/checkpoints/`).
- Fixed Windows CRLF offset-safe soft-wrap diffing and added fail-safe LaTeX tokenizer bounds (`verbatim`/`tabular`/`%` protection).
- Fixed local image resolution in Read-Only Word Review View via `asWebviewUri`, added theme-aware `contributes.colors`, reduced default CodeLens to active cursor line, added multi-host MCP config wizard (VS Code / Cursor / Claude Code), and switched to official `@vscode/vsce` packaging.
