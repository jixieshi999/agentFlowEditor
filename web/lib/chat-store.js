import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_CHAT_FILE_BYTES = 5 * 1024 * 1024; // 5MB 大文件防护阈值
const TRIM_KEEP_MESSAGES = 50; // 超过 5MB 时保留的最近消息条数

export class ChatStore {
  getChatsDir(workDirectory) {
    if (!workDirectory || typeof workDirectory !== 'string') {
      throw new Error('工作目录不能为空');
    }
    return path.join(path.resolve(workDirectory), '.state', 'chats');
  }

  getFilePath(workDirectory, chatId) {
    if (!chatId || typeof chatId !== 'string') {
      throw new Error('会话 ID 不能为空');
    }
    const safeId = path.basename(chatId.trim());
    if (safeId !== chatId.trim()) {
      throw new Error('非法的会话 ID');
    }
    return path.join(this.getChatsDir(workDirectory), `${safeId}.jsonl`);
  }

  list(workDirectory) {
    try {
      const dir = this.getChatsDir(workDirectory);
      if (!fs.existsSync(dir)) {
        return [];
      }
      const files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'));
      const list = [];
      for (const file of files) {
        try {
          const filePath = path.join(dir, file);
          const fd = fs.openSync(filePath, 'r');
          const buffer = Buffer.alloc(2048);
          const bytesRead = fs.readSync(fd, buffer, 0, 2048, 0);
          fs.closeSync(fd);

          const chunk = buffer.toString('utf8', 0, bytesRead);
          const firstLine = chunk.split('\n')[0]?.trim();
          if (firstLine) {
            const meta = JSON.parse(firstLine);
            if (meta && meta.type === 'meta') {
              list.push({
                id: meta.id,
                title: meta.title || '新对话',
                agent: meta.agent || 'antigravity',
                model: meta.model || null,
                effort: meta.effort || null,
                permission: meta.permission || null,
                contextTaskId: meta.contextTaskId || null,
                contextTaskTitle: meta.contextTaskTitle || null,
                createdAt: meta.createdAt,
                updatedAt: meta.updatedAt || meta.createdAt,
                cliSessionId: meta.cliSessionId || null,
                cardCount: Array.isArray(meta.cardIds) ? meta.cardIds.length : 0
              });
            }
          }
        } catch {}
      }
      list.sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
      return list;
    } catch {
      return [];
    }
  }

  get(workDirectory, chatId) {
    const filePath = this.getFilePath(workDirectory, chatId);
    if (!fs.existsSync(filePath)) {
      return null;
    }

    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split(/\r?\n/).filter(line => line.trim().length > 0);

    let meta = null;
    const messages = [];

    for (const line of lines) {
      try {
        const item = JSON.parse(line);
        if (item.type === 'meta' && !meta) {
          meta = item;
        } else if (item.type === 'message') {
          messages.push(item);
        }
      } catch {}
    }

    if (!meta) {
      return null;
    }

    return { meta, messages };
  }

  create(workDirectory, { agent = 'antigravity', model = null, effort = null, permission = null, title = null } = {}, task = null) {
    const dir = this.getChatsDir(workDirectory);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const workspace = path.resolve(workDirectory);
    const chatId = task ? `task-chat-${crypto.createHash('sha256').update(`${process.platform === 'win32' ? workspace.toLowerCase() : workspace}\n${task.id}`).digest('hex')}`
      : `chat-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    if (task) {
      const existing = this.get(workDirectory, chatId);
      if (existing) return existing.meta;
    }
    const nowIso = new Date().toISOString();

    const meta = {
      type: 'meta',
      id: chatId,
      title: title && typeof title === 'string' && title.trim() ? title.trim() : '新对话',
      agent: agent || 'antigravity',
      model: model || null,
      effort: effort || null,
      permission: permission || null,
      createdAt: nowIso,
      updatedAt: nowIso,
      cliSessionId: null,
      cardIds: []
    };
    if (task) {
      meta.contextTaskId = task.id;
      meta.contextTaskTitle = task.title;
      meta.permission = 'plan';
      meta.title = `💬 ${task.title}`;
    }

    const filePath = path.join(dir, `${chatId}.jsonl`);
    fs.writeFileSync(filePath, JSON.stringify(meta) + '\n', { encoding: 'utf8', flag: 'wx' });

    return meta;
  }

  updateMeta(workDirectory, chatId, updates = {}) {
    const chat = this.get(workDirectory, chatId);
    if (!chat) {
      throw new Error('未找到指定对话会话');
    }

    const meta = chat.meta;
    if (updates.title !== undefined) {
      meta.title = String(updates.title || '').trim() || meta.title;
    }
    if (updates.agent !== undefined) {
      meta.agent = updates.agent;
    }
    if (updates.model !== undefined) {
      meta.model = updates.model;
    }
    if (updates.effort !== undefined) {
      meta.effort = updates.effort;
    }
    if (updates.permission !== undefined) {
      meta.permission = meta.contextTaskId ? 'plan' : updates.permission;
    }
    if (updates.cliSessionId !== undefined) {
      meta.cliSessionId = updates.cliSessionId;
    }
    if (updates.cliSessionAgent !== undefined) meta.cliSessionAgent = updates.cliSessionAgent;
    if (Array.isArray(updates.cardIds)) {
      meta.cardIds = Array.from(new Set([...meta.cardIds, ...updates.cardIds]));
    }
    meta.updatedAt = new Date().toISOString();

    this.rewriteFile(workDirectory, chatId, meta, chat.messages);
    return meta;
  }

  appendMessage(workDirectory, chatId, message = {}) {
    const filePath = this.getFilePath(workDirectory, chatId);
    if (!fs.existsSync(filePath)) {
      throw new Error('未找到指定对话会话');
    }

    const nowIso = new Date().toISOString();
    const msgObj = {
      type: 'message',
      id: message.id || `msg-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      role: message.role || 'user',
      content: String(message.content || ''),
      time: message.time || nowIso
    };

    if (message.contextMode) {
      msgObj.contextMode = message.contextMode;
    }
    if (message.trace && typeof message.trace === 'object') {
      msgObj.trace = message.trace;
    }

    // 大文件防护：若文件大于 5MB，进行修剪
    const stat = fs.statSync(filePath);
    if (stat.size >= MAX_CHAT_FILE_BYTES) {
      const chat = this.get(workDirectory, chatId);
      if (chat) {
        const keptMessages = chat.messages.slice(-TRIM_KEEP_MESSAGES);
        keptMessages.push(msgObj);
        chat.meta.updatedAt = nowIso;
        this.rewriteFile(workDirectory, chatId, chat.meta, keptMessages);
        return msgObj;
      }
    }

    // 正常追加单行
    fs.appendFileSync(filePath, JSON.stringify(msgObj) + '\n', 'utf8');

    // 同步更新元数据的 updatedAt
    try {
      this.updateMeta(workDirectory, chatId, { updatedAt: nowIso });
    } catch {}

    return msgObj;
  }

  rewriteFile(workDirectory, chatId, meta, messages) {
    const filePath = this.getFilePath(workDirectory, chatId);
    const content = [
      JSON.stringify(meta),
      ...messages.map(m => JSON.stringify(m))
    ].join('\n') + '\n';

    fs.writeFileSync(filePath, content, 'utf8');
  }

  delete(workDirectory, chatId) {
    const filePath = this.getFilePath(workDirectory, chatId);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      return true;
    }
    return false;
  }
}
