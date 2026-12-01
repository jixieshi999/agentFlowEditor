import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { safeExec } from './safe-exec.js';
import { buildCommand, getAgentParamMapping } from './agent-params.js';
import { supportsCodexModelEffort } from './codex-models.js';
import { validateTaskId, assertSafePathInside } from './template-store.js';
import { writeTaskCommandFile } from './command-writer.js';
import { buildProxyEnv } from './settings-store.js';

export class ChatService {
  constructor(options = {}) {
    this.chatStore = options.chatStore;
    this.safeExecFn = options.safeExecFn || safeExec;
    this.agentService = options.agentService;
    this.settingsStore = options.settingsStore;
    this.activeRuns = new Map(); // chatId -> { pid, child, abortController }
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
      if (run.abortController) {
        run.abortController.abort();
      }
      return true;
    } catch {
      this.activeRuns.delete(chatId);
      return false;
    }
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
    autoTrigger = true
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
    this.activeRuns.set(chatId, { abortController, startTime: Date.now() });
    let assistantMsg = null;
    let cardInfo = null;
    let contextMode = 'native';

    try {

      // 1. 保存用户消息
      const userMsg = this.chatStore.appendMessage(workDirectory, chatId, {
        role: 'user',
        content: cleanContent
      });

      // 2. 确定生效的执行参数
      const agentId = overrideAgent || chat.meta.agent || 'antigravity';
      const model = overrideModel || chat.meta.model || null;
      let effort = (overrideEffort === undefined ? chat.meta.effort : overrideEffort) || null;
      if (agentId === 'codex' && !supportsCodexModelEffort(model, effort)) effort = null;
      const permission = overridePermission || chat.meta.permission || null;

      // 更新会话元数据（如果用户调整了设置）
      this.chatStore.updateMeta(workDirectory, chatId, {
        agent: agentId,
        model,
        effort,
        permission,
        title: chat.meta.title === '新对话' ? cleanContent.slice(0, 30) : chat.meta.title
      });

      // 3. 构建提示词与上下文
      let promptToSend = cleanContent;

      const settings = this.settingsStore ? this.settingsStore.load() : {};
      const systemPrompt = (this.settingsStore && typeof this.settingsStore.generateAgentPrompt === 'function')
        ? this.settingsStore.generateAgentPrompt(settings, workDirectory)
        : '';

      const supportsNativeResume = ['antigravity', 'agy', 'gemini', 'codex'].includes(agentId.toLowerCase());
      const sessionAgent = chat.meta.cliSessionAgent || chat.meta.agent;
      const isAgentMatched = sessionAgent && sessionAgent.toLowerCase() === agentId.toLowerCase();
      const currentSessionId = (supportsNativeResume && isAgentMatched) ? chat.meta.cliSessionId : null;

      if (!currentSessionId) {
        // 拼接最近 6 轮有效历史作为上下文（过滤掉历史错误拦截信息）
        const validMessages = (chat.messages || []).filter(
          m => !m.content?.startsWith('执行出错:') && !m.content?.startsWith('❌')
        );
        const recentMessages = validMessages.slice(-6);
        if (recentMessages.length > 0) {
          const historyText = recentMessages
            .map(m => `${m.role === 'user' ? '用户' : '助手'}: ${m.content}`)
            .join('\n');
          promptToSend = systemPrompt
            ? `[任务看板统一协作规范]\n${systemPrompt}\n\n[对话历史上下文]\n${historyText}\n\n[当前用户最新提问]\n${cleanContent}`
            : `[对话历史上下文]\n${historyText}\n\n[当前用户最新提问]\n${cleanContent}`;
          contextMode = 'history';
        } else if (systemPrompt) {
          promptToSend = `[任务看板统一协作规范]\n${systemPrompt}\n\n[当前用户提问]\n${cleanContent}`;
        }
      }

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

      // 5. 构造执行参数，过滤目标 Agent 不支持的参数
      const mapping = getAgentParamMapping(agentId);
      let effectiveModel = model;
      let effectiveEffort = effort;
      let effectivePermission = permission;
      if (mapping) {
        if (effectiveEffort && mapping.effort?.[effectiveEffort]?.mapped === false) {
          effectiveEffort = undefined;
        }
        if (effectivePermission && mapping.permission?.[effectivePermission]?.mapped === false) {
          effectivePermission = undefined;
        }
        if (effectiveModel && typeof mapping.model !== 'function' && !mapping.model) {
          effectiveModel = undefined;
        }
      }

      const built = buildCommand(agentConfig, {
        model: effectiveModel,
        effort: effectiveEffort,
        permission: effectivePermission
      }, promptToSend);

      const targetExecutable = built.command || built.executable || agentConfig.customPath || agentConfig.command;
      const commandBase = path.basename(targetExecutable);
      const args = [...built.args];

      // 若支持原生续接且已有与当前 Agent 匹配的会话 ID，追加续接参数（必须置于 prompt 之前）
      if (currentSessionId) {
        const lowerAgent = agentId.toLowerCase();
        if (['antigravity', 'agy'].includes(lowerAgent)) {
          const printIdx = args.indexOf('--print');
          if (printIdx !== -1) {
            args.splice(printIdx, 0, '--conversation', currentSessionId);
          } else {
            args.splice(Math.max(0, args.length - 1), 0, '--conversation', currentSessionId);
          }
        } else if (lowerAgent === 'gemini') {
          args.splice(Math.max(0, args.length - 1), 0, '--resume', currentSessionId);
        } else if (lowerAgent === 'codex') {
          const execIdx = args.indexOf('exec');
          if (execIdx !== -1) {
            args.splice(execIdx + 1, 0, 'resume', currentSessionId);
          } else {
            args.unshift('resume', currentSessionId);
          }
          // 重要：codex exec resume 恢复既有会话时不接受 -s 或 --sandbox
          const sIdx = args.indexOf('-s');
          if (sIdx !== -1) {
            args.splice(sIdx, 2);
          }
          const sbIdx = args.indexOf('--sandbox');
          if (sbIdx !== -1) {
            args.splice(sbIdx, 2);
          }
        }
      }

      // 6. 执行调用并记录并发控制
      const proxyEnv = {
        ...buildProxyEnv(settings),
        GEMINI_CLI_TRUST_WORKSPACE: 'true'
      };
      const timeoutMs = (settings.chatTimeoutSeconds ? Number(settings.chatTimeoutSeconds) : 300) * 1000;
      const execResult = await this.safeExecFn(targetExecutable, args, {
        cwd: workDirectory,
        env: proxyEnv,
        timeout: timeoutMs, // 对话最长等待 5 分钟（默认 300 秒）
        whitelist: [
          targetExecutable,
          commandBase,
          'agy', 'agy.exe', 'codex', 'codex.cmd', 'codex.exe',
          'gemini', 'gemini.cmd', 'claude', 'claude.cmd', 'node', 'node.exe'
        ],
        signal: abortController.signal,
        allowMultiline: true,
        maxArgLength: 131072
      });

      if (execResult.timedOut) {
        throw new Error(`Agent 调用超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`);
      }
      if (abortController.signal.aborted || execResult.aborted) throw new Error('本次对话已停止');
      if (execResult.exitCode !== 0) {
        const rawErr = (execResult.stderr || execResult.stdout || '').trim();
        const rawErrLower = rawErr.toLowerCase();
        const isResumeFailure = currentSessionId && !options._isRetry && (
          rawErrLower.includes('no rollout found') ||
          rawErrLower.includes('thread/resume failed') ||
          rawErrLower.includes('conversation not found') ||
          rawErrLower.includes('session not found') ||
          rawErrLower.includes('failed to resume') ||
          rawErrLower.includes('unexpected argument')
        );
        if (isResumeFailure) {
          // 清除失效的会话标记并重试一次全新会话
          this.chatStore.updateMeta(workDirectory, chatId, { cliSessionId: null, cliSessionAgent: null });
          return this.sendMessage(workDirectory, chatId, content, {
            ...options,
            _isRetry: true
          });
        }
        const errLines = rawErr.split(/[\r\n]+/).map(s => s.trim()).filter(Boolean);
        const significant = errLines.filter(l => !l.toLowerCase().startsWith('warning:'));
        const detail = (significant.length > 0 ? significant : errLines).slice(0, 2).join('; ');
        throw new Error(detail ? `${agentId} 执行失败（退出码 ${execResult.exitCode}）: ${detail}` : `${agentId} 执行失败（退出码 ${execResult.exitCode ?? '未知'}），请检查 CLI 登录、模型和网络配置`);
      }

      const replyContent = (execResult.stdout || '').trim();
      if (!replyContent) {
        const rawErr = (execResult.stderr || '').trim();
        throw new Error(rawErr ? `${agentId} 没有返回回复内容: ${rawErr}` : `${agentId} 没有返回回复内容，请检查 CLI 登录和网络配置后重试`);
      }

      // 提取返回结果中的 session id（检查 stdout 与 stderr）
      let newSessionId = currentSessionId;
      const combinedOutput = `${execResult.stdout || ''}\n${execResult.stderr || ''}`;
      const sessMatch = combinedOutput.match(/(?:conversation|session)(?:[\s_-]*id)?[:\s_-]+([a-zA-Z0-9_-]{8,})/i);
      if (sessMatch) {
        newSessionId = sessMatch[1];
        this.chatStore.updateMeta(workDirectory, chatId, {
          cliSessionId: newSessionId,
          cliSessionAgent: agentId
        });
      }

      // 保存助手消息
      assistantMsg = this.chatStore.appendMessage(workDirectory, chatId, {
        role: 'assistant',
        content: replyContent,
        contextMode
      });

      // 7. 若勾选“同时生成任务卡片”
      if (generateCard) {
        cardInfo = this.createCardFromChat(workDirectory, chatId, cleanContent, {
          agent: agentId,
          model: (overrideModel && overrideModel.trim()) || (chat.meta?.model && chat.meta.model.trim()) || undefined,
          effort,
          permission,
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
