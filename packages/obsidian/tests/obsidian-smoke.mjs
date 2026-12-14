import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');
const distDir = path.join(root, 'packages/obsidian/dist');
const mainJs = path.join(distDir, 'main.js');
const manifest = JSON.parse(fs.readFileSync(path.join(distDir, 'manifest.json'), 'utf8'));

// 1. Verify Obsidian manifest & <=500 KiB + zero-CM6 budgets
assert.equal(manifest.isDesktopOnly, true, 'Obsidian plugin must be desktop-only');
const bytes = fs.statSync(mainJs).size;
assert.ok(bytes > 5_000 && bytes <= 500 * 1024, `main.js must be <= 500 KiB; got ${bytes}`);
assert.equal(fs.readFileSync(mainJs, 'utf8').includes('@codemirror/view'), false, 'Zero CM6 allowed in Obsidian plugin');

// 2. Headless Obsidian host smoke test (testing `_markreview` non-dot sidecar, baseline, comment, accept/reject diff3!)
const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'markreview-obs-smoke-'));
try {
  const noteRel = 'notes/paper.md';
  const noteAbs = path.join(tmpVault, noteRel);
  fs.mkdirSync(path.dirname(noteAbs), { recursive: true });
  let noteContent = '# Paper\n\nOriginal paragraph with baseline claim.\n';
  fs.writeFileSync(noteAbs, noteContent, 'utf8');

  const mockFile = { path: noteRel, name: 'paper.md', basename: 'paper', extension: 'md' };
  const commands = new Map();
  const views = new Map();

  class Plugin {
    constructor(app, manifestObj) { this.app = app; this.manifest = manifestObj; }
    async loadData() { return { sidecarDir: '_markreview', authorName: 'Obsidian Author', softWrapDiff: true }; }
    async saveData() {}
    addRibbonIcon() { return {}; }
    addCommand(cmd) { commands.set(cmd.id, cmd); }
    registerView(type, fn) { views.set(type, fn); }
    addSettingTab() {}
    registerEvent() {}
  }
  class ItemView { constructor(leaf) { this.leaf = leaf; this.contentEl = {}; } }
  class Modal { constructor(app) { this.app = app; this.contentEl = {}; } open() {} close() {} }
  class PluginSettingTab { constructor(app, plugin) { this.app = app; this.plugin = plugin; } }
  class Notice { constructor() {} }
  class Setting { setName() { return this; } setDesc() { return this; } addText() { return this; } addDropdown() { return this; } addToggle() { return this; } }
  class MarkdownView {}

  const mockObsidian = { Plugin, ItemView, Modal, PluginSettingTab, Notice, Setting, MarkdownView };
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'obsidian') return mockObsidian;
    return origLoad.call(this, request, parent, isMain);
  };

  const mockApp = {
    vault: {
      adapter: { getBasePath: () => tmpVault },
      read: async () => noteContent,
      modify: async (_f, next) => { noteContent = next; fs.writeFileSync(noteAbs, next, 'utf8'); },
      on: () => ({}),
    },
    workspace: {
      getActiveFile: () => mockFile,
      getActiveViewOfType: () => null,
      getLeavesOfType: () => [],
      getRightLeaf: () => null,
      getLeaf: () => ({ setViewState: async () => {} }),
      revealLeaf: () => {},
      openLinkText: async () => {},
      on: () => ({}),
    },
  };

  const require = Module.createRequire(import.meta.url);
  const PluginClass = require(mainJs).default;
  const plugin = new PluginClass(mockApp, manifest);
  await plugin.onload();

  assert.ok(views.has('markreview-stream-view') && views.has('markreview-read-leaf-view'));
  assert.ok(commands.has('add-comment-selection') && commands.has('lock-baseline') && commands.has('open-word-review-leaf'));

  // Lock baseline -> edit note -> verify hunk -> reject via diff3 -> restored!
  await plugin.lockActiveBaseline();
  assert.ok(fs.existsSync(path.join(tmpVault, '_markreview', 'project.json')), 'Expected non-dot _markreview/ folder for Obsidian Sync safety');
  noteContent = '# Paper\n\nOriginal paragraph with revised claim.\n';
  fs.writeFileSync(noteAbs, noteContent, 'utf8');

  const st1 = await plugin.loadActiveFileState();
  assert.equal(st1.hunks.length, 1);
  assert.equal(st1.hunks[0].oldText, 'baseline');
  assert.equal(st1.hunks[0].newText, 'revised');

  await plugin.rejectHunk(mockFile, st1.hunks[0].id);
  assert.ok(noteContent.includes('baseline claim'), 'Obsidian diff3 reject must cleanly revert hunk');

  console.log(`[PASS] obsidian-markreview M3 O2-Lite smoke test (main.js ${(bytes / 1024).toFixed(1)} KiB, _markreview/ Sync-safe)`);
} finally {
  fs.rmSync(tmpVault, { recursive: true, force: true });
}
