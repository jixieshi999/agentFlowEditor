# AgentTaskBoard Web (H5 Edition)

[English](README_EN.md) | [简体中文](README.md)

Lightweight cross-platform task monitoring board built on Node.js native ES Modules and Server-Sent Events (SSE) architecture.

Supports both desktop ultra-wide displays (Kanban Cards / Table views / Flow Canvas) and mobile devices (adaptive touch card streams, pull-to-refresh, task details drawer, dark/light theme switching). Zero build or compilation step required—instant launch out of the box.

---

## Quick Start

### 1. Install Dependencies
```bash
cd web
npm install
```

### 2. Launch Server
```bash
npm start
```
Default URL: `http://localhost:3000`

To customize port, workspace directory, or data directory:
```bash
node server.js --port 8080 --workdir /path/to/doc-agent
```

---

## Core Features

1. **Lightweight Native Architecture**:
   - Backend: Native Node.js + Express, real-time SSE streaming updates.
   - Frontend: Native HTML5 + CSS Variables + native ES Modules, zero Webpack/Vite dependencies.
2. **Cross-Platform Responsive Experience**:
   - Windows, macOS, Linux server hosting.
   - Adaptive layouts for desktop browsers (Chrome, Edge, Safari, Firefox) and mobile webviews.
   - Bilingual user interface (English & Simplified Chinese) with live switching.
3. **Two-Way Format Compatibility**:
   - Schema 1 task card specification, feedback markdown parsing rules, and `.state` directory storage.
4. **Real-time Hot-Reload & Multi-Directory Management**:
   - Sidebar directory manager with directory aliasing and native system folder picker.
   - SSE real-time state broadcasts upon file modifications.
   - Mobile touch interactions including swipe and pull-to-refresh gestures.
5. **Theme Switching**:
   - Dark mode & light mode with persistent preference.
6. **Agent Protocol & Task Card Generation**:
   - Automatic detection of local agent CLI installations and winget installation integration.
   - One-click copy for unified Agent collaboration protocol prompts (supports real-time English/Chinese preview).
   - **Two Task Card Creation Methods**:
     1. **External Agent Collaboration**: Copy the dispatch prompt from Advanced Settings, paste into your external Agent (Claude / Cursor / Codex / Antigravity, etc.), and instruct it with natural language to generate cards and requirements;
     2. **Built-in Chat Drawer**: Configure Agent CLI, open the top "💬 Chat" drawer, enable "Simultaneously generate task card", and converse to generate cards.
   - Machine-readable `.agent-protocol.json` export.
7. **Instant Mobile Push (Bark)**:
   - Configurable Bark notification endpoints for automated alerts upon status transitions (Completed / Blocked / Stale).

---

## Running Automated Tests

```bash
npm test
```
Runs the full test suite via Node.js native test runner (`node:test`).
