<p align="center">
  <img src="./assets/logo.svg" alt="MarkReview" width="84" height="84" />
</p>

<h1 align="center">MarkReview</h1>

<p align="center">
  <strong>面向 AI 智能体的 Word 风格学术 Markdown 实时审阅与修订器</strong><br/>
  Claude Code · Claude Desktop · Cursor · VS Code · Antigravity · ZCode · Codex · DSH
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/markreview"><img src="https://img.shields.io/npm/v/markreview?color=2557d6" alt="npm version" /></a>
  <a href="https://modelcontextprotocol.io"><img src="https://img.shields.io/badge/MCP-Apps%20%2B%20Stdio-0f766e.svg" alt="MCP Apps + Stdio" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-16a34a.svg" alt="MIT License" /></a>
</p>

<p align="center">
  <a href="./README.md">English Documentation</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/preview-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/preview-light.png" />
    <img src="./docs/preview-light.png" alt="MarkReview 学术论文实时审阅与修订留痕界面" width="100%" />
  </picture>
</p>

---

## 为什么需要 MarkReview？

市面上的 Markdown 审阅 MCP 大多只针对 `PLAN.md` 提供只读预览；**MarkReview**（`npx -y markreview`，**零运行时依赖、冷启动仅约 2 秒**）专为**深度学术论文、技术方案与中英双语长文**打造：

| 能力对比 | MarkReview | 原始 Git Diff | 普通 Plan 审阅 MCP | Word / Overleaf |
|---|:---:|:---:|:---:|:---:|
| AI 智能体直连闭环（MCP） | ✅ 全 5 端 | ✅ | ✅ | ❌ |
| 纸面实时渲染 + 离线 KaTeX 公式 | ✅ | ❌ | 部分 | ✅ |
| Word 风格实时修订（逐条接受/拒绝） | ✅ | ❌ | ❌ | ✅ |
| 零污染原 `.md` 旁路批注 | ✅ | ❌ | ✅ | ❌ |
| 导出带原生批注/修订的 `.docx` 与 `.tex` | ✅ | ❌ | ❌ | 部分 |
| 100% 离线零外网 + 零运行时依赖秒启 | ✅ | ✅ | 不一 | ❌ |

## 核心特性

- **Obsidian / Typora 式单栏实时渲染**：基于 CodeMirror 6，支持离线 **KaTeX** 公式、可横向滚动的学术三线表、BibTeX `[@key]` 悬停引用、脚注、高 DPI 本地插图、YAML 论文头卡片、**页边行号**（`Alt+L`，实时/审读/源码三模式统一显示原 `.md` 精确行号）、**论文目录大纲**（`Ctrl+Shift+O`，滚动定位高亮 + 章节筛选 + 批注/修订角标）、**查找与替换**（`Ctrl+F` / `Ctrl+H`，大小写/全词/正则 + 联动修订留痕与一键撤销）及 **60%–200% Word 式等比缩放**。
- **Word 风格随段批注连线、多审阅人独立配色 + AI 专属角色**：右侧批注卡片支持按段落位置实时对齐并绘制**虚线连接器**（支持「随段 / 列表」一键切换）；像 Word 一样**自动为不同审阅人分配专属色**并支持 8 色调色板点击改色与按人筛选；同时为 **AI 分配专属审阅角色**（`AI 审稿人` / `AI Reviewer`，独立预留青碧色 + ✦ 专属头像与 `AI` 徽标，支持通过 `add_review_comment` 直接以 AI 身份添加页边批注）；**即使被批注的原文已被删除**，4 级前后文锚点恢复引擎也会在原位保留内联批注图钉与连线。所有批注、回复与修订基线均零污染存放在 `<论文目录>/.md-review/<文件名>.review.json`。
- **图片一键刷新 + 自动热更新 + 框选批注闭环（`Ctrl/⌘ + 左键`）**：悬停任意论文插图即现 `[↻ 刷新]` / `[✎ 标注]` / `[</> 源码]` 悬浮胶囊，或直接按住 **`Ctrl/⌘ + 左键`** 点击插图进入**高清放大标注弹窗（Lightbox）**。支持「框选矩形 / 落点标记」：批注后在实时与审读双视图直接叠加审阅人配色标注框并拉出水平虚线连到右侧批注卡；同时浏览器原生离屏 Canvas 零依赖生成带红框编号的视觉快照至 `.md-review/annotated/<id>.png`（完全不修改原图），发送给多模态 AI 时同步交付「归一化/像素坐标 + 带框快照路径」双轨定位。AI 用脚本重绘插图后，内置半写入完整性校验与独立文件指纹热更新——即使 `.md` 正文存在未保存草稿，插图也会静默无闪烁刷新。
- **中文 + LaTeX 深度打磨**：修复了公式下标 `_` 触发跨段斜体、CodeMirror 6 中文长段落段尾点击漂移、中文插句 Myers 偶发单字错配以及中文输入法（IME）组合输入卡顿等常见痛点。
- **增强型学术导出（`.docx` 与 `.tex` 均支持批注与修订）**：
  - **Microsoft Word (`.docx`)**：原生 Word 批注（`word/comments.xml`，插图框选批注直接锚定到对应图注/图片而非堆在附录）+ **可选原生 Word 修订留痕（OOXML `<w:ins>` / `<w:del>`，可在 Word/WPS 审阅栏逐条接受/拒绝）** + 三线表 + 自动生成 BibTeX 参考文献。
  - **LaTeX (`.tex`)**：自动识别中英文（`ctexart` / `article`），支持**段落与插图旁行内锚定批注**（零依赖 `% [MD-REVIEW]` 行内注释，或安全置于 `figure` 浮动体外的可见 PDF `\todo[inline]{...}` 彩色批注框）与可选修订标记。
- **全 5 端双通道自适应**：
  - **MCP Apps 宿主**（Antigravity / Cursor / ZCode / DSH + `dsh-mcp-apps`）：原生嵌入式面板 / 内联窗口 + 全屏切换。
  - **CLI / 非 UI 宿主**（Codex / 默认 DSH）：自动探测并隐藏全部 17 个内部 UI 工具（仅暴露 7 个干净的模型工具，零上下文污染），调用 `open_md_review` 自动拉起 `127.0.0.1` 随机 Token 加密的本地浏览器审阅器（SSE 复用同一标签页）并提供「复制批注」闭环。
- **中英双语 + 浅色/深色外观 + 首次启动 AI 主动引导**：支持系统语言与宿主深浅色自适应（菜单可一键切换），新用户首次使用时由 AI 主动询问偏好并检测 `python-docx`，配置持久化至 `~/.md-review/state.json`，后续不再打扰。

---

## 5 秒极速体验（零配置）

```bash
npx -y markreview --demo           # 立即在浏览器打开带修订、批注与图片框选的示例论文
npx -y markreview ./paper.md       # 直接打开本地任意 Markdown 稿件（无需 AI 客户端）
```

---

## 快速接入（主流 AI 客户端通用）

### 1. Claude Code

```bash
claude mcp add markreview -- npx -y markreview
```

### 2. Claude Desktop（`claude_desktop_config.json`）

```json
{
  "mcpServers": {
    "markreview": {
      "command": "npx",
      "args": ["-y", "markreview"]
    }
  }
}
```

### 3. Cursor（`~/.cursor/mcp.json`）

<a href="https://cursor.com/en/install-mcp?name=markreview&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIm1hcmtyZXZpZXciXX0%3D">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://cursor.com/deeplink/mcp-install-light.svg" />
    <source media="(prefers-color-scheme: light)" srcset="https://cursor.com/deeplink/mcp-install-dark.svg" />
    <img src="https://cursor.com/deeplink/mcp-install-dark.svg" alt="一键添加 MarkReview 到 Cursor" height="32" />
  </picture>
</a>

或手动添加到 `~/.cursor/mcp.json`：

```json
{
  "mcpServers": {
    "markreview": {
      "command": "npx",
      "args": ["-y", "markreview"]
    }
  }
}
```

### 4. VS Code（`.vscode/mcp.json`）

```json
{
  "servers": {
    "markreview": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "markreview"]
    }
  }
}
```

### 5. Codex（`~/.codex/config.toml`）

```toml
[mcp_servers.markreview]
command = "npx"
args = ["-y", "markreview", "--mode=browser"]
```

### 6. DSH / DeepSeek Harness（`cordis.yml`）

```yaml
markreview:
  command: npx
  args:
    - -y
    - markreview
    - --mode=auto
```

### 7. ZCode

按标准 stdio MCP 服务器接入 `npx -y markreview`，ZCode 原生支持通过 `@modelcontextprotocol/ext-apps` 渲染 `ui://md-review/app.html`。

### 8. Antigravity 插件

将本仓库复制到 `~/.gemini/config/plugins/md-review/`，执行 `npm ci && npm run build`，在插件管理器启用 **MarkReview** 即可；在本地开发仓修改后可直接执行 `npm run sync:local` 一键同步。

### Git 仓库建议（`.gitignore`）

批注与基线均保存在稿件旁的 `.md-review/` 中，原 `.md` 文件 100% 零污染。建议在 `.gitignore` 中排除临时截图快照（如不想提交个人审阅记录，也可整目录忽略）：

```gitignore
.md-review/annotated/
# 如不希望提交批注记录，可取消下面注释：
# .md-review/
```

---

## 编辑器原生插件 + `.markreview/` Protocol v2 联合协议（v0.8.0 新增！）

MarkReview 现已通过轻量化零守护进程协议（`.markreview/`，Obsidian Sync / iCloud 可选非点目录 `_markreview/`）统一打通 **Markdown（`.md`）与 LaTeX（`.tex`）**：

- **超轻量 VS Code / Cursor / Windsurf / Antigravity 原生插件（`packages/vscode`，`.vsix` 仅约 46 KiB，冷启动约 28 ms）**：
  - 零双份 CodeMirror 6、零常驻守护进程、零 SQLite。
  - 原生 `CommentController` 页边批注、修订高亮装饰、富交互悬停卡片（一键接受/拒绝、BibTeX `\cite` 文献悬停、跨文件 `\eqref` 公式预览）、`CodeLens`、侧边栏 **Review Stream**、原生 `WorkspaceEdit`（完整 `Ctrl+Z` 撤销栈 + `diff3` 保护人工修改防覆盖）。
  - 完整 **多文件 `.tex` 论文支持**（`% !TEX root`、`\input`/`\include`、`\graphicspath`、软换行归一化 Diff 防排版假红线、按需调用本机 `pdftoppm`/`mutool`/`gs`/`sips` 栅格化矢量 `.pdf` 插图框选标注，并桥接 LaTeX Workshop SyncTeX 跳转 PDF）。
  - 按需弹出 **插图框选标注器** 与 **只读 Word 审读视图**（关闭即彻底释放内存）。
  - 可直接从 GitHub Releases 下载 `vscode-markreview-0.8.0.vsix` 并执行 `code --install-extension vscode-markreview-0.8.0.vsix` 安装。
- **轻量 Obsidian 桌面端插件（`packages/obsidian`，`main.js` 仅约 86 KiB，`isDesktopOnly: true`）**：
  - 零双份 CodeMirror 6，严格 `.mr-obs-*` 样式隔离（不干扰主题、Callout 或 Dataview）。
  - 原生侧边栏 **Review Stream** + 可选 **只读 Word 审读标签页** + 可配置 `_markreview/` 非点目录，天然兼容 Obsidian Sync 与 iCloud。

---

## 已知限制

- 导出 Word（`.docx`）依赖本机 Python 3 与 `python-docx`（执行 `pip install python-docx` 即可）；目前 `.docx` 中的数学公式以斜体 LaTeX 符号呈现（原生 Word OMML 公式列入后续路线图）。
- LaTeX 的 `\todo` 可见 PDF 批注模式会在导言区引入 `\usepackage{todonotes}`；若期刊模板限制宏包，请使用默认的行内 `% [MD-REVIEW]` 注释模式。

---

## 本地构建与测试

```bash
npm install
npm run typecheck:all
npm run build:all
npm run test:all
```

## 开源协议

[MIT](./LICENSE)
