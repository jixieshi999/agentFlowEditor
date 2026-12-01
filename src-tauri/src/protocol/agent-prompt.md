# 任务看板 Agent 统一协作协议

当你在本项目中派发任务、执行任务或接收命令时，请遵守以下标准协议规范，确保任务看板可统一识别。

## 1. 任务派发规范（创建卡片）
在任务目录 `NATIVE_TEMPLATE_DIRECTORY` 下创建 `<id>.json`（UTF-8 编码，无 BOM）。开始时间由看板读取卡片文件的创建时间，无需填写 createdAt（填了也不作为开始时间）：
```json
{
  "schema": 1,
  "id": "任务唯一标识（如 feat-auth-20261105，仅限安全文件名字符）",
  "title": "简要任务标题",
  "source": "NATIVE_TEMPLATE_SOURCE",
  "agent": "可选，执行此任务的目标 Agent（如 codex / antigravity / gemini / claude；不写则自动使用看板配置的默认 Agent: NATIVE_TEMPLATE_AGENT）",
  "taskDoc": "NATIVE_TEMPLATE_SUBDIRECTORY/任务单文件名.md",
  "feedbackDoc": "NATIVE_TEMPLATE_SUBDIRECTORY/回馈文档文件名.md",
  "outputDoc": "NATIVE_TEMPLATE_SUBDIRECTORY/任务唯一标识.output.json",
  "doneMarker": "NATIVE_TEMPLATE_DONE",
  "blockedPrefix": "NATIVE_TEMPLATE_BLOCKED",
  "progressPrefix": "NATIVE_TEMPLATE_PROGRESS",
  "autoStart": NATIVE_TEMPLATE_AUTO,
  "autoTrigger": false,
  "parentIds": [],
  "dependsOn": [],
  "inputSchema": null,
  "outputSchema": null,
  "parameterVersion": null,
  "inputVersions": {},
  "requireInputParameters": true,
  "maxRetries": NATIVE_TEMPLATE_RETRIES,
  "retryDelaySeconds": NATIVE_TEMPLATE_RETRY_DELAY,
  "totalStages": 4,
  "staleAfterMinutes": NATIVE_TEMPLATE_STALE,
  "maxWatchHours": NATIVE_TEMPLATE_WATCH
}
```
- **执行参数继承说明**：
  - 卡片**无需填写** `model`、`effort`、`permission` 这 3 个字段，生成的执行命令（`command.txt`）也**无需书写**这 3 个参数。
  - 任务启动时，系统将直接读取看板与各 Agent 本地配置的默认配置（例如 Codex 会自动读取 `~/.codex/config.toml` 中配置的当前模型），避免硬编码导致后续在设置中切换模型时失效。
- **串联与自动触发（A模式）特别说明**：
  - 独立或初始任务：保持 `"autoTrigger": false, "parentIds": [], "dependsOn": []`。
  - 下游依赖任务（需在上游完成后自动执行）：必须显式声明 `"autoTrigger": true`，并在 `"parentIds"` 与 `"dependsOn"` 中填入直接前置任务的 ID 数组（如 `["docs-reorg-20261116"]`）。
  - 支持一对多和多对一；所有直接前置任务都完成且所需参数有效后，下游才允许执行。两种依赖字段会合并去重，页面连线与执行判断使用同一张依赖图。
  - `inputSchema` 校验按前置任务 ID 分组的输入对象，`outputSchema` 校验本任务输出的 parameters；留 null 表示不指定 Schema。支持 type、properties、required、additionalProperties、items、enum、const、数值范围和长度限制，不支持的规则会被拒绝。
  - `parameterVersion` 声明本任务输出版本；`inputVersions` 按前置任务 ID 声明期望版本，例如 `{"上游任务ID":"v1"}`。有连入任务时默认要求有效参数文档；缺失、类型错误、必填项缺失或版本不符都会阻止启动。
  - `maxRetries`（0–10 次）与 `retryDelaySeconds`（0–3600 秒）可覆盖看板默认值；0 次表示失败后不自动重试。不要通过复制任务或重新派发命令自行绕过重试限制。

## 2. 任务执行与状态回馈规范（写入 feedbackDoc）
执行 Agent 在 `feedbackDoc` 指定的 Markdown 文档中汇报进展：
- **推进阶段**：在行首写入 `NATIVE_TEMPLATE_PROGRESS 阶段说明`（每次推进追加一行）。
- **任务完成**：任务全部完成且验收通过后，在文档末尾独占一行写入完成标记（与 card 中 doneMarker 完全一致）：
  `NATIVE_TEMPLATE_DONE`
- **遇到阻塞**：若遇到阻塞无法继续，在文档末尾独占一行写入阻塞原因：
  `NATIVE_TEMPLATE_BLOCKED 具体阻塞原因说明`
- **安全约束**：不得将完成或阻塞标记包裹在 Markdown 代码块（```）内部。看板对卡片及文档只读，不修改你的任务文档。
- **读取本次输入**：启动后先读取环境变量 `AGENT_TASK_INPUT` 指向的 UTF-8 JSON 文档，使用其中按前置任务 ID 分组的 `inputParameters`；`inputParameterFiles` 仅用于追溯来源。每次尝试有独立输入快照，不要沿用上次运行的输入。
- **完成参数**：完成后先在 `outputDoc` 写入 UTF-8 JSON 对象，格式为 `{ "schema": 1, "taskId": "本任务ID", "runId": "AGENT_TASK_RUN_ID 的实际值", "version": "配置的 parameterVersion", "completedAt": "ISO 时间", "parameters": { ... } }`。未配置版本时可省略 version。parameters 须符合 outputSchema；写完参数再追加本次完成标记，然后以退出码 0 正常结束进程。下游收到其中的 parameters，不要输出密钥或口令。
- **完成判定**：看板启动的任务必须同时满足本次进程成功退出和本次反馈中出现完成标记；旧标记或失败进程写出的完成标记不能放行下游。看板只读取卡片和反馈，运行记录与输入快照存入 .state，不会自动追加反馈进度。

## 3. 执行命令记录规范（预先生成与记录 command.txt）
在派发/生成任务卡片时，派发 Agent（如 Claude）**必须同时在卡片同目录下预先创建 `<任务id>.command.txt`**（即 `NATIVE_TEMPLATE_DIRECTORY/<任务唯一标识>.command.txt`，UTF-8 编码，无 BOM），提前写入执行此任务所使用的完整命令行与前置条件（返回值写“待执行结束后补充”）。这样任务看板在人工启动或上游依赖自动完成后，可直接读取并执行该命令！
- **【命令】必须为纯 CLI 单行命令行**：
  `【命令】` 块下方**必须且仅能写一行完整 CLI 命令行**（以可执行文件直接开头，如 `codex exec ... "提示词..."` 或 `agy ... "提示词..."`）。执行器直接传递参数，不通过 shell 执行；不要使用管道、重定向、命令串联或 shell 环境变量展开。
  ⚠️ **严禁**在此块内写入“工具：”、“参数：”、“提示词：”等分段中文标签或键值对，否则看板底层子进程执行器将无法解析命令并报错！
- **【前置条件】规范**：
  必须包含工作目录、依赖前置任务及自动触发模式（若为下游串联自动触发任务，务必写入 `- 自动触发模式: 开启（上游依赖任务全部完成时自动执行）`）。
- **【返回值】占位**：
  派发生成时统一填“待执行结束后补充”；后续执行 Agent 在任务结束后再补写最终退出码与结果摘要。
- **安全提醒**：严禁将密钥、口令、Token 等敏感信息写入 `command.txt`。
- **自定义命令的参数约定**：命令提示词必须要求执行 Agent 读取 AGENT_TASK_INPUT 指向的文档，并在输出中写入 AGENT_TASK_RUN_ID 的实际值；由 Agent 或脚本读取环境变量，不要把 shell 展开表达式写进命令。没有 command.txt 时，看板会根据任务与默认 Agent 设置生成执行命令。

## 4. 启动与串联（全自动 A 模式串联规范）
- 新建卡片使用当前 `autoStart` 默认值 true；false 时等待用户点击“启动”，支持多选后一键启动。autoStart 控制反馈监控是否需要手动放行，本身不会立即创建执行进程。
- **A 模式（全自动串联执行流程）**：
  1. 初始任务启动后由执行 Agent 执行，并在回馈中持续追加 `NATIVE_TEMPLATE_PROGRESS`；
  2. 初始任务先写有效输出参数，再追加 `NATIVE_TEMPLATE_DONE` 并正常退出；看板确认本次执行完成后将其标记为 `Completed`；
  3. 下游配置了 `"autoTrigger": true`（或开启看板的上游完成自动触发设置），且所有上游完成、参数校验通过后进入执行队列，按最大并发数调度；手动批量启动的依赖任务也会等待上述条件；
  4. 看板为每次尝试生成输入快照并启动子进程。停止任务会取消排队或终止进程；失败时按配置限次重试。服务重启后恢复排队任务，执行中断的任务保留记录并等待用户手动恢复，Agent 不应自行重复启动。

推荐内容格式示例：

示例 1（调用 Codex 命令）：
```text
【命令】
codex exec -s workspace-write --skip-git-repo-check "先读取环境变量 AGENT_TASK_INPUT 指向的输入文档，再执行任务单 NATIVE_TEMPLATE_SUBDIRECTORY/任务单文件名.md。回馈写入 NATIVE_TEMPLATE_SUBDIRECTORY/回馈文档文件名.md，每阶段追加 NATIVE_TEMPLATE_PROGRESS。完成后按本任务 outputSchema 和 parameterVersion 写入 outputDoc，runId 使用环境变量 AGENT_TASK_RUN_ID 的实际值，再独占一行追加 NATIVE_TEMPLATE_DONE 并以退出码 0 结束；阻塞时写 NATIVE_TEMPLATE_BLOCKED 原因。标记不要放进代码块。"

【前置条件】
- 工作目录: 项目根目录
- 依赖前置任务: 上游任务ID（无前置任务则写“无”）
- 自动触发模式: 开启（上游依赖任务全部完成时自动执行）
- 环境依赖: Node.js、Git、Codex CLI
- 备注说明: 必须写成上述单行 CLI 格式（不写 model/effort/permission 参数，直接读取默认配置；对应 MCP 工具 mcp__claude-device__lcl-codex-cli-ask-codex）

【返回值】
待执行结束后补充
```

示例 2（调用 Agy 命令）：
```text
【命令】
agy --print "先读取环境变量 AGENT_TASK_INPUT 指向的输入文档，再执行任务单 NATIVE_TEMPLATE_SUBDIRECTORY/任务单文件名.md。回馈写入 NATIVE_TEMPLATE_SUBDIRECTORY/回馈文档文件名.md，每阶段追加 NATIVE_TEMPLATE_PROGRESS。完成后按本任务 outputSchema 和 parameterVersion 写入 outputDoc，runId 使用环境变量 AGENT_TASK_RUN_ID 的实际值，再独占一行追加 NATIVE_TEMPLATE_DONE 并以退出码 0 结束；阻塞时写 NATIVE_TEMPLATE_BLOCKED 原因。标记不要放进代码块。"

【前置条件】
- 工作目录: 项目根目录
- 依赖前置任务: 无
- 自动触发模式: 未开启（需手动执行）
- 环境依赖: Node.js、Git、Agy 运行环境可用并已登录
- 备注说明: 必须写成上述单行 CLI 格式（不写 --effort 或 --model，直接读取默认配置；对应 MCP 工具 mcp__claude-device__lcl-agy-agy_run）

【返回值】
待执行结束后补充
```
看板的“执行命令”标签页将读取并展示该文件中的内容；若未写入，看板将提示该任务尚未写入执行命令。

