export type ResolvedLang = 'zh-CN' | 'en';
export type LangPref = 'auto' | ResolvedLang;

export function resolveUiLanguage(pref: LangPref): ResolvedLang {
  if (pref === 'zh-CN' || pref === 'en') return pref;
  if (typeof navigator !== 'undefined' && typeof navigator.language === 'string') {
    return /^zh\b/i.test(navigator.language) ? 'zh-CN' : 'en';
  }
  return 'en';
}

export interface I18nDict {
  modeLive: string;
  modeReview: string;
  modeSource: string;
  optionsBtn: string;
  reviewToggle: string;
  viewAll: string;
  viewFinal: string;
  viewOriginal: string;
  trackOn: string;
  trackOff: string;
  acceptAll: (n: number) => string;
  rejectAll: string;
  confirmRejectAll: string;
  sendToAi: (n: number, selected: number) => string;
  copyNotes: (n: number, selected: number) => string;
  secDisplay: string;
  optLang: string;
  optUiTheme: string;
  optUiThemeAuto: string;
  optUiThemeLight: string;
  optUiThemeDark: string;
  optSerif: string;
  optSerifOn: string;
  optSerifOff: string;
  optLineNumbers: string;
  lineNumBtnTitle: string;
  optMarkupTheme: string;
  optThemeRed: string;
  optThemeRedBlue: string;
  optCommentColor: string;
  optColorByAuthor: string;
  optColorByCategory: string;
  optAiRole: string;
  aiRoleDefaultName: string;
  reviewerPickerTitle: (name: string) => string;
  reviewerChipColorTip: string;
  reviewerChipFilterTip: string;
  composerAuthorLabel: string;
  composerAuthorPlaceholder: string;
  figRefreshTitle: string;
  figAnnotateLabel: string;
  figAnnotateTitle: string;
  figModalRect: string;
  figModalPoint: string;
  figModalRefresh: string;
  figModalDragTip: string;
  figModalPlaceholder: string;
  figModalSnapshotHint: string;
  figModalSave: string;
  figModalNeedRegion: string;
  figBadgeZoom: string;
  figBadgeUpdated: string;
  figRefreshedToast: (name: string) => string;
  figAutoRefreshedToast: (n: number) => string;
  optAutoSave: string;
  optOn: string;
  optOff: string;
  optOpenSource: string;
  optCopyPath: string;
  optRefresh: string;
  secBaseline: string;
  optSaveBaseline: string;
  secExport: string;
  expDocxTrackComments: string;
  expDocxComments: string;
  expDocxClean: string;
  expTexInline: string;
  expTexTodo: string;
  expTexClean: string;
  tocTitle: string;
  tocBtnLabel: string;
  tocEmpty: string;
  tocFilterPlaceholder: string;
  findBtnTitle: string;
  findPlaceholder: string;
  replacePlaceholder: string;
  findNoMatch: string;
  findCaseTitle: string;
  findWordTitle: string;
  findRegexTitle: string;
  btnReplace: string;
  btnReplaceAll: string;
  replaceReadOnlyTip: string;
  replacedCountToast: (n: number) => string;
  marginSyncFollow: string;
  marginSyncList: string;
  marginSyncTitle: string;
  badgeDeletedPin: string;
  badgeDeletedPinTitle: string;
  toolbarMathInline: string;
  toolbarCite: string;
  toolbarTable: string;
  toolbarFootnote: string;
  readonlyPill: string;
  toolbarHint: string;
  tabAllLabel: string;
  tabCommentsLabel: string;
  tabRevisionsLabel: string;
  showResolved: string;
  commentShortcutHint: string;
  addCommentPill: string;
  composerPlaceholder: string;
  composerSidecarHint: string;
  cancel: string;
  saveComment: string;
  acceptHere: string;
  rejectHere: string;
  copyModalTitle: string;
  selectAll: string;
  close: string;
  conflictMsg: string;
  conflictOverwrite: string;
  conflictReload: string;
  pathPlaceholder: string;
  openBtn: string;
  citeSearchPlaceholder: string;
  emptyTitle: string;
  emptySubtitle: string;
  emptyDesc: string;
  emptyPickBtn: string;
  emptyFeatComment: string;
  emptyFeatTrack: string;
  emptyFeatExport: string;
  emptyCardsNoDoc: string;
  emptyCardsNoRev: string;
  emptyCardsNoComment: string;
  catLabels: Record<'revision' | 'polish' | 'citation' | 'question' | 'praise', string>;
  revBadge: (idx: number, type: 'insert' | 'delete' | 'replace') => string;
  btnAccept: string;
  btnReject: string;
  btnReply: string;
  btnEdit: string;
  btnResolve: string;
  btnReopen: string;
  btnDelete: string;
  btnUndo: string;
  btnSave: string;
  commentDeletedUndo: string;
  commentRestoredToast: string;
  badgeResolved: string;
  badgeOrphan: string;
  badgeOrphanTitle: string;
  replyPlaceholder: string;
  statusReady: string;
  statusSaving: string;
  statusDirty: string;
  statusSynced: string;
  statusWords: (total: number, cjk: number, en: number) => string;
  statusLine: (line: number, total: number) => string;
  statusComments: (n: number) => string;
  statusRevs: (n: number) => string;
  statusBaseline: (label: string, time: string) => string;
  loading: string;
  pickFileDefault: string;
  authorSelf: string;
  justNow: string;
  minAgo: (m: number) => string;
  hrAgo: (h: number) => string;
  langAuto: string;
}

const ZH: I18nDict = {
  modeLive: '实时',
  modeReview: '审读',
  modeSource: '源码',
  optionsBtn: '选项',
  reviewToggle: '审阅',
  viewAll: '标记',
  viewFinal: '最终',
  viewOriginal: '原文',
  trackOn: '修订中',
  trackOff: '修订关',
  acceptAll: (n) => `全收 (${n})`,
  rejectAll: '全拒',
  confirmRejectAll: '确认全拒',
  sendToAi: (open, sel) => (sel > 0 ? `发已选 (${sel})` : `发给 AI${open > 0 ? ` (${open})` : ''}`),
  copyNotes: (open, sel) => (sel > 0 ? `复制已选 (${sel})` : `复制批注${open > 0 ? ` (${open})` : ''}`),
  secDisplay: '阅读与外观',
  optLang: '界面语言',
  optUiTheme: '外观主题',
  optUiThemeAuto: '跟随系统',
  optUiThemeLight: '浅色纸面',
  optUiThemeDark: '深色护眼',
  optSerif: '学术衬线字体',
  optSerifOn: '衬线',
  optSerifOff: '无衬线',
  optLineNumbers: '显示行号',
  lineNumBtnTitle: '显示 / 隐藏行号 (Alt+L)',
  optMarkupTheme: '修订配色',
  optThemeRed: '经典红',
  optThemeRedBlue: '红蓝对比',
  optCommentColor: '批注配色',
  optColorByAuthor: '按审阅人',
  optColorByCategory: '按类型',
  optAiRole: 'AI 专属角色',
  aiRoleDefaultName: 'AI 审稿人',
  reviewerPickerTitle: (name) => `为「${name}」选色`,
  reviewerChipColorTip: '点击色点切换该审阅人颜色',
  reviewerChipFilterTip: '点击筛选该审阅人的批注（再点显示全部）',
  composerAuthorLabel: '审阅人',
  composerAuthorPlaceholder: '输入姓名（如：作者 / 导师 / 审稿人）',
  figRefreshTitle: '从磁盘重新加载此图（AI 改图后刷新）',
  figAnnotateLabel: '标注',
  figAnnotateTitle: '框选标注图片 (Ctrl/⌘ + 左键)',
  figModalRect: '框选矩形',
  figModalPoint: '落点标记',
  figModalRefresh: '刷新原图',
  figModalDragTip: '在左侧图片上拖拽框选需要修改的区域（或点击落点）',
  figModalPlaceholder: '写下对图片框选区域的修改建议（如：图例遮挡了柱子，建议移至右上角）...',
  figModalSnapshotHint: '自动保存带框快照至 .md-review/annotated/ 供 AI 直观查看（不改原图）',
  figModalSave: '保存图片批注',
  figModalNeedRegion: '请先在左侧图片上拖拽框选或点击标记区域',
  figBadgeZoom: '放大查看',
  figBadgeUpdated: '图已更新',
  figRefreshedToast: (name) => `已刷新图片：${name}`,
  figAutoRefreshedToast: (n) => `检测到 ${n} 张图片更新，已自动刷新`,
  optAutoSave: '自动保存',
  optOn: '开',
  optOff: '关',
  optOpenSource: '在侧边栏打开原 .md',
  optCopyPath: '复制文件绝对路径',
  optRefresh: '刷新磁盘内容',
  secBaseline: '修订基线快照',
  optSaveBaseline: '将当前正文设为新基线',
  secExport: '导出学术文档',
  expDocxTrackComments: 'Word (.docx) · 批注 + 修订留痕',
  expDocxComments: 'Word (.docx) · 含原生批注',
  expDocxClean: 'Word (.docx) · 纯净定稿',
  expTexInline: 'LaTeX (.tex) · 段落旁 % 批注',
  expTexTodo: 'LaTeX (.tex) · 可见 \\todo 批注',
  expTexClean: 'LaTeX (.tex) · 纯净投稿稿',
  tocTitle: '论文目录',
  tocBtnLabel: '目录',
  tocEmpty: '文档中未检测到章节标题',
  tocFilterPlaceholder: '筛选章节标题...',
  findBtnTitle: '查找与替换 (Ctrl+F / Ctrl+H)',
  findPlaceholder: '查找文本...',
  replacePlaceholder: '替换为...',
  findNoMatch: '无匹配',
  findCaseTitle: '区分大小写',
  findWordTitle: '全词匹配',
  findRegexTitle: '正则表达式',
  btnReplace: '替换',
  btnReplaceAll: '全部替换',
  replaceReadOnlyTip: '当前为只读视图，请切换到「实时」或「源码」模式进行替换',
  replacedCountToast: (n) => `已替换 ${n} 处匹配`,
  marginSyncFollow: '随段',
  marginSyncList: '列表',
  marginSyncTitle: '切换 Word 风格随段对齐连线 / 紧凑列表',
  badgeDeletedPin: '原文已删 · 已定位',
  badgeDeletedPinTitle: '批注引用的原文已被删除，已自动钉在原段落位置并保持连线',
  toolbarMathInline: '公式',
  toolbarCite: '引用',
  toolbarTable: '三线表',
  toolbarFootnote: '脚注',
  readonlyPill: '只读 · 基线原文',
  toolbarHint: '点红删 / Alt+点下划线快速处理修订',
  tabAllLabel: '全部',
  tabCommentsLabel: '批注',
  tabRevisionsLabel: '修订',
  showResolved: '显示已解决',
  commentShortcutHint: '划词批注',
  addCommentPill: '添加批注',
  composerPlaceholder: '写下你的审阅意见（Ctrl+Enter 快速保存）...',
  composerSidecarHint: '零污染保存至 .md-review/',
  cancel: '取消',
  saveComment: '保存批注',
  acceptHere: '接受此处',
  rejectHere: '拒绝此处',
  copyModalTitle: '复制审阅批注指令（按 Ctrl+C 复制后发给 AI）',
  selectAll: '全选文本',
  close: '关闭',
  conflictMsg: '磁盘上的 .md 已被外部修改：',
  conflictOverwrite: '覆盖磁盘',
  conflictReload: '重载最新版',
  pathPlaceholder: '输入 .md 绝对路径回车打开...',
  openBtn: '打开',
  citeSearchPlaceholder: '搜索 .bib 文献或直接输入 key 回车...',
  emptyTitle: 'MarkReview',
  emptySubtitle: '面向学术写作的 Word 风格 Markdown 实时审阅与修订器',
  emptyDesc: '从上方选择工作区里的 <code>.md</code> 论文草稿，或在对话中让 AI 调用 <code>open_md_review</code> 打开文档。',
  emptyPickBtn: '打开本地 .md 文件',
  emptyFeatComment: '划词添加页边批注',
  emptyFeatTrack: '纸面直改实时留痕',
  emptyFeatExport: '导出 Word / LaTeX 批注稿',
  emptyCardsNoDoc: '打开论文后即可在此查看批注卡片与修订记录。',
  emptyCardsNoRev: '当前没有待审修订。<br/>直接在左侧纸面敲字或删字，红删线与下划线会实时出现。',
  emptyCardsNoComment: '暂无批注。<br/>在左侧正文中<strong>划选任意文字</strong>即可添加 Word 风格页边批注。',
  catLabels: {
    revision: '修改建议',
    polish: '语言润色',
    citation: '引用补充',
    question: '疑问讨论',
    praise: '保留亮点',
  },
  revBadge: (idx, type) => `#${idx} · ${type === 'insert' ? '新增' : type === 'delete' ? '删除' : '修改'}`,
  btnAccept: '接受',
  btnReject: '拒绝',
  btnReply: '回复',
  btnEdit: '编辑',
  btnResolve: '解决',
  btnReopen: '重开',
  btnDelete: '删除',
  btnUndo: '撤销',
  btnSave: '保存',
  commentDeletedUndo: '已删除批注',
  commentRestoredToast: '已撤销删除',
  badgeResolved: '已解决',
  badgeOrphan: '锚点已变',
  badgeOrphanTitle: '正文已改动，原锚点文字不再完全匹配（点击仍可跳至原行号附近）',
  replyPlaceholder: '写下回复内容（Ctrl+Enter 提交）...',
  statusReady: '就绪 · MarkReview',
  statusSaving: '保存中',
  statusDirty: '未保存',
  statusSynced: '已同步',
  statusWords: (total, cjk, en) => `${total} 字（中 ${cjk} / 英 ${en}）`,
  statusLine: (line, total) => `第 ${line} / ${total} 行`,
  statusComments: (n) => `批注 ${n}`,
  statusRevs: (n) => `修订 ${n}`,
  statusBaseline: (label, time) => `基线：${label} · ${time}`,
  loading: '加载中…',
  pickFileDefault: '选择 Markdown 文档',
  authorSelf: '作者',
  justNow: '刚刚',
  minAgo: (m) => `${m} 分钟前`,
  hrAgo: (h) => `${h} 小时前`,
  langAuto: '自动',
};

const EN: I18nDict = {
  modeLive: 'Live',
  modeReview: 'Read',
  modeSource: 'Source',
  optionsBtn: 'Options',
  reviewToggle: 'Review',
  viewAll: 'Markup',
  viewFinal: 'Final',
  viewOriginal: 'Original',
  trackOn: 'Tracking',
  trackOff: 'Track Off',
  acceptAll: (n) => `Accept (${n})`,
  rejectAll: 'Reject',
  confirmRejectAll: 'Confirm Reject',
  sendToAi: (open, sel) => (sel > 0 ? `Send (${sel})` : `Send to AI${open > 0 ? ` (${open})` : ''}`),
  copyNotes: (open, sel) => (sel > 0 ? `Copy (${sel})` : `Copy Notes${open > 0 ? ` (${open})` : ''}`),
  secDisplay: 'Reading & Display',
  optLang: 'Language',
  optUiTheme: 'Appearance',
  optUiThemeAuto: 'Auto',
  optUiThemeLight: 'Light Paper',
  optUiThemeDark: 'Dark Studio',
  optSerif: 'Academic Serif',
  optSerifOn: 'Serif',
  optSerifOff: 'Sans',
  optLineNumbers: 'Line Numbers',
  lineNumBtnTitle: 'Toggle line numbers (Alt+L)',
  optMarkupTheme: 'Markup Palette',
  optThemeRed: 'Word Red',
  optThemeRedBlue: 'Red / Blue',
  optCommentColor: 'Comment Colors',
  optColorByAuthor: 'By Reviewer',
  optColorByCategory: 'By Category',
  optAiRole: 'AI Commenter Role',
  aiRoleDefaultName: 'AI Commenter',
  reviewerPickerTitle: (name) => `Color for ${name}`,
  reviewerChipColorTip: 'Click dot to change reviewer color',
  reviewerChipFilterTip: 'Click to filter by this reviewer (click again for all)',
  composerAuthorLabel: 'Reviewer',
  composerAuthorPlaceholder: 'Reviewer name (e.g. Author / Advisor)',
  figRefreshTitle: 'Reload figure from disk (refresh after AI edits)',
  figAnnotateLabel: 'Annotate',
  figAnnotateTitle: 'Annotate figure region (Ctrl/⌘ + Click)',
  figModalRect: 'Box Select',
  figModalPoint: 'Pin Point',
  figModalRefresh: 'Refresh Image',
  figModalDragTip: 'Drag on the image to draw a box around the region (or click to drop a pin)',
  figModalPlaceholder: 'Describe what to revise in this figure region (Ctrl+Enter to save)...',
  figModalSnapshotHint: 'Saves boxed snapshot to .md-review/annotated/ for AI visual inspection (original stays untouched)',
  figModalSave: 'Save Figure Note',
  figModalNeedRegion: 'Drag a box or click a point on the image first',
  figBadgeZoom: 'Inspect',
  figBadgeUpdated: 'Figure updated',
  figRefreshedToast: (name) => `Refreshed figure: ${name}`,
  figAutoRefreshedToast: (n) => `Detected ${n} updated figure${n === 1 ? '' : 's'} — refreshed`,
  optAutoSave: 'Auto-Save',
  optOn: 'On',
  optOff: 'Off',
  optOpenSource: 'Open Source .md',
  optCopyPath: 'Copy File Path',
  optRefresh: 'Reload from Disk',
  secBaseline: 'Baseline Snapshots',
  optSaveBaseline: 'Set Current as Baseline',
  secExport: 'Export Academic Paper',
  expDocxTrackComments: 'Word (.docx) · Comments + Track Changes',
  expDocxComments: 'Word (.docx) · Native Comments',
  expDocxClean: 'Word (.docx) · Clean Final',
  expTexInline: 'LaTeX (.tex) · Inline % Annotations',
  expTexTodo: 'LaTeX (.tex) · Visible \\todo PDF Notes',
  expTexClean: 'LaTeX (.tex) · Clean Submission',
  tocTitle: 'Outline',
  tocBtnLabel: 'Outline',
  tocEmpty: 'No headings detected in document',
  tocFilterPlaceholder: 'Filter headings...',
  findBtnTitle: 'Find & Replace (Ctrl+F / Ctrl+H)',
  findPlaceholder: 'Find...',
  replacePlaceholder: 'Replace with...',
  findNoMatch: 'No matches',
  findCaseTitle: 'Match case',
  findWordTitle: 'Whole word',
  findRegexTitle: 'Regular expression',
  btnReplace: 'Replace',
  btnReplaceAll: 'Replace All',
  replaceReadOnlyTip: 'Read-only view — switch to Live or Source mode to replace text',
  replacedCountToast: (n) => `Replaced ${n} occurrence${n === 1 ? '' : 's'}`,
  marginSyncFollow: 'Follow',
  marginSyncList: 'List',
  marginSyncTitle: 'Toggle Word-style paragraph-aligned margin with connector lines vs compact list',
  badgeDeletedPin: 'Deleted · Pinned',
  badgeDeletedPinTitle: 'Original quoted text was deleted — pinned at its original paragraph location with connector line',
  toolbarMathInline: 'Math',
  toolbarCite: 'Cite',
  toolbarTable: 'Table',
  toolbarFootnote: 'Footnote',
  readonlyPill: 'Read-only · Baseline',
  toolbarHint: 'Click strikethrough / Alt+Click underline to review',
  tabAllLabel: 'All',
  tabCommentsLabel: 'Comments',
  tabRevisionsLabel: 'Changes',
  showResolved: 'Show resolved',
  commentShortcutHint: 'Select text',
  addCommentPill: 'Add Comment',
  composerPlaceholder: 'Write your review comment (Ctrl+Enter to save)...',
  composerSidecarHint: 'Clean sidecar in .md-review/',
  cancel: 'Cancel',
  saveComment: 'Save Comment',
  acceptHere: 'Accept',
  rejectHere: 'Reject',
  copyModalTitle: 'Copy Review Instructions (Press Ctrl+C and paste to your AI agent)',
  selectAll: 'Select All',
  close: 'Close',
  conflictMsg: 'File changed externally on disk:',
  conflictOverwrite: 'Overwrite Disk',
  conflictReload: 'Reload Latest',
  pathPlaceholder: 'Enter absolute .md path and press Enter...',
  openBtn: 'Open',
  citeSearchPlaceholder: 'Search .bib entries or type citation key + Enter...',
  emptyTitle: 'MarkReview',
  emptySubtitle: 'Word-style academic Markdown live reviewer & Track Changes studio',
  emptyDesc: 'Pick a local <code>.md</code> manuscript from the file menu above, or ask your AI agent to run <code>open_md_review</code>.',
  emptyPickBtn: 'Open Local .md File',
  emptyFeatComment: 'Margin Comments',
  emptyFeatTrack: 'Live Track Changes',
  emptyFeatExport: 'Word / LaTeX Export',
  emptyCardsNoDoc: 'Open a Markdown manuscript to inspect margin comments and Track Changes here.',
  emptyCardsNoRev: 'No pending revisions.<br/>Edit the paper directly to record live Word-style Track Changes.',
  emptyCardsNoComment: 'No comments yet.<br/><strong>Select any text</strong> in the paper to add a Word-style margin comment.',
  catLabels: {
    revision: 'Revision',
    polish: 'Polish',
    citation: 'Citation',
    question: 'Question',
    praise: 'Keep',
  },
  revBadge: (idx, type) => `#${idx} · ${type === 'insert' ? 'Insert' : type === 'delete' ? 'Delete' : 'Edit'}`,
  btnAccept: 'Accept',
  btnReject: 'Reject',
  btnReply: 'Reply',
  btnEdit: 'Edit',
  btnResolve: 'Resolve',
  btnReopen: 'Reopen',
  btnDelete: 'Delete',
  btnUndo: 'Undo',
  btnSave: 'Save',
  commentDeletedUndo: 'Comment deleted',
  commentRestoredToast: 'Comment restored',
  badgeResolved: 'Resolved',
  badgeOrphan: 'Anchor shifted',
  badgeOrphanTitle: 'Text changed since comment was anchored (clicking still jumps near original line)',
  replyPlaceholder: 'Write a reply (Ctrl+Enter to submit)...',
  statusReady: 'Ready · MarkReview',
  statusSaving: 'Saving',
  statusDirty: 'Unsaved',
  statusSynced: 'Synced',
  statusWords: (total, cjk, en) => `${total} words${cjk > 0 ? ` (${cjk} CJK / ${en} EN)` : ''}`,
  statusLine: (line, total) => `Ln ${line} / ${total}`,
  statusComments: (n) => `${n} comments`,
  statusRevs: (n) => `${n} changes`,
  statusBaseline: (label, time) => `Baseline: ${label} · ${time}`,
  loading: 'Loading…',
  pickFileDefault: 'Select Markdown Paper',
  authorSelf: 'Author',
  justNow: 'just now',
  minAgo: (m) => `${m}m ago`,
  hrAgo: (h) => `${h}h ago`,
  langAuto: 'Auto',
};

export function getDict(lang: ResolvedLang): I18nDict {
  return lang === 'zh-CN' ? ZH : EN;
}
