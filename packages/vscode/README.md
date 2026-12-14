# Sideink — Word-Style Track Changes & Margin Comments for Markdown & LaTeX

**Word-style Track Changes, zero-pollution margin comments, visual figure box annotations, and AI review for `.md` and `.tex` manuscripts — inside VS Code, Cursor, Windsurf, and Antigravity.**

## Why Sideink?

- **Zero Source Pollution**: Your `.md` and `.tex` files stay 100% clean plain text. Review threads live as single JSON files in `.sideink/threads/` (Git, iCloud, and Obsidian Sync friendly), while local baselines and gzipped checkpoints stay gitignored under `.sideink/local/`.
- **Ultra-Light & Fast**: ~50 KiB `.vsix`, ~30 ms cold activation, zero CodeMirror 6 duplication, zero resident daemons, zero SQLite.
- **Native Word-Style Track Changes**:
  - Live insertion underlines, compact deletion pills, and clickable `[Accept]` / `[Reject]` actions on hover & active-line CodeLens.
  - **Minimal-Range `WorkspaceEdit` + `diff3` Guard**: Rejecting an AI change preserves your cursor, code folds, `Ctrl+Z` undo stack, and any concurrent edits you typed elsewhere in the document.
  - **Soft-Wrap Normalized Diff**: Reflowing an 80-column `.tex` or `.md` paragraph produces zero false redlines.
- **Full Multi-File LaTeX (`.tex`) Support**:
  - Physical project graph (`% !TEX root`, `\input`, `\include`, `\subfile`, `\graphicspath`, `.bib` citation hover, cross-file `\eqref`/`\ref`/`\cref` preview).
  - Box-annotate PNG/JPG/SVG figures AND vector `.pdf` figures (lazily rasterized via local `pdftoppm` or `mutool` — zero bloat in the extension).
  - Bridges LaTeX Workshop SyncTeX (`Jump to LaTeX PDF`).
- **Seamless AI Co-Editing (MCP)**:
  - Dedicated **AI Commenter** teal highlights + non-destructive Option C AI Edit Proposals (`.sideink/proposals/`).
  - Built-in **Configure AI MCP Bridge** command for VS Code (`.vscode/mcp.json`), Cursor (`.cursor/mcp.json`), and Claude Code (`.mcp.json`).

## Quick Start

1. Open any `.md` or `.tex` manuscript.
2. Select text and press **`Alt+M`** (or click the gutter `+` icon) to leave a zero-pollution margin comment.
3. Click **`Sideink`** in the Activity Bar to view your **Review Stream** (open comments, tracked changes, AI proposals, and multi-file `.tex` outline).
4. Run **`Sideink: Configure AI MCP Bridge`** to connect `npx -y sideink` to your AI coding agent.

## Privacy & Limitations

- **100% Local & Offline**: Zero telemetry, zero external network requests, zero cloud account required.
- **Read-Only Word Review View**: Displays local figures and Track Changes side-by-side; LaTeX equations in the lightweight VS Code preview tab are styled as clean source expressions (full KaTeX live rendering is available via `npx -y sideink ./paper.md`).

## License

[MIT](./LICENSE)
