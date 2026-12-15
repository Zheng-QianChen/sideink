import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SideinkProtocolStore } from '../../core/dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');
const extJsPath = path.join(root, 'packages/vscode/dist/extension.js');
const vsixPath = path.join(root, 'packages/vscode/dist/sideink-0.9.1.vsix');

// 1. Verify official vsce-packaged VSIX size & zero-CM6 invariant
assert.ok(fs.existsSync(extJsPath), 'dist/extension.js missing');
assert.ok(fs.existsSync(vsixPath), 'official vsce sideink-0.9.1.vsix missing');
const vsixStat = fs.statSync(vsixPath);
assert.ok(vsixStat.size > 10_000 && vsixStat.size <= 150 * 1024, `VSIX must be <= 150 KiB; got ${vsixStat.size}`);
assert.equal(fs.readFileSync(extJsPath, 'utf8').includes('@codemirror/view'), false, 'Zero CM6 allowed inside VSIX');

// 2. Headless VS Code Host Mock: test activate(), cold-start latency, theme colors, cursor-mode CodeLens, minimal-range WorkspaceEdit, .sideink/ store & MCP bridge!
const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'sideink-vscode-smoke-'));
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
    '\\includegraphics[width=0.8\\linewidth,page=2]{arch}',
  ].join('\n');
  fs.writeFileSync(secTex, texInitial, 'utf8');

  const commands = new Map();
  const hoverProviders = [];
  const codeLensProviders = [];
  const renameListeners = [];
  const appliedDecorations = new Map();
  let lastWorkspaceEdit = null;
  let applyEditShouldSucceed = true;
  let treeProvider = null;
  let nextQuickPick = undefined;
  let nextInfoResponse = undefined;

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
    appendText(s) { this.value += s; return this; }
  }
  class Hover { constructor(contents) { this.contents = contents; } }
  class CodeLens { constructor(range, command) { this.range = range; this.command = command; } }
  class ThemeIcon { constructor(id) { this.id = id; } }
  class ThemeColor { constructor(id) { this.id = id; } }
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
  const docsByPath = new Map([[path.resolve(secTex).toLowerCase(), secDoc]]);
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
    ThemeColor,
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
      showInformationMessage: async () => nextInfoResponse,
      showWarningMessage: async () => undefined,
      showInputBox: async () => 'Verify convergence bound in Eq. 1',
      showQuickPick: async (items) => (typeof nextQuickPick === 'function' ? nextQuickPick(items) : nextQuickPick),
      showTextDocument: async () => mockEditor,
      onDidChangeActiveTextEditor: () => ({ dispose() {} }),
      onDidChangeTextEditorSelection: () => ({ dispose() {} }),
      withProgress: async (_o, fn) => fn(),
      createWebviewPanel: () => ({
        webview: {
          html: '',
          cspSource: 'vscode-webview://test',
          asWebviewUri: (u) => ({ toString: () => `https://file+.vscode-resource.vscode-cdn.net/${path.basename(u.fsPath)}` }),
          onDidReceiveMessage: () => ({ dispose() {} }),
        },
        onDidDispose: () => ({ dispose() {} }),
        dispose() {},
      }),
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
      isTrusted: true,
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
      openTextDocument: async (uri) => {
        const key = path.resolve(uri.fsPath).toLowerCase();
        return docsByPath.get(key) || secDoc;
      },
      // Real range splicing (proves P0-3 minimal-range WorkspaceEdit!)
      applyEdit: async (edit) => {
        lastWorkspaceEdit = edit;
        if (!applyEditShouldSucceed) return false;
        for (const e of edit.edits) {
          const doc = docsByPath.get(path.resolve(e.uri.fsPath).toLowerCase()) || secDoc;
          const cur = doc.getText();
          const startOff = doc.offsetAt(e.range.start);
          const endOff = doc.offsetAt(e.range.end);
          doc._setText(cur.slice(0, startOff) + e.newText + cur.slice(endOff));
        }
        return true;
      },
      onDidChangeTextDocument: () => ({ dispose() {} }),
      onDidSaveTextDocument: () => ({ dispose() {} }),
      onDidRenameFiles: (fn) => { renameListeners.push(fn); return { dispose() {} }; },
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
  assert.ok(commands.has('sideink.addComment') && commands.has('sideink.annotateFigure') && commands.has('sideink.jumpToPdf') && commands.has('sideink.configureMcpBridge') && commands.has('sideink.toggleLanguage') && commands.has('sideink.exportDocx'));

  // Simulate an AI edit on the .tex file and refresh!
  secDoc._setText(texInitial.replace('baseline speed is fast.', 'accelerated speed is 10x faster.'));
  await commands.get('sideink.refreshStream')();

  // P0-6: Verify default `cursor` CodeLens shows hunk actions on active line (line 5) & hides when cursor moves away!
  const lensesOnLine5 = codeLensProviders[0].provideCodeLenses(secDoc);
  assert.ok(lensesOnLine5.some((l) => l.command.command === 'sideink.acceptHunk'), 'Expected Accept CodeLens on active line 5');
  assert.ok(lensesOnLine5.some((l) => l.command.command === 'sideink.annotateFigure' && l.command.title.includes('(PDF p.2)')), 'Expected PDF page=2 figure Box-Annotate CodeLens');

  mockEditor.selection = new Selection(new Position(1, 0), new Position(1, 0));
  const lensesOnLine1 = codeLensProviders[0].provideCodeLenses(secDoc);
  assert.equal(lensesOnLine1.some((l) => l.command.command === 'sideink.acceptHunk'), false, 'Cursor-mode CodeLens must stay clean off non-active hunk lines');
  mockEditor.selection = new Selection(new Position(5, 0), new Position(5, 10));

  // Verify HoverProvider surfaces BibTeX citation, cross-file \eqref label, and clickable Accept/Reject links!
  const line5 = secDoc.lineAt(5).text;
  const citeHover = hoverProviders[0].provideHover(secDoc, new Position(5, line5.indexOf('smith2026') + 2));
  assert.ok(citeHover && citeHover.contents.value.includes('Fast Plain-Text Reviewing'), 'Expected BibTeX hover card on \\cite{smith2026}');
  const eqHover = hoverProviders[0].provideHover(secDoc, new Position(5, line5.indexOf('eq:obj') + 2));
  assert.ok(eqHover && eqHover.contents.value.includes('\\mathcal{L}'), 'Expected cross-file \\eqref{eq:obj} label hover');
  const hunkHover = hoverProviders[0].provideHover(secDoc, new Position(5, line5.indexOf('accelerated') + 2));
  assert.ok(hunkHover && hunkHover.contents.value.includes('command:sideink.rejectHunk'), 'Expected clickable reject command in hunk hover');
  // v0.9.1 P0: Hover isTrusted MUST be an explicit command whitelist object, NEVER boolean true!
  assert.equal(typeof hunkHover.contents.isTrusted, 'object', 'Hover isTrusted must be whitelist object, not boolean');
  assert.ok(Array.isArray(hunkHover.contents.isTrusted.enabledCommands), 'Hover isTrusted.enabledCommands must be array');
  assert.ok(hunkHover.contents.isTrusted.enabledCommands.includes('sideink.acceptHunk'), 'Whitelist must permit sideink.acceptHunk');

  // Verify Review Stream TreeView lists LaTeX multi-file project graph!
  const rootSections = treeProvider.getChildren();
  assert.ok(rootSections.some((s) => s.id === 'texFiles' && s.count === 2), 'Expected 2 LaTeX project files in Review Stream');

  // Verify Add Comment writes single-thread file to .sideink/threads/
  await commands.get('sideink.addComment')();
  const threadFiles = fs.readdirSync(path.join(tmpWs, '.sideink', 'threads')).filter((f) => f.endsWith('.json'));
  assert.equal(threadFiles.length, 1, 'Expected 1 single-thread JSON file in .sideink/threads/');

  // v0.9.1 P1: Verify Other Workspace Files section appears in Review Stream when another doc has open comments!
  const otherMd = path.join(tmpWs, 'notes.md');
  fs.writeFileSync(otherMd, '# Notes\n\nSecond reviewed document.\n', 'utf8');
  const testStore = new SideinkProtocolStore(tmpWs, '.sideink');
  testStore.createThread(otherMd, {
    anchor: { kind: 'text', quote: 'Second reviewed document.', prefix: '', suffix: '' },
    quote: 'Second reviewed document.',
    author: 'Reviewer',
    authorRole: 'human',
    category: 'comment',
    lineHint: 3,
    body: 'Check section ordering',
  });
  await commands.get('sideink.refreshStream')();
  const wsSections = treeProvider.getChildren();
  assert.ok(wsSections.some((s) => s.id === 'otherFiles' && s.count === 1), 'Expected Other Workspace Files section for notes.md');

  // v0.9.1 P0: Verify AI proposal disambiguation (lineHint picks 2nd occurrence) & failed applyEdit leaves proposal pending!
  const dupMd = path.join(tmpWs, 'dup.md');
  fs.writeFileSync(dupMd, 'Line 1: alpha token.\nLine 2: keep.\nLine 3: alpha token.\n', 'utf8');
  const dupDoc = makeMockDoc(dupMd, 'markdown');
  docsByPath.set(path.resolve(dupMd).toLowerCase(), dupDoc);
  const createdProp = testStore.createProposal(dupMd, {
    author: 'AI',
    authorRole: 'ai',
    rationale: 'Upgrade second occurrence',
    oldText: 'alpha token',
    newText: 'beta token',
    lineHint: 3,
  });
  // First: simulate applyEdit returning false -> proposal MUST remain pending!
  applyEditShouldSucceed = false;
  await commands.get('sideink.applyProposal')(dupMd, createdProp.id);
  assert.equal(
    testStore.listProposals(dupMd, 'pending').some((p) => p.id === createdProp.id),
    true,
    'Failed applyEdit must NOT mark proposal accepted',
  );
  // Second: allow applyEdit -> ONLY line 3 (2nd occurrence) must be replaced!
  applyEditShouldSucceed = true;
  await commands.get('sideink.applyProposal')(dupMd, createdProp.id);
  assert.equal(dupDoc.getText(), 'Line 1: alpha token.\nLine 2: keep.\nLine 3: beta token.\n', 'lineHint=3 must replace ONLY 2nd duplicate match');
  assert.equal(
    testStore.listProposals(dupMd, 'accepted').some((p) => p.id === createdProp.id),
    true,
    'Successful applyEdit must mark proposal accepted',
  );

  // P0-3: Verify Reject Hunk uses MINIMAL-RANGE WorkspaceEdit (ONLY line 5 touched, NOT full document!)
  await commands.get('sideink.rejectHunk')(secTex);
  assert.ok(lastWorkspaceEdit && lastWorkspaceEdit.edits.length === 1, 'Reject must apply via single minimal WorkspaceEdit');
  assert.equal(lastWorkspaceEdit.edits[0].range.start.line, 5, 'Minimal edit must start on line 5, not line 0');
  assert.equal(lastWorkspaceEdit.edits[0].range.end.line, 5, 'Minimal edit must end on line 5, not EOF');
  assert.ok(secDoc.getText().includes('baseline speed'), 'First reject must restore "baseline"');
  await commands.get('sideink.rejectHunk')(secTex);
  assert.ok(secDoc.getText().includes('baseline speed is fast.'), 'Second reject must restore full original sentence');

  // v0.9.1 P0: Verify onDidRenameFiles automatically re-keys threads & baseline when .tex file is renamed!
  assert.equal(renameListeners.length, 1, 'Expected onDidRenameFiles listener registered');
  const renamedSecTex = path.join(tmpWs, 'sections', 'approach.tex');
  fs.renameSync(secTex, renamedSecTex);
  renameListeners[0]({
    files: [{ oldUri: mockVscode.Uri.file(secTex), newUri: mockVscode.Uri.file(renamedSecTex) }],
  });
  const movedThreads = testStore.listThreads(renamedSecTex, { forceDisk: true });
  assert.equal(movedThreads.length, 1, 'onDidRenameFiles must move thread under renamed .tex path');
  assert.equal(movedThreads[0].docRelPath, 'sections/approach.tex', 'onDidRenameFiles must re-key thread docRelPath');
  assert.equal(testStore.listThreads(secTex, { forceDisk: true }).length, 0, 'Old path must have 0 leftover threads');
  assert.ok(testStore.readBaseline(renamedSecTex), 'onDidRenameFiles must also re-key baseline');

  // P0-6: Verify Multi-Host MCP Bridge writes Cursor (.cursor/mcp.json) cleanly
  nextQuickPick = (items) => items.find((i) => i.relPath === '.cursor/mcp.json');
  nextInfoResponse = 'Write Workspace Config';
  await commands.get('sideink.configureMcpBridge')();
  const cursorMcp = JSON.parse(fs.readFileSync(path.join(tmpWs, '.cursor', 'mcp.json'), 'utf8'));
  assert.deepEqual(cursorMcp.mcpServers.sideink, { command: 'npx', args: ['-y', 'sideink'] });

  extMod.deactivate();
  console.log(`[PASS] Sideink VS Code v0.9.1 P0/P1 smoke test (official vsce VSIX ${(vsixStat.size / 1024).toFixed(1)} KiB, cold activate ${activateMs.toFixed(1)} ms)`);
} finally {
  fs.rmSync(tmpWs, { recursive: true, force: true });
}
