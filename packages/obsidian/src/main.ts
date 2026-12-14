import fs from 'fs';
import path from 'path';
import {
  App,
  ItemView,
  MarkdownRenderer,
  MarkdownView,
  Modal,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  type Editor,
  type TFile,
  type WorkspaceLeaf,
} from 'obsidian';
import {
  SideinkProtocolStore,
  acceptHunkOnBaseline,
  computeRevisionsV3,
  extractSectionHeadingAtLine,
  rejectHunkWithMerge,
  resolveThreadAnchor,
  type CommentCategory,
  type EditProposalV2,
  type ReviewThreadV2,
  type RevisionHunkV3,
  type SidecarDirName,
} from '../../core/src/index.js';

export const VIEW_TYPE_STREAM = 'sideink-stream-view';
export const VIEW_TYPE_READ_LEAF = 'sideink-read-leaf-view';

export interface SideinkObsidianSettings {
  authorName: string;
  sidecarDir: SidecarDirName;
  softWrapDiff: boolean;
}

const DEFAULT_SETTINGS: SideinkObsidianSettings = {
  authorName: 'Author',
  sidecarDir: '_sideink',
  softWrapDiff: true,
};

function clearElement(el: HTMLElement): void {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

function makeEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

class SideinkCommentModal extends Modal {
  private body = '';
  private category: CommentCategory = 'revision';

  constructor(
    app: App,
    private readonly quote: string,
    private readonly defaultAuthor: string,
    private readonly onSubmit: (result: { body: string; author: string; category: CommentCategory }) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.className = 'si-obs-modal';
    clearElement(contentEl);

    contentEl.appendChild(makeEl('h3', undefined, 'Add Sideink Comment'));
    contentEl.appendChild(makeEl('div', 'si-obs-quote', this.quote.slice(0, 180)));

    let authorVal = this.defaultAuthor;

    new Setting(contentEl).setName('Reviewer').addText((t) => {
      t.setValue(authorVal);
      t.onChange((v) => {
        authorVal = v;
      });
    });

    new Setting(contentEl).setName('Category').addDropdown((dd) => {
      dd.addOption('revision', 'Revision');
      dd.addOption('polish', 'Polish');
      dd.addOption('question', 'Question');
      dd.addOption('citation', 'Citation');
      dd.addOption('praise', 'Keep');
      dd.setValue(this.category);
      dd.onChange((v) => {
        this.category = v as CommentCategory;
      });
    });

    const ta = makeEl('textarea');
    ta.placeholder = 'Write your review comment (saved cleanly outside your note)...';
    ta.addEventListener('input', () => {
      this.body = ta.value;
    });
    contentEl.appendChild(ta);

    const saveBtn = makeEl('button', 'mod-cta', 'Save Comment');
    saveBtn.addEventListener('click', () => {
      if (!this.body.trim()) {
        new Notice('Please enter a comment body.');
        return;
      }
      this.onSubmit({ body: this.body.trim(), author: authorVal.trim() || 'Author', category: this.category });
      this.close();
    });
    contentEl.appendChild(saveBtn);
  }

  onClose(): void {
    clearElement(this.contentEl);
  }
}

class SideinkStreamView extends ItemView {
  constructor(leaf: WorkspaceLeaf, private readonly plugin: SideinkObsidianPlugin) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_STREAM;
  }

  getDisplayText(): string {
    return 'Sideink Stream';
  }

  getIcon(): string {
    return 'message-square';
  }

  async onOpen(): Promise<void> {
    await this.render();
  }

  async onClose(): Promise<void> {
    clearElement(this.contentEl);
  }

  async render(): Promise<void> {
    const el = this.contentEl;
    clearElement(el);
    el.className = 'si-obs-stream';

    const state = await this.plugin.loadActiveFileState();

    const header = makeEl('div', 'si-obs-header');
    header.appendChild(makeEl('div', 'si-obs-title', state ? state.file.basename : 'Sideink'));

    const actions = makeEl('div', 'si-obs-actions');
    const addBtn = (label: string, onClick: () => void) => {
      const b = makeEl('button', 'si-obs-btn', label);
      b.addEventListener('click', onClick);
      actions.appendChild(b);
    };
    addBtn('Lock Baseline', () => void this.plugin.lockActiveBaseline());
    addBtn('Word View', () => void this.plugin.openReadLeaf());
    addBtn('Copy for AI', () => void this.plugin.copyOpenNotesForAi());
    header.appendChild(actions);
    el.appendChild(header);

    if (!state) {
      el.appendChild(
        makeEl('div', 'si-obs-empty', 'Open a Markdown note to inspect Track Changes and margin comments.'),
      );
      return;
    }

    if (state.conflictBothDirs) {
      el.appendChild(
        makeEl(
          'div',
          'si-obs-empty',
          'Warning: Both .sideink/ and _sideink/ exist in this vault. Merge or remove one folder to keep clients aligned.',
        ),
      );
    }

    if (state.conflictCopyCount > 0) {
      el.appendChild(
        makeEl(
          'div',
          'si-obs-empty',
          `Note: ${state.conflictCopyCount} sync conflict copy file(s) detected in ${state.activeSidecarDir}/threads/.`,
        ),
      );
    }

    el.appendChild(makeEl('div', 'si-obs-section-title', `Track Changes (${state.hunks.length})`));
    if (state.hunks.length === 0) {
      el.appendChild(makeEl('div', 'si-obs-empty', 'No pending revisions since baseline.'));
    } else {
      for (const h of state.hunks) {
        el.appendChild(this.renderHunkCard(state.file, h));
      }
    }

    if (state.proposals.length > 0) {
      el.appendChild(makeEl('div', 'si-obs-section-title', `AI Edit Proposals (${state.proposals.length})`));
      for (const p of state.proposals) {
        el.appendChild(this.renderProposalCard(state.file, p));
      }
    }

    el.appendChild(makeEl('div', 'si-obs-section-title', `Comments (${state.threads.length})`));
    if (state.threads.length === 0) {
      el.appendChild(
        makeEl('div', 'si-obs-empty', 'No comments yet. Select text and run "Sideink: Add Comment on Selection".'),
      );
    } else {
      for (const thr of state.threads) {
        const anchor = resolveThreadAnchor(state.content, thr, state.hunks);
        el.appendChild(this.renderThreadCard(state.file, thr, anchor.line, anchor.deleted));
      }
    }
  }

  private renderHunkCard(file: TFile, h: RevisionHunkV3): HTMLElement {
    const card = makeEl('div', 'si-obs-card is-hunk');
    const head = makeEl('div', 'si-obs-card-head');
    head.appendChild(makeEl('span', 'si-obs-author', h.type.toUpperCase()));
    head.appendChild(makeEl('span', 'si-obs-meta', `L${h.newLine}`));
    card.appendChild(head);

    const body = makeEl('div', 'si-obs-body');
    if (h.oldText) {
      body.appendChild(makeEl('span', 'si-obs-del', h.oldText.slice(0, 120)));
      body.appendChild(document.createTextNode(' '));
    }
    if (h.newText) {
      body.appendChild(makeEl('span', 'si-obs-ins', h.newText.slice(0, 120)));
    }
    card.appendChild(body);

    const foot = makeEl('div', 'si-obs-card-foot');
    const btnJump = makeEl('button', 'si-obs-btn', 'Jump');
    btnJump.onclick = () => this.plugin.jumpToLine(file, h.newLine);
    const btnAcc = makeEl('button', 'si-obs-btn', 'Accept');
    btnAcc.onclick = () => void this.plugin.acceptHunk(file, h.id);
    const btnRej = makeEl('button', 'si-obs-btn', 'Reject');
    btnRej.onclick = () => void this.plugin.rejectHunk(file, h.id);
    foot.append(btnJump, btnAcc, btnRej);
    card.appendChild(foot);
    return card;
  }

  private renderProposalCard(file: TFile, p: EditProposalV2): HTMLElement {
    const card = makeEl('div', 'si-obs-card is-proposal');
    const head = makeEl('div', 'si-obs-card-head');
    head.appendChild(makeEl('span', 'si-obs-author', `✦ ${p.author}`));
    head.appendChild(makeEl('span', 'si-obs-meta', `L${p.lineHint}`));
    card.appendChild(head);

    card.appendChild(makeEl('div', 'si-obs-body', p.rationale));

    const foot = makeEl('div', 'si-obs-card-foot');
    const btnApply = makeEl('button', 'si-obs-btn', 'Apply');
    btnApply.onclick = () => void this.plugin.applyProposal(file, p.id);
    const btnDis = makeEl('button', 'si-obs-btn', 'Dismiss');
    btnDis.onclick = () => void this.plugin.dismissProposal(file, p.id);
    foot.append(btnApply, btnDis);
    card.appendChild(foot);
    return card;
  }

  private renderThreadCard(file: TFile, thr: ReviewThreadV2, line: number, deleted: boolean): HTMLElement {
    const card = makeEl(
      'div',
      `si-obs-card${thr.authorRole === 'ai' ? ' is-ai' : ''}${thr.status === 'resolved' ? ' is-resolved' : ''}`,
    );

    const head = makeEl('div', 'si-obs-card-head');
    const prefix = thr.authorRole === 'ai' ? '✦ ' : '';
    head.appendChild(makeEl('span', 'si-obs-author', prefix + thr.author));
    head.appendChild(makeEl('span', 'si-obs-meta', `${thr.category} · L${line}${deleted ? ' · deleted pin' : ''}`));
    card.appendChild(head);

    card.appendChild(makeEl('div', 'si-obs-quote', thr.quote.slice(0, 120)));
    card.appendChild(makeEl('div', 'si-obs-body', thr.body));

    const foot = makeEl('div', 'si-obs-card-foot');
    const btnJump = makeEl('button', 'si-obs-btn', 'Jump');
    btnJump.onclick = () => this.plugin.jumpToLine(file, line);

    const btnRes = makeEl('button', 'si-obs-btn', thr.status === 'resolved' ? 'Reopen' : 'Resolve');
    btnRes.onclick = () => void this.plugin.toggleThreadResolved(file, thr.id);

    const btnDel = makeEl('button', 'si-obs-btn', 'Delete');
    btnDel.onclick = () => void this.plugin.deleteThread(file, thr.id);

    foot.append(btnJump, btnRes, btnDel);
    card.appendChild(foot);
    return card;
  }
}

/**
 * O2-Lite Read-Only Word Review Leaf (P0-5 Compliant):
 * - Pure DOM APIs only, zero marked dependency!
 * - Uses Obsidian's native `MarkdownRenderer.render(...)` -> native MathJax, local images, wikilinks & Callouts!
 */
class SideinkReadLeafView extends ItemView {
  constructor(leaf: WorkspaceLeaf, private readonly plugin: SideinkObsidianPlugin) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_READ_LEAF;
  }

  getDisplayText(): string {
    return 'Sideink Word View';
  }

  getIcon(): string {
    return 'book-open';
  }

  async onOpen(): Promise<void> {
    await this.render();
  }

  async onClose(): Promise<void> {
    clearElement(this.contentEl);
  }

  async render(): Promise<void> {
    const el = this.contentEl;
    clearElement(el);
    el.className = 'si-obs-leaf';

    const state = await this.plugin.loadActiveFileState();
    if (!state) {
      el.appendChild(makeEl('div', 'si-obs-empty', 'Open a Markdown note to preview Track Changes and margin comments.'));
      return;
    }

    // Build clean Markdown with standard `~~deleted~~` & `==inserted==` markers rendered natively by Obsidian MarkdownRenderer!
    let merged = '';
    let cursor = 0;
    for (const h of state.hunks) {
      merged += state.content.slice(cursor, h.newStart);
      if (h.oldText) {
        const cleanDel = h.oldText.replace(/\r?\n/g, ' ').trim();
        if (cleanDel) merged += `~~${cleanDel}~~ `;
      }
      if (h.newText) {
        const cleanIns = h.newText.replace(/\r?\n/g, ' ').trim();
        if (cleanIns) merged += `==${cleanIns}==`;
      }
      cursor = h.newEnd;
    }
    merged += state.content.slice(cursor);
    const bodyMd = merged.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');

    const paperPane = makeEl('div', 'si-obs-leaf-paper');
    const sheet = makeEl('div', 'si-obs-leaf-sheet');
    await MarkdownRenderer.render(this.app, bodyMd, sheet, state.file.path, this);
    paperPane.appendChild(sheet);

    const marginPane = makeEl('div', 'si-obs-leaf-margin');
    marginPane.appendChild(makeEl('div', 'si-obs-section-title', `Margin Comments (${state.threads.length})`));

    for (const thr of state.threads) {
      const anchor = resolveThreadAnchor(state.content, thr, state.hunks);
      const card = makeEl('div', `si-obs-card${thr.authorRole === 'ai' ? ' is-ai' : ''}`);
      const head = makeEl('div', 'si-obs-card-head');
      head.appendChild(makeEl('span', 'si-obs-author', `${thr.authorRole === 'ai' ? '✦ ' : ''}${thr.author}`));
      head.appendChild(makeEl('span', 'si-obs-meta', `L${anchor.line}`));
      card.appendChild(head);
      card.appendChild(makeEl('div', 'si-obs-body', thr.body));
      card.addEventListener('click', () => this.plugin.jumpToLine(state.file, anchor.line));
      marginPane.appendChild(card);
    }

    el.append(paperPane, marginPane);
  }
}

class SideinkSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: SideinkObsidianPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    clearElement(containerEl);

    new Setting(containerEl)
      .setName('Default Reviewer Name')
      .setDesc('Name attached to comments you create in Obsidian.')
      .addText((t) => {
        t.setPlaceholder('Author');
        t.setValue(this.plugin.settings.authorName);
        t.onChange((v) => {
          this.plugin.settings.authorName = v.trim() || 'Author';
          void this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName('New Project Sidecar Folder')
      .setDesc('Used when initializing a new vault (existing .sideink/ or _sideink/ folders are always reused automatically across VS Code, MCP & Obsidian).')
      .addDropdown((dd) => {
        dd.addOption('_sideink', '_sideink (Obsidian Sync / iCloud safe)');
        dd.addOption('.sideink', '.sideink (Standard Git dot folder)');
        dd.setValue(this.plugin.settings.sidecarDir);
        dd.onChange((v) => {
          this.plugin.settings.sidecarDir = v === '.sideink' ? '.sideink' : '_sideink';
          void this.plugin.saveSettings();
          void this.plugin.refreshViews();
        });
      });

    new Setting(containerEl)
      .setName('Soft-Wrap Normalized Diff')
      .setDesc('Ignore intra-paragraph line wrapping reflows when computing Track Changes.')
      .addToggle((tg) => {
        tg.setValue(this.plugin.settings.softWrapDiff);
        tg.onChange((v) => {
          this.plugin.settings.softWrapDiff = v;
          void this.plugin.saveSettings();
          void this.plugin.refreshViews();
        });
      });
  }
}

export default class SideinkObsidianPlugin extends Plugin {
  settings: SideinkObsidianSettings = { ...DEFAULT_SETTINGS };

  async onload(): Promise<void> {
    const saved = (await this.loadData()) as Partial<SideinkObsidianSettings> | null;
    this.settings = { ...DEFAULT_SETTINGS, ...(saved || {}) };

    this.registerView(VIEW_TYPE_STREAM, (leaf) => new SideinkStreamView(leaf, this));
    this.registerView(VIEW_TYPE_READ_LEAF, (leaf) => new SideinkReadLeafView(leaf, this));
    this.addSettingTab(new SideinkSettingTab(this.app, this));

    this.addRibbonIcon('message-square', 'Open Sideink Stream', () => {
      void this.activateStreamView();
    });

    this.addCommand({
      id: 'open-review-stream',
      name: 'Open Sideink Stream Sidebar',
      callback: () => void this.activateStreamView(),
    });

    this.addCommand({
      id: 'open-word-review-leaf',
      name: 'Open Read-Only Word Review Leaf',
      callback: () => void this.openReadLeaf(),
    });

    this.addCommand({
      id: 'add-comment-selection',
      name: 'Add Comment on Selection',
      editorCallback: (editor: Editor, view: MarkdownView) => {
        if (!view.file) return;
        this.openCommentModalForSelection(editor, view.file);
      },
    });

    this.addCommand({
      id: 'lock-baseline',
      name: 'Set Current Note as Track Changes Baseline',
      callback: () => void this.lockActiveBaseline(),
    });

    this.addCommand({
      id: 'copy-open-notes-for-ai',
      name: 'Copy Open Comments for AI Agent',
      callback: () => void this.copyOpenNotesForAi(),
    });

    this.addCommand({
      id: 'migrate-legacy-sidecar',
      name: 'Migrate Legacy .md-review/ or .markreview/ to Sideink',
      callback: () => void this.migrateActiveLegacy(),
    });

    this.registerEvent(this.app.workspace.on('active-leaf-change', () => void this.refreshViews()));
    this.registerEvent(
      this.app.vault.on('modify', (file) => {
        const active = this.app.workspace.getActiveFile();
        if (active && file && (file as TFile).path === active.path) {
          void this.recordActiveCheckpoint();
          void this.refreshViews();
        }
      }),
    );
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  getVaultBasePath(): string {
    return this.app.vault.adapter.getBasePath();
  }

  getStoreForFile(absPath?: string): { store: SideinkProtocolStore; conflictBothDirs: boolean } {
    const { store, resolved } = SideinkProtocolStore.forFile(this.getVaultBasePath(), absPath, this.settings.sidecarDir);
    return { store, conflictBothDirs: resolved.conflictBothDirs };
  }

  getAbsPath(file: TFile): string {
    return path.resolve(this.getVaultBasePath(), file.path);
  }

  async loadActiveFileState(): Promise<{
    file: TFile;
    absPath: string;
    content: string;
    hunks: RevisionHunkV3[];
    threads: ReviewThreadV2[];
    proposals: EditProposalV2[];
    conflictCopyCount: number;
    conflictBothDirs: boolean;
    activeSidecarDir: SidecarDirName;
  } | null> {
    const file = this.app.workspace.getActiveFile();
    if (!file || !['md', 'markdown', 'mdx'].includes(file.extension.toLowerCase())) return null;
    const absPath = this.getAbsPath(file);
    const content = await this.app.vault.read(file);
    const { store, conflictBothDirs } = this.getStoreForFile(absPath);
    const bl = store.loadOrInitBaseline(absPath, content);
    const hunks = computeRevisionsV3(bl.baselineContent, content, {
      format: 'markdown',
      softWrap: this.settings.softWrapDiff,
    });
    const threads = store.listThreads(absPath);
    const proposals = store.listProposals(absPath, 'pending');

    let conflictCopyCount = 0;
    try {
      if (fs.existsSync(store.threadsDir)) {
        conflictCopyCount = fs
          .readdirSync(store.threadsDir)
          .filter((n) => /conflicted copy|conflict/i.test(n)).length;
      }
    } catch {
      // ignore
    }

    return {
      file,
      absPath,
      content,
      hunks,
      threads,
      proposals,
      conflictCopyCount,
      conflictBothDirs,
      activeSidecarDir: store.sidecarDirName,
    };
  }

  async activateStreamView(): Promise<void> {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_STREAM);
    if (leaves.length > 0) {
      this.app.workspace.revealLeaf(leaves[0]);
      await this.refreshViews();
      return;
    }
    const rightLeaf = this.app.workspace.getRightLeaf(false);
    if (rightLeaf) {
      await rightLeaf.setViewState({ type: VIEW_TYPE_STREAM, active: true });
      this.app.workspace.revealLeaf(rightLeaf);
    }
  }

  async openReadLeaf(): Promise<void> {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_READ_LEAF);
    const leaf = leaves[0] || this.app.workspace.getLeaf('split');
    await leaf.setViewState({ type: VIEW_TYPE_READ_LEAF, active: true });
    this.app.workspace.revealLeaf(leaf);
    await this.refreshViews();
  }

  async refreshViews(): Promise<void> {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_STREAM)) {
      if (leaf.view instanceof SideinkStreamView) await leaf.view.render();
    }
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_READ_LEAF)) {
      if (leaf.view instanceof SideinkReadLeafView) await leaf.view.render();
    }
  }

  openCommentModalForSelection(editor: Editor, file: TFile): void {
    const fullText = editor.getValue();
    const fromPos = editor.getCursor('from');
    const selected = editor.getSelection().trim() || editor.getLine(fromPos.line).trim();
    const lineHint = fromPos.line + 1;
    const sectionPath = extractSectionHeadingAtLine(fullText, lineHint, 'markdown');
    const idx = selected ? fullText.indexOf(selected) : -1;
    const prefix = idx > 0 ? fullText.slice(Math.max(0, idx - 40), idx) : '';
    const suffix = idx >= 0 ? fullText.slice(idx + selected.length, idx + selected.length + 40) : '';

    new SideinkCommentModal(this.app, selected, this.settings.authorName, ({ body, author, category }) => {
      const absPath = this.getAbsPath(file);
      const { store } = this.getStoreForFile(absPath);
      store.createThread(absPath, {
        anchor: { kind: 'text', quote: selected, prefix, suffix, sectionPath, lineHint },
        quote: selected,
        sectionPath,
        lineHint,
        body,
        author,
        category,
      });
      new Notice('Sideink: Comment saved.');
      void this.refreshViews();
    }).open();
  }

  async lockActiveBaseline(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!file) return;
    const absPath = this.getAbsPath(file);
    const content = await this.app.vault.read(file);
    this.getStoreForFile(absPath).store.setBaseline(absPath, content, 'Locked Baseline');
    new Notice('Sideink: Baseline updated.');
    await this.refreshViews();
  }

  async recordActiveCheckpoint(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!file) return;
    const absPath = this.getAbsPath(file);
    const content = await this.app.vault.read(file);
    this.getStoreForFile(absPath).store.recordCheckpoint(absPath, content, 'human', 'Obsidian save');
  }

  async acceptHunk(file: TFile, hunkId: string): Promise<void> {
    const absPath = this.getAbsPath(file);
    const content = await this.app.vault.read(file);
    const { store } = this.getStoreForFile(absPath);
    const bl = store.loadOrInitBaseline(absPath, content);
    const hunks = computeRevisionsV3(bl.baselineContent, content, { format: 'markdown', softWrap: this.settings.softWrapDiff });
    const hunk = hunks.find((h) => h.id === hunkId);
    if (!hunk) return;
    store.setBaseline(absPath, acceptHunkOnBaseline(bl.baselineContent, hunk), 'Accepted hunk');
    await this.refreshViews();
  }

  async rejectHunk(file: TFile, hunkId: string): Promise<void> {
    const absPath = this.getAbsPath(file);
    const content = await this.app.vault.read(file);
    const { store } = this.getStoreForFile(absPath);
    const bl = store.loadOrInitBaseline(absPath, content);
    const hunks = computeRevisionsV3(bl.baselineContent, content, { format: 'markdown', softWrap: this.settings.softWrapDiff });
    const hunk = hunks.find((h) => h.id === hunkId);
    if (!hunk) return;
    const lastAi = store.getLatestActorCheckpointContent(absPath, ['ai', 'external']);
    const merged = rejectHunkWithMerge(bl.baselineContent, lastAi, content, hunk);
    if (!merged.ok || merged.conflict) {
      new Notice(`Sideink diff3 Guard: ${merged.reason || 'Concurrent edit conflict detected.'}`);
      return;
    }
    await this.app.vault.modify(file, merged.newDoc);
    await this.refreshViews();
  }

  async applyProposal(file: TFile, proposalId: string): Promise<void> {
    const absPath = this.getAbsPath(file);
    const { store } = this.getStoreForFile(absPath);
    const prop = store.listProposals(absPath, 'pending').find((p) => p.id === proposalId);
    if (!prop) return;
    const content = await this.app.vault.read(file);
    const idx = prop.oldText ? content.indexOf(prop.oldText) : 0;
    if (idx === -1) {
      new Notice('Sideink: Proposal target text no longer matches.');
      return;
    }
    const next = content.slice(0, idx) + prop.newText + content.slice(idx + prop.oldText.length);
    await this.app.vault.modify(file, next);
    store.updateProposalStatus(absPath, proposalId, 'accepted');
    await this.refreshViews();
  }

  async dismissProposal(file: TFile, proposalId: string): Promise<void> {
    const absPath = this.getAbsPath(file);
    this.getStoreForFile(absPath).store.updateProposalStatus(absPath, proposalId, 'rejected');
    await this.refreshViews();
  }

  async toggleThreadResolved(file: TFile, threadId: string): Promise<void> {
    const absPath = this.getAbsPath(file);
    this.getStoreForFile(absPath).store.updateThread(absPath, threadId, (c) => ({
      ...c,
      status: c.status === 'resolved' ? 'open' : 'resolved',
    }));
    await this.refreshViews();
  }

  async deleteThread(file: TFile, threadId: string): Promise<void> {
    const absPath = this.getAbsPath(file);
    this.getStoreForFile(absPath).store.deleteThread(absPath, threadId);
    await this.refreshViews();
  }

  jumpToLine(file: TFile, oneBasedLine: number): void {
    const mdView = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (mdView && mdView.file?.path === file.path) {
      const pos = { line: Math.max(0, oneBasedLine - 1), ch: 0 };
      mdView.editor.setCursor(pos);
      mdView.editor.scrollIntoView({ from: pos, to: pos }, true);
      return;
    }
    void this.app.workspace.openLinkText(file.path, '', false);
  }

  async copyOpenNotesForAi(): Promise<void> {
    const state = await this.loadActiveFileState();
    if (!state) return;
    const open = state.threads.filter((t) => t.status === 'open');
    if (open.length === 0) {
      new Notice('Sideink: No open comments to copy.');
      return;
    }
    const text = open
      .map((t, i) => `${i + 1}. [${t.id}] (${t.category}) ${t.docRelPath} L${t.lineHint}\n   Quote: "${t.quote}"\n   ${t.author}: ${t.body}`)
      .join('\n\n');
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    }
    new Notice(`Sideink: Copied ${open.length} open comment(s) for AI.`);
  }

  async migrateActiveLegacy(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!file) return;
    const absPath = this.getAbsPath(file);
    const { store } = this.getStoreForFile(absPath);
    const res = store.migrateLegacyMdReview(absPath);
    new Notice(`Sideink: Migrated ${res.migratedThreads} thread(s) into ${store.sidecarDirName}/.`);
    await this.refreshViews();
  }
}
