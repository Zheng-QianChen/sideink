# Changelog

## [0.9.1] - 2026-12-15
- **Auto-Rekey on Rename/Move**: Added `onDidRenameFiles` integration with `@sideink/core` (`rekeyDocument` + `rekeyDirectory`), plus `Sideink: Relink Moved Review Data` for external `git mv`.
- **Workspace Multi-File Review Stream**: Sidebar now always displays `Other Workspace Files`, `.tex` chapter comment counts, `Unlinked / Moved` relink entries, and Activity Bar `badge` counts across multi-root workspaces.
- **Native Comment & Proposal Fixes**: Fixed `comments/commentThread/context` menu visibility (`commentThreadIsEmpty` vs `!commentThreadIsEmpty`), aligned empty-selection quote offsets, hardened `applyProposal` against ambiguous matches and failed edits, and fixed `WordReviewProjectionPanel` callback rebinding on document switch.
- **Security & Recovery**: Restricted Hover `isTrusted` to an explicit command whitelist (`enabledCommands`), added `Sideink: Restore Backup Before Last Reject All`, and added delete-thread confirmation.
- **Native Word (`.docx`) Export & Bilingual UI (`zh` / `en`)**: Added zero-dependency pure-Node native OOXML `.docx` exporter (`<w:ins>`, `<w:del>`, `word/comments.xml`, embedded figures) and `sideink.language` (`auto` / `zh` / `en`) setting + quick switcher.
- **Marketplace & Open VSX Ready**: Trimmed `keywords` to 5, refined `categories`, added `galleryBanner`, `qna`, `viewsWelcome`, `virtualWorkspaces: false`, and `vscode:prepublish`.

## [0.9.0] - 2026-12-14
- Rebranded to **Sideink (边墨)** with unified `.sideink/` / `_sideink/` sidecar protocol, C2 logo, minimal-range `WorkspaceEdit`, theme-aware `ThemeColor` decorations, multi-page PDF figure annotation, and official `@vscode/vsce` packaging.
