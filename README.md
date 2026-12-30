# AgentDesk V2

> **纯本地、零付费 API 的极简 AI 干活工作台**  
> 默认单兵直出（豆包 / WorkBuddy 本地 CLI）+ 按需外挂国外免费大脑（ChatGPT / Claude / Gemini / Grok 浏览器扩展桥），集成中途插话微调、自动验证门禁、零额度附件与项目切片、Office 在线可读预览、SSE 实时流式终端、Git Diff 审查、双人赛马与 8 工具远程 MCP。

---

## 核心能力

- **默认单兵直出 + 中途插话微调（零群聊刷屏）**：
  - 每个任务绑定一位主力国内干将（**豆包** ACP 热池或 **WorkBuddy** stream-json 热池），顶栏一键切换干将与模型，直接动手改代码、跑脚本、生成文档。
  - 执行中途可随时输入补充要求点击 **`⚡ 插话微调`**，干净中止旧进程并保留已完成改动继续推进。
- **按需外脑智囊（`💡 问外脑`）+ 零额度资料解析**：
  - 4 位免费国外网页大脑（ChatGPT / Claude / Gemini / Grok）通过本地 Edge 扩展桥接入，**开机严格默认断电且锁死纯只读对话模式**，平时零打扰、零后台唤醒。
  - 点击 **`💡 问外脑`** 时，自动本地零额度解析聊天上传的 `.pptx/.docx/.xlsx/.pdf`/代码附件，并按当前提问关键词对项目目录做相关性切片（可选一键附带当前工作区 Git Diff）；外脑回复下方提供 **`⚡ 交给 [主力干将] 落地`**。
  - 扩展桥支持断连缓存捞回：即使生成过程中 WebSocket 瞬断，重连后自动补发网页端已生成内容，不丢后缀、不浪费免费额度。
- **右侧三栏工作台（文件与预览 / 改动与门禁 / 终端）**：
  - **Office 在线可读预览**：右侧画布直接在线渲染 `.docx`（含真实内嵌截图）、`.pptx`（逐页大纲与备注）、`.xlsx`（Markdown 表格），手机端也能直接验收文档报告。
  - **改动与自动验证门禁**：支持配置项目级 `verifyCommand`（如 `npm test` / `pytest`）；主力干将改完文件后自动运行验证门禁并在气泡底部直观亮牌（`✅ 门禁通过` / `❌ 门禁失败` + `🔧 让它修好`）。同时支持查看当前工作区未提交改动与独立 Git Worktree 沙箱的红绿 Unified Diff、行级批注返工与一键合并。
  - **SSE 实时流式项目终端（仅限本机回环）**：内置流式命令输出、进程树停止防残留、自动识别 `localhost:PORT` 预览链接胶囊，报错时支持一键交给主力干将修复。
- **免费双人赛马（`🏁 双人赛马`）**：
  - 需要方案对比时，一键让豆包与 WorkBuddy 在两个隔离 Git Worktree 沙箱中并发实现同一目标，自动跑验证门禁；若已有国外大脑通电则由外脑客观评判，否则自动按客观实测规则（门禁通过 > 有效改动 > 交付速度）判定赢家（绝不让选手自评），一键合并胜者并清理败者沙箱。
- **统一项目规则与 WorkBuddy 直连签到**：
  - 每个项目维护一份统一项目规则记忆（安全存储于 Hub 内部数据目录，不污染用户 Git 仓库），支持桌面端、移动端与 MCP 读写追加，自动注入每轮对话。
  - 内置 WorkBuddy 每日积分直连 API 查询与一键领取（免启动桌面客户端、幂等防重复）。
- **液态玻璃极简界面 & 生产级稳定性**：
  - 支持「冷玉通透」浅色 /「曜石暗夜」深色双主题、3 种表面材质（液态玻璃 / 轻柔磨砂 / 纯净实体）与 4 套强调色一键秒切，适配桌面端与移动端抽屉布局。
  - 内置重启孤儿任务自动回收、会话级纠偏互斥锁、按本轮真实改动触发验证门禁、前端 64KB 终端环形缓冲与 40ms 批量合并渲染、大 Diff 渐进加载与防双击重发保护。
- **手机远程访问 & 8 工具 Streamable HTTP MCP**：
  - 支持局域网 / Tailscale 手机响应式访问（Brotli/Gzip 压缩 + PIN 口令 + Cookie + CSRF 校验）。
  - 提供精简实用的 8 工具远程 MCP 端点（`/mcp`，Bearer Token 鉴权）：`hub_status`、`hub_read_messages`、`hub_send_message`、`hub_list_files`、`hub_project_rules`、`hub_checkin`、`hub_worktrees`、`hub_worktree_diff`，以及本地 stdio 桥（`bin/mcp-stdio.mjs`）。

---

## 前置准备

1. **基础环境**
   - Windows 10 / 11（原生文件夹选择器与桌面通知针对 Windows 优化）
   - [Node.js 22+](https://nodejs.org/)（使用内置 `node:sqlite`）
   - [Git](https://git-scm.com/)（用于工作区 Diff、Git Worktree 沙箱与双人赛马）
2. **国内主力干将 CLI（至少安装 1 个并完成官方登录）**
   - **豆包 CLI**（`doubao`）与/或 **WorkBuddy CLI**（`codebuddy`），安装后在终端完成官方账号登录即可。
3. **国外免费网页大脑（可选）**
   - 打开 Edge 浏览器，进入 `edge://extensions`，开启「开发人员模式」；
   - 点击「加载解压缩的扩展」，选择本仓库中的 `browser-bridge` 目录；
   - 在 Edge 打开并登录对应免费网页，填入 AgentDesk「设置 → 国外网页扩展桥」中的本机 Bridge Token。
   - **防风控护栏**：每次重启服务自动将 4 个国外 AI 复位为断电状态，并提供按需「出口 IP 纯净度检测」与高危 IP 拦截开关。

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

### 访问与验证
- **本机访问**：打开 `http://127.0.0.1:3220`（本机回环直连免口令）。
- **手机 / 远程访问**：通过局域网或 Tailscale 地址访问 `:3220`，输入本机「设置 → 手机 / MCP 联动」中的随机 **PIN 口令** 即可登录。
- **类型检查与单元测试**：
  ```powershell
  npm run typecheck
  $env:HUB_DISABLE_OS_NOTIFY='1'; $env:HUB_DISABLE_PREWARM='1'
  npm test
  ```

---

## 隐私与安全声明

- **纯本地运行**：SQLite 数据库、配置、PIN、MCP/Bridge Token、项目规则记忆与上传附件均保存在仓库外部的本地数据目录，绝不会随代码提交。
- **严格权限边界**：流式终端执行、本机文件打开、系统目录选择器与开机自启仅允许本机回环（`directLoopback`）请求；远程访问受 PIN + HttpOnly Cookie + CSRF 保护；`.docx` 内嵌图片预览严格校验文件名白名单与目录边界且不落临时文件。
- **绝不触碰第三方凭据**：绝不读取 `~/.claude`、`~/.codex`、`~/.gemini` 等凭据目录，绝不后台自动唤醒或探测任何国外 AI。
- **MCP 最小权限**：`/mcp` 端点严格受 Bearer Token 保护，仅支持向单个已通电国内干将下发任务，禁止远程开启国外 AI 电源或删除本地文件。

---

## Roadmap

- [x] V2：极简三栏工作台、默认单兵直出、执行中途插话微调、自动验证门禁
- [x] V2：聊天附件零额度自动解析、关键词优先项目切片、扩展桥断连缓存捞回
- [x] V2：右侧 Office（含 `.docx` 内嵌图片）在线预览、SSE 实时流式终端、主工作区 Diff + Git Worktree 沙箱 + 免费双人赛马
- [x] V2：统一项目规则记忆、WorkBuddy 直连签到、8 工具 Streamable HTTP MCP
- [x] V2：液态玻璃 / 轻柔磨砂视觉重构、生产级并发/抗崩/流式性能加固（102 项自动化测试通过）
- [ ] V3（归档规划）：同平台多账号独立隔离席位（如 `豆包 1/2 号`、`WorkBuddy 1/2 号`）与额度状态面板

---

## 开源协议

- 主程序（`server/`、`web/`、`bin/`）采用 **[MIT License](./LICENSE)** 开源。
- 独立浏览器扩展目录 `browser-bridge/` 改编自 `RenZekta/AI-Bridge`（AGPL-3.0）与 `TED-H-com/multi-ai-chat`（MIT），单独遵循 **AGPL-3.0** 协议，详见 [`browser-bridge/NOTICE.md`](./browser-bridge/NOTICE.md)。
