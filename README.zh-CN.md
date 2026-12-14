<p align="center">
  <img src="./assets/logo.svg" alt="Sideink" width="84" height="84" />
</p>

<h1 align="center">Sideink（边墨）</h1>

<p align="center">
  <strong>专为 Markdown（<code>.md</code>）与 LaTeX（<code>.tex</code>）打造的 Word 风格审阅修订、零污染页边批注与 AI 协同编辑器</strong><br/>
  VS Code · Cursor · Windsurf · Obsidian · Claude Code · Claude Desktop · Antigravity · ZCode · Codex · DSH
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/sideink"><img src="https://img.shields.io/npm/v/sideink?color=0d9488" alt="npm version" /></a>
  <a href="https://modelcontextprotocol.io"><img src="https://img.shields.io/badge/MCP-Apps%20%2B%20Stdio-2563eb.svg" alt="MCP Apps + Stdio" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-16a34a.svg" alt="MIT License" /></a>
</p>

<p align="center">
  <a href="./README.md">English Documentation</a>
</p>

<p align="center">
  <img src="./docs/demo.gif" alt="Sideink 完整演示：Word 风格修订、页边批注、插图框选标注、零源码污染与深色模式" width="100%" />
</p>

<details>
<summary>查看高清静态浅色 / 深色截图</summary>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/preview-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/preview-light.png" />
    <img src="./docs/preview-light.png" alt="Sideink 学术论文实时审阅与修订留痕界面" width="100%" />
  </picture>
</p>
</details>

---

## 为什么需要 Sideink（边墨）？

用 AI 协同撰写学术论文、技术文档或中英双语长文时，审阅环节往往最割裂：原始 `git diff` 噪音太大，Word / Overleaf 又游离在 AI 代理之外，而在正文里直接插批注语法会污染干净的 `.md` / `.tex` 源码。

**Sideink**（前身为 `markreview`）将 **Word 风格逐条修订留痕（Track Changes）、零污染页边批注、插图框选标注与专属 AI 审稿人角色** 带入纯文本 **`.md` 与 `.tex`** 写作工作流——全端共享一套超轻量、零常驻守护进程、零 SQLite 的 `.sideink/`（Obsidian Sync / iCloud 可选 `_sideink/`）协议：

| 能力对比 | Sideink | 原始 Git Diff | 普通 Plan 审阅 MCP | Word / Overleaf |
|---|:---:|:---:|:---:|:---:|
| 同时支持 Markdown（`.md`）与多文件 LaTeX（`.tex`） | ✅ | ✅ | 仅 `.md` | 部分 |
| 原生编辑器插件（VS Code / Cursor + Obsidian）+ MCP / CLI | ✅ | 部分 | 仅 MCP | ❌ |
| Word 风格逐条接受/拒绝 + 保护人工修改的 `diff3` 合并 | ✅ | ❌ | ❌ | ✅ |
| 零污染原文件旁路批注（`.sideink/` / `_sideink/`） | ✅ | ❌ | ✅ | ❌ |
| 插图框选批注（PNG/JPG/SVG + 按需 PDF 矢量图） | ✅ | ❌ | ❌ | 部分 |
| 导出带原生批注/修订的 `.docx` 与 `.tex` | ✅ | ❌ | ❌ | 部分 |
| 100% 离线零外网 + 零常驻进程 + 零运行时依赖秒启 | ✅ | ✅ | 不一 | ❌ |

---

## 5 秒极速体验（零配置）

```bash
npx -y sideink --demo           # 立即在浏览器打开带修订、批注与图片框选的示例论文
npx -y sideink ./paper.md       # 直接打开本地任意 Markdown / LaTeX 稿件（无需 AI 客户端）
```

---

## 三大原生形态，共享同一套 `.sideink/` 协议

浏览器/MCP 审阅器、VS Code / Cursor 原生插件与 Obsidian 桌面端插件读写完全一致的 `.sideink/`（或 `_sideink/`）目录，彻底消除双库割裂，且全程零常驻后台进程：

### 1. 独立浏览器审阅器 + 多端 MCP Server（`npx -y sideink`，零运行时依赖）
- **Obsidian / Typora 式单栏实时渲染**：基于 CodeMirror 6，支持离线 **KaTeX** 公式、可横向滚动的学术三线表、BibTeX `[@key]` 引用悬停、脚注、高 DPI 本地插图、YAML 论文头卡片、**页边行号**（`Alt+L`）、**论文目录大纲**（`Ctrl+Shift+O`）、**查找与替换**（`Ctrl+F` / `Ctrl+H`）及 **60%–200% Word 式等比缩放**。
- **Word 风格随段批注连线、多审阅人配色 + 专属 AI 审稿人角色**：批注卡片随段落对齐并绘制虚线连线（即使原文被删除，4 级前后文恢复引擎仍会在原位保留内联图钉）；AI 拥有专属青碧色与 `✦` 徽标。
- **插图一键刷新 + 框选批注（`Ctrl/⌘ + 左键`）**：在放大弹窗中直接框选或落点标注，零依赖离线生成带框红框快照至 `.sideink/local/annotated/<id>.png`（不改原图），向多模态 AI 同步交付坐标与红框快照路径；AI 重绘图片后自动无闪烁热更新。
- **增强型学术导出（`.docx` 与 `.tex`）**：
  - **Microsoft Word (`.docx`)**：原生 `word/comments.xml` 批注（含插图批注）、可选原生 OOXML `<w:ins>` / `<w:del>` 修订留痕、三线表与 BibTeX 参考文献。
  - **LaTeX (`.tex`)**：自动识别中英文（`ctexart` / `article`），支持行内锚定 `% [MD-REVIEW]` 或安全置于浮动体外的 `\todo[inline]{...}` 批注，以及可选修订标记。

### 2. 超轻量 VS Code / Cursor / Windsurf / Antigravity 原生插件（`packages/vscode`，`.vsix` 仅约 53 KiB，冷启动约 33 ms）
- **零双份 CodeMirror 6、零常驻进程、零 SQLite。**
- 原生 `CommentController` 页边批注、自适应深浅色主题的修订装饰、富交互悬停卡片（一键接受/拒绝、BibTeX `\cite`、跨文件 `\eqref` 预览）、清爽的光标行 `CodeLens`、侧边栏 **Review Stream**，以及精准最小范围 `WorkspaceEdit`（完整 `Ctrl+Z` 撤销栈 + `diff3` 保护人工修改）。
- 完整 **多文件 `.tex` 支持**（`% !TEX root`、`\input`/`\include`、`\graphicspath`、CRLF 安全的软换行归一化 Diff、按需调用 `pdftoppm`/`mutool`/`sips` 栅格化多页 `.pdf` 矢量插图框选标注，并桥接 LaTeX Workshop SyncTeX 跳转 PDF）。
- 按需弹出 **插图框选标注器** 与 **只读 Word 审读视图**（支持安全加载工作区本地插图），并内置一键配置 **VS Code / Cursor / Claude Code** 的 MCP 桥接命令。
- 从 GitHub Releases 下载 `sideink-0.9.0.vsix` 后执行 `code --install-extension sideink-0.9.0.vsix` 即可安装。

### 3. 轻量 Obsidian 桌面端插件（`packages/obsidian`，`main.js` 仅约 55 KiB，`isDesktopOnly: true`）
- 零双份 CodeMirror 6、100% 零 `innerHTML`（原生 Obsidian `MarkdownRenderer.render` + 纯 DOM API）、严格 `.si-obs-*` 样式隔离。
- 原生侧边栏 **Review Stream** + 可选 **只读 Word 审读标签页** + 可配置 `_sideink/` 非点目录，天然兼容 Obsidian Sync 与 iCloud。

---

## 快速接入（主流 AI 客户端通用）

### 1. Claude Code

```bash
claude mcp add sideink -- npx -y sideink
```

### 2. Claude Desktop（`claude_desktop_config.json`）

```json
{
  "mcpServers": {
    "sideink": {
      "command": "npx",
      "args": ["-y", "sideink"]
    }
  }
}
```

### 3. Cursor（`~/.cursor/mcp.json`）

<a href="https://cursor.com/en/install-mcp?name=sideink&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsInNpZGVpbmsiXX0%3D">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://cursor.com/deeplink/mcp-install-light.svg" />
    <source media="(prefers-color-scheme: light)" srcset="https://cursor.com/deeplink/mcp-install-dark.svg" />
    <img src="https://cursor.com/deeplink/mcp-install-dark.svg" alt="一键添加 Sideink 到 Cursor" height="32" />
  </picture>
</a>

或手动添加到 `~/.cursor/mcp.json`：

```json
{
  "mcpServers": {
    "sideink": {
      "command": "npx",
      "args": ["-y", "sideink"]
    }
  }
}
```

### 4. VS Code（`.vscode/mcp.json`）

```json
{
  "servers": {
    "sideink": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "sideink"]
    }
  }
}
```

### 5. Codex（`~/.codex/config.toml`）

```toml
[mcp_servers.sideink]
command = "npx"
args = ["-y", "sideink", "--mode=browser"]
```

### 6. DSH / DeepSeek Harness（`cordis.yml`）

```yaml
sideink:
  command: npx
  args:
    - -y
    - sideink
    - --mode=auto
```

### 7. ZCode 与 Antigravity
按标准 stdio MCP 服务器接入 `npx -y sideink`（ZCode 原生支持 `@modelcontextprotocol/ext-apps`）。Antigravity 用户可将本仓库复制到 `~/.gemini/config/plugins/md-review/`，执行 `npm ci && npm run build` 并在插件管理器启用 **Sideink**。

---

## Git 仓库建议（`.gitignore`）

Sideink 将可协作的批注线程与本地基线/检查点/截图缓存干净分离：

```gitignore
.sideink/local/
_sideink/local/
# 如不想提交批注线程，也可取消下面两行注释：
# .sideink/
# _sideink/
```

> **从旧版 `markreview` / `.md-review/` 迁移？** 首次打开稿件时，Sideink 会自动且幂等地将历史 `.md-review/` 与 `.markreview/` 批注和基线无损迁入 `.sideink/`，无需手工转换。

---

## 已知限制

- 导出 Word（`.docx`）依赖本机 Python 3 与 `python-docx`（执行 `pip install python-docx` 即可）；目前 `.docx` 中的数学公式以斜体 LaTeX 符号呈现（原生 Word OMML 公式列入后续路线图）。
- VS Code 中对 `.pdf` 矢量插图的框选标注仅在**受信任工作区**内按需调用本机 `pdftoppm`、`mutool` 或 macOS `sips`。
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
