import fs from 'node:fs';
import path from 'node:path';
import {
  App,
  ItemView,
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
import { marked } from 'marked';
import {
  MarkReviewProtocolStore,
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

export const VIEW_TYPE_STREAM = 'markreview-stream-view';
export const VIEW_TYPE_READ_LEAF = 'markreview-read-leaf-view';

export interface MarkReviewObsidianSettings {
  authorName: string;
  sidecarDir: SidecarDirName;
  softWrapDiff: boolean;
}

const DEFAULT_SETTINGS: MarkReviewObsidianSettings = {
  authorName: 'Author',
  sidecarDir: '_markreview',
  softWrapDiff: true,
};

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

class MarkReviewCommentModal extends Modal {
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
    contentEl.className = 'mr-obs-modal';
    contentEl.innerHTML = '';

    const h = document.createElement('h3');
    h.textContent = 'Add MarkReview Comment';
    contentEl.appendChild(h);

    const q = document.createElement('div');
    q.className = 'mr-obs-quote';
    q.textContent = this.quote.slice(0, 180);
    contentEl.appendChild(q);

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

    const ta = document.createElement('textarea');
    ta.placeholder = 'Write your review comment (saved cleanly outside your note)...';
    ta.addEventListener('input', () => {
      this.body = ta.value;
    });
    contentEl.appendChild(ta);

    const saveBtn = document.createElement('button');
    saveBtn.textContent = 'Save Comment';
    saveBtn.className = 'mod-cta';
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
    this.contentEl.innerHTML = '';
  }
}

class MarkReviewStreamView extends ItemView {
  constructor(leaf: WorkspaceLeaf, private readonly plugin: MarkReviewObsidianPlugin) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_STREAM;
  }

  getDisplayText(): string {
    return 'MarkReview Stream';
  }

  getIcon(): string {
    return 'message-square';
  }

  async onOpen(): Promise<void> {
    await this.render();
  }

  async onClose(): Promise<void> {
    this.contentEl.innerHTML = '';
  }

  async render(): Promise<void> {
    const el = this.contentEl;
    el.innerHTML = '';
    el.className = 'mr-obs-stream';

    const state = await this.plugin.loadActiveFileState();

    const header = document.createElement('div');
    header.className = 'mr-obs-header';
    const title = document.createElement('div');
    title.className = 'mr-obs-title';
    title.textContent = state ? state.file.basename : 'MarkReview';
    header.appendChild(title);

    const actions = document.createElement('div');
    actions.className = 'mr-obs-actions';
    const addBtn = (label: string, onClick: () => void) => {
      const b = document.createElement('button');
      b.className = 'mr-obs-btn';
      b.textContent = label;
      b.addEventListener('click', onClick);
      actions.appendChild(b);
    };
    addBtn('Lock Baseline', () => void this.plugin.lockActiveBaseline());
    addBtn('Word View', () => void this.plugin.openReadLeaf());
    addBtn('Copy for AI', () => void this.plugin.copyOpenNotesForAi());
    header.appendChild(actions);
    el.appendChild(header);

    if (!state) {
      const empty = document.createElement('div');
      empty.className = 'mr-obs-empty';
      empty.textContent = 'Open a Markdown note to inspect Track Changes and margin comments.';
      el.appendChild(empty);
      return;
    }

    // Warn gently if Obsidian Sync / iCloud created a conflicted copy inside sidecar dir
    if (state.conflictCopyCount > 0) {
      const warn = document.createElement('div');
      warn.className = 'mr-obs-empty';
      warn.textContent = `Note: ${state.conflictCopyCount} sync conflict copy file(s) detected in ${this.plugin.settings.sidecarDir}/threads/.`;
      el.appendChild(warn);
    }

    // Section 1: Pending Track Changes
    const revHead = document.createElement('div');
    revHead.className = 'mr-obs-section-title';
    revHead.textContent = `Track Changes (${state.hunks.length})`;
    el.appendChild(revHead);

    if (state.hunks.length === 0) {
      const none = document.createElement('div');
      none.className = 'mr-obs-empty';
      none.textContent = 'No pending revisions since baseline.';
      el.appendChild(none);
    } else {
      for (const h of state.hunks) {
        el.appendChild(this.renderHunkCard(state.file, h));
      }
    }

    // Section 2: Option C Proposals
    if (state.proposals.length > 0) {
      const propHead = document.createElement('div');
      propHead.className = 'mr-obs-section-title';
      propHead.textContent = `AI Edit Proposals (${state.proposals.length})`;
      el.appendChild(propHead);
      for (const p of state.proposals) {
        el.appendChild(this.renderProposalCard(state.file, p));
      }
    }

    // Section 3: Comments
    const cmtHead = document.createElement('div');
    cmtHead.className = 'mr-obs-section-title';
    cmtHead.textContent = `Comments (${state.threads.length})`;
    el.appendChild(cmtHead);

    if (state.threads.length === 0) {
      const none = document.createElement('div');
      none.className = 'mr-obs-empty';
      none.textContent = 'No comments yet. Select text and run "MarkReview: Add Comment on Selection".';
      el.appendChild(none);
    } else {
      for (const thr of state.threads) {
        const anchor = resolveThreadAnchor(state.content, thr, state.hunks);
        el.appendChild(this.renderThreadCard(state.file, thr, anchor.line, anchor.deleted));
      }
    }
  }

  private renderHunkCard(file: TFile, h: RevisionHunkV3): HTMLElement {
    const card = document.createElement('div');
    card.className = 'mr-obs-card is-hunk';
    const head = document.createElement('div');
    head.className = 'mr-obs-card-head';
    head.innerHTML = `<span class="mr-obs-author">${escapeHtml(h.type.toUpperCase())}</span><span class="mr-obs-meta">L${h.newLine}</span>`;
    card.appendChild(head);

    const body = document.createElement('div');
    body.className = 'mr-obs-body';
    body.innerHTML =
      (h.oldText ? `<span class="mr-obs-del">${escapeHtml(h.oldText.slice(0, 120))}</span> ` : '') +
      (h.newText ? `<span class="mr-obs-ins">${escapeHtml(h.newText.slice(0, 120))}</span>` : '');
    card.appendChild(body);

    const foot = document.createElement('div');
    foot.className = 'mr-obs-card-foot';
    const btnJump = document.createElement('button');
    btnJump.className = 'mr-obs-btn';
    btnJump.textContent = 'Jump';
    btnJump.onclick = () => this.plugin.jumpToLine(file, h.newLine);
    const btnAcc = document.createElement('button');
    btnAcc.className = 'mr-obs-btn';
    btnAcc.textContent = 'Accept';
    btnAcc.onclick = () => void this.plugin.acceptHunk(file, h.id);
    const btnRej = document.createElement('button');
    btnRej.className = 'mr-obs-btn';
    btnRej.textContent = 'Reject';
    btnRej.onclick = () => void this.plugin.rejectHunk(file, h.id);
    foot.append(btnJump, btnAcc, btnRej);
    card.appendChild(foot);
    return card;
  }

  private renderProposalCard(file: TFile, p: EditProposalV2): HTMLElement {
    const card = document.createElement('div');
    card.className = 'mr-obs-card is-proposal';
    const head = document.createElement('div');
    head.className = 'mr-obs-card-head';
    head.innerHTML = `<span class="mr-obs-author">✦ ${escapeHtml(p.author)}</span><span class="mr-obs-meta">L${p.lineHint}</span>`;
    card.appendChild(head);

    const body = document.createElement('div');
    body.className = 'mr-obs-body';
    body.textContent = p.rationale;
    card.appendChild(body);

    const foot = document.createElement('div');
    foot.className = 'mr-obs-card-foot';
    const btnApply = document.createElement('button');
    btnApply.className = 'mr-obs-btn';
    btnApply.textContent = 'Apply';
    btnApply.onclick = () => void this.plugin.applyProposal(file, p.id);
    const btnDis = document.createElement('button');
    btnDis.className = 'mr-obs-btn';
    btnDis.textContent = 'Dismiss';
    btnDis.onclick = () => void this.plugin.dismissProposal(file, p.id);
    foot.append(btnApply, btnDis);
    card.appendChild(foot);
    return card;
  }

  private renderThreadCard(file: TFile, thr: ReviewThreadV2, line: number, deleted: boolean): HTMLElement {
    const card = document.createElement('div');
    card.className = `mr-obs-card${thr.authorRole === 'ai' ? ' is-ai' : ''}${thr.status === 'resolved' ? ' is-resolved' : ''}`;

    const head = document.createElement('div');
    head.className = 'mr-obs-card-head';
    const prefix = thr.authorRole === 'ai' ? '✦ ' : '';
    head.innerHTML = `<span class="mr-obs-author">${escapeHtml(prefix + thr.author)}</span><span class="mr-obs-meta">${escapeHtml(thr.category)} · L${line}${deleted ? ' · deleted pin' : ''}</span>`;
    card.appendChild(head);

    const quote = document.createElement('div');
    quote.className = 'mr-obs-quote';
    quote.textContent = thr.quote.slice(0, 120);
    card.appendChild(quote);

    const body = document.createElement('div');
    body.className = 'mr-obs-body';
    body.textContent = thr.body;
    card.appendChild(body);

    const foot = document.createElement('div');
    foot.className = 'mr-obs-card-foot';
    const btnJump = document.createElement('button');
    btnJump.className = 'mr-obs-btn';
    btnJump.textContent = 'Jump';
    btnJump.onclick = () => this.plugin.jumpToLine(file, line);

    const btnRes = document.createElement('button');
    btnRes.className = 'mr-obs-btn';
    btnRes.textContent = thr.status === 'resolved' ? 'Reopen' : 'Resolve';
    btnRes.onclick = () => void this.plugin.toggleThreadResolved(file, thr.id);

    const btnDel = document.createElement('button');
    btnDel.className = 'mr-obs-btn';
    btnDel.textContent = 'Delete';
    btnDel.onclick = () => void this.plugin.deleteThread(file, thr.id);

    foot.append(btnJump, btnRes, btnDel);
    card.appendChild(foot);
    return card;
  }
}

/**
 * O2-Lite Read-Only Word Review Leaf:
 * Renders the manuscript with Word-style Track Changes + margin comments inside an isolated `.mr-obs-leaf` pane
 * without injecting a second CodeMirror 6 or colliding with Obsidian themes/Callouts/Dataview!
 */
class MarkReviewReadLeafView extends ItemView {
  constructor(leaf: WorkspaceLeaf, private readonly plugin: MarkReviewObsidianPlugin) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_READ_LEAF;
  }

  getDisplayText(): string {
    return 'MarkReview Word View';
  }

  getIcon(): string {
    return 'book-open';
  }

  async onOpen(): Promise<void> {
    await this.render();
  }

  async onClose(): Promise<void> {
    this.contentEl.innerHTML = '';
  }

  async render(): Promise<void> {
    const el = this.contentEl;
    el.innerHTML = '';
    el.className = 'mr-obs-leaf';

    const state = await this.plugin.loadActiveFileState();
    if (!state) {
      el.textContent = 'Open a Markdown note to preview Track Changes and margin comments.';
      return;
    }

    let merged = '';
    let cursor = 0;
    for (const h of state.hunks) {
      merged += state.content.slice(cursor, h.newStart);
      if (h.oldText) merged += `<del class="mr-obs-del">${escapeHtml(h.oldText)}</del>`;
      if (h.newText) merged += `<ins class="mr-obs-ins">${escapeHtml(h.newText)}</ins>`;
      cursor = h.newEnd;
    }
    merged += state.content.slice(cursor);
    const bodyMd = merged.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');

    const paperPane = document.createElement('div');
    paperPane.className = 'mr-obs-leaf-paper';
    const sheet = document.createElement('div');
    sheet.className = 'mr-obs-leaf-sheet';
    sheet.innerHTML = marked.parse(bodyMd, { gfm: true }) as string;
    paperPane.appendChild(sheet);

    const marginPane = document.createElement('div');
    marginPane.className = 'mr-obs-leaf-margin';
    const mTitle = document.createElement('div');
    mTitle.className = 'mr-obs-section-title';
    mTitle.textContent = `Margin Comments (${state.threads.length})`;
    marginPane.appendChild(mTitle);

    for (const thr of state.threads) {
      const anchor = resolveThreadAnchor(state.content, thr, state.hunks);
      const c = document.createElement('div');
      c.className = `mr-obs-card${thr.authorRole === 'ai' ? ' is-ai' : ''}`;
      c.innerHTML = `<div class="mr-obs-card-head"><span class="mr-obs-author">${thr.authorRole === 'ai' ? '✦ ' : ''}${escapeHtml(thr.author)}</span><span class="mr-obs-meta">L${anchor.line}</span></div><div class="mr-obs-body">${escapeHtml(thr.body)}</div>`;
      c.addEventListener('click', () => this.plugin.jumpToLine(state.file, anchor.line));
      marginPane.appendChild(c);
    }

    el.append(paperPane, marginPane);
  }
}

class MarkReviewSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: MarkReviewObsidianPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.innerHTML = '';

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
      .setName('Sidecar Folder Name')
      .setDesc('Use "_markreview" for Obsidian Sync / iCloud compatibility (hidden dot folders are often skipped), or ".markreview" to match default Git/VS Code setups.')
      .addDropdown((dd) => {
        dd.addOption('_markreview', '_markreview (Obsidian Sync / iCloud safe)');
        dd.addOption('.markreview', '.markreview (Standard dot folder)');
        dd.setValue(this.plugin.settings.sidecarDir);
        dd.onChange((v) => {
          this.plugin.settings.sidecarDir = v === '.markreview' ? '.markreview' : '_markreview';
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

export default class MarkReviewObsidianPlugin extends Plugin {
  settings: MarkReviewObsidianSettings = { ...DEFAULT_SETTINGS };

  async onload(): Promise<void> {
    const saved = (await this.loadData()) as Partial<MarkReviewObsidianSettings> | null;
    this.settings = { ...DEFAULT_SETTINGS, ...(saved || {}) };

    this.registerView(VIEW_TYPE_STREAM, (leaf) => new MarkReviewStreamView(leaf, this));
    this.registerView(VIEW_TYPE_READ_LEAF, (leaf) => new MarkReviewReadLeafView(leaf, this));
    this.addSettingTab(new MarkReviewSettingTab(this.app, this));

    this.addRibbonIcon('message-square', 'Open MarkReview Stream', () => {
      void this.activateStreamView();
    });

    this.addCommand({
      id: 'open-review-stream',
      name: 'Open MarkReview Stream Sidebar',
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
      name: 'Migrate Legacy .md-review/ to Protocol v2',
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

  getStore(): MarkReviewProtocolStore {
    return new MarkReviewProtocolStore(this.getVaultBasePath(), this.settings.sidecarDir);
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
  } | null> {
    const file = this.app.workspace.getActiveFile();
    if (!file || !['md', 'markdown', 'mdx'].includes(file.extension.toLowerCase())) return null;
    const absPath = this.getAbsPath(file);
    const content = await this.app.vault.read(file);
    const store = this.getStore();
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

    return { file, absPath, content, hunks, threads, proposals, conflictCopyCount };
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
      if (leaf.view instanceof MarkReviewStreamView) await leaf.view.render();
    }
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_READ_LEAF)) {
      if (leaf.view instanceof MarkReviewReadLeafView) await leaf.view.render();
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

    new MarkReviewCommentModal(this.app, selected, this.settings.authorName, ({ body, author, category }) => {
      const store = this.getStore();
      store.createThread(this.getAbsPath(file), {
        anchor: { kind: 'text', quote: selected, prefix, suffix, sectionPath, lineHint },
        quote: selected,
        sectionPath,
        lineHint,
        body,
        author,
        category,
      });
      new Notice('MarkReview: Comment saved.');
      void this.refreshViews();
    }).open();
  }

  async lockActiveBaseline(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!file) return;
    const content = await this.app.vault.read(file);
    this.getStore().setBaseline(this.getAbsPath(file), content, 'Locked Baseline');
    new Notice('MarkReview: Baseline updated.');
    await this.refreshViews();
  }

  async recordActiveCheckpoint(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!file) return;
    const content = await this.app.vault.read(file);
    this.getStore().recordCheckpoint(this.getAbsPath(file), content, 'human', 'Obsidian save');
  }

  async acceptHunk(file: TFile, hunkId: string): Promise<void> {
    const absPath = this.getAbsPath(file);
    const content = await this.app.vault.read(file);
    const store = this.getStore();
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
    const store = this.getStore();
    const bl = store.loadOrInitBaseline(absPath, content);
    const hunks = computeRevisionsV3(bl.baselineContent, content, { format: 'markdown', softWrap: this.settings.softWrapDiff });
    const hunk = hunks.find((h) => h.id === hunkId);
    if (!hunk) return;
    const lastAi = [...bl.checkpoints].reverse().find((c) => c.actor === 'ai' || c.actor === 'external')?.content || null;
    const merged = rejectHunkWithMerge(bl.baselineContent, lastAi, content, hunk);
    if (!merged.ok || merged.conflict) {
      new Notice(`MarkReview diff3 Guard: ${merged.reason || 'Concurrent edit conflict detected.'}`);
      return;
    }
    await this.app.vault.modify(file, merged.newDoc);
    await this.refreshViews();
  }

  async applyProposal(file: TFile, proposalId: string): Promise<void> {
    const absPath = this.getAbsPath(file);
    const store = this.getStore();
    const prop = store.listProposals(absPath, 'pending').find((p) => p.id === proposalId);
    if (!prop) return;
    const content = await this.app.vault.read(file);
    const idx = prop.oldText ? content.indexOf(prop.oldText) : 0;
    if (idx === -1) {
      new Notice('MarkReview: Proposal target text no longer matches.');
      return;
    }
    const next = content.slice(0, idx) + prop.newText + content.slice(idx + prop.oldText.length);
    await this.app.vault.modify(file, next);
    store.updateProposalStatus(absPath, proposalId, 'accepted');
    await this.refreshViews();
  }

  async dismissProposal(file: TFile, proposalId: string): Promise<void> {
    this.getStore().updateProposalStatus(this.getAbsPath(file), proposalId, 'rejected');
    await this.refreshViews();
  }

  async toggleThreadResolved(file: TFile, threadId: string): Promise<void> {
    const absPath = this.getAbsPath(file);
    this.getStore().updateThread(absPath, threadId, (c) => ({
      ...c,
      status: c.status === 'resolved' ? 'open' : 'resolved',
    }));
    await this.refreshViews();
  }

  async deleteThread(file: TFile, threadId: string): Promise<void> {
    this.getStore().deleteThread(this.getAbsPath(file), threadId);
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
      new Notice('MarkReview: No open comments to copy.');
      return;
    }
    const text = open
      .map((t, i) => `${i + 1}. [${t.id}] (${t.category}) ${t.docRelPath} L${t.lineHint}\n   Quote: "${t.quote}"\n   ${t.author}: ${t.body}`)
      .join('\n\n');
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    }
    new Notice(`MarkReview: Copied ${open.length} open comment(s) for AI.`);
  }

  async migrateActiveLegacy(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!file) return;
    const res = this.getStore().migrateLegacyMdReview(this.getAbsPath(file));
    new Notice(`MarkReview: Migrated ${res.migratedThreads} thread(s) into ${this.settings.sidecarDir}/ v2.`);
    await this.refreshViews();
  }
}
