# MarkReview for Obsidian (Desktop)

Ultra-light Word-style Track Changes, zero-pollution margin comments (`.markreview/` or `_markreview/` Protocol v2), dedicated **AI Commenter** threads, and an isolated Read-Only Word Review Leaf for Human <-> AI co-editing in Obsidian.

## Why It Stays Fast & Lightweight

- **Zero second CodeMirror 6**: Uses Obsidian's native editor + lightweight `ItemView` sidebar (~86 KiB `main.js`).
- **Zero resident daemons / zero SQLite / zero open ports**: Plain atomic JSON sidecar files (`1 thread = 1 file`) that never corrupt under Git, Obsidian Sync, or iCloud.
- **Obsidian Sync & iCloud Safe**: Defaults to non-dot `_markreview/` folder (configurable to `.markreview/` in plugin settings) so cloud sync services never silently skip hidden folders.
- **Zero Theme Collisions**: All UI styles are strictly namespaced under `.mr-obs-*`.

## Installation

1. Download `obsidian-markreview-0.8.0.zip` from [GitHub Releases](https://github.com/Zheng-QianChen/markreview/releases).
2. Extract `main.js`, `manifest.json`, and `styles.css` into `<your-vault>/.obsidian/plugins/markreview/`.
3. Enable **MarkReview** in **Settings -> Community plugins**.
