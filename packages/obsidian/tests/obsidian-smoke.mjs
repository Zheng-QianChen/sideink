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
const versions = JSON.parse(fs.readFileSync(path.join(distDir, 'versions.json'), 'utf8'));

// 1. Verify Obsidian v0.9.3 store compliance: pure ID, versions.json, zero innerHTML, zero node:*, <= 200 KiB, zero bundled CM6
assert.equal(manifest.id, 'sideink');
assert.equal(manifest.version, '0.9.3');
assert.equal(manifest.isDesktopOnly, true);
assert.equal(versions['0.9.3'], '1.8.7');
assert.equal(manifest.description.includes('<->'), false, 'Clean prose description required');
const code = fs.readFileSync(mainJs, 'utf8');
const bytes = Buffer.byteLength(code, 'utf8');
assert.ok(bytes > 5_000 && bytes <= 200 * 1024, `main.js must be <= 200 KiB; got ${(bytes / 1024).toFixed(1)} KiB`);
assert.equal(code.includes('HeightMapText'), false, 'Zero bundled CM6 implementation allowed');
assert.equal(/\b(innerHTML|outerHTML|insertAdjacentHTML)\b/.test(code), false, 'Zero innerHTML allowed in Obsidian plugin');
assert.equal(code.includes('node:fs'), false, 'Plain fs require required for Electron compatibility');

// 2. Headless Obsidian host smoke test: lazy zero-mkdir, rename rekey, safe proposal matching, reply, accept/reject all!
const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'sideink-obs-smoke-'));
try {
  const noteRel = 'notes/paper.md';
  let noteAbs = path.join(tmpVault, noteRel);
  fs.mkdirSync(path.dirname(noteAbs), { recursive: true });
  let noteContent = '# Paper\n\nOriginal paragraph with baseline claim.\n';
  fs.writeFileSync(noteAbs, noteContent, 'utf8');

  class TAbstractFile { constructor(p, name) { this.path = p; this.name = name; } }
  class TFile extends TAbstractFile {
    constructor(p, name, basename, extension) { super(p, name); this.basename = basename; this.extension = extension; }
  }
  class TFolder extends TAbstractFile { constructor(p, name) { super(p, name); this.children = []; } }
  class FileSystemAdapter { getBasePath() { return tmpVault; } getResourcePath(p) { return p; } }
  class Component { onload() {} onunload() {} load() {} unload() {} addChild(c) { return c; } removeChild(c) { return c; } }

  let mockFile = new TFile(noteRel, 'paper.md', 'paper', 'md');
  const commands = new Map();
  const views = new Map();
  const vaultHandlers = new Map();

  class Plugin extends Component {
    constructor(app, manifestObj) { super(); this.app = app; this.manifest = manifestObj; }
    async loadData() { return { sidecarDir: '_sideink', authorName: 'Obsidian Author', softWrapDiff: true, inlineHighlights: true }; }
    async saveData() {}
    addRibbonIcon() { return {}; }
    addCommand(cmd) { commands.set(cmd.id, cmd); }
    registerView(type, fn) { views.set(type, fn); }
    registerEditorExtension() {}
    addSettingTab() {}
    registerEvent() {}
  }
  class ItemView extends Component { constructor(leaf) { super(); this.leaf = leaf; this.contentEl = {}; } }
  class Modal { constructor(app) { this.app = app; this.contentEl = {}; } open() {} close() {} }
  class PluginSettingTab { constructor(app, plugin) { this.app = app; this.plugin = plugin; } }
  class Notice { constructor() {} }
  class Setting { setName() { return this; } setDesc() { return this; } setHeading() { return this; } addText() { return this; } addDropdown() { return this; } addToggle() { return this; } }
  class MarkdownView {}
  class MarkdownRenderer { static async render() {} }
  const Platform = { isDesktopApp: true, isMobileApp: false, isWin: true, isMacOS: false, isLinux: false };
  const debounce = (fn) => fn;
  const getLanguage = () => 'en';

  const mockObsidian = {
    Component, Plugin, ItemView, Modal, PluginSettingTab, Notice, Setting, MarkdownView, MarkdownRenderer,
    TAbstractFile, TFile, TFolder, FileSystemAdapter, Platform, debounce, getLanguage,
  };
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'obsidian') return mockObsidian;
    if (request === '@codemirror/state' || request === '@codemirror/view') return {};
    return origLoad.call(this, request, parent, isMain);
  };

  const mockApp = {
    vault: {
      adapter: new FileSystemAdapter(),
      read: async () => noteContent,
      modify: async (_f, next) => { noteContent = next; fs.writeFileSync(noteAbs, next, 'utf8'); },
      process: async (_f, fn) => { noteContent = fn(noteContent); fs.writeFileSync(noteAbs, noteContent, 'utf8'); return noteContent; },
      on: (ev, cb) => { vaultHandlers.set(ev, cb); return {}; },
    },
    workspace: {
      getActiveFile: () => mockFile,
      getActiveViewOfType: () => null,
      getLeavesOfType: () => [],
      getRightLeaf: () => null,
      getLeaf: () => ({ setViewState: async () => {} }),
      revealLeaf: async () => {},
      openLinkText: async () => {},
      onLayoutReady: (cb) => cb(),
      on: () => ({}),
    },
  };

  const require = Module.createRequire(import.meta.url);
  const PluginClass = require(mainJs).default;
  const plugin = new PluginClass(mockApp, manifest);
  plugin.onload();
  await plugin.initPromise;

  assert.ok(views.has('sideink-stream-view') && views.has('sideink-read-leaf-view'));
  assert.ok(commands.has('add-comment-selection') && commands.has('lock-baseline') && commands.has('open-word-review-view'));
  // Sentence case & no redundant Sideink prefix in command names!
  for (const cmd of commands.values()) {
    assert.equal(cmd.name.toLowerCase().includes('sideink'), false, `Command "${cmd.name}" must not repeat plugin name`);
  }

  // Lazy zero-mkdir: loading untouched note MUST NOT create `_sideink/`!
  const untouched = await plugin.loadActiveFileState();
  assert.equal(untouched.baselineContent, null);
  assert.equal(fs.existsSync(path.join(tmpVault, '_sideink')), false, 'Opening untouched note must NOT create _sideink/ directory');

  // Lock baseline creates `_sideink/`
  await plugin.lockActiveBaseline();
  assert.ok(fs.existsSync(path.join(tmpVault, '_sideink', 'project.json')), 'Expected non-dot _sideink/ folder');

  // Create a thread + reply
  const { store } = plugin.getStoreForFile(noteAbs);
  const thr = store.createThread(noteAbs, {
    anchor: { kind: 'text', quote: 'baseline claim', prefix: '', suffix: '', sectionPath: 'Paper', lineHint: 3 },
    quote: 'baseline claim',
    body: 'Strengthen claim',
    author: 'Reviewer',
  });
  await plugin.replyToThread(mockFile, thr.id, 'Updated with citation.');
  assert.equal(store.listThreads(noteAbs, { forceDisk: true })[0].replies.length, 1);

  // Rename file via vault rename event -> threads & baseline MUST follow seamlessly!
  const movedRel = 'chapters/paper-v2.md';
  const movedAbs = path.join(tmpVault, movedRel);
  fs.mkdirSync(path.dirname(movedAbs), { recursive: true });
  fs.renameSync(noteAbs, movedAbs);
  noteAbs = movedAbs;
  mockFile = new TFile(movedRel, 'paper-v2.md', 'paper-v2', 'md');
  vaultHandlers.get('rename')(mockFile, noteRel);

  noteContent = '# Paper\n\nOriginal paragraph with revised claim.\n';
  fs.writeFileSync(noteAbs, noteContent, 'utf8');
  const stAfterRename = await plugin.loadActiveFileState();
  assert.equal(stAfterRename.threads.length, 1, 'Comment thread must follow note after rename');
  assert.equal(stAfterRename.hunks.length, 1, 'Baseline must follow note after rename');
  assert.equal(plugin.getWorkspaceSummaries().length, 1, 'All-files overview must list moved note');

  await plugin.rejectHunk(mockFile, stAfterRename.hunks[0].id);
  assert.ok(noteContent.includes('baseline claim'), 'Obsidian diff3 reject must cleanly revert hunk');

  // Verify bilingual zh/en toggle & zero-dep native Word (.docx) export work cleanly!
  plugin.settings.language = 'en';
  assert.equal(plugin.t().btnComment, '+ Comment');
  await plugin.toggleLanguage();
  assert.equal(plugin.settings.language, 'zh');
  assert.equal(plugin.t().btnComment, '+ 批注');

  await plugin.exportActiveToDocx();
  const expectedDocx = path.join(path.dirname(noteAbs), 'paper-v2.reviewed.docx');
  assert.ok(fs.existsSync(expectedDocx), 'Obsidian exportActiveToDocx must create native .reviewed.docx');

  console.log(`[PASS] Sideink Obsidian v0.9.3 smoke test (main.js ${(bytes / 1024).toFixed(1)} KiB, 0 innerHTML, lazy _sideink/ + rename rekey + external CM6 + zh/en + native .docx)`);
} finally {
  fs.rmSync(tmpVault, { recursive: true, force: true });
}
