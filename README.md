# AgentFlowEditor (AFE)

[简体中文](README.md) | [English](README_EN.md)

> **AI Agent 可视化工作流编排与实时监控看板**  
> 基于 Node.js 原生 ES Modules 与 Server-Sent Events (SSE) 架构，实时连接多 Agent（Codex、Antigravity、Gemini、Claude 等），提供 DAG 画布编排、任务流依赖自动触发、状态监控与对话驱动执行。

支持桌面大屏（画布/看板/列表多视图）与移动端触控流卡片，零打包编译步骤，开箱即用。

---

## 界面预览

| 任务编排画布 (DAG Flow) | 任务详情抽屉 (Task Drawer) |
| :---: | :---: |
| ![DAG 编排画布](docs/screens/01-canvas-dag.png) | ![任务抽屉](docs/screens/02-task-drawer.png) |

| Agent 统一协议与配置 | 对话模式驱动任务执行 |
| :---: | :---: |
| ![Agent 协议](docs/screens/03-settings-protocol.png) | ![对话模式](docs/screens/04-chat-agent.png) |

---

## 快速启动

### 1. 环境要求
- Node.js >= 18.0.0
- npm

### 2. 安装依赖并启动
```bash
# 方式一：进入 web 目录启动
cd web
npm install
npm start

# 方式二：Windows 快捷双击
运行 start.bat
```
默认服务运行于：`http://localhost:3000`

### 3. 命令行参数启动
支持自定义端口、工作目录及数据目录：
```bash
node web/server.js --port 8080 --workdir "C:\path\to\workspace" --data-dir "C:\path\to\data"
```

参数说明：
- `--port <number>`：指定 HTTP 服务端口（默认 3000，或读取环境变量 `PORT`）。
- `--workdir <path>`：指定初始任务监控工作目录。
- `--data-dir <path>`：指定设置文件存储目录（默认使用 `%APPDATA%\AgentTaskBoard` 或用户主目录）。

---

## 核心特性

1. **可视化编排画布 (DAG Flow Editor)**：
   - 自动层级计算与 DAG 连线渲染，直观展现多任务依赖关系；
   - 拖拽卡片动态调整父子依赖关系，内置环路依赖实时检测与阻断保护；
   - 缩放与自适应屏幕布局，支持按日期范围筛选任务拓扑。
2. **多 Agent 生态与环境自动检测**：
   - 原生支持并自动检测系统中的 Agent CLI：Codex CLI、Antigravity (`agy`)、Gemini CLI、Claude Code 等；
   - 支持通过 winget 一键安装缺失的 CLI（具备二次弹窗与一次性确认令牌安全机制）；
   - 执行参数统一抽象：模型、推理强度（Effort）、安全权限（Permission）多档位映射；未指定时自动读取看板全局配置并注入。
3. **任务依赖自动流转与参数传递**：
   - 前置依赖任务全部完成（检测到完成标记）后，下游任务自动解锁并排队执行；
   - 参数契约规范：前置任务输出 JSON 自动作为后置任务的输入参数快照，保证执行确定性。
4. **对话驱动模式 (Chat to Task)**：
   - 沉浸式与 AI Agent 对话，一键基于自然语言需求生成标准卡片、任务单、回馈文档及预设执行命令。
5. **任务模板库 (Templates)**：
   - 圈选编排好的任务流，一键保存为复用模板；
   - 支持批量实例化模板，快速派发标准化工作流。
6. **轻量原生全端架构**：
   - 服务端：Node.js 原生 + Express，SSE 实时单向流广播文件变化；
   - 前端：原生 HTML5 + CSS 变量 + 原生 ES Modules，零 Webpack/Vite 依赖；
   - 完美适配桌面端大屏与移动端触控交互（支持下拉刷新、暗黑/亮色主题切换）。
7. **三层安全防护机制**：
   - 本地加密口令鉴权，防爆破限速保护；默认仅监听本机 `127.0.0.1`；
   - `safe-exec` 强制参数数组与白名单校验，彻底防范命令注入；严格不落盘任何密钥与敏感 Token。

---

## 安全机制：访问口令与监听范围

为保障执行类功能（如启动 Agent、安装依赖、写入自有状态）的安全，看板引入三层防护机制：

1. **访问口令与鉴权**：
   - 首次启动时自动生成足够强度的随机口令，保存在本地设置文件（`settings.json`）中。
   - 设置接口（`GET /api/settings`）对口令自动打码（`********`），日志与卡片中严禁出现明文口令。
   - 设置界面提供“查看口令”（需二次弹窗确认以防窥探）与“重置口令”功能。
   - 鉴权支持 HttpOnly、SameSite=Strict 会话 Cookie 与 Header 令牌校验；登录接口具备失败限速保护（短时间内连续失败 5 次自动锁定 30 秒），防止暴力破解。
2. **监听范围隔离**：
   - 默认情况下，服务仅监听 `127.0.0.1` 本机环回地址，拒绝外部局域网访问。
   - 设置中提供“允许局域网设备访问”开关（开启后监听 `0.0.0.0`），并带有醒目的红色安全风险警示；该选项保存后需重启看板服务方可生效。
3. **安全命令执行模块 (`safe-exec.js`)**：
   - 仅使用 `child_process.spawn` 并强制 `shell: false`，参数严格分离传递，禁止直接字符串拼接命令。
   - 强制调用方提供命令白名单校验，参数禁止换行和控制字符（`\x00-\x1f\x7f`），单参数长度与参数个数设有限额。
   - 对 Windows 下 npm CLI 的 `.cmd` 启动脚本，解析出真实入口脚本并通过 `node.exe` 直接运行，彻底避免 `cmd.exe` 参数转义与注入隐患。
   - 支持输出大小截断限制与超时强行终止整个子进程树，并自动回退 GBK 编码防止输出乱码。

---

## 工作目录与卡片协议

### 如何生成 Agent 任务卡片（两种使用方式）

在 AgentFlowEditor 中，生成并调度任务卡片有两种标准使用方式：

#### 方式一：通过外部 Agent 协作生成（推荐日常使用）
适用于你习惯在外部独立 Agent（如 Claude、Cursor、Codex CLI、Antigravity、ChatGPT 等）中编写代码和规划架构的场景：
1. **复制协作协议**：在 AgentFlowEditor 界面点击右上角 **⚙️ 设置 -> 高级设置 (Agent 协议)**，点击 **“📋 复制 Agent 派发 Prompt”**；
2. **粘贴到外部 Agent 会话**：在你的外部 Agent 聊天窗口（或 System Prompt）中粘贴该协议；
3. **自然语言直接派发**：直接用自然语言对 Agent 说：
   > “使用 codex / agy / antigravity / claude 生成一个关于实现用户登录模块的 agent 任务”
4. **自动就绪**：外部 Agent 会严格按照协议规范，在当前工作目录的 `tasks/` 目录下自动生成 `<id>.json` 任务卡片、`<id>.command.txt` 预置命令以及任务需求文档。此时打开或刷新 AgentFlowEditor 看板，新卡片将立刻出现在看板上，可一键点击“启动”或全自动串联执行！

#### 方式二：通过内置对话面板直接生成（开箱即用）
适用于在看板内一站式沟通并直接沉淀为任务单的场景：
1. **配置 Agent CLI**：在右上角 **⚙️ 设置 -> Agent CLI** 中确认所需 Agent（如 antigravity、codex 等）已正确检测或配置路径；
2. **打开聊天面板**：在顶部工具栏点击 **“💬 聊天 (Chat)”** 抽屉按钮；
3. **勾选生成卡片**：在聊天输入框底部勾选 **“同时生成任务卡片 (写入 tasks 目录)”**；
4. **对话生成任务**：用自然语言输入你的任务需求（例如：“请为我设计一个支持微信扫码登录的认证服务”），发送后 Agent 会一边在对话中回复分析，一边直接在工作目录的 `tasks/` 目录下固化生成标准的任务卡片与需求文档，并在看板上实时呈现。

### 只读与写入边界约定
**看板对外部派发方创建的任务卡片（`<id>.json`）与执行方维护的回馈文档（`feedbackDoc`）仍然保持只读监控，绝不随意篡改或删除外部任务数据。**
看板仅在通过受保护鉴权接口执行明确操作时，在应用自身拥有的状态目录（如工作目录下的 `.state/` 或指定的数据目录）中记录应用自有状态与配置数据。

### 目录结构
```text
<工作目录>/
  <任务子目录>/<id>.json           派发方维护，应用只读
  <任务子目录>/<id>.command.txt    执行方维护（调用命令文本），应用只读展示
  .state/<id>.json                应用自有状态，可重建
```

派发方每派一个任务，先写一张 UTF-8 JSON 卡片。执行 Agent 启动执行时，将调用自己时使用的命令写入同目录下的 `<id>.command.txt`，看板在任务详情“执行命令”标签页中只读展示。新增卡片在下一次扫描自动加入。

### 卡片规范示例 (Schema 1)
```json
{
  "schema": 1,
  "id": "20261106-01-example",
  "title": "任务监控看板功能改造",
  "source": "codex",
  "model": "gpt-6.1-sol",
  "repoRoot": "C:\\projects\\example",
  "taskDoc": "tasks/任务单.md",
  "feedbackDoc": "tasks/回馈.md",
  "doneMarker": "CODEX-DONE-EXAMPLE-20261106",
  "blockedPrefix": "CODEX-BLOCKED",
  "progressPrefix": "PROGRESS:",
  "totalStages": 4,
  "staleAfterMinutes": 30,
  "maxWatchHours": 30,
  "note": "等待四个阶段的回馈"
}
```

| 字段 | 必填 | 含义与缺省值 |
| --- | --- | --- |
| `schema` | 是 | 协议版本，目前仅支持整数 `1` |
| `id` | 是 | 唯一任务标识，也用作状态文件名；不能包含路径或非法设备名 |
| `title` | 是 | 任务名称 |
| `source` | 是 | `codex`、`agy`、`claude`、`custom-agent`、`other` |
| `createdAt` | 否 | 可选，开始时间直接读取卡片文件创建时间，无需填写；若填入也不作为开始时间 |
| `feedbackDoc` | 是 | 回馈文档路径，绝对路径或相对 `repoRoot` 路径 |
| `doneMarker` | 是 | 单行完成标记，必须整行匹配（代码块外） |
| `repoRoot` | 否 | 相对文档路径的根目录，缺省为配置的工作目录 |
| `taskDoc` | 否 | 任务单路径，解析规则同 `feedbackDoc` |
| `model`、`note` | 否 | 可选模型与备注 |
| `blockedPrefix` | 否 | 阻塞前缀，默认 `CODEX-BLOCKED` |
| `progressPrefix` | 否 | 进度前缀，默认 `PROGRESS:` |
| `totalStages` | 否 | 正整数，用于阶段百分比计算 |
| `staleAfterMinutes` | 否 | 停滞超时阈值（分钟，默认 30） |
| `maxWatchHours` | 否 | 最长监视时长（小时，默认 30） |

---

## 回馈格式与状态判定

执行方在指定回馈文档中按阶段追加进度，最后追加终态标记：
```text
PROGRESS: 需求分析完成
PROGRESS: 核心逻辑实现
CODEX-DONE-EXAMPLE-20261106
```

- 标记仅在 Markdown 代码块（``` 或 ~~~）之外识别，首尾去空格后整行匹配。
- 阻塞行以前缀匹配，冒号后文本提取为阻塞原因。
- 多个标记以文档末尾最后出现的有效标记为准。

| 状态 | 说明 |
| --- | --- |
| **待开始** | 回馈文档尚未创建 |
| **进行中** | 已能读取回馈文档，持续轮询更新进度 |
| **可能停滞** | 进行中文档最后修改时间超过 `staleAfterMinutes`，新写入后自动恢复 |
| **已完成** | 识别到有效完成标记 |
| **已阻塞** | 识别到有效阻塞标记 |
| **监视超时** | 超过 `maxWatchHours` 最长监视时长 |
| **已停止监视** | 用户主动在界面中暂停监视 |
| **卡片无效** | JSON 格式错误或缺少必填字段 |

---

## 运行自动化测试

在仓库根目录下运行：
```bash
npm test --prefix web
```
或进入 `web` 目录运行：
```bash
cd web
npm test
```
使用 Node.js 原生测试运行器（`node:test`），测试覆盖：
- 卡片解析与安全校验 (`card-parser.test.js`)
- 回馈 Markdown 解析与终态提取 (`feedback-parser.test.js`)
- 任务状态机评估 (`task-evaluator.test.js`)
- 设置与多目录持久化 (`settings-store.test.js`)
- 系统文件夹选择器导出 (`folder-picker.test.js`)
- 端到端 HTTP API 与 SSE 实时推流 (`e2e-api.test.js`)
- 安全命令执行与防注入验证 (`safe-exec.test.js`)
- 访问口令、限速防爆破与网络监听隔离验证 (`auth-and-security.test.js`)
