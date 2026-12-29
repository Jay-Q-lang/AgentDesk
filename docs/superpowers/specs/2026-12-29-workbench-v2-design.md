# AgentDesk V2「零付费极简干活工作台」重构设计文档

> 日期：2026-12-29  
> 适用仓库：`D:\work\openclaw-hub\hub`  
> 策略选择：**方案 B — 前后端一刀切物理大删除 + 极简干活工作台重构**（用户已确认）

---

## 1. 背景与核心目标（Intent & Why）

### 为什么改
当前 AgentDesk 虽然在底层已经具备国内 CLI 热池、Git Worktree 沙箱与验证门禁、零额度 Office/PDF 解析、截图取证和 `.docx` 编译等硬核能力，但外层长期沿着「QQ 多 AI 群聊 + 主理人审批流 + 常驻 Bots 巡检」演化，导致实际连续使用两天后出现明显劝退：
1. **群聊仪式感反客为主**：默认自由并发刷屏、主理人四阶段自我审批太慢（常见豆包派单给豆包、豆包审豆包）、中途只能一刀切停止而无法纠偏。
2. **界面过载成驾驶舱**：4 套割裂的记事系统（群公告、任务账本、对话记忆、项目共享记忆 + Bot SOUL/MEMORY）、右侧 5 个 Tab、每条消息下 7~8 个小按钮、付费不可用的 TRAE 常驻占位。
3. **关键实用断层**：聊天框直接上传的 Office/PDF 未走本地解析（国外大脑只收到一行死路径）、右侧画布无法直接预览 `.docx/.pptx/.xlsx`、内置终端为阻塞一次性命令无实时流式日志和 dev-server 预览链接、大文件夹按 12,000 字一刀切截断、扩展桥掉线时无法捞回网页里已生成的回复。

### 本期（第一期）目标
把 AgentDesk 从「多 AI 群聊/辩论台」物理重构为 **Orca 范式的「零付费极简干活工作台」**：
- **默认单兵直出**：选好项目目录，直接 1v1 让当前主力干将（豆包或 WorkBuddy）零废话干活，支持**执行中途随时插话微调**，干完后如有配置验证门禁则自动跑门禁并直观亮牌。
- **国外免费大脑降格为按需外挂智囊**：平时零打扰不刷屏；用户点 `💡 问外脑` 时自动把聊天上传的附件与项目相关摘要零额度喂过去，外脑回答下方一键 `⚡ 交给干将落地`。
- **前后端物理大瘦身**：彻底删除群聊大厅、多轮辩论、主理人四阶段编排、常驻 Bots/建议收件箱、心跳主动弹窗/任务账本、AI 语音润色、TRAE 付费席位等全部前后端代码与无用表。
- **补齐 4 个真·实用断层**：聊天附件自动零额度解析、右侧 Office（含 `.docx` 内嵌图片）在线可读预览、SSE 实时流式项目终端（自动识别 `localhost:PORT` 预览链接）、大文件夹按提问关键词优先切片 + 扩展桥断连缓存捞回。

### 非目标（Non-Goals）与反目标（Anti-Goals）
- **非目标（留给第二期单独设计）**：同平台多账号隔离席位（豆包 1/2 号、WorkBuddy 1/2 号、多浏览器 Profile）及额度/限流仪表盘；旧版二进制 `.doc/.xls/.ppt` 转换与扫描 PDF OCR；Word 复杂封面/OMML 数学公式排版引擎；浏览器内直接编辑保存源码（本期保持只读预览 + 交给干将改）。
- **反目标（即使技术可行也严禁出现）**：
  - 任何后台定时自动唤醒国内或国外 AI 的机制（零后台噪音、零偷跑免费额度）。
  - 恢复多 AI 默认并发刷屏或自我审批多轮废话。
  - 在任何地方引入付费 API、调用 `claude`/`codex`/`gemini`/`agy` CLI 或读取其本地凭据目录。

---

## 2. 不可违背的安全与产品硬约束（Hard Constraints）

1. **零付费路线**：仅使用本机已登录免费国内 CLI（`doubao`、`workbuddy`）与本机 Edge 浏览器扩展桥复用的免费国外网页会话（`gemini`、`grok`、`claude`、`chatgpt`）。
2. **国外 AI 开机断电铁律**：`normalizeBootConfig` 每次启动必须将全部 4 个国外 AI 复位为 `power: "off"` 且锁死 `capability: "chat_only"`；任何自动化逻辑严禁探测、预热或自动开启国外 AI。
3. **本机回环权限边界**：流式终端执行、本机文件打开（`open-host`）、系统目录选择框、开机自启开关仅允许 `directLoopback` 本机请求；远程 Tailscale / 手机端访问仍受 PIN + 会话 Cookie + CSRF 校验保护。
4. **老数据无损迁移**：保留用户现有真实项目（如 `http -> E:\AI\Test`）、历史对话和消息记录，不粗暴删除整个 `hub.sqlite3`；顺手清理已删除的 4 个 `test-cases` 僵尸测试项目及其测试会话。
5. **无感内置工具链不变**：本地 Office/PDF 解析、截图取证、`build-docx` 编译与交付物硬校验继续作为底层透明能力运行，不在 UI 堆砌开关与面板。

---

## 3. 备选方案对比与决策（Approaches）

| 方案 | 核心做法 | 权衡 |
| :--- | :--- | :--- |
| 方案 A：仅重构前端 + 补断层，后端旧模块静音保留 | 界面去群聊化、补 4 断层，但保留 `bots`/`heartbeat`/`moderator`/`orchestrator`/`polish`/`trae` 后端代码与路由 | 上线快、改动小，但后端长期滞留大量无用代码与冗余数据表，维护心智和开源整洁度差 |
| **方案 B：前后端一刀切物理大删除 + 极简工作台重构（已选定）** | 在补齐 4 个实用断层与重构极简三栏工作台的同时，**物理删除**全部群聊/辩论/主理人审批/Bots/心跳/账本/润色/TRAE 前后端文件、路由、事件、类型、冗余表与对应旧测试 | 代码库彻底轻盈、概念模型从数据库到 UI 完全统一、后续开源与迭代零包袱；代价是一次性改造面较大，需同步精简 MCP 工具清单并做安全 SQLite 迁移 |
| 方案 C：仅做前端界面换皮，不动后端断层 | 只删减 UI 按钮、切单兵默认模式 | 治标不治本，附件瞎、Office 不能预览、终端傻等转圈等核心痛点依旧劝退 |

用户明确选择 **方案 B**。

---

## 4. 物理删除清单（前后端一刀切）

### 4.1 后端物理删除文件
- `server/bots.ts`
- `server/botSuggestions.ts`
- `server/heartbeat.ts`
- `server/moderator.ts`
- `server/orchestrator.ts`
- `server/polish.ts`
- `server/adapters/trae.ts`

### 4.2 前端物理删除文件
- `web/src/components/BotsModal.tsx`
- `web/src/components/BotSuggestionsPanel.tsx`
- `web/src/components/chat/BriefingCard.tsx`
- `web/src/components/chat/OrchestrationCard.tsx`
- `web/src/components/chat/MentionMenu.tsx`
- `web/public/brands/trae.svg`（可选一并移除未引用资源）

### 4.3 对应删除的旧测试文件
- `tests/bots.test.ts`
- `tests/botSuggestions.test.ts`
- `tests/moderator.test.ts`
- `tests/orchestrator.test.ts`
- `tests/ledgerPolishBriefing.test.ts`

### 4.4 配置、类型、数据库与路由清理

1. **Agent 席位收敛（`server/config.ts`, `server/types.ts`, `server/adapters/index.ts`）**：
   - `DOMESTIC_AGENTS = ["doubao", "workbuddy"]`（物理移除 `trae`）。
   - `FOREIGN_LOCKED_AGENTS = ["claude", "chatgpt", "gemini", "grok"]`。
   - `ALL_AGENT_IDS = ["doubao", "workbuddy", "chatgpt", "claude", "gemini", "grok"]`。
   - `normalizeBootConfig` 兼容读取历史 `config.json` 时忽略已删除字段（如 `agents.trae`、`polishEngine`、`polishMode`、`orchestration`），首次写回自动清理干净。
2. **SQLite 无损迁移（`server/db.ts`）**：
   - 迁移顺序（幂等执行，启动时跑一次，通过 `meta` 表 `v2_migrated = "1"` 防重复）：
     1. 若旧 `memories` 表存在且非空，将其 `content` 按去重追加进默认工作目录或关联项目目录的 `PROJECT_MEMORY.md`（前缀标注 `<!-- migrated from v1 memories -->`），确保老规矩不丢失。
     2. 若存在 `id = 'hall'` 且有用户消息，将其转为普通临时会话（`is_hall = 0, kind = 'quick', title = '历史协作记录'`）；若无消息则删除。不再调用 `seedHall()` 自动创建大厅。
     3. 旧 `conversations.kind` 规范化为 `'task' | 'quick'`（有 `project_id` 为 `'task'`，否则为 `'quick'`；原 `'dm'` 统一归入 `'quick'`，并把其 `dm_agent_id` 如果是国内干将则写入新列 `primary_worker`）。
     4. 新增列 `conversations.primary_worker TEXT NOT NULL DEFAULT 'doubao'`，并新增列 `messages.verify_gate_json TEXT`（用于挂载自动验证门禁结果）。
     5. 执行 `DROP TABLE IF EXISTS ledger_tasks; DROP TABLE IF EXISTS orchestrations; DROP TABLE IF EXISTS hall_archives; DROP TABLE IF EXISTS memories;`。
     6. 清理磁盘遗留目录说明：保留现有 `uploads/`、`project-memories/`、`runs/`、`races.json` 不破坏；老 `data/hub/bots/` 目录不再读写（不自动删用户磁盘目录，仅代码彻底解耦）。
   - 一次性清理本机 `D:\work\openclaw-hub\data\hub\hub.sqlite3` 中 `work_dir LIKE '%test-cases%'` 的 4 个僵尸测试项目及对应 4 个测试会话（保留 `http` 与其余真实会话）。
3. **删除废弃 HTTP 路由（`server/index.ts`）**：
   - 移除：`/api/bots*`、`/api/bot-suggestions*`、`/api/ledger*`、`/api/briefing*`、`/api/polish`、`/api/memories*`、`/api/workspace/open-trae`、`/api/hall/*`、`/api/conversations/:id/moderator/*`、`/api/conversations/:id/orchestrate*`、`/api/conversations/:id/branch`、`/api/conversations/:id/split`、`/api/conversations/:id/peer-review`、`/api/conversations/:id/board`、`/api/conversations/:id/heartbeat`、`/api/conversations/:id/mute`、`/api/conversations/dm/:agentId`、旧同步 `/api/conversations/:id/terminal/run`（由流式终端路由替代）。
4. **删除废弃 SSE 事件（`server/types.ts`, `server/events.ts`）**：
   - 移除 `moderator.status`、`orchestration.upsert`、`ledger.changed`、`briefing.updated`、`bots.changed`、`bot.suggestion.upsert`。
   - 新增：`terminal.output`、`terminal.state`。
5. **精简 `server/checkin.ts`**：
   - 仅保留直连稳过的 WorkBuddy 签到查询与一键领取（`GET /api/checkin/status`、`POST /api/checkin/claim`）；物理删除 `runAllCheckins`、豆包/TRAE 网页签到分支、`detectTraeBinary`、`openDirInTrae`，并移除扩展桥里仅用于签到的 `bridge:checkin` 分支。
6. **精简远程 MCP 工具面（`server/mcp.ts`，继续保持 Streamable HTTP 兼容 Muse）**：
   - 收敛为 **8 个干净实用的只读/直达工具**：
     1. `hub_status`：在线国内干将、国外网页桥状态、项目列表与最近会话列表。
     2. `hub_read_messages`：读取指定会话消息（缺省取最近活跃会话，不再硬编码 `'hall'`）。
     3. `hub_send_message`：直接向指定单个国内干将下发任务或指令（缺省用该会话 `primaryWorker`，严禁群发或自动开国外电源）。
     4. `hub_list_files`：查看会话附件与项目目录最近修改文件。
     5. `hub_project_rules`：读取或追加/更新指定项目目录的统一 `PROJECT_MEMORY.md`。
     6. `hub_checkin`：查询或领取 WorkBuddy 每日积分。
     7. `hub_worktrees`：查看项目 Git 状态与沙箱分支列表。
     8. `hub_worktree_diff`：查看指定沙箱红绿 Unified Diff。

---

## 5. V2 核心工作流与 5 项实用升级详细设计

### 5.1 默认单兵直出 + 自动验证门禁 + 中途插话微调

#### A. 会话模型与单兵直出（`server/chatEngine.ts`, `server/db.ts`）
- 每个会话绑定 `primaryWorker: "doubao" | "workbuddy"`（新建会话默认取当前已通电的第一个国内干将，优先 `doubao`，可在顶栏随时切换 `PATCH /api/conversations/:id { primaryWorker }`）。
- `POST /api/conversations/:id/messages` 默认仅派发给 **1 位执行者**：
  - 若请求显式传 `targetAgentId`（例如前端点击 `💡 问外脑` 传入 `"gemini"`），则严格仅发给该 1 位（若为国外大脑，强制 `capability = "chat_only"`）。
  - 否则若用户输入以 `@Gemini`/`@Grok`/`@Claude`/`@ChatGPT`/`@豆包`/`@WorkBuddy` 开头，仍支持作为极客快捷方式定向发给这 1 位（若断电则给出清晰提示）。
  - 否则默认仅发给 `conv.primaryWorker`（若 `primaryWorker` 未通电，自动回退到另一位已通电国内干将；若国内全断电则返回明确提示）。**彻底消除默认群发刷屏。**
- 重写 `buildContextPrompt` 的人设前缀：从「你在一个实时多 AI 群聊中」改为 **「你是 AgentDesk 本地干活工作台中的主力工程师（工作目录：`${conv.workDir}`），直接针对用户目标高效执行并给出简洁结果，不要寒暄或写冗长模板」**；外脑则定位为 **「你是受邀协助的外部技术/方案顾问（纯只读分析模式），直接结合附带资料给出清晰、可落地的建议」**。
- 统一记忆注入：移除旧 `memories` 表和 `conv.board` 注入，统一读取 `projectMemory.read(conv.workDir)`（若非空，注入 `【项目规则与历史经验】` 节，上限 2500 字）。

#### B. 干活完成自动跑验证门禁（零主理人审批废话）
- 当 `primaryWorker` 在 `work_chat` 模式下完成一轮且 `status === "done"`：
  - 若所属项目配置了 `verifyCommand`（`projects.verify_command`）**且**本轮检测到有真实文件新增/修改（`recordedTurnFiles.size > 0` 或 Git 工作区为 dirty）：
  - 后端自动调用 `runShellCommand(conv.workDir, verifyCommand, 90_000)`，将结果 `{ command, passed, exitCode, durationMs, output }` 持久化到该条消息的 `verifyGate` 字段并广播 `message.upsert`。
  - 气泡底部直接展示紧凑门禁胶囊：`✅ 门禁通过 · node test.js (220ms)` 或 `❌ 门禁失败 (可展开日志 + [🔧 让它修好] 一键追问)`。
  - 若任务未改任何文件（纯问答），不无故触发验证门禁，不浪费时间。

#### C. 执行中途插话微调（`POST /api/conversations/:id/steer`）
- 场景：干将正在干活（当前会话存在 `status === "running"` 的助手消息），用户发现跑偏或想补充约束（如“别动样式，只改逻辑”）。
- 流程：
  1. 前端 Composer 在有运行中消息时**保持可输入**，发送按钮变为 **`⚡ 插话微调`**，旁边留紧凑 **`■ 停止`** 按钮。
  2. `POST /api/conversations/:id/steer`（请求体 `{ text, attachmentIds? }`）：
     - 查找该会话当前所有 `status === "running"` 的消息，记录被中断的 `agentId` 与其已产出的截断摘要（最多 600 字），调用 `chatEngine.stopMessage(msg.id)` 中止旧子进程并确保状态落盘为 `"stopped"`。
     - 插入用户新消息（`isInterject: true`）并绑定本次新附件。
     - 立刻为同一 `agentId` 启动新一轮 `executeAgentTurn`，在 `extraInstruction` 中注入：
       `【中途纠偏指令】你上一轮任务执行到一半被用户打断并补充了最新要求。请保留工作目录中已完成的正确改动，结合刚才的进展与用户最新要求直接继续推进，不要推倒重做。`
  3. 并发安全：若调用 `steer` 时原消息恰好已结束，直接降级为正常 `sendUserMessage`，不报错。

---

### 5.2 按需外脑智囊（`💡 问外脑`）+ 聊天附件零额度解析 + 关键词优先切片 + 断连捞回

#### A. 聊天附件零额度自动解析（修复 `chatEngine.ts` 核心断层）
- 在 `server/contextPack.ts` 新增带 mtime 缓存的 `parseUploadedAttachments(attachmentPaths: string[], opts?: { totalMaxChars?: number; perFileMaxChars?: number })`：
  - 默认预算：`totalMaxChars = 10_000`、`perFileMaxChars = 5_000`。
  - 对每个上传文件调用 `parseLocalFile(p, { maxChars: perFileMaxChars })`：
    - `.pptx` / `.docx` / `.xlsx` / `.pdf` / 文本与代码文件：直接提取正文/表格/PPT 备注，注入 `【用户本次上传附件内容（本地零额度解析）】`。
    - 图片文件（`.png/.jpg/.webp/.gif`）：对国内 CLI 保留本地路径供其视觉/工具读取；对国外网页大脑，明确注明 `[图片附件: xxx.png（本机文件，网页会话无法直读像素，如涉及图中内容请以文字描述补充）]`，避免模型幻觉编造。
    - 超过预算或解析告警时保留清晰截断/告警提示。
  - 上传接口 `POST /api/conversations/:id/upload` 同步返回轻量解析元数据 `parseMeta?: { parsed: boolean; chars: number; kind: ParsedDocKind; warning?: string }`（不阻塞大文件，只做快速解析或 25MB 上限跳过），前端在附件 Chip 上显示小绿点提示 `已解析 3.2k 字`，用户心里有底。

#### B. 大文件夹按提问关键词优先切片（`server/contextPack.ts`）
- `buildContextPack(workDir, opts)` 与 `getAutoContextForTurn(...)` 新增 `query?: string` 参数。
- 实现轻量的零依赖相关性打分 `scoreFileForQuery(file, query)`：
  - 从 `query` 提取关键词：英文/数字标识符（长度 >= 2）、文件名/扩展名引用（如 `calc_profit.js`、`.pptx`）、中文 2~4 字词片（去常见虚词）。
  - 优先给路径/文件名命中的文件加高分；对富文档（`.pptx/.docx/.xlsx/.pdf`）保留基础加权；当单文件正文超过 `perFileMaxChars` 时，若存在命中关键词的段落/幻灯片（如 `## Slide 18` 或命中行附近窗口），优先截取命中片段而非只保留文件开头前 4500 字！
  - 在 `totalChars` 上限（保持 `12,000` 字保护免费额度）内按相关性排序装配，其余未装入文件仍列于文件清单中，让 AI 知道它们存在。

#### C. 扩展桥断连缓存捞回（`browser-bridge/background.js`）
- 在 `background.js` 维护 `completedResponses` 内存 Map（`reqId -> { provider, text, model, finishedAt }`，最多存 16 条，TTL 90 秒）：
  - 当标签页 `content.js` 推送流式更新或最终 `done` 时，即使当前 WebSocket 处于断开重连中，也在 `background.js` 持续更新最新文本缓存。
  - 当 WebSocket 重连并完成 `bridge:hello` 握手后，立即遍历 `completedResponses`：把未成功送达的已完成回复（或仍在进行中的最新快照）补发给 `BrowserBridgeHub`。
  - `BrowserBridgeHub` 收到对应 `reqId` 的迟到 `done`（只要还没超时中止）即正常完成该请求；且前端在扩展断连期间把等待提示明确写成“扩展桥重连中，正尝试同步网页回复…”，减少无谓重试浪费额度。

#### D. 「💡 问外脑」与「⚡ 交给干将落地」前端闭环
- 输入框工具栏放一颗简洁按钮 `💡 问外脑`：
  - 点开浮层列出 4 个国外大脑（显示在线/待开网页/已断电状态；未通电的右侧直接提供快捷跳电源开关）。
  - 选定在线外脑后，本次发送走 `targetAgentId = brainId`（自动携带当前已解析的聊天附件 + 项目相关摘要；可选一键勾选“附带当前 Git Diff”）。
  - 外脑回复气泡底部固定提供醒目主按钮 **`⚡ 交给 豆包/WorkBuddy 落地`**（文案动态显示当前 `primaryWorker` 名称），点一下直接把外脑建议整理成可执行指令发给 `primaryWorker` 开始改文件/跑脚本。

---

### 5.3 右侧 Office 在线可读预览（含 `.docx` 内嵌图片）

- **新增后端接口**（`server/index.ts`, `server/artifacts.ts`）：
  1. `GET /api/artifacts/:id/preview`：
     - 复用现有鉴权与严格文件路径边界校验。
     - 支持 `.docx` / `.pptx` / `.xlsx`：
       - 调用 `parseLocalFile(art.path, { maxChars: 120_000 })` 得到结构化 Markdown 文本（保留标题、PPT 逐页与演讲者备注、Excel Markdown 表格）。
       - **`.docx` 增强**：用 `ZipReader` 解析 `word/document.xml` 与 `word/_rels/document.xml.rels`，提取嵌入的图片引用（`word/media/*.png|jpg|jpeg|webp|gif`），在 Markdown 正文对应位置插入标准图片语法 `![图](/api/artifacts/${art.id}/media/${encodeURIComponent(fileName)})`（并支持回退到文末画廊展示）。
       - 返回 `{ kind, name, markdown, mediaCount, truncated, warning }`。
  2. `GET /api/artifacts/:id/media/:name`：
     - 严格校验 `name` 仅含安全文件名字符（无 `/`、`\`、`..`）且后缀为图片白名单（`png/jpg/jpeg/webp/gif`）；从该 `.docx` Zip 中流式读取 `word/media/<name>` 返回对应 `Content-Type`（单图上限 15MB，不落临时文件）。
- **前端 `ArtifactCanvas.tsx`**：
  - 点开 `.docx` / `.pptx` / `.xlsx` 时不再显示灰盒子！直接调用 `/api/artifacts/:id/preview` 并用现有 `MarkdownView` 渲染清晰大纲、表格与 `.docx` 真实内嵌截图；顶部保留 `本机打开`（桌面回环）与 `下载` 按钮。手机端也能一秒验收 AI 生成的 Word 实验报告！

---

### 5.4 真·流式项目终端（SSE 实时日志 + `localhost` 预览识别）

- **新增模块 `server/terminal.ts`（`TerminalManager`）**：
  - 每个会话最多维持 1 个运行中终端任务（重新启动新命令前自动 `killProcessTree` 停掉旧进程），全局在服务退出时统一清理所有子进程树。
  - `start(conversationId, cwd, command)`：
    - 使用 `spawn("cmd.exe", ["/d", "/s", "/c", command], { cwd, windowsHide: true })`（非 Windows 回退 `sh -c`），合并读取 `stdout` 与 `stderr`。
    - 维护单会话环形文本缓冲（上限 64 KB，超长丢弃最早行），按 ~80ms 节流批量向 `EventBus` 发布 `terminal.output` 事件，避免高频刷屏卡死浏览器。
    - 实时正则扫描输出中的本机监听 URL（`https?://(?:localhost|127\.0\.0\.1|\[::1\]):\d+(?:/[^\s"'<>]*)?`），首次/更新捕获后写入 `detectedUrls: string[]` 随 `terminal.state` 推送。
    - 进程结束时发布 `terminal.state`（含 `status: "exited" | "stopped" | "error"`、`exitCode`、`durationMs`）。
  - `stop(conversationId)`：调用 `killProcessTree(child.pid)` 强制终结整棵进程树（避免 `npm run dev` 留下僵尸子进程占端口）。
  - `getSnapshot(conversationId)`：返回当前状态、命令、完整环形缓冲日志、`detectedUrls`、`exitCode`。
- **HTTP 路由（`server/index.ts`，全部严格要求 `directLoopback` 本机回环 + 鉴权 + CSRF）**：
  - `GET /api/conversations/:id/terminal`
  - `POST /api/conversations/:id/terminal/start` (`{ command }`)
  - `POST /api/conversations/:id/terminal/stop`
- **前端 `ProjectTerminal.tsx`（独立为右侧「终端」Tab）**：
  - 顶部快捷命令胶囊（`git status`、`npm test`、`npm run dev`、`pytest` 等）+ 命令输入框 + `运行` / `■ 停止` 按钮 + `清空` 按钮。
  - 一旦检测到 `detectedUrls`，顶部立刻高亮显示可点击预览胶囊 **`🌐 打开预览 http://localhost:xxxx`**（新标签打开）。
  - 黑色等宽实时滚动日志区（自动贴底、向上滚动暂停贴底）。
  - 非零退出时出现 **`🔧 交给干将修这个报错`** 按钮，直接把命令与尾部报错日志发给 `primaryWorker`。
  - 远程手机端访问时显示清晰提示「终端执行出于安全仅限电脑本机使用」，不暴露无效输入框。

---

### 5.5 极简三栏界面重构（UI Architecture）

1. **左侧栏 `Sidebar.tsx`（桌面约 232px，移动端抽屉）**：
   - 顶栏：`AgentDesk` 标题 + `+ 新任务` 按钮 + 搜索过滤框。
   - **项目区**：按文件夹分组（`+ 添加项目` 弹出系统目录选择）；每个项目标题行右侧提供 `📝 规则`（打开项目规则抽屉/弹窗编辑 `PROJECT_MEMORY.md`）、`+`（在该项目下新建任务）、`···`（改目录/删除项目）。
   - **临时会话区**：未绑定项目的快捷会话列表。
   - 底部：仅保留 `设置` 按钮 + 本地/Tailscale 状态指示点（删除 `Bots` 入口、删除大厅、删除 1v1 头像墙）。
2. **顶部栏 `TopBar.tsx`（48px）**：
   - 左侧：折叠侧栏 + 可点击重命名的任务标题 + 可点击切换的目录胶囊。
   - 右侧：
     - **主力干将 + 模型切换胶囊**：直接显示 `[豆包图标] 豆包 · model ▾`（下拉一层即可在 `豆包` / `WorkBuddy` 之间切换本会话主力干将，或切换其模型与思考深度，不再需要钻进电源弹窗）。
     - `⚡ 电源` 按钮（打开精简后的 `PowerPopover`）。
     - 右侧工作区开关按钮。
   - 删除：主理人头像选择器、开新枝按钮、重叠成员头像堆。
3. **中间执行流 `ChatArea.tsx` + `Composer.tsx`**：
   - **空态欢迎卡**：极简 3 个直达引导（绑定项目文件夹、拖入文档直接提问、点右侧看文件与 Diff），不再展示“早报卡/群聊介绍”。
   - **消息气泡 `MessageBubble.tsx`**：
     - 保留 WorkBuddy `<tool_calls:...>` 清洗、Markdown 渲染、附件预览 Chip、可折叠执行轨迹/思考过程、自动验证门禁胶囊。
     - 底部默认仅展示 **2~3 个高频操作**：普通干将消息为 `复制`、`重试`、`···`（内含 `引用`、`记为项目规则`）；国外外脑消息额外突出显示 **`⚡ 交给 [主力干将] 落地`**。
   - **底部输入框 `Composer.tsx`**：
     - 顶部展示待发附件 Chip（含零额度解析字数徽标）、引用预览条、或外脑选中横幅（`💡 本次将向 Gemini 提问（纯只读外脑 · 自动附带已解析资料）` + 取消按钮）。
     - 1 行自动增高输入框（占位符：`直接交给 豆包 干活，或点下方「问外脑」…`；运行中变为 `输入纠偏或补充要求，按回车直接插话微调…`）。
     - 底部精简工具栏：`[📎 附件]` `[/ 技能]` `[💡 问外脑]` `[🏁 双人赛马]`（右侧：`[🎤 语音]`（仅浏览器支持时显示）+ 主操作按钮 `发送` / 运行中切换为 `⚡ 插话微调` + `■ 停止`）。
     - 删除：`自由并发 / 主理人托管 / 双人赛马` 三态胶囊条、`润色 ▾` 下拉按钮、`@ 成员` 按钮、独立全屏长文弹窗改留极简放大图标。
4. **右侧工作区 `RightWorkspace.tsx`（3 个 Tab）**：
   - 顶部保留多标签预览条（`工作区` + 已打开的预览文件标签 + 全屏 Portal + 关闭）。
   - 3 个清晰 Tab：
     1. **`文件与预览`**：项目文件树 + 对话产物/上传列表（点击任意文件含 Office 直接打开 `ArtifactCanvas` 预览）+ `📝 编辑项目规则` 快捷入口。
     2. **`改动与门禁`**：`WorktreeReviewPanel`（常驻 `🛡️ 项目自动验证门禁` + Git 状态 + 沙箱 Diff/行级批注/返工/一键合并；非 Git 目录给出简洁提示与一键 `初始化 Git 仓库`）。
     3. **`终端`**：`ProjectTerminal`（实时流式终端 + `localhost` 预览链接 + 一键交干将修报错）。
5. **精简 `PowerPopover.tsx` 与 `SettingsModal.tsx`**：
   - `PowerPopover`：国内干将（仅 `豆包`、`WorkBuddy`）+ 国外免费网页桥（4 个大脑，开机全关）+ 出口 IP 检测与高危护栏 + 诚实的 `🎁 领 WorkBuddy 今日积分`。
   - `SettingsModal`：5 个 Tab（`AI 成员与模型`、`国外网页扩展桥`、`项目规则与技能`、`手机 / MCP 联动`、`工作区与外观`），彻底移除编排、润色、心跳配置项。

---

## 6. 留给实施阶段自主决定的细节（Left to the Builder）

以下实现细节由实施者结合代码上下文自行把握，无需再返问用户：
- 具体的 Tailwind 间距/配色微调与暗黑模式对比度细节（沿用现有 CSS 变量体系，保证亮/暗模式均高可读）。
- `ProjectTerminal` 环形缓冲节流毫秒数与滚动贴底阈值。
- `contextPack` 关键词分词权重公式的具体系数（通过单元测试覆盖多文件 + 长 PPT 尾部关键词命中场景即可）。
- `server/db.ts` 迁移函数中对历史可选列的向后兼容保留策略（SQLite 保留旧列忽略不读，或安全 `DROP TABLE` 废弃表）。
- `README.md` 随最终交付同步精简为 V2 工作台定位（不推送 GitHub，仅本地提交，等用户明确要求再 push）。

---

## 7. 验收标准（Definition of Done）

1. **物理清理彻底**：第 4 节所列 7 个后端文件、5 个前端组件、5 个旧测试文件全部从仓库删除，全仓库无死引用、无 `trae` / `Bots` / `Briefing` / `Orchestration` / `Polish` / `Moderator` / `Ledger` 残留入口。
2. **数据库安全无损**：启动后现有 `http`（`E:\AI\Test`）项目与用户真实历史会话完好可读；4 个 `test-cases` 僵尸测试项目已清理；旧 `memories` 不丢失。
3. **5 项核心实用能力全链路实测通过**：
   - 默认发送直接由单干将执行（无并发刷屏、无主理人审批）；有 `verifyCommand` 且改文件时自动出验证门禁徽标。
   - 运行中发送「插话微调」能干净中止旧进程并承接上下文续跑。
   - 聊天框上传 `.pptx/.docx/.xlsx/.pdf` 并点 `💡 问外脑` 时，外脑实际收到解析后的正文内容；点击外脑回答下「交给干将落地」直接派给主力干将执行。
   - 右侧画布可直接预览 `.docx`（含真实内嵌截图）、`.pptx`、`.xlsx`；移动端窄屏可读。
   - 右侧「终端」Tab 支持实时流式日志输出、`localhost:PORT` 预览链接识别、`停止` 杀进程树与报错一键交给干将修。
4. **工程质量门禁**：`tsc -p tsconfig.json --noEmit`、`tsc -p tsconfig.web.json --noEmit`、`vite build` 全部 0 错误；精简+新增后的全量单元测试 100% PASS；并在真实浏览器（桌面 `1440×900` + 手机 `390×844`）完成端到端实测验证，0 Console Error、0 4xx/5xx 报错。

---

## 8. 架构评审补充拍板（实施阶段最终锁定）

在 V2 正式落地联调前，架构评审补充确认并锁定以下 5 项实施契约：

1. **HTTP 路由与响应体精确锁定**：
   - 上传接口保持 `POST /api/conversations/:id/uploads`，返回 `201 { artifact, parseMeta?: UploadedParseMeta }`。
   - 流式终端路由（严格 `directLoopback` + 鉴权 + CSRF）统一包装返回 `{ snapshot: TerminalSnapshot }`：`GET /api/conversations/:id/terminal`、`POST .../terminal/start`（`{ command }`）、`POST .../terminal/stop`（`{}`）。
   - WorkBuddy 直连签到路由直接返回扁平对象：`GET /api/checkin/status` -> `WorkbuddyCheckinStatus`，`POST /api/checkin/claim`（`{}`）-> `WorkbuddyCheckinClaimResult`。
2. **统一项目规则存储边界与远程可编辑权限**：
   - 物理存储固定在 Hub 内部 `data/hub/project-memories/<sha1>.md`（经 `ProjectMemoryStore` 管理），**严禁向用户 Git 仓库写入 `PROJECT_MEMORY.md`**，确保工作区 Git 状态与自动验证门禁不被污染。
   - 放开已通过 PIN + CSRF 鉴权的移动端/远程客户端以及远程 MCP `hub_project_rules` 对白名单/已登记项目 `workDir` 的读/写/追加权限（`PUT /api/project-memory`、`POST /api/project-memory/append`），保留严格目录白名单校验与 32KB 容量上限。
3. **移除静默国内预浓缩 + 传输感知 Prompt 预算保护**：
   - 彻底移除 `prepareForeignBrainBriefIfNeeded` 与 `autoBriefBySig`；`💡 问外脑` 始终走确定性的本地零额度关键词优先切片（`buildContextPack` + `query`，同时覆盖 Office/PDF 文档与命中源码/文本文件），消除 10~30s 静默国内 CLI 等待与陈旧缓存覆盖风险。
   - 修复 `buildContextPrompt()` 尾部截断问题：按通道区分上限（国外 WebSocket 外脑 `36,000` 字、国内 CLI `20,000` 字），超预算时优先裁剪历史消息与目录切片，绝不丢弃用户最新提问、已解析上传附件或附带的 Git Diff。
4. **右侧「改动与门禁」支持主工作区未提交 Diff**：
   - 新增 `GET /api/conversations/:id/git-diff`（复用 `getWorktreeDiff(repoInfo.repoRoot, "HEAD")`），返回 `{ isGitRepo, repoRoot, branch, clean, files, totalAdditions, totalDeletions, rawDiff, truncated }`。
   - 右侧 Tab 2 在 `repoInfo.dirty` 时展示可点击的「📝 当前工作区未提交改动」卡片，直接复用红绿 Unified Diff 视图与行级批注返工（派发给当前 `primaryWorker`），同时在非 Git 目录中仍常驻显示「🛡️ 项目自动验证门禁」。
5. **双人赛马裁判策略（严禁选手自评）**：
   - `HorseRaceEngine.resolveJudge()` 移除 `config.orchestration` 依赖，严格按优先级选取裁判：(a) 请求显式传入的已通电 `judgeAgentId` → (b) 首位已手动通电的国外大脑（严禁自动唤醒断电外脑）→ (c) 返回 `null` 跳过大模型裁判，直接采用客观确定性打分规则（门禁通过 > 有效改动 > 交付速度），**绝不回退到参赛干将自己当裁判**。前端 `HorseRaceCard` 在 `judgeAgentId === null` 时清晰展示 `⚖️ 门禁与实测客观判定` 徽标。
