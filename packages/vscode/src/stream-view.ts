import path from 'node:path';
import * as vscode from 'vscode';
import type {
  EditProposalV2,
  ReviewThreadV2,
  RevisionHunkV3,
  TexProjectFileNode,
  WorkspaceDocSummary,
} from '../../core/src/index.js';
import type { DocumentReviewSnapshot, VsCodeReviewEngine } from './review-engine.js';
import { getVsCodeStrings } from './i18n.js';

type StreamNode =
  | { kind: 'section'; id: string; label: string; count: number; collapsed?: boolean }
  | { kind: 'thread'; thread: ReviewThreadV2; absPath: string; line: number }
  | { kind: 'hunk'; hunk: RevisionHunkV3; absPath: string }
  | { kind: 'proposal'; proposal: EditProposalV2; absPath: string }
  | { kind: 'texFile'; node: TexProjectFileNode; absPath: string; openComments?: number }
  | { kind: 'otherFile'; summary: WorkspaceDocSummary; workspaceRoot: string }
  | { kind: 'orphanFile'; summary: WorkspaceDocSummary; workspaceRoot: string };

export class SideinkStreamProvider implements vscode.TreeDataProvider<StreamNode> {
  private readonly emitter = new vscode.EventEmitter<StreamNode | undefined | void>();
  readonly onDidChangeTreeData = this.emitter.event;

  private activeSnapshot: DocumentReviewSnapshot | null = null;

  constructor(private readonly engine: VsCodeReviewEngine) {}

  update(snapshot: DocumentReviewSnapshot | null): void {
    this.activeSnapshot = snapshot;
    this.emitter.fire();
  }

  getWorkspaceOpenCount(): number {
    const folders = vscode.workspace.workspaceFolders || [];
    let total = 0;
    const seen = new Set<string>();
    for (const f of folders) {
      const { store } = this.engine.getStoreForFile(f.uri.fsPath);
      if (seen.has(store.storeRoot.toLowerCase())) continue;
      seen.add(store.storeRoot.toLowerCase());
      if (!store.hasSidecarData()) continue;
      for (const s of store.listWorkspaceSummaries()) {
        total += s.openComments + s.pendingProposals;
      }
    }
    return total;
  }

  private collectAllWorkspaceSummaries(): Array<{ summary: WorkspaceDocSummary; workspaceRoot: string }> {
    const folders = vscode.workspace.workspaceFolders || [];
    const roots = folders.map((f) => f.uri.fsPath);
    if (this.activeSnapshot && !roots.some((r) => r.toLowerCase() === this.activeSnapshot!.workspaceRoot.toLowerCase())) {
      roots.push(this.activeSnapshot.workspaceRoot);
    }
    const seenStore = new Set<string>();
    const out: Array<{ summary: WorkspaceDocSummary; workspaceRoot: string }> = [];
    for (const r of roots) {
      const { store } = this.engine.getStoreForFile(r);
      if (seenStore.has(store.storeRoot.toLowerCase())) continue;
      seenStore.add(store.storeRoot.toLowerCase());
      if (!store.hasSidecarData()) continue;
      for (const summary of store.listWorkspaceSummaries()) {
        out.push({ summary, workspaceRoot: store.workspaceRoot });
      }
    }
    return out;
  }

  getTreeItem(element: StreamNode): vscode.TreeItem {
    if (element.kind === 'section') {
      const state = element.collapsed
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.Expanded;
      const item = new vscode.TreeItem(`${element.label} (${element.count})`, state);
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
      const tip = new vscode.MarkdownString();
      tip.appendText(`${rolePrefix}${t.author} (${t.category} · ${t.status})\n\n"${t.quote}"\n\n${t.body}`);
      item.tooltip = tip;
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

    if (element.kind === 'otherFile') {
      const s = element.summary;
      const t = getVsCodeStrings();
      const item = new vscode.TreeItem(path.basename(s.docRelPath), vscode.TreeItemCollapsibleState.Collapsed);
      const parts: string[] = [];
      if (s.openComments > 0) parts.push(t.otherOpen(s.openComments));
      if (s.pendingProposals > 0) parts.push(t.otherProp(s.pendingProposals));
      if (s.possiblyChanged) parts.push(t.otherChanged);
      item.description = `${parts.join(' · ')} · ${s.docRelPath}`;
      item.iconPath = new vscode.ThemeIcon(s.format === 'latex' ? 'file-code' : 'markdown');
      item.command = {
        command: 'vscode.open',
        title: 'Open Reviewed File',
        arguments: [vscode.Uri.file(s.absPath)],
      };
      return item;
    }

    if (element.kind === 'orphanFile') {
      const s = element.summary;
      const t = getVsCodeStrings();
      const item = new vscode.TreeItem(s.docRelPath, vscode.TreeItemCollapsibleState.None);
      item.description = t.orphanDesc(s.openComments);
      item.iconPath = new vscode.ThemeIcon('warning');
      item.command = {
        command: 'sideink.relinkOrphanData',
        title: 'Relink Moved Review Data',
        arguments: [s.docRelPath, element.workspaceRoot],
      };
      return item;
    }

    const item = new vscode.TreeItem(path.basename(element.node.relPath), vscode.TreeItemCollapsibleState.None);
    const t = getVsCodeStrings();
    const openBadge = element.openComments ? ` · ${t.otherOpen(element.openComments)}` : '';
    item.description = `${element.node.kind === 'root' ? 'TEX Root' : element.node.relPath}${openBadge}`;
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
    const allWs = this.collectAllWorkspaceSummaries();

    if (!element) {
      const t = getVsCodeStrings();
      const sections: StreamNode[] = [];
      if (snap) {
        const openCount = snap.threads.filter((x) => x.status === 'open').length;
        sections.push({ kind: 'section', id: 'comments', label: t.secOpenComments, count: openCount });
        sections.push({ kind: 'section', id: 'revisions', label: t.secPendingChanges, count: snap.hunks.length });
        if (snap.proposals.length > 0) {
          sections.push({ kind: 'section', id: 'proposals', label: t.secAiProposals, count: snap.proposals.length });
        }
        if (snap.texGraph && snap.texGraph.files.length > 1) {
          sections.push({ kind: 'section', id: 'texFiles', label: t.secTexFiles, count: snap.texGraph.files.length });
        }
      }

      const activeNorm = snap ? path.resolve(snap.absPath).toLowerCase() : '';
      const otherFiles = allWs.filter(
        (x) =>
          x.summary.existsOnDisk &&
          path.resolve(x.summary.absPath).toLowerCase() !== activeNorm &&
          (x.summary.openComments > 0 || x.summary.pendingProposals > 0 || x.summary.possiblyChanged),
      );
      if (otherFiles.length > 0) {
        sections.push({
          kind: 'section',
          id: 'otherFiles',
          label: snap ? t.secOtherFiles : t.secWorkspaceFiles,
          count: otherFiles.length,
          collapsed: Boolean(snap),
        });
      }

      const orphans = allWs.filter((x) => !x.summary.existsOnDisk && (x.summary.openComments > 0 || x.summary.hasBaseline));
      if (orphans.length > 0) {
        sections.push({
          kind: 'section',
          id: 'orphanFiles',
          label: t.secUnlinked,
          count: orphans.length,
          collapsed: true,
        });
      }
      return sections;
    }

    if (element.kind === 'otherFile') {
      const { store } = this.engine.getStoreForFile(element.workspaceRoot, element.summary.absPath);
      const thrNodes: StreamNode[] = store
        .listThreads(element.summary.absPath)
        .filter((t) => t.status === 'open')
        .map((thread) => ({
          kind: 'thread',
          thread,
          absPath: element.summary.absPath,
          line: thread.lineHint || 1,
        }));
      const propNodes: StreamNode[] = store
        .listProposals(element.summary.absPath, 'pending')
        .map((proposal) => ({
          kind: 'proposal',
          proposal,
          absPath: element.summary.absPath,
        }));
      return [...thrNodes, ...propNodes];
    }

    if (element.kind !== 'section') return [];

    if (element.id === 'otherFiles') {
      const activeNorm = snap ? path.resolve(snap.absPath).toLowerCase() : '';
      return allWs
        .filter(
          (x) =>
            x.summary.existsOnDisk &&
            path.resolve(x.summary.absPath).toLowerCase() !== activeNorm &&
            (x.summary.openComments > 0 || x.summary.pendingProposals > 0 || x.summary.possiblyChanged),
        )
        .map((x) => ({ kind: 'otherFile', summary: x.summary, workspaceRoot: x.workspaceRoot }));
    }

    if (element.id === 'orphanFiles') {
      return allWs
        .filter((x) => !x.summary.existsOnDisk && (x.summary.openComments > 0 || x.summary.hasBaseline))
        .map((x) => ({ kind: 'orphanFile', summary: x.summary, workspaceRoot: x.workspaceRoot }));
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
      const countByAbs = new Map<string, number>();
      for (const x of allWs) {
        countByAbs.set(path.resolve(x.summary.absPath).toLowerCase(), x.summary.openComments);
      }
      return snap.texGraph.files.map((node) => {
        const abs = path.resolve(snap.workspaceRoot, node.relPath);
        return {
          kind: 'texFile',
          node,
          absPath: abs,
          openComments: countByAbs.get(abs.toLowerCase()) || 0,
        };
      });
    }

    return [];
  }
}
