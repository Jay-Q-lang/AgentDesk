# AgentDesk（AI 协作室）

> **纯本地、零付费 API 的多 AI 工程协作指挥台**  
> 国内干将（豆包 / WorkBuddy / TRAE 备用）+ 免费国外大脑（ChatGPT / Claude / Gemini / Grok 网页桥接）协同工作，自带主理人自动闭环返工、Git Worktree 并行沙箱、红绿 Diff 审查、常驻自动化 Bots 与远程 MCP 接入。

---

## 核心亮点

- **零付费 API / 纯本地运行**：不依赖任何付费 API Key，直接复用你本机已登录的国内 CLI 免费额度与浏览器免费网页会话；所有聊天记录、记忆与配置均存在你本机目录。
- **双组 7 席位架构**：
  - **干将组（本地 CLI，支持 Work+Chat 动手改代码 / 纯 Chat）**：豆包（ACP 热池提速）、WorkBuddy（stream-json 热池）、TRAE（备用席位，默认关闭）。
  - **大脑组（Edge 扩展网页桥接，严格纯 Chat）**：ChatGPT、Claude、Gemini、Grok。每次启动默认断电，绝不后台偷跑或自动唤醒。
- **本地文件夹项目管理（类豆包 Agent 体验）**：左侧「项目」支持调用 Windows 原生文件夹选择窗口，聊天目录、右侧「文件」与「审查」面板自动同步。
- **主理人（Captain）自动闭环工程流**：
  - 自动识别「讨论辩论」与「写代码干活」两种意图；
  - 干活时自动为每个干将拉起**独立 Git Worktree 沙箱分支**，互不踩踏、不污染主干；
  - 干将交卷后自动提取**真实 `git diff`** 喂给主理人/大脑验收，发现问题**自动在同一沙箱内闭环返工（最多 8 轮）**，最后附带可点击的 `✨` 下一步建议按钮与一键 Diff 合并入口。
- **常驻自动化 Bots（`SOUL.md` + `MEMORY.md`）**：
  - 内置「代码巡检官 / 项目进度管家 / Git 审查助手」模板；
  - 支持定时巡检 + 事件自动触发（沙箱交卷 / 主理人结案），无风险静默不刷屏；
  - 跨 Bot 与主理人共享「项目记忆」，巡检消息下方支持 **`✨ 交给主理人自动修复`**。
- **群成员静音旁听**：右侧「群成员」支持单聊与一键禁言（禁言后不主动发言，但保留完整上下文，解除禁言或 `@` 点名即无缝接话）。
- **手机远程联动 & 远程 MCP**：支持局域网 / Tailscale 手机访问（Brotli/Gzip 极速压缩 + PIN 口令保护），并内置 Streamable HTTP MCP 端点（`/mcp`）与零密钥本地 stdio 桥（`bin/mcp-stdio.mjs`），可安全接入 Meta Muse 或 TRAE。

---

## 前置准备

1. **基础环境**
   - Windows 10 / 11（本机桌面功能与文件夹选择器针对 Windows 优化）
   - [Node.js 22+](https://nodejs.org/)（使用了内置 `node:sqlite`）
   - [Git](https://git-scm.com/)（用于 Git Worktree 并行沙箱与 Diff 审查）
2. **国内干将 CLI（按需安装并完成官方登录）**
   - **豆包 CLI**（`doubao`）与/或 **WorkBuddy CLI**（`codebuddy`），安装后先在终端完成一次官方账号登录即可。
3. **国外免费大脑（可选）**
   - 如需在协作室里接入免费网页版 ChatGPT / Claude / Gemini / Grok：
     1. 打开 Edge 浏览器，进入 `edge://extensions`，开启「开发人员模式」；
     2. 点击「加载解压缩的扩展」，选择本仓库里的 `browser-bridge` 目录；
     3. 在 Edge 里打开并登录对应的 AI 网页，点击扩展图标填入协作室「设置 → 网页桥接」里的本机 Token 即可。
   - **安全护栏**：所有国外 AI 每次启动服务默认断电，且提供「出口 IP 纯净度检测」与高危 IP 防呆护栏（仅在点击时实时查询，不记录或上传任何隐私）。

---

## 快速开始

```powershell
# 1. 克隆仓库
git clone https://github.com/Jay-Q-lang/AgentDesk.git
cd AgentDesk

# 2. 安装依赖并构建前端
npm install
npm run build

# 3. 启动服务（默认监听 0.0.0.0:3220）
npm start
```

### 访问与登录方式
- **本机访问**：浏览器直接打开 `http://127.0.0.1:3220`，**本机直连免口令**。
- **手机 / Tailscale 远程访问**：通过局域网 IP 或 Tailscale IP 访问 `:3220`，输入你在本机「设置 → 手机 / Tailscale 联动」里看到的随机 **PIN 口令** 即可安全登录。
- **运行单元测试**：
  ```powershell
  $env:HUB_DISABLE_OS_NOTIFY='1'; $env:HUB_DISABLE_PREWARM='1'
  npm test
  ```

---

## 隐私与安全声明

- 本项目为**纯本地运行**工具，数据库（SQLite）、配置、PIN、MCP Token、Bot 记忆与上传附件默认保存在仓库外部的本地数据目录，绝不会随代码提交。
- 绝不读取或窃取 `~/.claude`、`~/.codex`、`~/.gemini` 等第三方敏感目录，绝不破解任何桌面端加密凭证。
- 远程 MCP 端点（`/mcp`）严格受 Bearer Token 保护，且硬编码禁止远程开启国外 AI 电源、修改安全设置或删除本地文件。

---

## Roadmap

- [x] Phase 1：多 AI 并发群聊 + 主理人智能路由与 8 轮自动闭环返工
- [x] Phase 1：本地文件夹项目管理 + Git Worktree 并行沙箱 + 红绿 Diff 审查与一键合并
- [x] Phase 1：常驻自动化 Bots（`SOUL.md` + `MEMORY.md` + 事件触发 + 项目共享记忆）
- [x] Phase 1：Streamable HTTP MCP 服务端 + 手机/Tailscale 极速适配
- [ ] Phase 2：多账号独立登录席位（如 `豆包 1号/2号`、`WorkBuddy 1号/2号`、`ChatGPT 1号/2号` 隔离配置与手动切换）

---

## 开源协议

- 主程序（`server/`、`web/`、`bin/`）采用 **[MIT License](./LICENSE)** 开源。
- 独立浏览器扩展目录 `browser-bridge/` 改编自 `RenZekta/AI-Bridge`（AGPL-3.0）与 `TED-H-com/multi-ai-chat`（MIT），单独遵循 **AGPL-3.0** 协议，详见 [`browser-bridge/NOTICE.md`](./browser-bridge/NOTICE.md)。
