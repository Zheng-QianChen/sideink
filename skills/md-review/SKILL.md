---
name: md-review
description: Open, review, revise, and export academic Markdown (.md) and LaTeX (.tex) papers in Sideink (embedded MCP App side pane on Antigravity/Cursor/ZCode/DSH-Apps, or local browser reviewer on Codex/CLI hosts) with Obsidian Live Preview, Word-style margin comments, live Track Changes (accept/reject), bilingual UI (zh/en), offline KaTeX math, clean .sideink/ sidecar storage, and annotated Word (.docx) / LaTeX (.tex) export. Use whenever the user asks to open a .md or .tex file for review/annotation, inspect or address review comments, show revisions/Track Changes, configure Sideink preferences, or export a reviewed paper to Word (.docx) or LaTeX (.tex).
---

# Sideink Workflow

Use the `sideink` (`md-review`) MCP server tools to deliver a Word-style academic paper review loop across any MCP host (Antigravity, Cursor, ZCode, DSH, Codex, Claude Code) sharing the unified `.sideink/` (or `_sideink/`) sidecar store with the Sideink VS Code and Obsidian plugins.

## First-Run Onboarding Protocol (IMPORTANT — Run Once!)

When a tool response includes `needsOnboarding: true` (or `[Sideink First-Run Onboarding]`), **proactively ask the user 4 quick setup questions once** (use a multiple-choice prompt if your host supports it, otherwise concise numbered questions):

1. **UI Language**: Chinese (`zh-CN`), English (`en`), or Auto (`auto`).
2. **Reading & Track Changes Style**: Classic Word Red (`word-red`) vs Red-Delete / Blue-Insert (`red-blue`), Serif vs Sans-Serif font, and Light/Dark/Auto theme.
3. **Export Annotation Defaults**:
   - Word (`.docx`): include native Word comments (`defaultExportComments`) and/or native Word Track Changes (`defaultExportTrackChanges`)?
   - LaTeX (`.tex`): inline `% [MD-REVIEW]` comments beside anchored paragraphs (`percent`) or visible PDF `\todo{}` margin/inline notes (`todonotes`)?
4. **AI Revision Habit**: After you edit the paper based on comments, keep comments `open` for human verification (`aiResolveAfterEdit: false`, recommended) or mark them `resolved` automatically?

Also mention whether `python-docx` is detected on the machine (if missing, show `pip install python-docx` for `.docx` export).
Once the user replies (or asks to keep defaults), immediately call **`configure_md_review(..., markOnboarded: true)`** so onboarding is saved to `~/.md-review/state.json` and never interrupts again.

## Key Tools

- `open_md_review(filePath?, workspaceRoot?, viewMode?)` — Opens (or updates) a Markdown file in **Sideink**. Renders inside the host UI on MCP Apps clients, or automatically opens/refreshes a local browser tab on CLI/text hosts (Codex, DSH).
- `configure_md_review(...)` — Reads/persists user preferences (language, appearance theme, markup colors, font, zoom, export annotation defaults, AI resolve habit), checks `python-docx` availability, and completes first-run onboarding.
- `get_review_comments(filePath, status?, limit?)` — Reads sidecar review comments (`open`, `resolved`, or `all`) plus current Track Changes summary without modifying the source `.md` / `.tex` file (unified `.sideink/` or `_sideink/` store; auto-migrates legacy `.md-review/` & `.markreview/`). For visual figure annotations (`imageAnchor`), also returns normalized & pixel coordinates, region label, and the absolute path to the boxed visual snapshot so multimodal AI agents can inspect the exact boxed area with `read_file`.
- `save_review_baseline(filePath, label?, force?)` — Snapshots the current `.md` / `.tex` file as the **Track Changes baseline** BEFORE revising so deletions and insertions render cleanly for per-hunk Accept/Reject. Refuses to overwrite existing unreviewed Track Changes unless `force=true` is explicitly passed.
- `add_review_comment(filePath, quote, body, category?, author?, imageAnchor?, ...)` — Adds a clean sidecar review comment anchored to `quote` (or a normalized `[0..1]` figure region via `imageAnchor`) under the dedicated **AI Commenter** role (`AI 审稿人` / `AI Commenter`, with its own reserved color & sparkle badge). Automatically detects `prefix`, `suffix`, `headingContext`, and `lineHint` from the `.md` / `.tex` file.
- `reply_review_comment(filePath, commentId, body, author?, resolve?)` — Adds a reply under the dedicated **AI Commenter** role to an existing comment thread in `.sideink/threads/` (optionally marking it resolved).
- `propose_edit(filePath, oldText, newText, rationale, lineHint?, author?, workspaceRoot?)` — Non-destructive edit proposal: verifies `oldText` matches uniquely in the target `.md` / `.tex` file and writes a structured proposal into `.sideink/proposals/` without modifying the source file until the author accepts it in VS Code or Obsidian.
- `export_reviewed_paper(filePath, format, outputPath?, includeComments?, includeResolved?, includeTrackChanges?, latexCommentStyle?, workspaceRoot?)` — Exports the paper to Microsoft Word (`.docx` with native Word comments + optional native Word Track Changes `<w:ins>`/`<w:del>` + BibTeX References) or LaTeX (`.tex` with inline anchored `% [MD-REVIEW]` / `\todo{}` comments + optional Track Changes).

## Standard Revision Loop (ALWAYS Follow!)

When the user asks you to revise a paper based on comments in Sideink (whether sent directly via `Send to AI` or pasted via `Copy Notes`):

1. **Read the file, comments & figure snapshots** — Call `get_review_comments` if comment details are not already in the prompt, and read the target `.md` / `.tex` file. If any comment includes an **Annotated Visual Snapshot** path (`.sideink/local/annotated/<commentId>.png`), inspect it with `read_file` to see the exact boxed region on the figure before regenerating charts or revising captions.
2. **Preserve existing unreviewed baselines** — Check `pendingChangesCount` from `get_review_comments`:
   - If `pendingChangesCount == 0`, call `save_review_baseline(filePath, "Before AI revision")` BEFORE editing so your changes appear as Track Changes.
   - If `pendingChangesCount > 0`, do **NOT** overwrite the baseline (otherwise earlier unreviewed Track Changes would be hidden!).
3. **Edit the `.md` / `.tex` file (or regenerate figures) directly** using your host's native tools. Keep the manuscript 100% clean — NEVER inject raw comment syntax into the paper prose. When you regenerate a local figure file on disk, Sideink automatically detects the new `mtime:size` fingerprint and hot-refreshes the figure — users can also click the per-figure refresh button anytime.
4. **Reply or annotate under the dedicated AI Commenter role** — Call `reply_review_comment` for each addressed human comment explaining briefly what you changed (following `aiResolveAfterEdit`, default `resolve: false`). When asked to critique a paper, call `add_review_comment(filePath, quote, body, category)` so your comments appear with the dedicated **AI Commenter** sparkle badge and signature color without touching the manuscript.
5. **Sync the reviewer UI** — Sideink automatically watches disk/sidecar changes and syncs silently while preserving scroll position. Only call `open_md_review(filePath)` again if the user explicitly asked to open/reopen the reviewer.

## Sidecar Storage Convention

Comments, proposals, baselines, automatic pre-reject backups, and boxed figure snapshots live cleanly in the unified sidecar directory:
- `<workspace>/.sideink/threads/<id>.json` (or `_sideink/threads/` for Obsidian Sync / iCloud — shareable & Git-friendly!)
- `<workspace>/.sideink/proposals/<id>.json`
- `<workspace>/.sideink/local/baselines/<docKey>.base.json` & gzipped checkpoints (`.gitignore`-safe)
- `<workspace>/.sideink/local/annotated/<commentId>.png` (auto-deleted when the comment is deleted; original figure files are never modified)

The source `.md` / `.tex` file remains 100% clean and shareable across VS Code, Cursor, Obsidian, Antigravity, ZCode, DSH, Codex, and Claude Code.
