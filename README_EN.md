# AgentFlowEditor (AFE)

[English](README_EN.md) | [简体中文](README.md)

> **Visual AI Agent Workflow Orchestration & Real-Time Monitoring Board**  
> Built on native Node.js ES Modules and Server-Sent Events (SSE) architecture. Seamlessly connects multiple AI Agents (Codex, Antigravity, Gemini, Claude Code, and custom CLI tools), providing visual DAG canvas orchestration, automated dependency triggers, parameter passing, real-time status monitoring, and conversational task generation.

Optimized for both desktop ultra-wide displays (DAG Canvas, Kanban Cards, and Table views) and mobile touch interaction. Zero bundling or build step required—runs instantly out of the box.

---

## Interface Preview

| Task Flow Canvas (DAG Editor) | Task Detail Drawer |
| :---: | :---: |
| ![DAG Flow Canvas](docs/screens/01-canvas-dag.png) | ![Task Drawer](docs/screens/02-task-drawer.png) |

| Unified Agent Protocol & Settings | Chat-Driven Task Execution |
| :---: | :---: |
| ![Agent Protocol](docs/screens/03-settings-protocol.png) | ![Chat Mode](docs/screens/04-chat-agent.png) |

---

## Quick Start

### 1. Requirements
- Node.js >= 18.0.0
- npm

### 2. Install Dependencies & Launch
```bash
# Option 1: Start from the web directory
cd web
npm install
npm start

# Option 2: Windows quick double-click
Run start.bat
```
Default server URL: `http://localhost:3000`

### 3. Command Line Arguments
Custom port, monitoring workspace, and data storage directories are supported:
```bash
node web/server.js --port 8080 --workdir "C:\path\to\workspace" --data-dir "C:\path\to\data"
```

Arguments:
- `--port <number>`: Specifies HTTP listening port (defaults to 3000, or reads `PORT` environment variable).
- `--workdir <path>`: Specifies initial workspace directory to monitor.
- `--data-dir <path>`: Specifies directory where settings and state are stored (defaults to `%APPDATA%\AgentTaskBoard` on Windows or user home directory).

---

## Core Features

1. **Visual DAG Workflow Canvas (Flow Editor)**:
   - Dynamic topological level computation and smooth SVG bezier curves illustrating task dependency graphs.
   - Interactive drag-and-drop to establish or update parent-child relationships, featuring real-time circular dependency detection and prevention.
   - Smooth pan, zoom, fit-to-screen controls, and multi-card selection with date range filtering.
2. **Multi-Agent Ecosystem & CLI Auto-Detection**:
   - Out-of-the-box detection of popular CLI agents: Codex CLI, Antigravity (`agy`), Gemini CLI, Claude Code, and custom agents.
   - One-click missing agent installation via Windows Package Manager (`winget`) with single-use security confirmation tokens.
   - Unified parameter abstraction: Model selection, reasoning effort (low / medium / high / max), and security permission modes (ask / accept-edits / plan / auto). Unset parameters automatically inherit global board defaults.
3. **Automated Dependency Cascading & Parameter Contracts**:
   - Once all upstream prerequisite tasks succeed (detecting verified completion markers), downstream tasks automatically unlock and queue for execution.
   - Parameter Contract: Output parameters (`output.json`) from upstream tasks are validated against JSON Schemas and injected into downstream task execution snapshots.
4. **Scheduled & Delayed Execution**:
   - Delay presets (+5m, +15m, +30m, +1h, +2h, custom) and exact clock time scheduling (tonight 23:00, tomorrow 09:00, etc.).
   - Background timers automatically wake and trigger queued tasks when the scheduled time arrives.
5. **Conversational Task Creation (Chat to Task)**:
   - Conversational AI agent interface to translate user requirements into standard task cards, task specification documents, feedback documents, and pre-configured execution commands.
6. **Task Chain Template Library (Templates)**:
   - Select multi-task subgraphs on the canvas and save them as reusable workflow templates.
   - Batch instantiate templates with custom ID prefixes to dispatch standardized workflows in seconds.
7. **Lightweight Native Architecture**:
   - Backend: Native Node.js + Express, broadcasting file updates via lightweight SSE streaming.
   - Frontend: Native HTML5 + CSS Variables + ES Modules, zero Webpack/Vite build steps. Modifying files takes effect immediately upon reload.
   - Full bilingual support (English / 简体中文) with one-click live switching.
   - Responsive design with pull-to-refresh on mobile and Dark/Light theme switching.
8. **Three-Tier Security Architecture**:
   - Encrypted local access password with rate-limiting brute-force defense; binds to `127.0.0.1` by default.
   - `safe-exec` module strictly validates argument arrays and whitelists, neutralizing command injection vulnerabilities. Sensitive tokens are never written to disk or logs.

---

## Security Model: Access Password & Network Binding

To secure command execution (e.g. launching Agent CLIs, running winget installs, saving configurations), the application enforces three defense layers:

1. **Access Password & Authentication**:
   - On initial launch, a cryptographically secure random password is generated and stored locally in `settings.json`.
   - Settings API (`GET /api/settings`) automatically masks the password (`********`); plaintext passwords never leak into logs or cards.
   - Protected actions require session authentication (HttpOnly, SameSite=Strict cookies or `X-Access-Token` headers).
   - Login endpoint includes strict rate-limiting (5 consecutive failed attempts lock authentication for 30 seconds) to prevent brute-force attacks.
2. **Network Host Binding Isolation**:
   - By default, the HTTP service binds exclusively to loopback address `127.0.0.1`, rejecting inbound connections from the local network.
   - A dedicated toggle in Settings allows binding to `0.0.0.0` with clear visual security warnings; changes require an explicit server restart to take effect.
3. **Safe Command Execution Engine (`safe-exec.js`)**:
   - Strictly utilizes `child_process.spawn` with `shell: false`. Arguments are separated into strict arrays—string concatenation is completely banned.
   - Mandatory caller whitelist verification, banning control characters (`\x00-\x1f\x7f`) and newlines in arguments.
   - Automatically resolves Windows npm `.cmd` scripts to their authentic entrypoints and executes via `node.exe` directly, eliminating `cmd.exe` argument escape risks.
   - Output truncation guards and timeout trees prevent runaway processes, with GBK fallback decoding to eliminate terminal garbled text on Windows.

---

## Directory Structure & Card Protocol Specification

### How to Generate Agent Task Cards (Two Usage Methods)

In AgentFlowEditor, there are two standard ways to generate and schedule task cards:

#### Method 1: Generate via External Agent Collaboration (Recommended for Daily Development)
Ideal when you code and plan within external autonomous agents (such as Claude, Cursor, Codex CLI, Antigravity, ChatGPT, etc.):
1. **Copy Collaboration Protocol**: Open AgentFlowEditor, click top-right **⚙️ Settings -> Advanced (Agent Protocol)**, and click **"📋 Copy Agent Dispatch Prompt"**;
2. **Paste into External Agent Session**: Paste this prompt into your external Agent conversation or system instructions;
3. **Instruct with Natural Language**: Simply tell the agent in natural language:
   > "Use codex / agy / antigravity / claude to generate an agent task for implementing user login module"
4. **Ready on the Board**: The external Agent will strictly follow the protocol to generate `<id>.json` task card, `<id>.command.txt` preset command, and task requirement documents inside the workspace `tasks/` directory. Open or refresh AgentFlowEditor, and the new card will instantly appear on the board, ready for manual launch or automated DAG pipeline triggering!

#### Method 2: Generate via Built-in Chat Drawer (Out of the Box)
Ideal for one-stop chat planning and instant task creation directly inside the board:
1. **Configure Agent CLI**: Go to top-right **⚙️ Settings -> Agent CLI** to verify that your desired Agent (such as antigravity, codex, etc.) is detected or manually configured;
2. **Open Chat Drawer**: Click the **"💬 Chat"** button on the top toolbar to open the conversation drawer;
3. **Enable Card Generation**: Check **"Simultaneously generate task card (write to tasks/)"** at the bottom of the chat panel;
4. **Converse & Create**: Type your requirement in natural language (e.g., "Design an authentication service supporting OAuth2 and WeChat login"). As the Agent responds, it automatically solidifies the discussion into standard Schema 1 task cards and documentation inside `tasks/`, rendering on your board in real-time.

### Read/Write Boundary Contract
**The board maintains a read-only monitoring policy over external task cards (`<id>.json`) and feedback documents (`feedbackDoc`). External task data is never modified or deleted.**  
The board only records application-owned state (such as `.state/` inside the workspace or the configured data directory) when authenticated users trigger explicit actions.

### Workspace Directory Layout
```text
<WorkDirectory>/
  <TaskSubdir>/<id>.json           Created by dispatcher, READ-ONLY to board
  <TaskSubdir>/<id>.command.txt    Maintained by executor (CLI command), READ-ONLY display
  .state/<id>.json                Board-owned internal state, fully reconstructible
```

Dispatchers write a UTF-8 JSON card when assigning a task. When the executing Agent launches, it records the exact command invoked into `<id>.command.txt`, displayed read-only inside the task drawer. Newly added cards are automatically picked up on the next scan cycle.

### Card Specification Example (Schema 1)
```json
{
  "schema": 1,
  "id": "20261106-01-example",
  "title": "Refactor Task Monitoring Feature",
  "source": "codex",
  "model": "gpt-6.1-sol",
  "repoRoot": "C:\\projects\\example",
  "taskDoc": "tasks/task-spec.md",
  "feedbackDoc": "tasks/feedback.md",
  "doneMarker": "CODEX-DONE-EXAMPLE-20261106",
  "blockedPrefix": "CODEX-BLOCKED",
  "progressPrefix": "PROGRESS:",
  "totalStages": 4,
  "staleAfterMinutes": 30,
  "maxWatchHours": 30,
  "note": "Awaiting four feedback stages"
}
```

| Field | Required | Description & Default Value |
| --- | --- | --- |
| `schema` | Yes | Protocol version, currently integer `1` |
| `id` | Yes | Unique task identifier; also used as state filename; cannot contain illegal characters |
| `title` | Yes | Task title |
| `source` | Yes | Agent type: `codex`, `agy`, `claude`, `custom-agent`, `other` |
| `createdAt` | No | Optional; file creation timestamp is used by default |
| `feedbackDoc` | Yes | Path to feedback document (absolute or relative to `repoRoot`) |
| `doneMarker` | Yes | Exact single-line completion marker (evaluated outside code blocks) |
| `repoRoot` | No | Base directory for relative document paths; defaults to current workspace directory |
| `taskDoc` | No | Path to task requirement document |
| `model`, `note` | No | Optional model identifier and user note |
| `blockedPrefix` | No | Blocked line prefix, defaults to `CODEX-BLOCKED` |
| `progressPrefix` | No | Progress line prefix, defaults to `PROGRESS:` |
| `totalStages` | No | Positive integer for percentage completion calculation |
| `staleAfterMinutes` | No | Stale threshold in minutes (default 30) |
| `maxWatchHours` | No | Maximum watch hours before timeout (default 30) |

---

## Feedback Format & State Evaluation

The executing agent appends progress stages into the feedback document, culminating in the completion marker:
```text
PROGRESS: Requirements analysis completed
PROGRESS: Core logic implemented
CODEX-DONE-EXAMPLE-20261106
```

- Markers are recognized strictly outside Markdown code fences (``` or ~~~), trimmed of whitespace.
- Blocked lines match the prefix, extracting following text as the blocked reason.
- When multiple markers appear, the latest valid marker in the document takes precedence.

| Status | Evaluation Rule |
| --- | --- |
| **Waiting** | Feedback document does not exist yet |
| **Running** | Feedback document exists and was modified within `staleAfterMinutes` |
| **Stale** | Feedback document has not been updated beyond `staleAfterMinutes`; auto-recovers on new writes |
| **Completed** | Valid completion marker recognized outside code blocks |
| **Blocked** | Valid blocked marker recognized |
| **Timeout** | Task age exceeds `maxWatchHours` limit |
| **Stopped** | User manually paused monitoring in the dashboard |
| **Invalid** | Card JSON syntax error or missing required fields |

---

## Running Automated Tests

Run the full test suite from the repository root:
```bash
npm test --prefix web
```
Or inside the `web` directory:
```bash
cd web
npm test
```
Powered by Node.js native test runner (`node:test`):
- Card parsing and security validation (`card-parser.test.js`)
- Feedback Markdown parsing and completion extraction (`feedback-parser.test.js`)
- Task state machine evaluation (`task-evaluator.test.js`)
- Settings & multi-directory persistence (`settings-store.test.js`)
- System folder picker dialog integration (`folder-picker.test.js`)
- End-to-end HTTP API and real-time SSE streaming (`e2e-api.test.js`)
- Safe execution engine and command injection prevention (`safe-exec.test.js`)
- Access password, rate limiting, and network isolation (`auth-and-security.test.js`)
- Scheduled & delayed task execution pipeline (`schedule-tasks.test.js`)
