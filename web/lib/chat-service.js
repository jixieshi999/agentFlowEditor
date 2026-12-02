import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { safeExec } from './safe-exec.js';
import { buildCommand, getAgentParamMapping } from './agent-params.js';
import { supportsCodexModelEffort } from './codex-models.js';
import { validateTaskId, assertSafePathInside } from './template-store.js';
import { writeTaskCommandFile } from './command-writer.js';
import { buildProxyEnv } from './settings-store.js';
import { ChatStreamParser } from './chat-stream-parser.js';
import { runCodexAppServer } from './codex-app-server.js';

function appendStreamingCliFlags(agentId, args) {
  const lower = String(agentId || '').toLowerCase();
  if (lower === 'antigravity' || lower === 'agy') {
    if (!args.includes('--output-format')) {
      const idx = args.indexOf('--print');
      if (idx !== -1) args.splice(idx, 0, '--output-format', 'stream-json');
      else args.push('--output-format', 'stream-json');
    }
    return args;
  }
  if (lower === 'gemini') {
    if (!args.includes('--output-format')) {
      const idx = args.indexOf('--skip-trust');
      const alt = idx !== -1 ? idx : args.indexOf('-p');
      if (alt !== -1) args.splice(alt, 0, '--output-format', 'stream-json');
      else args.push('--output-format', 'stream-json');
    }
    return args;
  }
  if (lower === 'codex') {
    if (!args.includes('--json')) {
      const idx = args.indexOf('--skip-git-repo-check');
      if (idx !== -1) args.splice(idx + 1, 0, '--json');
      else args.splice(Math.max(0, args.length - 1), 0, '--json');
    }
  }
  return args;
}

export class ChatService {
  constructor(options = {}) {
    this.chatStore = options.chatStore;
    this.safeExecFn = options.safeExecFn || safeExec;
    this.appServerRunner = options.appServerRunner || runCodexAppServer;
    this.agentService = options.agentService;
    this.settingsStore = options.settingsStore;
    this.activeRuns = new Map(); // chatId -> { abortController, startTime, pendingConfirms }
  }

  isChatActive(chatId) {
    return this.activeRuns.has(chatId);
  }

  stopChat(chatId) {
    const run = this.activeRuns.get(chatId);
    if (!run) {
      return false;
    }
    try {
      if (run.pendingConfirms) {
        for (const pending of run.pendingConfirms.values()) {
          try { pending.reject(new Error('本次对话已停止')); } catch {}
        }
        run.pendingConfirms.clear();
      }
      if (run.abortController) {
        run.abortController.abort();
      }
      return true;
    } catch {
      this.activeRuns.delete(chatId);
      return false;
    }
  }

  confirmAction(chatId, payload = {}) {
    const run = this.activeRuns.get(chatId);
    const confirmId = payload?.confirmId;
    if (!run || !confirmId || !run.pendingConfirms?.has(confirmId)) {
      return false;
    }
    const pending = run.pendingConfirms.get(confirmId);
    run.pendingConfirms.delete(confirmId);
    pending.resolve(payload);
    return true;
  }

  /**
   * 发送对话消息并触发 Agent CLI 执行
   */
  async sendMessage(workDirectory, chatId, {
    content,
    agent: overrideAgent,
    model: overrideModel,
    effort: overrideEffort,
    permission: overridePermission,
    generateCard = false,
    autoTrigger = true,
    riskConfirmed = false,
    stream = false,
    onChunk = null,
    onConfirm = null,
    useAppServer = false,
    agyStallTimeoutMs = 25000
  }) {
    if (!content || typeof content !== 'string' || !content.trim()) {
      throw new Error('消息内容不能为空');
    }

    if (this.isChatActive(chatId)) {
      const err = new Error('该会话已有对话在进行中，请等待其完成或点击停止');
      err.status = 409;
      throw err;
    }

    const chat = this.chatStore.get(workDirectory, chatId);
    if (!chat) {
      throw new Error('未找到指定对话会话');
    }

    const cleanContent = content.trim();
    const abortController = new AbortController();
    const pendingConfirms = new Map();
    this.activeRuns.set(chatId, { abortController, startTime: Date.now(), pendingConfirms });
    let assistantMsg = null;
    let cardInfo = null;
    let contextMode = 'native';

    const requestUserConfirm = (payload) => {
      if (typeof onConfirm !== 'function') {
        return Promise.resolve({ decision: 'decline' });
      }
      const confirmId = crypto.randomUUID();
      return new Promise((resolve, reject) => {
        const onMasterAbort = () => {
          pendingConfirms.delete(confirmId);
          reject(new Error('本次对话已停止'));
        };
        if (abortController.signal.aborted) {
          reject(new Error('本次对话已停止'));
          return;
        }
        abortController.signal.addEventListener('abort', onMasterAbort, { once: true });
        pendingConfirms.set(confirmId, {
          resolve: (resp) => {
            abortController.signal.removeEventListener('abort', onMasterAbort);
            resolve(resp);
          },
          reject: (err) => {
            abortController.signal.removeEventListener('abort', onMasterAbort);
            reject(err);
          }
        });
        try {
          onConfirm({ confirmId, ...payload });
        } catch (err) {
          pendingConfirms.delete(confirmId);
          abortController.signal.removeEventListener('abort', onMasterAbort);
          reject(err);
        }
      });
    };

    try {
      // 1. 确定生效的执行参数与风控前置校验
      const agentId = overrideAgent || chat.meta.agent || 'antigravity';
      const model = overrideModel || chat.meta.model || null;
      let effort = (overrideEffort === undefined ? chat.meta.effort : overrideEffort) || null;
      if (agentId === 'codex' && !supportsCodexModelEffort(model, effort)) effort = null;
      const settings = this.settingsStore ? this.settingsStore.load() : {};
      const permission = overridePermission || chat.meta.permission || settings?.agentDefaults?.[agentId]?.permission || null;

      if (permission === 'auto' && !riskConfirmed && settings?.allowAutoApprovalDefault !== true) {
        const err = new Error('自动批准需要风险确认');
        err.status = 400;
        throw err;
      }

      // 2. 保存用户消息与更新会话元数据
      const userMsg = this.chatStore.appendMessage(workDirectory, chatId, {
        role: 'user',
        content: cleanContent
      });

      this.chatStore.updateMeta(workDirectory, chatId, {
        agent: agentId,
        model,
        effort,
        permission: overridePermission || chat.meta.permission || null,
        title: chat.meta.title === '新对话' ? cleanContent.slice(0, 30) : chat.meta.title
      });

      // 3. 构建历史上下文与原生会话判定
      const systemPrompt = (this.settingsStore && typeof this.settingsStore.generateAgentPrompt === 'function')
        ? this.settingsStore.generateAgentPrompt(settings, workDirectory)
        : '';

      const buildFallbackPrompt = () => {
        const validMessages = (chat.messages || []).filter(
          m => !m.content?.startsWith('执行出错:') && !m.content?.startsWith('❌')
        );
        const recentMessages = validMessages.slice(-6);
        if (recentMessages.length > 0) {
          const historyText = recentMessages
            .map(m => `${m.role === 'user' ? '用户' : '助手'}: ${m.content}`)
            .join('\n');
          return systemPrompt
            ? `[任务看板统一协作规范]\n${systemPrompt}\n\n[对话历史上下文]\n${historyText}\n\n[当前用户最新提问]\n${cleanContent}`
            : `[对话历史上下文]\n${historyText}\n\n[当前用户最新提问]\n${cleanContent}`;
        }
        return systemPrompt
          ? `[任务看板统一协作规范]\n${systemPrompt}\n\n[当前用户提问]\n${cleanContent}`
          : cleanContent;
      };

      const supportsNativeResume = ['antigravity', 'agy', 'gemini', 'codex'].includes(agentId.toLowerCase());
      const sessionAgent = chat.meta.cliSessionAgent || chat.meta.agent;
      const isAgentMatched = sessionAgent && sessionAgent.toLowerCase() === agentId.toLowerCase();
      let activeSessionId = (supportsNativeResume && isAgentMatched) ? chat.meta.cliSessionId : null;
      const hasPriorHistory = (chat.messages || []).some(
        m => !m.content?.startsWith('执行出错:') && !m.content?.startsWith('❌')
      );
      contextMode = (!activeSessionId && hasPriorHistory) ? 'history' : 'native';

      // 4. 获取 Agent CLI 配置与路径
      let agentConfig = { id: agentId, command: agentId };
      if (this.agentService) {
        const agents = typeof this.agentService.list === 'function'
          ? await this.agentService.list() : await this.agentService.detectAll();
        const detected = agents.find(a => a.id.toLowerCase() === agentId.toLowerCase());
        if (detected) {
          agentConfig = {
            id: detected.id,
            command: detected.command,
            customPath: detected.path || detected.customPath || null,
            installed: detected.installed
          };
        }
      }

      const mapping = getAgentParamMapping(agentId);
      let effectiveModel = model;
      let effectiveEffort = effort;
      let activePermission = permission;
      if (mapping) {
        if (effectiveEffort && mapping.effort?.[effectiveEffort]?.mapped === false) {
          effectiveEffort = undefined;
        }
        if (activePermission && mapping.permission?.[activePermission]?.mapped === false) {
          activePermission = undefined;
        }
        if (effectiveModel && typeof mapping.model !== 'function' && !mapping.model) {
          effectiveModel = undefined;
        }
      }

      const proxyEnv = {
        ...buildProxyEnv(settings),
        GEMINI_CLI_TRUST_WORKSPACE: 'true'
      };
      const timeoutMs = (settings.chatTimeoutSeconds ? Number(settings.chatTimeoutSeconds) : 600) * 1000;
      const streaming = Boolean(stream || typeof onChunk === 'function');
      const whitelistFor = (targetExecutable, commandBase) => [
        targetExecutable,
        commandBase,
        'agy', 'agy.exe', 'codex', 'codex.cmd', 'codex.exe',
        'gemini', 'gemini.cmd', 'claude', 'claude.cmd', 'node', 'node.exe'
      ];

      let isRetry = false;
      let replyContent = '';
      let resolvedSessionId = activeSessionId;
      let assistantTrace = null;
      const turnStartedAt = Date.now();

      while (true) {
        if (abortController.signal.aborted) {
          throw new Error('本次对话已停止');
        }

        const promptToSend = activeSessionId ? cleanContent : buildFallbackPrompt();
        const lowerAgent = agentId.toLowerCase();
        const built = buildCommand(agentConfig, {
          model: effectiveModel,
          effort: effectiveEffort,
          permission: activePermission
        }, promptToSend);

        const targetExecutable = built.command || built.executable || agentConfig.customPath || agentConfig.command;
        const commandBase = path.basename(targetExecutable);
        const whitelist = whitelistFor(targetExecutable, commandBase);

        // Codex 流式与交互确认模式：优先通过 `codex app-server --listen stdio://` 运行
        const canUseAppServer = lowerAgent === 'codex'
          && streaming
          && typeof this.appServerRunner === 'function'
          && (this.safeExecFn === safeExec || useAppServer);

        if (canUseAppServer) {
          const appRes = await this.appServerRunner({
            command: targetExecutable,
            whitelist,
            cwd: workDirectory,
            env: proxyEnv,
            model: effectiveModel,
            effort: effectiveEffort,
            permission: activePermission,
            prompt: promptToSend,
            sessionId: activeSessionId,
            timeoutMs,
            signal: abortController.signal,
            onChunk,
            onConfirm: onConfirm ? requestUserConfirm : null
          });

          if (appRes?.staleSession && !isRetry) {
            isRetry = true;
            activeSessionId = null;
            contextMode = 'history';
            this.chatStore.updateMeta(workDirectory, chatId, { cliSessionId: null, cliSessionAgent: null });
            if (typeof onChunk === 'function') {
              onChunk({ kind: 'status', text: '原 Codex 会话已过期，正在使用上下文重建会话...' });
            }
            continue;
          }

          replyContent = (appRes?.stdout || '').trim();
          resolvedSessionId = appRes?.sessionId || activeSessionId;
          assistantTrace = appRes?.trace || null;
          if (!replyContent) {
            throw new Error('codex 没有返回回复内容，请检查 CLI 登录和网络配置后重试');
          }
          break;
        }

        // 标准单次 CLI 执行路径（支持流式行推送与 headless ask 卡死升级确认）
        const args = [...built.args];
        if (activeSessionId) {
          if (lowerAgent === 'antigravity' || lowerAgent === 'agy') {
            const printIdx = args.indexOf('--print');
            if (printIdx !== -1) args.splice(printIdx, 0, '--conversation', activeSessionId);
            else args.splice(Math.max(0, args.length - 1), 0, '--conversation', activeSessionId);
          } else if (lowerAgent === 'gemini') {
            args.splice(Math.max(0, args.length - 1), 0, '--resume', activeSessionId);
          } else if (lowerAgent === 'codex') {
            const execIdx = args.indexOf('exec');
            if (execIdx !== -1) args.splice(execIdx + 1, 0, 'resume', activeSessionId);
            else args.unshift('resume', activeSessionId);
            const sIdx = args.indexOf('-s');
            if (sIdx !== -1) args.splice(sIdx, 2);
            const sbIdx = args.indexOf('--sandbox');
            if (sbIdx !== -1) args.splice(sbIdx, 2);
          }
        }
        if (streaming) {
          appendStreamingCliFlags(lowerAgent, args);
        }

        const parser = new ChatStreamParser(agentId);
        const attemptController = new AbortController();
        const relayAbort = () => attemptController.abort();
        abortController.signal.addEventListener('abort', relayAbort, { once: true });

        let stallTimer = null;
        let stallPrompted = false;
        let restartPermission = null;
        let abortError = null;
        let agyStallPromptPromise = null;

        const agyDelayMs = () => (agyStallTimeoutMs < 5000
          ? agyStallTimeoutMs
          : (parser.sawInit ? agyStallTimeoutMs : Math.max(agyStallTimeoutMs, 35000)));

        const armAgyStallWatch = () => {
          const isAgyAsk = (lowerAgent === 'antigravity' || lowerAgent === 'agy')
            && streaming
            && typeof onConfirm === 'function'
            && (!activePermission || activePermission === 'ask')
            && agyStallTimeoutMs > 0;
          if (!isAgyAsk || parser.sawResult || stallPrompted || agyStallPromptPromise) return;
          if (stallTimer) clearTimeout(stallTimer);
          stallTimer = setTimeout(() => {
            if (parser.sawResult || attemptController.signal.aborted || abortController.signal.aborted) return;
            stallPrompted = true;
            agyStallPromptPromise = requestUserConfirm({
              kind: 'escalation',
              agent: 'antigravity',
              title: 'Antigravity CLI 处于 ask 模式且暂无响应',
              detail: 'agy 当前运行在无头询问模式 (request-review)，若工具或文件修改需要确认则会在此暂停。您可以切换权限重试或继续等待：',
              options: [
                { id: 'accept-edits', label: '允许编辑并重试 (accept-edits)', style: 'primary' },
                { id: 'auto', label: '自动批准并重试 (auto)', style: 'danger' },
                { id: 'wait', label: '继续等待 60 秒', style: 'secondary' },
                { id: 'cancel', label: '中止本轮', style: 'danger' }
              ]
            }).then((resp) => {
              agyStallPromptPromise = null;
              const choice = resp?.decision || resp?.choice || 'wait';
              if (parser.sawResult || abortController.signal.aborted) return;
              if (choice === 'accept-edits' || choice === 'auto') {
                restartPermission = choice;
                if (typeof onChunk === 'function') {
                  onChunk({ kind: 'status', text: `正在切换为 ${choice} 权限重新执行...` });
                }
                attemptController.abort();
              } else if (choice === 'cancel') {
                abortError = new Error('用户取消了等待授权的对话');
                attemptController.abort();
              } else {
                stallPrompted = false;
                stallTimer = setTimeout(() => armAgyStallWatch(), agyStallTimeoutMs < 5000 ? agyStallTimeoutMs : 60000);
              }
            }).catch((err) => {
              agyStallPromptPromise = null;
              if (!abortController.signal.aborted) {
                abortError = err;
                attemptController.abort();
              }
            });
          }, agyDelayMs());
        };

        armAgyStallWatch();

        let execResult;
        try {
          execResult = await this.safeExecFn(targetExecutable, args, {
            cwd: workDirectory,
            env: proxyEnv,
            timeout: timeoutMs,
            idleTimeout: true,
            whitelist,
            signal: attemptController.signal,
            allowMultiline: true,
            maxArgLength: 131072,
            onChunk: streaming
              ? ({ stderr, text }) => {
                  const events = parser.feedLine(text, Boolean(stderr));
                  if (parser.sawResult) {
                    if (stallTimer) {
                      clearTimeout(stallTimer);
                      stallTimer = null;
                    }
                  } else if (!stallPrompted) {
                    armAgyStallWatch();
                  }
                  if (typeof onChunk === 'function') {
                    for (const ev of events) onChunk(ev);
                  }
                }
              : undefined
          });
        } catch (err) {
          if (restartPermission && !abortController.signal.aborted) {
            activePermission = restartPermission;
            continue;
          }
          if (abortError) throw abortError;
          throw err;
        } finally {
          if (stallTimer) clearTimeout(stallTimer);
          abortController.signal.removeEventListener('abort', relayAbort);
        }

        if (restartPermission && !abortController.signal.aborted) {
          activePermission = restartPermission;
          continue;
        }
        if (abortError) throw abortError;

        if (execResult.timedOut) {
          throw new Error(`Agent 调用超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`);
        }
        if (abortController.signal.aborted || execResult.aborted) {
          throw new Error('本次对话已停止');
        }
        if (execResult.exitCode !== 0) {
          const rawErr = (execResult.stderr || execResult.stdout || '').trim();
          const rawErrLower = rawErr.toLowerCase();
          const isResumeFailure = activeSessionId && !isRetry && (
            rawErrLower.includes('no rollout found') ||
            rawErrLower.includes('thread/resume failed') ||
            rawErrLower.includes('conversation not found') ||
            rawErrLower.includes('session not found') ||
            rawErrLower.includes('failed to resume') ||
            rawErrLower.includes('unexpected argument')
          );
          if (isResumeFailure) {
            isRetry = true;
            activeSessionId = null;
            contextMode = 'history';
            this.chatStore.updateMeta(workDirectory, chatId, { cliSessionId: null, cliSessionAgent: null });
            continue;
          }
          const errLines = rawErr.split(/[\r\n]+/).map(s => s.trim()).filter(Boolean);
          const significant = errLines.filter(l => !l.toLowerCase().startsWith('warning:'));
          const detail = (significant.length > 0 ? significant : errLines).slice(0, 2).join('; ');
          throw new Error(detail ? `${agentId} 执行失败（退出码 ${execResult.exitCode}）: ${detail}` : `${agentId} 执行失败（退出码 ${execResult.exitCode ?? '未知'}），请检查 CLI 登录、模型和网络配置`);
        }

        const decoded = parser.finalize(execResult.stdout || '', execResult.stderr || '', Date.now() - turnStartedAt);
        if (decoded.errorMessage && !decoded.text) {
          throw new Error(`${agentId} 返回错误: ${decoded.errorMessage}`);
        }
        replyContent = decoded.text;
        resolvedSessionId = decoded.sessionId || activeSessionId;
        assistantTrace = decoded.trace || null;

        if (!replyContent) {
          const rawErr = (execResult.stderr || '').trim();
          throw new Error(rawErr ? `${agentId} 没有返回回复内容: ${rawErr}` : `${agentId} 没有返回回复内容，请检查 CLI 登录和网络配置后重试`);
        }
        break;
      }

      if (resolvedSessionId) {
        this.chatStore.updateMeta(workDirectory, chatId, {
          cliSessionId: resolvedSessionId,
          cliSessionAgent: agentId
        });
      }

      // 保存助手消息
      assistantMsg = this.chatStore.appendMessage(workDirectory, chatId, {
        role: 'assistant',
        content: replyContent,
        contextMode,
        trace: assistantTrace
      });

      // 7. 若勾选“同时生成任务卡片”
      if (generateCard) {
        cardInfo = this.createCardFromChat(workDirectory, chatId, cleanContent, {
          agent: agentId,
          model: (overrideModel && overrideModel.trim()) || (chat.meta?.model && chat.meta.model.trim()) || undefined,
          effort,
          permission: overridePermission || chat.meta.permission || undefined,
          autoTrigger
        });
      }

      return {
        success: true,
        userMessage: userMsg,
        assistantMessage: assistantMsg,
        contextMode,
        card: cardInfo
      };
    } catch (err) {
      const errMsgText = `执行出错: ${err.message || '未知异常'}`;
      assistantMsg = this.chatStore.appendMessage(workDirectory, chatId, {
        role: 'assistant',
        content: errMsgText,
        contextMode
      });
      throw err;
    } finally {
      for (const pending of pendingConfirms.values()) {
        try { pending.reject(new Error('会话已结束')); } catch {}
      }
      pendingConfirms.clear();
      if (this.activeRuns.get(chatId)?.abortController === abortController) this.activeRuns.delete(chatId);
    }
  }

  /**
   * 从对话中生成任务卡片、任务单与回馈骨架文件
   */
  createCardFromChat(workDirectory, chatId, promptContent, execSettings = {}) {
    if (typeof promptContent !== 'string' || !promptContent.trim()) throw new Error('任务内容不能为空');
    if (!this.chatStore.get(workDirectory, chatId)) throw new Error('未找到指定对话会话');
    promptContent = promptContent.trim();
    const resolvedWorkDir = path.resolve(workDirectory);
    const settings = this.settingsStore ? this.settingsStore.load() : {};
    const taskSubdir = settings.taskSubdirectory || 'tasks';
    const tasksDir = path.join(resolvedWorkDir, taskSubdir);

    if (!fs.existsSync(tasksDir)) {
      fs.mkdirSync(tasksDir, { recursive: true });
    }

    const cardId = `chat-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
    validateTaskId(cardId);

    const cardFilePath = path.join(tasksDir, `${cardId}.json`);
    const taskDocPath = path.join(tasksDir, `${cardId}-task.md`);
    const feedbackDocPath = path.join(tasksDir, `${cardId}-feedback.md`);

    // 路径穿越校验
    assertSafePathInside(resolvedWorkDir, cardFilePath);
    assertSafePathInside(resolvedWorkDir, taskDocPath);
    assertSafePathInside(resolvedWorkDir, feedbackDocPath);

    // 防覆盖检测
    if (fs.existsSync(cardFilePath) || fs.existsSync(taskDocPath) || fs.existsSync(feedbackDocPath)) {
      throw new Error(`生成卡片冲突：已存在同名任务文件 "${cardId}"`);
    }

    const relTaskDoc = path.join(taskSubdir, `${cardId}-task.md`).replace(/\\/g, '/');
    const relFeedbackDoc = path.join(taskSubdir, `${cardId}-feedback.md`).replace(/\\/g, '/');
    const relOutputDoc = path.join(taskSubdir, `${cardId}.output.json`).replace(/\\/g, '/');

    const nowIso = new Date().toISOString();
    const title = promptContent.slice(0, 40).replace(/[\r\n]+/g, ' ');
    const doneMarkerTemplate = settings.defaultDoneMarkerTemplate || 'DONE-{id}';
    const doneMarker = doneMarkerTemplate.replace('{id}', cardId);

    const cardAgent = execSettings.agent || settings.defaultAgent || undefined;
    const cardMapping = cardAgent ? getAgentParamMapping(cardAgent) : null;
    const cardModel = typeof execSettings.model === 'string' ? execSettings.model.trim() || undefined : undefined;
    let cardEffort = execSettings.effort || undefined;
    if (cardMapping?.effort?.[cardEffort]?.mapped === false
      || (cardAgent === 'codex' && !supportsCodexModelEffort(cardModel, cardEffort))) {
      cardEffort = undefined;
    }

    const card = {
      schema: 1,
      id: cardId,
      title: title || '对话生成任务',
      source: execSettings.agent || settings.defaultSource || 'custom-agent',
      createdAt: nowIso,
      taskDoc: relTaskDoc,
      feedbackDoc: relFeedbackDoc,
      outputDoc: relOutputDoc,
      doneMarker: doneMarker,
      blockedPrefix: settings.defaultBlockedPrefix || 'BLOCKED:',
      progressPrefix: settings.defaultProgressPrefix || 'PROGRESS:',
      autoStart: settings.defaultAutoStart === true,
      autoTrigger: execSettings.autoTrigger !== false,
      parentIds: Array.isArray(execSettings.parentIds) ? execSettings.parentIds : [],
      dependsOn: Array.isArray(execSettings.parentIds) ? execSettings.parentIds : [],
      maxRetries: settings.taskMaxRetries ?? 0,
      retryDelaySeconds: settings.taskRetryDelaySeconds ?? 5,
      totalStages: 4,
      staleAfterMinutes: settings.defaultStaleAfterMinutes || 30,
      maxWatchHours: settings.defaultMaxWatchHours || 30,
      agent: cardAgent,
      model: cardModel,
      effort: cardEffort,
      permission: execSettings.permission || undefined,
      conversationId: chatId
    };

    // 写入卡片
    fs.writeFileSync(cardFilePath, JSON.stringify(card, null, 2), 'utf8');

    // 写入任务单正文（遵循协作协议标准结构）
    const taskDocContent = `# 任务单：${card.title}\n\n- 任务 ID：\`${cardId}\`\n- 来源会话：\`${chatId}\`\n- 回馈文档：\`${relFeedbackDoc}\`\n- 输出文档：\`${relOutputDoc}\`\n- 完成标记：\`${doneMarker}\`\n\n## 任务需求\n\n${promptContent}\n`;
    fs.writeFileSync(taskDocPath, taskDocContent, 'utf8');

    // 写入回馈文档骨架（不含 DONE-）
    const feedbackDocContent = `# ${card.title} 回馈\n\n（由执行 Agent 推进并汇报 ${card.progressPrefix} 阶段；全部完成且验收通过后在末尾追加完成标记，阻塞时写 ${card.blockedPrefix} 原因）\n`;
    fs.writeFileSync(feedbackDocPath, feedbackDocContent, 'utf8');

    // 写入预置命令 <cardId>.command.txt（提前写入执行命令，但不立即执行）
    let commandInfo = null;
    try {
      commandInfo = writeTaskCommandFile(workDirectory, cardId, {
        taskSubdirectory: taskSubdir,
        agent: card.agent || settings.defaultAgent || 'antigravity',
        model: card.model,
        effort: card.effort,
        permission: card.permission,
        parentIds: card.parentIds,
        taskDocRel: relTaskDoc,
        feedbackDocRel: relFeedbackDoc,
        outputDoc: relOutputDoc,
        doneMarker: card.doneMarker,
        autoTrigger: card.autoTrigger,
        agentDefaults: settings.agentDefaults,
        defaultAgent: settings.defaultAgent,
        proxyEnabled: settings.proxyEnabled,
        httpProxy: settings.httpProxy,
        httpsProxy: settings.httpsProxy
      });
    } catch {}

    // 更新会话的 cardIds
    try {
      this.chatStore.updateMeta(workDirectory, chatId, {
        cardIds: [cardId]
      });
    } catch {}

    return {
      cardId,
      cardPath: cardFilePath,
      commandPath: commandInfo?.filePath || null,
      title: card.title
    };
  }
}
