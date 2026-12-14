<p align="center">
  <img src="./assets/logo.svg" alt="Sideink" width="84" height="84" />
</p>

<h1 align="center">Sideink（边墨）</h1>

<p align="center">
  <strong>Word-style Track Changes, zero-pollution margin comments &amp; AI co-editing for plain-text Markdown (<code>.md</code>) and LaTeX (<code>.tex</code>)</strong><br/>
  VS Code · Cursor · Windsurf · Obsidian · Claude Code · Claude Desktop · Antigravity · ZCode · Codex · DSH
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/sideink"><img src="https://img.shields.io/npm/v/sideink?color=0d9488" alt="npm version" /></a>
  <a href="https://modelcontextprotocol.io"><img src="https://img.shields.io/badge/MCP-Apps%20%2B%20Stdio-2563eb.svg" alt="MCP Apps + Stdio" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-16a34a.svg" alt="MIT License" /></a>
</p>

<p align="center">
  <a href="./README.zh-CN.md">中文文档</a>
</p>

<p align="center">
  <img src="./docs/demo.gif" alt="Sideink interactive walkthrough: Track Changes, margin comments, figure box annotation, zero source pollution, and dark mode" width="100%" />
</p>

<details>
<summary>Static high-DPI Light / Dark screenshots</summary>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/preview-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/preview-light.png" />
    <img src="./docs/preview-light.png" alt="Sideink live preview with Track Changes and margin comments" width="100%" />
  </picture>
</p>
</details>

---

## Why Sideink?

Writing academic papers, technical specs, or bilingual manuscripts in Markdown or LaTeX with AI coding agents breaks down at the review stage: raw `git diff` is noisy, Word/Overleaf live outside your agent loop, and inline comment syntax pollutes your clean `.md`/`.tex` source.

**Sideink** (formerly `markreview`) brings **Word-style Track Changes, margin comments, visual figure box annotations, and an explicit AI Commenter role** directly to plain-text **`.md` and `.tex`** manuscripts — powered by one ultra-light, zero-daemon, zero-SQLite protocol (`.sideink/`, or `_sideink/` for Obsidian Sync / iCloud):

| Capability | Sideink | Raw Git Diff | Plan-Review MCPs | Word / Overleaf |
|---|:---:|:---:|:---:|:---:|
| Markdown (`.md`) **and** multi-file LaTeX (`.tex`) | ✅ | ✅ | `.md` only | Partial |
| Native editor plugins (VS Code/Cursor + Obsidian) + MCP/CLI | ✅ | Partial | MCP only | ❌ |
| Word-style per-hunk Accept/Reject + human-edit-safe `diff3` | ✅ | ❌ | ❌ | ✅ |
| Zero-pollution sidecar comments (`.sideink/` / `_sideink/`) | ✅ | ❌ | ✅ | ❌ |
| Visual figure box annotation (PNG/JPG/SVG + lazy PDF) | ✅ | ❌ | ❌ | Partial |
| Export `.docx` (native comments + OOXML Track Changes) & `.tex` | ✅ | ❌ | ❌ | Partial |
| 100% offline, zero CDN, zero resident daemons, zero runtime npm deps | ✅ | ✅ | Varies | ❌ |

---

## Try in 5 Seconds (Zero Config)

```bash
npx -y sideink --demo           # Interactive sample paper with Track Changes, comments & figure box
npx -y sideink ./paper.md       # Open any local Markdown/LaTeX file in your browser (no AI host required)
```

---

## Three Native Surfaces, One `.sideink/` Protocol

Every Sideink client reads and writes the exact same `.sideink/` (or `_sideink/`) sidecar folder — zero split-brain, zero daemon processes:

### 1. Standalone Browser Reviewer & MCP Server (`npx -y sideink`, 0 runtime deps)
- **Obsidian / Typora-Style Single-Pane Live Preview** — CodeMirror 6 live rendering with offline **KaTeX** math, horizontally scrollable three-line tables, Pandoc/BibTeX `[@key]` citations, footnotes, high-DPI local figures, YAML frontmatter card, **Editorial Margin Line Numbers** (`Alt+L`), **Outline TOC** (`Ctrl+Shift+O`), **Find & Replace** (`Ctrl+F` / `Ctrl+H`), and proportional **Word-style zoom (`60%–200%`)**.
- **Word-Style Paragraph-Aligned Margin Comments & Dedicated AI Role** — Dashed SVG connectors align comments beside their paragraphs (with 4-tier tombstone recovery even if the commented text is deleted), distinct reviewer colors, and a dedicated **AI Commenter (`✦`)** role.
- **Visual Figure Box Annotation & Zero-Stale Auto-Refresh** — **`Ctrl/⌘ + Click`** any figure to box-annotate it. Saves an annotated PNG snapshot into `.sideink/local/annotated/<id>.png` (original figure untouched) so multimodal AI agents receive **both** exact coordinates and a boxed visual snapshot.
- **Annotated Academic Export (`.docx` & `.tex`)**:
  - **Word (`.docx`)**: Native `word/comments.xml` comments (including figure comments), optional native OOXML `<w:ins>` / `<w:del>` Track Changes, three-line tables, and BibTeX References.
  - **LaTeX (`.tex`)**: Auto-detects CJK (`ctexart`) vs English (`article`), inline anchored `% [MD-REVIEW]` or `\todo[inline]{...}` notes (safely outside floats), and optional Track Changes.

### 2. Ultra-Light VS Code / Cursor / Windsurf / Antigravity Extension (`packages/vscode`, ~53 KiB `.vsix`, ~33 ms cold start)
- **Zero CodeMirror 6 duplication, zero resident daemons, zero SQLite.**
- Native `CommentController`, theme-aware `TextEditorDecorationType` Track Changes, interactive `HoverProvider` (`[Accept]` / `[Reject]` / BibTeX `\cite` / cross-file `\eqref` / formula hover), clean cursor-aware `CodeLens`, Activity Bar **Review Stream**, and minimal-range `WorkspaceEdit` (`Ctrl+Z` undo + `diff3` preserving human edits).
- Full **multi-file `.tex` support** (`% !TEX root`, `\input`/`\include`, `\graphicspath`, CRLF-safe soft-wrap normalized diff, lazy multi-page `.pdf` figure rasterization via `pdftoppm`/`mutool`/`sips`, and LaTeX Workshop SyncTeX jump).
- On-demand **Figure Box Annotator** and **Read-Only Word Review View** (with local workspace image rendering via `asWebviewUri`), plus one-click multi-host MCP setup (`VS Code`, `Cursor`, `Claude Code`).
- Install from GitHub Releases (`sideink-0.9.0.vsix`): `code --install-extension sideink-0.9.0.vsix`.

### 3. Lightweight Obsidian Desktop Plugin (`packages/obsidian`, ~55 KiB `main.js`, `isDesktopOnly: true`)
- Zero second CodeMirror 6, zero `innerHTML` (native Obsidian `MarkdownRenderer.render` + pure DOM APIs), strictly namespaced `.si-obs-*` styles.
- Native **Review Stream Sidebar** + optional **Read-Only Word Review Leaf** + configurable non-dot **`_sideink/`** folder for seamless Obsidian Sync & iCloud compatibility.

---

## Quick Start (All Major AI Clients)

### 1. Claude Code (CLI)

```bash
claude mcp add sideink -- npx -y sideink
```

### 2. Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "sideink": {
      "command": "npx",
      "args": ["-y", "sideink"]
    }
  }
}
```

### 3. Cursor (`~/.cursor/mcp.json`)

<a href="https://cursor.com/en/install-mcp?name=sideink&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsInNpZGVpbmsiXX0%3D">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://cursor.com/deeplink/mcp-install-light.svg" />
    <source media="(prefers-color-scheme: light)" srcset="https://cursor.com/deeplink/mcp-install-dark.svg" />
    <img src="https://cursor.com/deeplink/mcp-install-dark.svg" alt="Add Sideink MCP server to Cursor" height="32" />
  </picture>
</a>

Or add manually to `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "sideink": {
      "command": "npx",
      "args": ["-y", "sideink"]
    }
  }
}
```

### 4. VS Code (`.vscode/mcp.json`)

```json
{
  "servers": {
    "sideink": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "sideink"]
    }
  }
}
```

### 5. Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.sideink]
command = "npx"
args = ["-y", "sideink", "--mode=browser"]
```

### 6. DSH / DeepSeek Harness (`cordis.yml`)

```yaml
sideink:
  command: npx
  args:
    - -y
    - sideink
    - --mode=auto
```

### 7. ZCode & Antigravity
Configure a stdio MCP server running `npx -y sideink` (ZCode natively renders `ui://md-review/app.html` via `@modelcontextprotocol/ext-apps`). For Antigravity, clone into `~/.gemini/config/plugins/md-review/`, run `npm ci && npm run build`, and enable **Sideink**.

---

## Git Hygiene (`.gitignore`)

Sideink cleanly separates shareable review threads from local scratch/checkpoint caches:

```gitignore
.sideink/local/
_sideink/local/
# Optional: ignore all review threads too if keeping notes private
# .sideink/
# _sideink/
```

> **Migrating from `markreview` / `.md-review/`?** Sideink automatically detects and idempotently migrates legacy `.md-review/` and `.markreview/` comments + baselines into `.sideink/` on first open — your existing notes are preserved losslessly.

---

## MCP Tools Exposed to AI Agents (8 Clean Tools)

| Tool | Purpose |
|---|---|
| `open_md_review` | Open/refresh a `.md` paper in the embedded MCP App pane or local browser reviewer |
| `configure_md_review` | Read/save user preferences (language, theme, reviewer & AI role colors, export defaults) & check `python-docx` |
| `get_review_comments` | Read `.sideink/` / `_sideink/` comments (`.md` & `.tex`, including figure coordinates & boxed snapshots) & Track Changes summary |
| `save_review_baseline` | Snapshot current `.md` / `.tex` as Track Changes baseline (refuses to wipe unreviewed changes unless `force=true`) |
| `add_review_comment` | Add an anchored text or figure-region comment under the dedicated **AI Commenter** role |
| `reply_review_comment` | Reply to a review comment thread under the dedicated **AI Commenter** role |
| `propose_edit` | Non-destructive edit proposal: validates unique target match and writes into `.sideink/proposals/` without touching the source file |
| `export_reviewed_paper` | Export `.docx` (native Word comments & optional Track Changes) or `.tex` (inline `%` / `\todo` notes & optional Track Changes) |

---

## Known Limitations

- **Word (`.docx`) export** requires local Python 3 + `python-docx` (`pip install python-docx`). Equations inside `.docx` currently export as styled italic LaTeX notation rather than native Word OMML equations.
- **PDF vector figure annotation in VS Code** rasterizes `.pdf` figures lazily on demand using a local CLI (`pdftoppm`, `mutool`, or macOS `sips`) in trusted workspaces only.
- **LaTeX `\todo` mode** adds `\usepackage{todonotes}` to the exported `.tex` preamble; use the default `% [MD-REVIEW]` style if your journal template restricts extra packages.

---

## Development

```bash
npm install
npm run typecheck:all
npm run build:all
npm run test:all
```

## License

[MIT](./LICENSE)
