import path from 'node:path';
import * as vscode from 'vscode';
import type { EditProposalV2, ReviewThreadV2, RevisionHunkV3, TexProjectFileNode } from '../../core/src/index.js';
import type { DocumentReviewSnapshot, VsCodeReviewEngine } from './review-engine.js';

type StreamNode =
  | { kind: 'section'; id: string; label: string; count: number }
  | { kind: 'thread'; thread: ReviewThreadV2; absPath: string; line: number }
  | { kind: 'hunk'; hunk: RevisionHunkV3; absPath: string }
  | { kind: 'proposal'; proposal: EditProposalV2; absPath: string }
  | { kind: 'texFile'; node: TexProjectFileNode; absPath: string };

export class SideinkStreamProvider implements vscode.TreeDataProvider<StreamNode> {
  private readonly emitter = new vscode.EventEmitter<StreamNode | undefined | void>();
  readonly onDidChangeTreeData = this.emitter.event;

  private activeSnapshot: DocumentReviewSnapshot | null = null;

  constructor(private readonly engine: VsCodeReviewEngine) {}

  update(snapshot: DocumentReviewSnapshot | null): void {
    this.activeSnapshot = snapshot;
    this.emitter.fire();
  }

  getTreeItem(element: StreamNode): vscode.TreeItem {
    if (element.kind === 'section') {
      const item = new vscode.TreeItem(`${element.label} (${element.count})`, vscode.TreeItemCollapsibleState.Expanded);
      item.id = element.id;
      return item;
    }

    if (element.kind === 'thread') {
      const t = element.thread;
      const rolePrefix = t.authorRole === 'ai' ? '✦ ' : '';
      const staleTag = t.anchor.kind === 'figure' && t.anchor.stale ? ' [STALE]' : '';
      const figTag = t.anchor.kind === 'figure' ? '[Fig] ' : '';
      const label = `${rolePrefix}${figTag}${t.body.slice(0, 48)}${staleTag}`;
      const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
      item.description = `${t.author} · L${element.line}`;
      item.tooltip = new vscode.MarkdownString(
        `**${rolePrefix}${t.author}** (${t.category} · ${t.status})\n\n> ${t.quote}\n\n${t.body}`,
      );
      item.iconPath = new vscode.ThemeIcon(
        t.status === 'resolved'
          ? 'pass'
          : t.authorRole === 'ai'
            ? 'sparkle'
            : t.anchor.kind === 'figure'
              ? 'file-media'
              : 'comment',
      );
      item.command = {
        command: 'vscode.open',
        title: 'Jump to Comment',
        arguments: [
          vscode.Uri.file(element.absPath),
          { selection: new vscode.Range(Math.max(0, element.line - 1), 0, Math.max(0, element.line - 1), 0) },
        ],
      };
      return item;
    }

    if (element.kind === 'hunk') {
      const h = element.hunk;
      const summary =
        h.type === 'insert'
          ? `+ ${h.newText.trim().slice(0, 40)}`
          : h.type === 'delete'
            ? `- ${h.oldText.trim().slice(0, 40)}`
            : `~ ${h.oldText.trim().slice(0, 18)} -> ${h.newText.trim().slice(0, 18)}`;
      const item = new vscode.TreeItem(summary, vscode.TreeItemCollapsibleState.None);
      item.description = `L${h.newLine}`;
      item.iconPath = new vscode.ThemeIcon(h.type === 'insert' ? 'diff-added' : h.type === 'delete' ? 'diff-removed' : 'diff-modified');
      item.command = {
        command: 'vscode.open',
        title: 'Jump to Change',
        arguments: [
          vscode.Uri.file(element.absPath),
          { selection: new vscode.Range(Math.max(0, h.newLine - 1), 0, Math.max(0, h.newLine - 1), 0) },
        ],
      };
      return item;
    }

    if (element.kind === 'proposal') {
      const p = element.proposal;
      const item = new vscode.TreeItem(`Proposal: ${p.rationale.slice(0, 42)}`, vscode.TreeItemCollapsibleState.None);
      item.description = `${p.author} · L${p.lineHint}`;
      item.iconPath = new vscode.ThemeIcon('lightbulb');
      item.command = {
        command: 'vscode.open',
        title: 'Jump to Proposal',
        arguments: [
          vscode.Uri.file(element.absPath),
          { selection: new vscode.Range(Math.max(0, p.lineHint - 1), 0, Math.max(0, p.lineHint - 1), 0) },
        ],
      };
      return item;
    }

    const item = new vscode.TreeItem(path.basename(element.node.relPath), vscode.TreeItemCollapsibleState.None);
    item.description = element.node.kind === 'root' ? 'TEX Root' : element.node.relPath;
    item.iconPath = new vscode.ThemeIcon(element.node.kind === 'root' ? 'book' : 'file-code');
    item.command = {
      command: 'vscode.open',
      title: 'Open TeX File',
      arguments: [vscode.Uri.file(element.absPath)],
    };
    return item;
  }

  getChildren(element?: StreamNode): StreamNode[] {
    const snap = this.activeSnapshot;
    const folders = vscode.workspace.workspaceFolders;
    if (!snap && (!folders || folders.length === 0)) return [];

    if (!element) {
      const sections: StreamNode[] = [];
      if (snap) {
        const openCount = snap.threads.filter((t) => t.status === 'open').length;
        sections.push({ kind: 'section', id: 'comments', label: 'Open Comments', count: openCount });
        sections.push({ kind: 'section', id: 'revisions', label: 'Pending Changes', count: snap.hunks.length });
        if (snap.proposals.length > 0) {
          sections.push({ kind: 'section', id: 'proposals', label: 'AI Edit Proposals', count: snap.proposals.length });
        }
        if (snap.texGraph && snap.texGraph.files.length > 1) {
          sections.push({ kind: 'section', id: 'texFiles', label: 'LaTeX Project Files', count: snap.texGraph.files.length });
        }
      } else if (folders && folders.length > 0) {
        const { store } = this.engine.getStoreForFile(folders[0].uri.fsPath);
        const wsThreads = store.listThreads().filter((t) => t.status === 'open');
        sections.push({ kind: 'section', id: 'wsComments', label: 'Workspace Open Comments', count: wsThreads.length });
      }
      return sections;
    }

    if (element.kind !== 'section') return [];

    if (element.id === 'wsComments' && folders && folders.length > 0) {
      const wsRoot = folders[0].uri.fsPath;
      const { store } = this.engine.getStoreForFile(wsRoot);
      return store
        .listThreads()
        .filter((t) => t.status === 'open')
        .map((thread) => ({
          kind: 'thread',
          thread,
          absPath: path.resolve(store.workspaceRoot, thread.docRelPath),
          line: thread.lineHint || 1,
        }));
    }

    if (!snap) return [];

    if (element.id === 'comments') {
      return snap.threads
        .filter((t) => t.status === 'open')
        .map((thread) => ({
          kind: 'thread',
          thread,
          absPath: snap.absPath,
          line: snap.resolvedAnchors.get(thread.id)?.line || thread.lineHint || 1,
        }));
    }

    if (element.id === 'revisions') {
      return snap.hunks.map((hunk) => ({ kind: 'hunk', hunk, absPath: snap.absPath }));
    }

    if (element.id === 'proposals') {
      return snap.proposals.map((proposal) => ({ kind: 'proposal', proposal, absPath: snap.absPath }));
    }

    if (element.id === 'texFiles' && snap.texGraph) {
      return snap.texGraph.files.map((node) => ({
        kind: 'texFile',
        node,
        absPath: path.resolve(snap.workspaceRoot, node.relPath),
      }));
    }

    return [];
  }
}
