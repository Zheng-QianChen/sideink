<p align="center">
  <img src="./assets/logo.svg" alt="MarkReview" width="84" height="84" />
</p>

<h1 align="center">MarkReview</h1>

<p align="center">
  <strong>面向 AI 智能体的 Word 风格学术 Markdown 实时审阅与修订器</strong><br/>
  Antigravity · Cursor · ZCode · DSH（DeepSeek Harness）· Codex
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

## 核心特性

- **Obsidian / Typora 式单栏实时渲染**：基于 CodeMirror 6，支持离线 **KaTeX** 公式（`$...$`、`$$...$$`、`\begin{align}`）、学术三线表、BibTeX `[@key]` 悬停引用、脚注、高 DPI 本地插图（最高 10 MiB，兼容 Markdown、Obsidian `![[img]]` 与 `<img>`）、YAML 论文头卡片及 **60%–200% Word 式等比页面缩放**。
- **纸面直改 + Word 实时修订留痕**：直接在渲染稿上敲字改段，实时呈现红删线/下划线与左侧修订竖线（支持经典红与红蓝双配色），支持逐条/一键接受与拒绝（全拒带双击确认 + 自动存入历史快照防误删）。
- **100% 零污染原 `.md` 旁路批注**：所有批注、回复与修订基线均存放在 `<论文目录>/.md-review/<文件名>.review.json`，不污染源码与 Git 历史，跨 5 个 AI 客户端无缝共享。
- **中文 + LaTeX 深度打磨**：修复了公式下标 `_` 触发跨段斜体、CodeMirror 6 中文长段落段尾点击漂移、中文插句 Myers 偶发单字错配以及中文输入法（IME）组合输入卡顿等常见痛点。
- **增强型学术导出（`.docx` 与 `.tex` 均支持批注与修订）**：
  - **Microsoft Word (`.docx`)**：原生 Word 批注（`word/comments.xml`）+ **可选原生 Word 修订留痕（OOXML `<w:ins>` / `<w:del>`，可在 Word/WPS 审阅栏逐条接受/拒绝）** + 三线表 + 自动生成 BibTeX 参考文献。
  - **LaTeX (`.tex`)**：自动识别中英文（`ctexart` / `article`），支持**段落旁行内锚定批注**（零依赖 `% [MD-REVIEW]` 行内注释，或可见 PDF `\todo[inline]{...}` 彩色批注框）与可选修订标记。
- **全 5 端双通道自适应**：
  - **MCP Apps 宿主**（Antigravity / Cursor / ZCode / DSH + `dsh-mcp-apps`）：原生嵌入式面板 / 内联窗口 + 全屏切换。
  - **CLI / 非 UI 宿主**（Codex / 默认 DSH）：自动探测并隐藏全部 17 个内部 UI 工具（仅暴露 6 个干净的模型工具，零上下文污染），调用 `open_md_review` 自动拉起 `127.0.0.1` 随机 Token 加密的本地浏览器审阅器（SSE 复用同一标签页）并提供「复制批注」闭环。
- **中英双语 + 浅色/深色外观 + 首次启动 AI 主动引导**：支持系统语言与宿主深浅色自适应（菜单可一键切换），新用户首次使用时由 AI 主动询问偏好并检测 `python-docx`，配置持久化至 `~/.md-review/state.json`，后续不再打扰。

---

## 快速接入（全 5 端通用）

### 1. Cursor（`~/.cursor/mcp.json`）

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

### 2. Codex（`~/.codex/config.toml`）

```toml
[mcp_servers.markreview]
command = "npx"
args = ["-y", "markreview", "--mode=browser"]
```

### 3. DSH / DeepSeek Harness（`cordis.yml`）

```yaml
markreview:
  command: npx
  args:
    - -y
    - markreview
    - --mode=auto
```

### 4. ZCode

按标准 stdio MCP 服务器接入 `npx -y markreview`，ZCode 原生支持通过 `@modelcontextprotocol/ext-apps` 渲染 `ui://md-review/app.html`。

### 5. Antigravity 插件

将本仓库复制到 `~/.gemini/config/plugins/md-review/`，执行 `npm ci && npm run build`，在插件管理器启用 **MarkReview** 即可；在本地开发仓修改后可直接执行 `npm run sync:local` 一键同步。

### 独立终端打开（无需任何 AI 客户端）

```bash
npx -y markreview --serve ./paper.md
```

---

## 已知限制

- 导出 Word（`.docx`）依赖本机 Python 3 与 `python-docx`（执行 `pip install python-docx` 即可）；目前 `.docx` 中的数学公式以斜体 LaTeX 符号呈现（原生 Word OMML 公式列入后续路线图）。
- LaTeX 的 `\todo` 可见 PDF 批注模式会在导言区引入 `\usepackage{todonotes}`；若期刊模板限制宏包，请使用默认的行内 `% [MD-REVIEW]` 注释模式。

---

## 本地构建与测试

```bash
npm install
npm run build
npm test
```

## 开源协议

[MIT](./LICENSE)
