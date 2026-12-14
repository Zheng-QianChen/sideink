import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');
const extJsPath = path.join(root, 'packages/vscode/dist/extension.js');
const vsixPath = path.join(root, 'packages/vscode/dist/vscode-markreview-0.8.0.vsix');

// 1. Verify packaged VSIX size & zero-CM6 invariant
assert.ok(fs.existsSync(extJsPath), 'dist/extension.js missing');
assert.ok(fs.existsSync(vsixPath), 'packaged .vsix missing');
const vsixStat = fs.statSync(vsixPath);
assert.ok(vsixStat.size > 10_000 && vsixStat.size <= 2 * 1024 * 1024, `VSIX must be <= 2 MiB; got ${vsixStat.size}`);
assert.equal(fs.readFileSync(extJsPath, 'utf8').includes('@codemirror/view'), false, 'Zero CM6 allowed inside VSIX');

// 2. Headless VS Code Host Mock to test real activate(), cold-start latency, .md + .tex T3 Hover/CodeLens/CommentController/WorkspaceEdit!
const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'markreview-vscode-smoke-'));
try {
  fs.mkdirSync(path.join(tmpWs, 'sections'), { recursive: true });
  fs.mkdirSync(path.join(tmpWs, 'figs'), { recursive: true });

  const mainTex = path.join(tmpWs, 'main.tex');
  const secTex = path.join(tmpWs, 'sections', 'method.tex');
  const bibFile = path.join(tmpWs, 'refs.bib');
  const figPdf = path.join(tmpWs, 'figs', 'arch.pdf');
  fs.writeFileSync(figPdf, '%PDF-1.4\n%%EOF\n', 'utf8');
  fs.writeFileSync(
    bibFile,
    `@article{smith2026,\n  author = {Jane Smith and John Doe},\n  title = {Fast Plain-Text Reviewing},\n  journal = {Nature Methods},\n  year = {2026}\n}\n`,
    'utf8',
  );
  fs.writeFileSync(
    mainTex,
    '\\documentclass{article}\n\\graphicspath{{figs/}}\n\\begin{document}\n\\input{sections/method}\n\\bibliography{refs}\n\\end{document}\n',
    'utf8',
  );
  const texInitial = [
    '% !TEX root = ../main.tex',
    '\\section{Method}',
    '\\begin{equation}\\label{eq:obj}',
    '\\mathcal{L} = \\alpha + \\beta',
    '\\end{equation}',
    'As proven in Eq.~\\eqref{eq:obj} and \\cite{smith2026}, baseline speed is fast.',
    '\\includegraphics[width=0.8\\linewidth]{arch}',
  ].join('\n');
  fs.writeFileSync(secTex, texInitial, 'utf8');

  const commands = new Map();
  const hoverProviders = [];
  const codeLensProviders = [];
  const appliedDecorations = new Map();
  let lastWorkspaceEdit = null;
  let treeProvider = null;

  class Position {
    constructor(line, character) { this.line = line; this.character = character; }
  }
  class Range {
    constructor(start, end, endLine, endChar) {
      if (typeof start === 'number') {
        this.start = new Position(start, end);
        this.end = new Position(endLine, endChar);
      } else {
        this.start = start;
        this.end = end;
      }
    }
  }
  class Selection extends Range {
    constructor(anchor, active) { super(anchor, active); this.anchor = anchor; this.active = active; }
  }
  class EventEmitter {
    constructor() { this.listeners = []; this.event = (fn) => { this.listeners.push(fn); return { dispose() {} }; }; }
    fire(v) { for (const fn of this.listeners) fn(v); }
    dispose() {}
  }
  class MarkdownString {
    constructor(value = '') { this.value = value; this.isTrusted = false; this.supportThemeIcons = false; }
    appendMarkdown(s) { this.value += s; return this; }
  }
  class Hover { constructor(contents) { this.contents = contents; } }
  class CodeLens { constructor(range, command) { this.range = range; this.command = command; } }
  class ThemeIcon { constructor(id) { this.id = id; } }
  class TreeItem { constructor(label, collapsibleState) { this.label = label; this.collapsibleState = collapsibleState; } }
  class WorkspaceEdit {
    constructor() { this.edits = []; }
    replace(uri, range, newText) { this.edits.push({ uri, range, newText }); }
  }

  function makeMockDoc(absPath, languageId) {
    let text = fs.readFileSync(absPath, 'utf8');
    const lines = () => text.split('\n');
    return {
      uri: { scheme: 'file', fsPath: absPath },
      languageId,
      get lineCount() { return lines().length; },
      getText() { return text; },
      _setText(t) { text = t; },
      lineAt(idx) {
        const l = lines()[idx] || '';
        return { text: l, range: new Range(idx, 0, idx, l.length) };
      },
      offsetAt(pos) {
        const ls = lines();
        let off = 0;
        for (let i = 0; i < pos.line && i < ls.length; i++) off += ls[i].length + 1;
        return Math.min(text.length, off + pos.character);
      },
      positionAt(offset) {
        const clamped = Math.max(0, Math.min(text.length, offset));
        const before = text.slice(0, clamped).split('\n');
        return new Position(before.length - 1, before[before.length - 1].length);
      },
    };
  }

  const secDoc = makeMockDoc(secTex, 'latex');
  const mockEditor = {
    document: secDoc,
    selection: new Selection(new Position(5, 0), new Position(5, 10)),
    setDecorations(type, ranges) { appliedDecorations.set(type._id, ranges); },
    revealRange() {},
  };

  let decoId = 0;
  const mockVscode = {
    Position,
    Range,
    Selection,
    EventEmitter,
    MarkdownString,
    Hover,
    CodeLens,
    ThemeIcon,
    TreeItem,
    WorkspaceEdit,
    Uri: { file: (p) => ({ scheme: 'file', fsPath: path.resolve(p) }) },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    OverviewRulerLane: { Left: 1, Center: 2, Right: 4 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    CommentMode: { Editing: 0, Preview: 1 },
    CommentThreadCollapsibleState: { Collapsed: 0, Expanded: 1 },
    CommentThreadState: { Unresolved: 0, Resolved: 1 },
    ViewColumn: { Beside: 2 },
    TextEditorRevealType: { InCenter: 2 },
    ConfigurationTarget: { Workspace: 2 },
    ProgressLocation: { Notification: 15 },
    window: {
      activeTextEditor: mockEditor,
      createTextEditorDecorationType: () => ({ _id: ++decoId, dispose() {} }),
      createTreeView: (_id, opts) => { treeProvider = opts.treeDataProvider; return { dispose() {} }; },
      createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {}, text: '', tooltip: '', command: '' }),
      showInformationMessage: async () => undefined,
      showWarningMessage: async () => undefined,
      showInputBox: async () => 'Verify convergence bound in Eq. 1',
      showQuickPick: async () => undefined,
      showTextDocument: async () => mockEditor,
      onDidChangeActiveTextEditor: () => ({ dispose() {} }),
      withProgress: async (_o, fn) => fn(),
      createWebviewPanel: () => ({ webview: { html: '', onDidReceiveMessage: () => ({ dispose() {} }) }, onDidDispose: () => ({ dispose() {} }), dispose() {} }),
    },
    comments: {
      createCommentController: () => ({
        options: {},
        createCommentThread: (_uri, range, comments) => ({ range, comments, dispose() {} }),
        dispose() {},
      }),
    },
    languages: {
      registerHoverProvider: (_sel, p) => { hoverProviders.push(p); return { dispose() {} }; },
      registerCodeLensProvider: (_sel, p) => { codeLensProviders.push(p); return { dispose() {} }; },
    },
    workspace: {
      workspaceFolders: [{ uri: { scheme: 'file', fsPath: tmpWs } }],
      getWorkspaceFolder: () => ({ uri: { scheme: 'file', fsPath: tmpWs } }),
      getConfiguration: () => ({
        get: (_k, def) => def,
        update: async () => {},
      }),
      createFileSystemWatcher: () => ({
        onDidCreate: () => ({ dispose() {} }),
        onDidChange: () => ({ dispose() {} }),
        onDidDelete: () => ({ dispose() {} }),
        dispose() {},
      }),
      openTextDocument: async () => secDoc,
      applyEdit: async (edit) => {
        lastWorkspaceEdit = edit;
        if (edit.edits.length > 0) secDoc._setText(edit.edits[0].newText);
        return true;
      },
      onDidChangeTextDocument: () => ({ dispose() {} }),
      onDidSaveTextDocument: () => ({ dispose() {} }),
    },
    commands: {
      registerCommand: (id, fn) => { commands.set(id, fn); return { dispose() {} }; },
      executeCommand: async (id, ...args) => commands.get(id)?.(...args),
      getCommands: async () => Array.from(commands.keys()),
    },
    env: { clipboard: { writeText: async () => {} } },
  };

  // Intercept `require('vscode')` strictly for headless smoke verification
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') return mockVscode;
    return origLoad.call(this, request, parent, isMain);
  };

  const t0 = performance.now();
  const require = Module.createRequire(import.meta.url);
  const extMod = require(extJsPath);
  const context = { subscriptions: [] };
  extMod.activate(context);
  const activateMs = performance.now() - t0;

  assert.ok(activateMs < 250, `Cold activation exceeded budget (${activateMs.toFixed(1)} ms)`);
  assert.ok(commands.has('markreview.addComment') && commands.has('markreview.annotateFigure') && commands.has('markreview.jumpToPdf'));

  // Simulate an AI edit on the .tex file and refresh!
  secDoc._setText(texInitial.replace('baseline speed is fast.', 'accelerated speed is 10x faster.'));
  await commands.get('markreview.refreshStream')();

  // Verify CodeLens provides Accept/Reject + PDF Box-Annotate Figure!
  const lenses = codeLensProviders[0].provideCodeLenses(secDoc);
  assert.ok(lenses.some((l) => l.command.command === 'markreview.acceptHunk'), 'Expected Accept CodeLens on .tex hunk');
  assert.ok(lenses.some((l) => l.command.command === 'markreview.annotateFigure' && l.command.title.includes('(PDF)')), 'Expected PDF figure Box-Annotate CodeLens');

  // Verify HoverProvider surfaces BibTeX citation, cross-file \eqref label, and clickable Accept/Reject links!
  const line5 = secDoc.lineAt(5).text;
  const citeHover = hoverProviders[0].provideHover(secDoc, new Position(5, line5.indexOf('smith2026') + 2));
  assert.ok(citeHover && citeHover.contents.value.includes('Fast Plain-Text Reviewing'), 'Expected BibTeX hover card on \\cite{smith2026}');
  const eqHover = hoverProviders[0].provideHover(secDoc, new Position(5, line5.indexOf('eq:obj') + 2));
  assert.ok(eqHover && eqHover.contents.value.includes('\\mathcal{L}'), 'Expected cross-file \\eqref{eq:obj} label hover');
  const hunkHover = hoverProviders[0].provideHover(secDoc, new Position(5, line5.indexOf('accelerated') + 2));
  assert.ok(hunkHover && hunkHover.contents.value.includes('command:markreview.rejectHunk'), 'Expected clickable reject command in hunk hover');

  // Verify Review Stream TreeView lists LaTeX multi-file project graph!
  const rootSections = treeProvider.getChildren();
  assert.ok(rootSections.some((s) => s.id === 'texFiles' && s.count === 2), 'Expected 2 LaTeX project files in Review Stream');

  // Verify Add Comment writes single-thread file to .markreview/threads/
  await commands.get('markreview.addComment')();
  const threadFiles = fs.readdirSync(path.join(tmpWs, '.markreview', 'threads')).filter((f) => f.endsWith('.json'));
  assert.equal(threadFiles.length, 1, 'Expected 1 single-thread JSON file in .markreview/threads/');

  // Verify Reject Hunk uses native WorkspaceEdit cleanly across sequential word hunks!
  await commands.get('markreview.rejectHunk')(secTex);
  assert.ok(lastWorkspaceEdit, 'Reject must apply via native WorkspaceEdit');
  assert.ok(secDoc.getText().includes('baseline speed'), 'First reject must restore "baseline"');
  await commands.get('markreview.rejectHunk')(secTex);
  assert.ok(secDoc.getText().includes('baseline speed is fast.'), 'Second reject must restore full original sentence');

  extMod.deactivate();
  console.log(`[PASS] vscode-markreview V3.5 + .tex T3 smoke test (VSIX ${(vsixStat.size / 1024).toFixed(1)} KiB, cold activate ${activateMs.toFixed(1)} ms)`);
} finally {
  fs.rmSync(tmpWs, { recursive: true, force: true });
}
