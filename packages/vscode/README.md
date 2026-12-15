# Sideink for VS Code — Markdown & LaTeX Track Changes + Margin Comments

Word-style Track Changes, zero-pollution margin comments (`.sideink/` or `_sideink/`), visual figure box annotation (PNG/JPG/SVG + multi-page PDF vector figures), and AI co-editing for **`.md`** and **`.tex`** manuscripts — built strictly on VS Code's native editor APIs.

![Sideink interactive walkthrough](https://raw.githubusercontent.com/Zheng-QianChen/sideink/v0.9.1/docs/demo.gif)

## Highlights

- **Ultra-light & native (~85 KiB `.vsix`, ~35 ms activation)**: Zero CodeMirror 6 duplication, zero resident daemons, zero SQLite.
- **Zero-pollution `.sideink/` sidecar**: Your `.md` and `.tex` files stay 100% clean and Git-friendly. Rename or move files/folders freely — Sideink automatically re-keys threads, proposals, and baselines.
- **Native VS Code ergonomics**:
  - `CommentController` gutter `+` threads (create, reply, resolve, reopen, delete) with **AI Commenter (`✦`)** badges.
  - Theme-aware `TextEditorDecorationType` Track Changes with compact inline deletion pills and cursor-line `CodeLens`.
  - Rich `HoverProvider` with command-whitelisted `[Accept]` / `[Reject]`, BibTeX `\cite` cards, cross-file `\eqref` equation previews, and formula source previews.
  - Minimal-range `WorkspaceEdit` (`Ctrl+Z` undo + `diff3` human-edit-preserving reject) plus one-click `Restore Backup Before Last Reject All`.
  - Always-available **Review Stream** showing both **Current File** and **Other Workspace Files** (plus multi-file `.tex` chapter comment counts and **Unlinked / Moved** relink).
- **Full multi-file `.tex` support**: `% !TEX root`, `\input`/`\include`, `\graphicspath`, CRLF-safe soft-wrap normalized diff, lazy multi-page `.pdf` figure rasterization (`pdftoppm` / `mutool` / macOS `sips`, Workspace Trust guarded), and LaTeX Workshop SyncTeX jump.
- **One-click AI MCP Bridge**: Run `Sideink: Configure AI MCP Bridge` to wire `npx -y sideink` into **VS Code**, **Cursor**, or **Claude Code**.

## Requirements & Notes

- PDF figure box annotation uses local `pdftoppm`, `mutool`, or macOS `sips` in trusted workspaces only.
- Shares the exact same `.sideink/` (or `_sideink/`) folder with the **Sideink Obsidian Desktop plugin** and **Sideink MCP Server (`npx -y sideink`)**.

## License

MIT — [https://github.com/Zheng-QianChen/sideink](https://github.com/Zheng-QianChen/sideink)
