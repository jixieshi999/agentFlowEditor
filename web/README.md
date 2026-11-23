# AgentTaskBoard Web (H5 版)

[简体中文](README.md) | [English](README_EN.md)

基于 Node.js 原生 ES Modules 与 Server-Sent Events (SSE) 架构的轻量跨平台任务监控看板。

支持电脑大屏（看板/列表双视图）与移动端（手机/平板自适应触控卡片流、下拉刷新、抽屉详情、暗黑模式），零编译打包步骤，开箱秒开。

---

## 快速启动

### 1. 安装依赖
```bash
cd web
npm install
```

### 2. 启动服务
```bash
npm start
```
默认运行于：`http://localhost:3000`

若需指定端口、自定义工作目录或配置目录：
```bash
node server.js --port 8080 --workdir /path/to/doc-agent
```

---

## 核心特性

1. **轻量原生架构**：
   - 服务端：Node.js 原生 + Express，支持 SSE 实时推流广播。
   - 前端：原生 HTML5 + CSS 变量体系 + 原生 ES Modules，零 Webpack/Vite 打包，改动即生效。
2. **全端全平台跨平台支持**：
   - Windows、macOS、Linux 服务端部署。
   - 桌面浏览器（Chrome、Edge、Safari、Firefox）与移动设备（iOS Safari、Android Chrome、微信/飞书内置浏览器）自适应。
3. **双向业务兼容**：
   - 与桌面客户端（AgentTaskBoard.exe）完全互通：相同的任务卡片规范（Schema 1）、相同的回馈文档 Markdown 解析规则、互通的 `.state` 状态存储。
4. **实时热更新与多工作目录管理**：
   - 左侧上下滚动侧边栏，支持管理多个工作目录并记忆上次访问目录。
   - 原生系统文件夹选择器支持：点击直接弹出系统原生“选择文件夹”窗口，无需手动输入绝对路径。
   - 自定义目录别名（如“在线课堂”、“Codex任务”），直观标识与区分。
   - 智能防重复添加，并友好标识与处理在磁盘上不存在的目录。
   - 服务端监听文件变更，通过 SSE 毫秒级广播推流。
   - 移动端支持下拉刷新手势、抽屉式任务详情、大字体易触控按钮。
5. **暗黑与亮色沉浸模式**：
   - 支持一键切换暗黑模式与亮色模式，记忆用户偏好并自适应高对比色彩。
6. **高级 Agent 协议支持与任务卡片生成**：
   - 支持自定义 Agent 写入配置与读取配置。
   - 一键复制标准 Agent 派发 Prompt（支持中英双语实时切换）。
   - **两种卡片生成方式**：
     1. **外部 Agent 协作**：复制高级设置中的 Prompt 粘贴到外部 Agent（Claude / Cursor / Codex / Antigravity 等），通过自然语言指令生成卡片与需求单；
     2. **内置对话面板**：配置 Agent CLI 后，直接在顶部“💬 聊天”抽屉中勾选“同时生成任务卡片”，对话即生成任务。
   - 一键下载 `.agent-protocol.json` 机读协议。
7. **Bark 手机即时推送**：
   - 支持配置 Bark 服务器与设备 Key，状态变更（已完成/已阻塞/已停滞）自动推送。

---

## 运行自动化测试

```bash
npm test
```
使用 Node.js 原生测试运行器（`node:test`），测试覆盖卡片校验、回馈解析、状态机判定、设置存储与 E2E HTTP/SSE 推流。
