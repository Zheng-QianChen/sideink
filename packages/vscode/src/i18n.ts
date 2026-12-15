import * as vscode from 'vscode';

export type VsCodeLangSetting = 'auto' | 'zh' | 'en';
export type ResolvedVsLang = 'zh' | 'en';

export function resolveVsCodeLang(): ResolvedVsLang {
  const cfg = vscode.workspace.getConfiguration('sideink').get<string>('language', 'auto');
  if (cfg === 'zh' || cfg === 'en') return cfg;
  const hostLang = typeof vscode.env?.language === 'string' ? vscode.env.language : 'en';
  return hostLang.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

const VS_DICT = {
  en: {
    secOpenComments: 'Open Comments',
    secPendingChanges: 'Pending Changes',
    secAiProposals: 'AI Edit Proposals',
    secTexFiles: 'LaTeX Project Files',
    secOtherFiles: 'Other Workspace Files',
    secWorkspaceFiles: 'Workspace Review Files',
    secUnlinked: 'Unlinked / Moved',
    statusBar: (notes: number, changes: number, props: number, dualDir: boolean) =>
      `$(book) Sideink · ${notes} notes · ${changes} changes${props > 0 ? ` · ${props} proposals` : ''}${dualDir ? ' · $(warning) dual dir' : ''}`,
    badgeTooltip: (n: number) => `${n} open review item(s) in workspace`,
    hoverTrackChange: 'Sideink Track Change',
    hoverWas: 'Was:',
    hoverNow: 'Now:',
    hoverAccept: 'Accept',
    hoverReject: 'Reject (diff3 Safe)',
    hoverCopyAi: 'Copy Open Notes for AI',
    hoverFigure: 'Figure:',
    hoverBoxAnnotate: 'Box-Annotate Figure',
    lensAccept: '$(check) Accept',
    lensReject: '$(discard) Reject',
    lensApplyProposal: (author: string) => `$(sparkle) Apply AI Proposal (${author})`,
    lensDismiss: '$(close) Dismiss',
    lensBoxFigure: (pdfTag: string) => `$(file-media) Box-Annotate Figure${pdfTag}`,
    wordTitle: (name: string) => `Sideink Word View: ${name}`,
    wordMarginHead: (threads: number, hunks: number) => `Margin Comments (${threads}) · Changes (${hunks})`,
    wordEmpty: 'No comments yet. Select text in VS Code and press Alt+M to add a comment.',
    wordExportBtn: 'Export Word',
    wordExportTip: 'Export native Word (.docx) with Track Changes and margin comments',
    otherOpen: (n: number) => `${n} open`,
    otherProp: (n: number) => `${n} prop`,
    otherChanged: 'changed',
    orphanDesc: (n: number) => `${n} open · click to relink`,
    noticeLangSwitched: 'Sideink: Switched interface language to English.',
    noticeBaselineSet: 'Sideink: Current document locked as Track Changes baseline.',
    noticeAcceptedAll: 'Sideink: Accepted all tracked changes.',
    noticeCopiedAi: (n: number) => `Sideink: Copied ${n} open comment(s) for your AI agent.`,
    noticeNoOpenCopy: 'Sideink: No open review comments to copy.',
    noticeExportedDocx: (fileName: string, hunks: number, comments: number) =>
      `Sideink: Exported ${fileName} (${hunks} revisions, ${comments} comments).`,
    noticeExportFailed: (msg: string) => `Sideink: Word export failed — ${msg}`,
    quickExportDocx: 'Export Reviewed Word (.docx)',
    quickToggleLang: 'Switch Language (中文 / EN)',
  },
  zh: {
    secOpenComments: '未解决批注',
    secPendingChanges: '待处理修订',
    secAiProposals: 'AI 修改建议',
    secTexFiles: 'LaTeX 项目文件',
    secOtherFiles: '工作区其他文件',
    secWorkspaceFiles: '工作区审阅文件',
    secUnlinked: '未关联 / 已移动',
    statusBar: (notes: number, changes: number, props: number, dualDir: boolean) =>
      `$(book) Sideink · ${notes} 条批注 · ${changes} 处修订${props > 0 ? ` · ${props} 条建议` : ''}${dualDir ? ' · $(warning) 双目录冲突' : ''}`,
    badgeTooltip: (n: number) => `工作区共有 ${n} 条待处理审阅项`,
    hoverTrackChange: 'Sideink 修订痕迹',
    hoverWas: '原文：',
    hoverNow: '改为：',
    hoverAccept: '接受',
    hoverReject: '拒绝（diff3 安全）',
    hoverCopyAi: '复制未解决批注给 AI',
    hoverFigure: '图片：',
    hoverBoxAnnotate: '框选标注图片',
    lensAccept: '$(check) 接受',
    lensReject: '$(discard) 拒绝',
    lensApplyProposal: (author: string) => `$(sparkle) 应用 AI 建议 (${author})`,
    lensDismiss: '$(close) 忽略',
    lensBoxFigure: (pdfTag: string) => `$(file-media) 框选标注图片${pdfTag}`,
    wordTitle: (name: string) => `Sideink Word 视图：${name}`,
    wordMarginHead: (threads: number, hunks: number) => `页边批注 (${threads}) · 修订 (${hunks})`,
    wordEmpty: '暂无批注。在 VS Code 正文中划选文字按 Alt+M 即可添加批注。',
    wordExportBtn: '导出 Word',
    wordExportTip: '导出原生 Word（.docx），含修订痕迹与页边批注',
    otherOpen: (n: number) => `${n} 条未解决`,
    otherProp: (n: number) => `${n} 条建议`,
    otherChanged: '有改动',
    orphanDesc: (n: number) => `${n} 条未解决 · 点击重新关联`,
    noticeLangSwitched: 'Sideink：界面语言已切换为简体中文。',
    noticeBaselineSet: 'Sideink：已将当前文档锁定为修订基线。',
    noticeAcceptedAll: 'Sideink：已接受全部修订痕迹。',
    noticeCopiedAi: (n: number) => `Sideink：已复制 ${n} 条未解决批注，可直接发给 AI。`,
    noticeNoOpenCopy: 'Sideink：当前没有未解决批注可复制。',
    noticeExportedDocx: (fileName: string, hunks: number, comments: number) =>
      `Sideink：已导出 ${fileName}（含 ${hunks} 处修订、${comments} 条批注）。`,
    noticeExportFailed: (msg: string) => `Sideink：导出 Word 失败 — ${msg}`,
    quickExportDocx: '导出原生 Word（.docx）',
    quickToggleLang: '切换语言（中 / EN）',
  },
} as const;

export type VsCodeStrings = (typeof VS_DICT)['en'];

export function getVsCodeStrings(): VsCodeStrings {
  return VS_DICT[resolveVsCodeLang()] as unknown as VsCodeStrings;
}
