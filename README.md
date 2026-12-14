<p align="center">
  <img src="./assets/logo.svg" alt="MarkReview" width="84" height="84" />
</p>

<h1 align="center">MarkReview</h1>

<p align="center">
  <strong>Word-style academic Markdown live reviewer &amp; Track Changes editor for AI agents</strong><br/>
  Claude Code · Claude Desktop · Cursor · VS Code · Antigravity · ZCode · Codex · DSH
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/markreview"><img src="https://img.shields.io/npm/v/markreview?color=2557d6" alt="npm version" /></a>
  <a href="https://modelcontextprotocol.io"><img src="https://img.shields.io/badge/MCP-Apps%20%2B%20Stdio-0f766e.svg" alt="MCP Apps + Stdio" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-16a34a.svg" alt="MIT License" /></a>
</p>

<p align="center">
  <a href="./README.zh-CN.md">中文文档</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/preview-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/preview-light.png" />
    <img src="./docs/preview-light.png" alt="MarkReview live preview with Track Changes and margin comments" width="100%" />
  </picture>
</p>

---

## Why MarkReview?

Most Markdown review MCP tools only provide a read-only preview for `PLAN.md`. **MarkReview** (`npx -y markreview`, **zero runtime dependencies** for ~2s cold start) is crafted for **deep academic papers, technical specs, and bilingual (EN/CJK) long-form writing**:

| Capability | MarkReview | Raw Git Diff | Plan-Review MCPs | Word / Overleaf |
|---|:---:|:---:|:---:|:---:|
| Direct AI agent loop (`MCP`) | ✅ 5 hosts | ✅ | ✅ | ❌ |
| Live-rendered Markdown + offline KaTeX math | ✅ | ❌ | Partial | ✅ |
| Word-style live Track Changes (per-hunk Accept/Reject) | ✅ | ❌ | ❌ | ✅ |
| Zero-pollution sidecar comments (`.md` stays clean) | ✅ | ❌ | ✅ | ❌ |
| Export `.docx` (native comments + OOXML Track Changes) & `.tex` | ✅ | ❌ | ❌ | Partial |
| 100% offline, zero CDN, zero runtime npm deps | ✅ | ✅ | Varies | ❌ |

- **Obsidian / Typora-Style Single-Pane Live Preview** — CodeMirror 6 live rendering with offline **KaTeX** math (`$...$`, `$$...$$`, `\begin{align}`), horizontally scrollable academic three-line tables, Pandoc/BibTeX `[@key]` citations, footnotes, high-DPI local figures (up to 10 MiB, supporting Markdown, Obsidian `![[img]]`, and `<img>`), YAML frontmatter card, **Editorial Margin Line Numbers** (`Alt+L`, exact Markdown source line numbers across Live, Read, and Source modes), **Outline TOC** (`Ctrl+Shift+O`, with scroll-spy, section filter, and comment/change dots), **Find & Replace** (`Ctrl+F` / `Ctrl+H`, Case/Word/Regex + undoable Track Changes), and proportional **Word-style page zoom (`60%–200%`)**.
- **Word-Style Paragraph-Aligned Comments, Dedicated AI Commenter Role & Tombstone Pins** — Margin comments align right beside their paragraphs with **live dashed SVG connector lines** (toggleable between `Follow` and compact `List` modes). Like Microsoft Word, **each human reviewer gets a distinct color** with a 1-click 8-color swatch picker and filter chips, while **AI has its own dedicated Commenter role** (`AI Commenter` / `AI 审稿人`) with a reserved signature color, sparkle (`✦`) avatar/badge, and direct `add_review_comment` MCP tool for AI co-reviewing. Even when commented text is completely deleted, 4-tier prefix/suffix anchor recovery keeps an inline tombstone pin right at the original spot with its connector line intact. All comments and baselines live cleanly in `<paper-dir>/.md-review/<file>.review.json`.
- **Visual Figure Box Annotation & Zero-Stale Auto-Refresh** — Hover any figure for `[↻ Refresh]` / `[✎ Annotate]` / `[</> Source]` or press **`Ctrl/⌘ + Click`** directly on a figure to open the **Zoomed Figure Annotation Lightbox**. Drag a bounding box (or drop a pin point) to leave a visual figure comment: inline colored boxes render on the figure in both Live and Read modes with horizontal dashed connectors to the margin, while an offscreen `<canvas>` automatically saves a boxed PNG snapshot to `.md-review/annotated/<id>.png` (original figure untouched, zero npm deps) so multimodal AI agents receive **both** normalized/pixel coordinates and a ready-to-inspect image path. When AI regenerates figures on disk (e.g. `matplotlib`), MarkReview guards against partial writes and hot-refreshes updated figures automatically — even while `.md` has unsaved edits.
- **Annotated Academic Export (`.docx` & `.tex`)**:
  - **Microsoft Word (`.docx`)**: Genuine native Word review comments (`word/comments.xml`, including figure comments anchored directly to their figure captions/images), **optional genuine native Word Track Changes (`<w:ins>` / `<w:del>` OOXML)**, three-line tables, figures, and auto-generated BibTeX References.
  - **LaTeX (`.tex`)**: Auto-detects CJK (`ctexart`) vs English (`article`), `booktabs` tables, and **inline anchored review annotations** right beside matching paragraphs and figures (either zero-package `% [MD-REVIEW]` comments or visible PDF `\todo[inline]{...}` boxes placed safely outside floats) plus optional Track Changes.
- **Dual-Transport Multi-Host Architecture**:
  - **MCP Apps hosts** (**Antigravity, Cursor, ZCode, DSH + `dsh-mcp-apps`**): Renders natively inside the host UI pane/inline frame with fullscreen toggle.
  - **CLI / Non-UI hosts** (**Codex, bare DSH**): Automatically detects lack of `io.modelcontextprotocol/ui`, hides all 17 internal UI RPCs (exposing only 7 clean model tools — zero context pollution!), and opens a token-authenticated `127.0.0.1` local browser reviewer with SSE tab reuse and one-click **Copy Notes**.
- **Bilingual UI (`English` / `中文`), Light/Dark/Auto Appearance & First-Run AI Onboarding** — Adapts to system locale and host theme (with 1-click toggles), and prompts your AI agent once on first launch to configure language, markup colors, export defaults, and check `python-docx`.
- **100% Offline & Secure** — Strict zero-network CSP (`connectDomains: []`, `resourceDomains: []`), UNC/SMB blocking, and `realpath` workspace containment.

---

## Try in 5 Seconds (Zero Config)

```bash
npx -y markreview --demo           # Interactive sample paper with Track Changes, comments & figure box
npx -y markreview ./paper.md       # Open any local Markdown file in your browser (no AI host required)
```

---

## Quick Start (All Major AI Clients)

### 1. Claude Code (CLI)

```bash
claude mcp add markreview -- npx -y markreview
```

### 2. Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "markreview": {
      "command": "npx",
      "args": ["-y", "markreview"]
    }
  }
}
```

### 3. Cursor (`~/.cursor/mcp.json`)

<a href="https://cursor.com/en/install-mcp?name=markreview&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIm1hcmtyZXZpZXciXX0%3D">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://cursor.com/deeplink/mcp-install-light.svg" />
    <source media="(prefers-color-scheme: light)" srcset="https://cursor.com/deeplink/mcp-install-dark.svg" />
    <img src="https://cursor.com/deeplink/mcp-install-dark.svg" alt="Add MarkReview MCP server to Cursor" height="32" />
  </picture>
</a>

Or add manually to `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "markreview": {
      "command": "npx",
      "args": ["-y", "markreview"]
    }
  }
}
```

### 4. VS Code (`.vscode/mcp.json`)

```json
{
  "servers": {
    "markreview": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "markreview"]
    }
  }
}
```

### 5. Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.markreview]
command = "npx"
args = ["-y", "markreview", "--mode=browser"]
```

### 6. DSH / DeepSeek Harness (`cordis.yml`)

```yaml
markreview:
  command: npx
  args:
    - -y
    - markreview
    - --mode=auto
```

### 7. ZCode

Configure a stdio MCP server running `npx -y markreview`. ZCode natively renders `ui://md-review/app.html` via `@modelcontextprotocol/ext-apps`.

### 8. Antigravity Plugin

Copy or clone this repository into `~/.gemini/config/plugins/md-review/`, run `npm ci && npm run build`, and enable **MarkReview** in Antigravity's Plugins Manager.

### Git Hygiene (`.gitignore`)

Review comments and baselines live in `.md-review/` beside your manuscript so your `.md` files stay 100% clean. Add this to `.gitignore` if you prefer keeping review drafts private (or commit `.md-review/*.review.json` to share comments with co-authors):

```gitignore
.md-review/annotated/
# Optional: ignore all local review metadata
# .md-review/
```

---

## Editor Plugins + Unified `.markreview/` Protocol v2 (New in v0.8.0!)

MarkReview now shares one lightweight zero-daemon sidecar protocol (`.markreview/` — or `_markreview/` for Obsidian Sync / iCloud) across **Markdown (`.md`) and LaTeX (`.tex`)**:

- **Ultra-Light VS Code / Cursor / Windsurf / Antigravity Extension (`packages/vscode`, ~46 KiB `.vsix`, ~28 ms activation)**:
  - Zero CodeMirror 6 duplication, zero resident daemons, zero SQLite.
  - Native `CommentController`, `TextEditorDecorationType` Track Changes, interactive `HoverProvider` (`[Accept]` / `[Reject]` / BibTeX `\cite` / cross-file `\eqref` / formula hover), `CodeLens`, Activity Bar **Review Stream**, native `WorkspaceEdit` (`Ctrl+Z` undo + `diff3` human-edit-preserving reject).
  - Full **multi-file `.tex` project support** (`% !TEX root`, `\input`, `\include`, `\graphicspath`, soft-wrap normalized diff, lazy `.pdf` vector figure rasterization via local `pdftoppm`/`mutool`/`gs`/`sips`, and LaTeX Workshop SyncTeX jump).
  - On-demand **Figure Box Annotator Webview** and **Read-Only Word Review View** (disposed completely on close).
  - Install from GitHub Releases (`vscode-markreview-0.8.0.vsix`) via `code --install-extension vscode-markreview-0.8.0.vsix` (also compatible with Open VSX / Cursor / Windsurf / Antigravity).
- **Lightweight Obsidian Desktop Plugin (`packages/obsidian`, ~86 KiB `main.js`, `isDesktopOnly: true`)**:
  - Zero second CodeMirror 6, strictly namespaced `.mr-obs-*` styles (theme/Callout/Dataview safe).
  - Native **Review Stream Sidebar** + optional **O2-Lite Read-Only Word Review Leaf** + configurable non-dot **`_markreview/`** folder for Obsidian Sync & iCloud compatibility.

---

## MCP Tools Exposed to AI Agents (8 Clean Tools)

| Tool | Purpose |
|---|---|
| `open_md_review` | Open/refresh a `.md` paper in the embedded MCP App pane or local browser reviewer |
| `configure_md_review` | Read/save user preferences (language, theme, reviewer & AI role colors, export defaults, AI resolve habit) & check `python-docx` |
| `get_review_comments` | Read sidecar comments (`.markreview/` v2 & `.md-review/` v1, `.md` & `.tex`, including figure coordinates & boxed snapshots) & Track Changes summary |
| `save_review_baseline` | Snapshot current `.md` / `.tex` as Track Changes baseline before AI revisions |
| `add_review_comment` | Add an anchored text or figure-region margin comment under the dedicated **AI Commenter** role (auto-detects context & line) |
| `reply_review_comment` | Reply to a review comment thread under the dedicated **AI Commenter** role (and optionally mark it resolved) |
| `propose_edit` | Optional non-destructive edit proposal (Option C): writes a structured proposal into `.markreview/proposals/` without touching the source file |
| `export_reviewed_paper` | Export `.docx` (native Word comments & optional Track Changes) or `.tex` (inline `%` / `\todo` notes & optional Track Changes) |

---

## Known Limitations

- **Word (`.docx`) export** requires local Python 3 + `python-docx` (`pip install python-docx`). Equations inside `.docx` are currently exported as styled italic LaTeX notation rather than native Word OMML equations (planned for a future release).
- **LaTeX `\todo` mode** adds `\usepackage{todonotes}` to the `.tex` preamble; use the default `% [MD-REVIEW]` style if your journal template restricts extra packages.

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
