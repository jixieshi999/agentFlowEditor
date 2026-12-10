import { SSEClient } from './sse-client.js';
import { pickNativeDirectory } from './desktop-bridge.js';
import { formatRelativeTime, formatDateTime, formatLocalDate, copyToClipboard, showToast, escapeHtml, debounce } from './utils.js';
import { renderMarkdown } from './markdown.js';
import { t, initLanguage, getLanguage, setLanguage, onLanguageChange, applyTranslations } from './i18n.js';

const _t = typeof t !== 'undefined' ? t : (k, p = {}) => k;
const _initLanguage = typeof initLanguage !== 'undefined' ? initLanguage : () => 'zh';
const _getLanguage = typeof getLanguage !== 'undefined' ? getLanguage : () => 'zh';
const _setLanguage = typeof setLanguage !== 'undefined' ? setLanguage : () => {};
const _onLanguageChange = typeof onLanguageChange !== 'undefined' ? onLanguageChange : () => () => {};
const _applyTranslations = typeof applyTranslations !== 'undefined' ? applyTranslations : () => {};

class AgentTaskBoardApp {
  constructor() {
    this.currentLang = _initLanguage();
    this.snapshot = null;
    this.settings = null;
    this.activeTask = null;
    this._drawerRequestId = 0;
    this._execDetailVersion = 0;
    this.filterStatus = 'all';
    this.selectedStatuses = new Set();
    this.filterSource = 'all';
    this.filterSearch = '';
    const today = formatLocalDate(new Date());
    this.filterDateStart = today;
    this.filterDateEnd = today;
    this.showArchived = false;
    const rawViewMode = localStorage.getItem('atb_view_mode');
    this.viewMode = rawViewMode === 'table' ? 'table' : 'canvas';
    this.darkMode = localStorage.getItem('atb_dark_mode') === 'true';
    this.directories = [];
    this.currentDirectory = '';
    this.isSidebarOpen = false;
    this.selectedTaskIds = new Set();
    this.selectedCanvasTaskIds = new Set();
    this.pendingLinkSource = null;
    this.chains = [];
    this.activeChainId = null;
    this.chainPanelOpen = false;
    this._chatLoadSeq = (this._chatLoadSeq || 0) + 1;
    this.activeChatId = null;
    this.activeChatMeta = null;
    this.chatSessions = [];
    this.activeWorkspaceTab = this.loadSavedWorkspaceTab();
    this._workspaceScrollPositions = { tasks: 0, chatMessages: 0, chatSidebar: 0 };
    this._chatParamsLoaded = false;
    this._chatHistoryLoaded = false;
    this._needsTaskLayoutRefresh = false;
    this.selectedTags = new Set();
    this.tagFilterMode = 'and';
    this.allTags = [];
    this.historyTasks = [];
    this.selectedHistoryTask = null;
    this.scheduleModalTaskIds = [];
    this.scheduleActiveTab = 'delay';
    this.scheduleSelectedDelay = 15;

    this.sseClient = new SSEClient();
    this.init();
  }

  async init() {
    this.initI18n();
    this.initTheme();
    this.syncDateFilterControls();
    this.initCanvas();
    this.setupWorkspaceTabs();
    this.setupChatPanel();
    this.initScheduleModal();
    this.bindEvents();
    this.setupPullToRefresh();

    // Start SSE listener
    this.sseClient.connect(
      (snapshot) => this.handleSnapshot(snapshot),
      (status) => this.handleConnectionStatus(status)
    );

    // Initial load of settings, directories, tasks and chat state
    await this.loadSettings();
    await this.loadDirectories();
    this.updateChatWorkdirBadge();
    await Promise.all([
      this.loadChains(),
      this.fetchTags(),
      this.refreshTasks(),
      this.initChatParams(),
      this.loadChatHistory()
    ]);
  }

  initI18n() {
    _initLanguage();
    _applyTranslations();
    _onLanguageChange((lang) => {
      this.currentLang = lang;
      this.initTheme();
      this.updateSourceFilterOptions();
      if (this.snapshot) {
        this.renderStats();
        this.renderTasks();
      }
      if (this.activeTask) {
        const activeTab = document.querySelector('.drawer-tab.active')?.dataset.tab || 'feedback';
        this.renderDrawerContent(activeTab);
      }
      this.renderStatusFilterDropdown();
      this.renderSidebar();
      if (!this.activeChatId) {
        const chatTitle = document.getElementById('chat-current-title');
        const chatMeta = document.getElementById('chat-meta-info');
        if (chatTitle) chatTitle.textContent = _t('chat.newChatTitle');
        if (chatMeta) chatMeta.textContent = _t('chat.unboundSession');
      } else if (this.activeChatMeta) {
        const chatTitle = document.getElementById('chat-current-title');
        const chatMeta = document.getElementById('chat-meta-info');
        if (chatTitle) chatTitle.textContent = this.activeChatMeta.title || (lang === 'en' ? 'Chat' : '对话');
        if (chatMeta) {
          chatMeta.textContent = lang === 'en'
            ? `ID: ${this.activeChatMeta.id} | Updated ${formatDateTime(this.activeChatMeta.updatedAt)}`
            : `ID: ${this.activeChatMeta.id} | 更新于 ${formatDateTime(this.activeChatMeta.updatedAt)}`;
        }
      }
      this.renderChatHistory();
      this.updateChatWorkdirBadge();
      this.updateWorkspaceTabStatus();
      if (this._cachedAgentsList) {
        this.renderAgentsTable(this._cachedAgentsList);
      }
      this.updateProxyPreview();
      this.updatePromptPreview();
      showToast(lang === 'en' ? 'Switched to English' : '已切换至中文');
    });

    const langBtn = document.getElementById('btn-toggle-lang');
    if (langBtn) {
      langBtn.addEventListener('click', () => {
        this.toggleLanguage();
      });
    }
  }

  toggleLanguage() {
    const next = _getLanguage() === 'zh' ? 'en' : 'zh';
    _setLanguage(next);
  }

  initTheme() {
    const theme = this.darkMode ? 'dark' : 'light';
    if (document.documentElement?.setAttribute) {
      document.documentElement.setAttribute('data-theme', theme);
    }
    if (document.body?.setAttribute) {
      document.body.setAttribute('data-theme', theme);
    }
    const themeBtn = document.getElementById('btn-toggle-theme');
    if (themeBtn) {
      themeBtn.innerHTML = this.darkMode ? _t('btn.themeLight') : _t('btn.themeDark');
    }
  }

  toggleTheme() {
    this.darkMode = !this.darkMode;
    localStorage.setItem('atb_dark_mode', this.darkMode);
    this.initTheme();
    showToast(this.darkMode ? (_getLanguage() === 'en' ? 'Dark mode enabled' : '已切换至暗黑模式') : (_getLanguage() === 'en' ? 'Light mode enabled' : '已切换至亮色模式'));
  }

  handleConnectionStatus(status) {
    const dot = document.getElementById('connection-dot');
    const label = document.getElementById('connection-text');
    if (!dot || !label) return;

    dot.className = `status-dot ${status}`;
    if (status === 'connected') {
      label.textContent = _t('conn.connected');
    } else if (status === 'connecting') {
      label.textContent = _t('conn.connecting');
    } else {
      label.textContent = _t('conn.disconnected');
    }
  }

  handleSnapshot(snapshot) {
    const prevDir = this.currentDirectory;
    const sameDirectory = !prevDir || !snapshot.workDirectory || this.isPathMatch(prevDir, snapshot.workDirectory);
    if (sameDirectory && Date.parse(snapshot.scannedAt) < Date.parse(this.snapshot?.scannedAt)) return;
    this.snapshot = snapshot;
    if (sameDirectory && this.activeTask?.task) {
      const prevTask = this.activeTask.task;
      const updated = snapshot.tasks?.find(task => task.id === prevTask.id);
      if (updated) {
        this.activeTask.task = updated;
        const drawerOpen = document.getElementById('task-drawer')?.classList?.contains('open');
        const activeTab = document.querySelector('.drawer-tab.active')?.dataset?.tab;
        const changed = updated.lastChangedAt !== prevTask.lastChangedAt
          || updated.completedStages !== prevTask.completedStages
          || updated.status !== prevTask.status
          || updated.lastProgress !== prevTask.lastProgress;
        if (drawerOpen && activeTab === 'feedback' && changed && typeof fetch === 'function') {
          this.refreshOpenFeedbackDetail(updated.id);
        }
      }
    }
    if (snapshot?.workDirectory) {
      this.currentDirectory = snapshot.workDirectory;
      this.renderSidebar();
      this.updateChatWorkdirBadge?.();
      if (prevDir && !this.isPathMatch(prevDir, snapshot.workDirectory)) {
        this.syncChatForDirectoryChange?.(prevDir);
      }
    }
    this.render();
    this.renderTaskChatContext?.();
  }

  async loadChains() {
    try {
      const res = await fetch('/api/chains');
      if (!res.ok) return;
      const data = await res.json();
      this.chains = Array.isArray(data.chains) ? data.chains : [];
      this.activeChainId = this.chains[0]?.id || null;
      if (this.chainPanelOpen) this.renderChainPanel();
    } catch {}
  }

  async loadSettings() {
    try {
      const res = await fetch('/api/settings');
      if (res.ok) {
        this.settings = await res.json();
        // If settings specify dark mode on first visit
        if (localStorage.getItem('atb_dark_mode') === null && this.settings.darkMode) {
          this.darkMode = true;
          this.initTheme();
        }
      }
    } catch {}
  }

  async refreshTasks() {
    try {
      const res = await fetch('/api/tasks');
      if (res.ok) {
        const snapshot = await res.json();
        this.handleSnapshot(snapshot);
      }
    } catch {}
  }

  isPathMatch(p1, p2) {
    if (!p1 || !p2) return false;
    const normalize = (p) => p.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
    return normalize(p1) === normalize(p2);
  }

  async loadDirectories() {
    try {
      const res = await fetch('/api/directories');
      if (res.ok) {
        const data = await res.json();
        this.directories = data.directories || [];
        this.currentDirectory = data.current || '';

        // Read local storage cache for auto-restoring last selected directory
        const lastSelected = localStorage.getItem('atb_last_selected_directory');
        if (lastSelected && !this.isPathMatch(lastSelected, this.currentDirectory)) {
          const matchInList = this.directories.find(d => this.isPathMatch(d.path, lastSelected));
          if (matchInList) {
            await this.switchDirectory(matchInList.path, false);
          }
        }

        // Cache directory paths locally
        this.cacheDirectoriesLocally();
        this.renderSidebar();
      }
    } catch {
      const cached = localStorage.getItem('atb_cached_directories');
      if (cached) {
        try {
          const parsed = JSON.parse(cached);
          this.directories = parsed.map(p => ({ path: p, name: p.split(/[\\/]/).pop() || p, exists: true, isCurrent: false }));
          this.renderSidebar();
        } catch {}
      }
    }
  }

  cacheDirectoriesLocally() {
    try {
      const paths = this.directories.map(d => d.path);
      localStorage.setItem('atb_cached_directories', JSON.stringify(paths));
      if (this.currentDirectory) {
        localStorage.setItem('atb_last_selected_directory', this.currentDirectory);
      }
    } catch {}
  }

  renderSidebar() {
    const isEn = _getLanguage() === 'en';
    const listEl = document.getElementById('sidebar-dir-list');
    const countEl = document.getElementById('sidebar-dir-count');
    const currentPathEl = document.getElementById('sidebar-current-path');

    if (countEl) countEl.textContent = this.directories.length;
    if (currentPathEl) {
      currentPathEl.textContent = this.currentDirectory || (isEn ? 'No directory selected' : '未选择工作目录');
      currentPathEl.title = this.currentDirectory || '';
    }

    if (!listEl) return;

    if (this.directories.length === 0) {
      listEl.innerHTML = `
        <div class="empty-state" style="padding: 24px 10px; border-style: none;">
          <p class="form-hint" style="text-align: center;">${isEn ? 'No work directories yet<br>Click "+ Add" above' : '暂无工作目录<br>请点击上方“➕ 添加”'}</p>
        </div>
      `;
      return;
    }

    listEl.innerHTML = this.directories.map(item => {
      const isCurrent = this.isPathMatch(item.path, this.currentDirectory);
      const isNotFound = !item.exists;
      const displayName = item.alias ? item.alias : item.name;
      return `
        <div class="dir-item ${isCurrent ? 'active' : ''} ${isNotFound ? 'not-found' : ''}" data-path="${escapeHtml(item.path)}">
          <div class="dir-item-header">
            <span class="dir-item-name" title="${escapeHtml(item.path)}">
              📁 ${escapeHtml(displayName)}
              ${item.alias ? `<span class="alias-badge">${isEn ? 'Alias' : '别名'}</span>` : ''}
            </span>
            <div class="dir-item-actions">
              <button class="btn-del-dir" title="${isEn ? 'Remove from list' : '从列表移除此目录'}" data-path="${escapeHtml(item.path)}">✕</button>
            </div>
          </div>
          <div class="dir-item-path" title="${escapeHtml(item.path)}">${escapeHtml(item.path)}</div>
          ${isNotFound ? `<div class="dir-item-badge-missing">⚠️ ${isEn ? 'Directory not found' : '目录不存在'}</div>` : ''}
        </div>
      `;
    }).join('');
  }

  async browseDirectory() {
    const modal = document.getElementById('modal-directory-picker');
    if (!modal) return;
    modal.style.display = 'flex';
    this.directoryPickerSelection = null;
    const close = () => {
      modal.style.display = 'none';
      this.directoryPickerController?.abort();
      document.getElementById('btn-browse-dir')?.focus();
    };
    const navigate = () => this.loadDirectoryFolders(document.getElementById('directory-picker-path').value.trim());
    for (const id of ['btn-directory-picker-close', 'btn-directory-picker-cancel']) document.getElementById(id).onclick = close;
    document.getElementById('btn-directory-picker-go').onclick = navigate;
    document.getElementById('directory-picker-path').onkeydown = event => {
      if (event.key === 'Enter') { event.preventDefault(); navigate(); }
    };
    modal.onkeydown = event => { if (event.key === 'Escape') close(); };
    document.getElementById('btn-directory-picker-parent').onclick = () => {
      if (this.directoryPickerSelection?.parent) this.loadDirectoryFolders(this.directoryPickerSelection.parent);
    };
    document.getElementById('btn-directory-picker-root').onclick = () => {
      if (this.directoryPickerSelection?.root) this.loadDirectoryFolders(this.directoryPickerSelection.root);
    };
    document.getElementById('btn-directory-picker-native').onclick = () => this.browseNativeDirectory();
    document.getElementById('btn-directory-picker-select').onclick = () => {
      if (!this.directoryPickerSelection) return;
      this.applyDirectorySelection(this.directoryPickerSelection);
      close();
    };
    document.getElementById('directory-picker-path').focus();
    await this.loadDirectoryFolders(document.getElementById('input-new-dir')?.value.trim() || this.currentDirectory);
  }

  async loadDirectoryFolders(directory) {
    this.directoryPickerController?.abort();
    const controller = new AbortController();
    this.directoryPickerController = controller;
    const status = document.getElementById('directory-picker-status');
    const folders = document.getElementById('directory-picker-folders');
    const select = document.getElementById('btn-directory-picker-select');
    this.directoryPickerSelection = null;
    select.disabled = true;
    document.getElementById('btn-directory-picker-parent').disabled = true;
    document.getElementById('btn-directory-picker-root').disabled = true;
    folders.replaceChildren();
    status.textContent = '正在读取目录…';
    try {
      const response = await fetch(`/api/directories/folders${directory ? `?path=${encodeURIComponent(directory)}` : ''}`, { signal: controller.signal });
      if (response.status === 401 || response.status === 403) {
        status.textContent = '请验证访问口令后选择目录';
        this.showAuthModal(() => this.loadDirectoryFolders(directory));
        return;
      }
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || '无法浏览目录');
      if (controller.signal.aborted) return;
      this.directoryPickerSelection = data;
      document.getElementById('directory-picker-path').value = data.path;
      document.getElementById('btn-directory-picker-parent').disabled = !data.parent;
      document.getElementById('btn-directory-picker-root').disabled = data.path === data.root;
      select.disabled = false;
      status.textContent = data.folders.length ? '点击文件夹进入，确认后选择当前目录。' : '此目录没有子文件夹，可以直接选择。';
      for (const folder of data.folders) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn';
        button.style.textAlign = 'left';
        button.textContent = `📁 ${folder.name}`;
        button.onclick = () => this.loadDirectoryFolders(folder.path);
        folders.appendChild(button);
      }
    } catch (error) {
      if (error.name !== 'AbortError') status.textContent = error.message || '无法浏览目录';
    }
  }

  applyDirectorySelection(data) {
    const input = document.getElementById('input-new-dir');
    const alias = document.getElementById('input-dir-alias');
    if (input) input.value = data.path;
    if (alias && !alias.value.trim()) alias.value = data.name || '';
    showToast(`已选定文件夹: ${data.name || data.path}`);
  }

  async browseNativeDirectory() {
    const browseBtn = document.getElementById('btn-browse-dir');
    const inputAlias = document.getElementById('input-dir-alias');

    if (browseBtn) {
      browseBtn.disabled = true;
      browseBtn.textContent = '⏳ 正在选择文件夹...';
    }

    try {
      const data = await pickNativeDirectory();

      if (data.success && data.path) {
        this.applyDirectorySelection(data);
        const modal = document.getElementById('modal-directory-picker');
        if (modal) modal.style.display = 'none';
        if (inputAlias) inputAlias.focus();
      } else if (data.canceled) {
        const statusEl = document.getElementById('directory-picker-status');
        if (statusEl) statusEl.textContent = '系统选择已取消。';
      } else if (!data.canceled) {
        showToast(data.error || '未选择文件夹，正在打开网页目录选择');
        this.browseDirectory();
      }
    } catch (error) {
      showToast(error.message || '调用系统选择器失败，正在打开网页目录选择');
      this.browseDirectory();
    } finally {
      if (browseBtn) {
        browseBtn.disabled = false;
        browseBtn.textContent = '📁 浏览选择文件夹...';
      }
    }
  }

  async addDirectory(dirPath, alias = null) {
    if (!dirPath || !dirPath.trim()) {
      showToast('请先选择文件夹或输入工作目录路径');
      const browseBtn = document.getElementById('btn-browse-dir');
      if (browseBtn) browseBtn.focus();
      return;
    }

    const trimmed = dirPath.trim();
    const isWindowsAbs = /^[a-zA-Z]:[\\/]/.test(trimmed);
    const isPosixAbs = trimmed.startsWith('/');
    if (!isWindowsAbs && !isPosixAbs) {
      showToast('目录必须为绝对路径（如 C:\\work 或 /path/to）');
      return;
    }

    // Avoid duplicate addition
    const duplicate = this.directories.find(d => this.isPathMatch(d.path, trimmed));
    if (duplicate) {
      showToast('该工作目录已在列表中，请勿重复添加');
      const itemEl = document.querySelector(`.dir-item[data-path="${CSS.escape(duplicate.path)}"]`);
      if (itemEl) {
        itemEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        itemEl.style.outline = '2px solid var(--primary)';
        setTimeout(() => { itemEl.style.outline = ''; }, 1500);
      }
      return;
    }

    try {
      const res = await fetch('/api/directories/add', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ directory: trimmed, alias: alias ? alias.trim() : null })
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || '添加目录失败');
        return;
      }

      const prevDir = this.currentDirectory;
      this.directories = data.directories || [];
      this.currentDirectory = data.current || trimmed;
      if (this.settings) {
        this.settings.workDirectory = this.currentDirectory;
      }
      if (data.snapshot) {
        this.handleSnapshot(data.snapshot);
      }
      await Promise.all([
        this.loadChains(),
        this.fetchTags?.(),
        this.syncChatForDirectoryChange(prevDir)
      ]);
      this.cacheDirectoriesLocally();
      this.renderSidebar();

      const panel = document.getElementById('sidebar-add-panel');
      const input = document.getElementById('input-new-dir');
      const aliasInput = document.getElementById('input-dir-alias');
      if (panel) panel.style.display = 'none';
      if (input) input.value = '';
      if (aliasInput) aliasInput.value = '';

      showToast('已添加并切换至该工作目录');
    } catch {
      showToast('网络请求异常');
    }
  }

  async switchDirectory(dirPath, showNotification = true) {
    if (!dirPath) return;
    if (this.isPathMatch(dirPath, this.currentDirectory)) {
      return;
    }

    try {
      const res = await fetch('/api/directories/switch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ directory: dirPath })
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || '切换目录失败');
        return;
      }

      const prevDir = this.currentDirectory;
      this.directories = data.directories || [];
      this.currentDirectory = data.current || dirPath;
      if (this.settings) {
        this.settings.workDirectory = this.currentDirectory;
      }
      if (data.snapshot) {
        this.handleSnapshot(data.snapshot);
      }
      await Promise.all([
        this.loadChains(),
        this.fetchTags?.(),
        this.syncChatForDirectoryChange(prevDir)
      ]);
      this.cacheDirectoriesLocally();
      this.renderSidebar();

      const target = this.directories.find(d => this.isPathMatch(d.path, dirPath));
      if (target && !target.exists) {
        showToast('⚠️ 当前工作目录在磁盘上不存在');
      } else if (showNotification) {
        showToast(`已切换至: ${target ? target.name : dirPath}`);
      }

      this.closeMobileSidebar();
    } catch {
      showToast('切换目录失败');
    }
  }

  async removeDirectory(dirPath) {
    if (!dirPath) return;

    if (!confirm(`确定要从列表中移除该工作目录吗？\n${dirPath}`)) {
      return;
    }

    try {
      const res = await fetch('/api/directories/remove', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ directory: dirPath })
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || '移除目录失败');
        return;
      }

      const prevDir = this.currentDirectory;
      this.directories = data.directories || [];
      this.currentDirectory = data.current || (this.directories[0]?.path || '');
      if (this.settings) {
        this.settings.workDirectory = this.currentDirectory;
      }
      if (data.snapshot) {
        this.handleSnapshot(data.snapshot);
      }
      await Promise.all([
        this.loadChains(),
        this.fetchTags?.(),
        !this.isPathMatch(prevDir, this.currentDirectory)
          ? this.syncChatForDirectoryChange(prevDir)
          : Promise.resolve()
      ]);
      this.cacheDirectoriesLocally();
      this.renderSidebar();
      showToast('已从列表移除工作目录');
    } catch {
      showToast('移除失败');
    }
  }

  toggleMobileSidebar() {
    this.isSidebarOpen = !this.isSidebarOpen;
    const sidebar = document.getElementById('app-sidebar');
    const backdrop = document.getElementById('sidebar-backdrop');
    if (sidebar) sidebar.classList.toggle('open', this.isSidebarOpen);
    if (backdrop) backdrop.classList.toggle('open', this.isSidebarOpen);
  }

  closeMobileSidebar() {
    this.isSidebarOpen = false;
    const sidebar = document.getElementById('app-sidebar');
    const backdrop = document.getElementById('sidebar-backdrop');
    if (sidebar) sidebar.classList.remove('open');
    if (backdrop) backdrop.classList.remove('open');
  }

  async triggerManualRefresh() {
    const btn = document.getElementById('btn-refresh');
    if (btn) btn.classList.add('loading');
    try {
      const res = await fetch('/api/refresh', { method: 'POST' });
      if (res.ok) {
        const snapshot = await res.json();
        this.handleSnapshot(snapshot);
        showToast('已刷新看板');
      }
    } catch {
      showToast('刷新失败，请检查网络');
    } finally {
      if (btn) btn.classList.remove('loading');
    }
  }

  render() {
    if (!this.snapshot) return;

    this.renderStats();
    this.updateWorkspaceTabStatus?.();
    this.renderStatusFilterDropdown();
    this.updateSourceFilterOptions();
    this.renderTasks();
    this.renderSelectionControls();
    if (this.chainPanelOpen) this.renderChainPanel();
  }

  renderSelectionControls() {
    const known = new Set((this.snapshot?.tasks || []).map(task => task.id));
    this.selectedTaskIds = new Set([...this.selectedTaskIds].filter(id => known.has(id)));
    const count = this.selectedTaskIds.size;
    const countEl = document.getElementById('selected-count');
    if (countEl) countEl.textContent = String(count);
    document.getElementById('btn-start-selected')?.toggleAttribute('disabled', count === 0);
    document.getElementById('btn-schedule-selected')?.toggleAttribute('disabled', count === 0);
    document.querySelectorAll('.task-select').forEach(input => {
      input.checked = this.selectedTaskIds.has(input.dataset.id);
    });
  }

  toggleTaskSelection(taskId, selected) {
    if (!taskId) return;
    if (selected) {
      this.selectedTaskIds.add(taskId);
      this.selectedCanvasTaskIds?.add(taskId);
    } else {
      this.selectedTaskIds.delete(taskId);
      this.selectedCanvasTaskIds?.delete(taskId);
    }
    this.updateCanvasSelectionUI();
  }

  toggleChainPanel(open = !this.chainPanelOpen) {
    this.chainPanelOpen = open;
    const panel = document.getElementById('chain-panel');
    if (panel) panel.style.display = open ? 'block' : 'none';
    if (open) this.renderChainPanel();
  }

  getActiveChain() {
    return this.chains.find(chain => chain.id === this.activeChainId) || null;
  }

  renderChainPanel() {
    const select = document.getElementById('chain-select');
    const nameInput = document.getElementById('chain-name');
    const dropzone = document.getElementById('chain-dropzone');
    const linkList = document.getElementById('chain-link-list');
    const taskSelect = document.getElementById('chain-task-select');
    const active = this.getActiveChain();
    if (!select || !nameInput || !dropzone || !taskSelect) return;

    select.innerHTML = this.chains.length
      ? this.chains.map(chain => `<option value="${escapeHtml(chain.id)}" ${chain.id === this.activeChainId ? 'selected' : ''}>${escapeHtml(chain.name)}</option>`).join('')
      : '<option value="">暂无串联，请先新建</option>';
    nameInput.value = active?.name || '';

    const taskMap = new Map((this.snapshot?.tasks || []).map(task => [task.id, task]));
    const taskIds = active?.taskIds || [];
    if (!active || taskIds.length === 0) {
      dropzone.innerHTML = '<span class="chain-dropzone-empty">将任务卡拖到这里管理节点；连接关系请使用卡片端口创建</span>';
    } else {
      dropzone.innerHTML = taskIds.map((id, index) => {
        const task = taskMap.get(id);
        const label = task ? `${task.title} (${task.id})` : id;
        return `<div class="chain-task-chip" draggable="true" data-id="${escapeHtml(id)}" data-index="${index}">
          <span class="chain-task-order">${index + 1}</span><span title="${escapeHtml(label)}">${escapeHtml(label)}</span>
          <button class="chain-task-remove" type="button" data-id="${escapeHtml(id)}" title="移除">✕</button>
        </div>`;
      }).join('<span class="chain-arrow">·</span>');
    }
    if (linkList) {
      const links = active?.links || [];
      linkList.innerHTML = links.length
        ? `<span class="chain-link-list-title">当前连接：</span>${links.map(link => `<span class="chain-link-chip">${escapeHtml(link.from)} <b>→</b> ${escapeHtml(link.to)}${link.passParameters === false ? '' : ' · 参数'}</span>`).join('')}`
        : '<span class="form-hint">还没有有向连接。拖动卡片到另一张卡片顶部/底部端口即可创建。</span>';
    }

    const used = new Set(taskIds.map(id => id.toLowerCase()));
    taskSelect.innerHTML = (this.snapshot?.tasks || [])
      .filter(task => !used.has(task.id.toLowerCase()) && task.status !== 'Invalid')
      .map(task => `<option value="${escapeHtml(task.id)}">${escapeHtml(task.title)} (${escapeHtml(task.id)})</option>`).join('');
    taskSelect.disabled = !active || taskSelect.options.length === 0;
    document.getElementById('btn-add-chain-task')?.toggleAttribute('disabled', !active || taskSelect.options.length === 0);
    document.getElementById('btn-delete-chain')?.toggleAttribute('disabled', !active);
    document.getElementById('btn-start-chain')?.toggleAttribute('disabled', !active || taskIds.length === 0);
    document.getElementById('btn-save-chains')?.toggleAttribute('disabled', !active);
  }

  createChain() {
    const id = `chain-${Date.now().toString(36)}`;
    const chain = { id, name: `串联 ${this.chains.length + 1}`, taskIds: [], enabled: true };
    this.chains.push(chain);
    this.activeChainId = id;
    this.renderChainPanel();
    document.getElementById('chain-name')?.focus();
  }

  deleteActiveChain() {
    if (!this.activeChainId) return;
    const chain = this.getActiveChain();
    if (!chain || !confirm(`删除串联“${chain.name}”？`)) return;
    this.chains = this.chains.filter(item => item.id !== this.activeChainId);
    this.activeChainId = this.chains[0]?.id || null;
    this.renderChainPanel();
  }

  addTaskToChain(taskId, index = null) {
    const chain = this.getActiveChain();
    if (!chain || !taskId) return;
    if (chain.taskIds.some(id => id.toLowerCase() === taskId.toLowerCase())) return;
    if (Number.isInteger(index) && index >= 0 && index <= chain.taskIds.length) chain.taskIds.splice(index, 0, taskId);
    else chain.taskIds.push(taskId);
    this.renderChainPanel();
  }

  removeTaskFromChain(taskId) {
    const chain = this.getActiveChain();
    if (!chain) return;
    chain.taskIds = chain.taskIds.filter(id => id !== taskId);
    this.renderChainPanel();
  }

  reorderChainTask(taskId, targetIndex) {
    const chain = this.getActiveChain();
    if (!chain) return;
    const from = chain.taskIds.findIndex(id => id === taskId);
    if (from < 0 || targetIndex < 0 || targetIndex >= chain.taskIds.length || from === targetIndex) return;
    const [item] = chain.taskIds.splice(from, 1);
    chain.taskIds.splice(targetIndex, 0, item);
    this.renderChainPanel();
  }

  async saveChains(showMessage = true) {
    const active = this.getActiveChain();
    if (active) {
      const name = document.getElementById('chain-name')?.value?.trim();
      if (name) active.name = name;
    }
    try {
      const res = await fetch('/api/chains', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chains: this.chains })
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || '保存串联失败');
        return;
      }
      this.chains = data.chains || [];
      this.activeChainId = active?.id && this.chains.some(chain => chain.id === active.id)
        ? active.id : this.chains[0]?.id || null;
      if (data.snapshot) this.handleSnapshot(data.snapshot);
      if (showMessage) showToast('串联已保存，后续任务会等待前置任务完成');
    } catch {
      showToast('保存串联失败');
    }
  }

  async startActiveChain() {
    const chain = this.getActiveChain();
    if (!chain || chain.taskIds.length === 0) return;
    try {
      const res = await fetch(`/api/chains/${encodeURIComponent(chain.id)}/start`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || '启动串联失败');
        return;
      }
      if (data.snapshot) this.handleSnapshot(data.snapshot);
      showToast(`已放行 ${chain.name}，任务将按顺序等待前置完成`);
    } catch {
      showToast('启动串联失败');
    }
  }

  syncDateFilterControls() {
    const start = document.getElementById('filter-date-start');
    const end = document.getElementById('filter-date-end');
    if (start) {
      start.value = this.filterDateStart;
      start.max = this.filterDateEnd;
    }
    if (end) {
      end.value = this.filterDateEnd;
      end.min = this.filterDateStart;
    }
  }

  setDateRange(start, end) {
    if (start && end && start > end) {
      showToast('开始日期不能晚于结束日期');
      this.syncDateFilterControls();
      return;
    }
    this.filterDateStart = start;
    this.filterDateEnd = end;
    this.syncDateFilterControls();
    this.renderTasks();
  }

  getFilteredTasks() {
    if (!this.snapshot || !this.snapshot.tasks) return [];

    const tasks = this.snapshot.tasks.filter((t) => {
      // Archive filter
      if (!this.showArchived && t.archived) return false;

      // Compare local calendar dates to include both boundary days in full.
      if (this.filterDateStart || this.filterDateEnd) {
        const createdDate = formatLocalDate(t.createdAt);
        if (!createdDate) return false;
        if (this.filterDateStart && createdDate < this.filterDateStart) return false;
        if (this.filterDateEnd && createdDate > this.filterDateEnd) return false;
      }

      // Status multi-select filter
      if (this.selectedStatuses && this.selectedStatuses.size > 0) {
        let matched = false;
        const taskStatus = (t.status || '').toLowerCase();
        for (const s of this.selectedStatuses) {
          if (s === 'stopped' && t.stopped) {
            matched = true;
            break;
          }
          if (s !== 'stopped' && taskStatus === s) {
            matched = true;
            break;
          }
        }
        if (!matched) return false;
      } else if (this.filterStatus && this.filterStatus !== 'all') {
        if (this.filterStatus === 'stopped' && !t.stopped) return false;
        if (this.filterStatus !== 'stopped' && (t.status || '').toLowerCase() !== this.filterStatus.toLowerCase()) return false;
      }

      // Source filter
      if (this.filterSource !== 'all') {
        const sourceVal = (t.sourceGroup || t.source || '').toLowerCase();
        if (sourceVal !== this.filterSource.toLowerCase()) return false;
      }

      // Search keyword filter
      if (this.filterSearch) {
        const q = this.filterSearch.toLowerCase();
        const matchId = t.id && t.id.toLowerCase().includes(q);
        const matchTitle = t.title && t.title.toLowerCase().includes(q);
        const matchProgress = t.progress && t.progress.toLowerCase().includes(q);
        if (!matchId && !matchTitle && !matchProgress) return false;
      }

      // Tag filter
      if (this.selectedTags && this.selectedTags.size > 0) {
        const taskTags = Array.isArray(t.tags) ? t.tags.map(tag => tag.toLowerCase()) : [];
        if (this.tagFilterMode === 'or') {
          let anyMatched = false;
          for (const selected of this.selectedTags) {
            if (taskTags.includes(selected.toLowerCase())) {
              anyMatched = true;
              break;
            }
          }
          if (!anyMatched) return false;
        } else {
          for (const selected of this.selectedTags) {
            if (!taskTags.includes(selected.toLowerCase())) {
              return false;
            }
          }
        }
      }

      return true;
    });

    // Sort by createdAt descending (newest first)
    return tasks.sort((a, b) => {
      const timeA = new Date(a.createdAt || 0).getTime();
      const timeB = new Date(b.createdAt || 0).getTime();
      if (timeB !== timeA) return timeB - timeA;
      return (b.id || '').localeCompare(a.id || '');
    });
  }

  getAllTaskLinks() {
    if (this.snapshot?.graph?.links) return this.snapshot.graph.links;
    const links = [];
    const seen = new Set();
    for (const chain of this.chains || []) {
      if (chain?.enabled === false) continue;
      const source = Array.isArray(chain.links) && chain.links.length > 0
        ? chain.links
        : (chain.taskIds || []).slice(1).map((to, index) => ({ from: chain.taskIds[index], to }));
      for (const link of source) {
        if (!link?.from || !link?.to || link.from.toLowerCase() === link.to.toLowerCase()) continue;
        const key = `${link.from.toLowerCase()}\u0000${link.to.toLowerCase()}`;
        if (!seen.has(key)) {
          seen.add(key);
          links.push({ from: link.from, to: link.to, passParameters: link.passParameters !== false });
        }
      }
    }
    return links;
  }

  getTaskConnections(taskId) {
    const links = this.getAllTaskLinks();
    return {
      incoming: links.filter(link => link.to.toLowerCase() === taskId.toLowerCase()).map(link => link.from),
      outgoing: links.filter(link => link.from.toLowerCase() === taskId.toLowerCase()).map(link => link.to)
    };
  }

  ensureEditableChain() {
    if (this.getActiveChain()) return this.getActiveChain();
    const id = `chain-${Date.now().toString(36)}`;
    const chain = { id, name: `串联 ${this.chains.length + 1}`, taskIds: [], links: [], enabled: true };
    this.chains.push(chain);
    this.activeChainId = id;
    return chain;
  }

  wouldCreateLinkCycle(chain, from, to) {
    const links = chain.links || [];
    const seen = new Set([to.toLowerCase()]);
    const visit = (id) => {
      for (const link of links) {
        if (link.from?.toLowerCase() !== id.toLowerCase()) continue;
        const next = link.to.toLowerCase();
        if (next === from.toLowerCase()) return true;
        if (!seen.has(next)) {
          seen.add(next);
          if (visit(link.to)) return true;
        }
      }
      return false;
    };
    return visit(to);
  }

  async addTaskLink(from, to, passParameters = true) {
    if (!from || !to || from.toLowerCase() === to.toLowerCase()) return;
    const chain = this.ensureEditableChain();
    chain.links = Array.isArray(chain.links) ? chain.links : [];
    if (this.wouldCreateLinkCycle(chain, from, to)) {
      showToast('连接会形成循环，已取消');
      return;
    }
    const exists = chain.links.some(link => link.from.toLowerCase() === from.toLowerCase() && link.to.toLowerCase() === to.toLowerCase());
    if (!exists) chain.links.push({ from, to, passParameters: passParameters !== false });
    for (const id of [from, to]) {
      if (!chain.taskIds.some(item => item.toLowerCase() === id.toLowerCase())) chain.taskIds.push(id);
    }
    this.pendingLinkSource = null;
    this.renderChainPanel();
    await this.saveChains(false);
    this.renderTaskLinks();
    showToast(`已连接：${from} → ${to}`);
  }

  handleTaskPortClick(port) {
    const taskId = port.dataset.id;
    if (!taskId) return;
    if (port.dataset.taskPort === 'out') {
      this.pendingLinkSource = taskId;
      document.querySelectorAll('.task-port').forEach(item => item.classList.remove('active'));
      port.classList.add('active');
      showToast(`已选中 ${taskId} 的接出端口，请点击另一任务的接入端口`);
      return;
    }
    if (this.pendingLinkSource) {
      const from = this.pendingLinkSource;
      this.addTaskLink(from, taskId);
    }
  }

  renderStats() {
    const tasks = this.snapshot.tasks || [];
    const activeTasks = tasks.filter(t => !t.archived);

    const counts = {
      all: activeTasks.length,
      waiting: activeTasks.filter(t => t.status === 'Waiting').length,
      running: activeTasks.filter(t => t.status === 'Running').length,
      stale: activeTasks.filter(t => t.status === 'Stale').length,
      completed: activeTasks.filter(t => t.status === 'Completed').length,
      blocked: activeTasks.filter(t => t.status === 'Blocked').length,
      stopped: activeTasks.filter(t => t.stopped).length
    };

    const setVal = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = val;
    };

    setVal('stat-all', counts.all);
    setVal('stat-waiting', counts.waiting);
    setVal('stat-running', counts.running);
    setVal('stat-stale', counts.stale);
    setVal('stat-completed', counts.completed);
    setVal('stat-blocked', counts.blocked);
    setVal('stat-stopped', counts.stopped);

    // Highlight active stat card
    const noStatusFilter = !this.selectedStatuses || this.selectedStatuses.size === 0;
    document.querySelectorAll('.stat-card').forEach(card => {
      const status = card.dataset.status;
      if (status === 'all') {
        card.classList.toggle('active', noStatusFilter);
      } else {
        card.classList.toggle('active', Boolean(this.selectedStatuses && this.selectedStatuses.has(status)));
      }
    });
  }

  renderStatusFilterDropdown() {
    const listEl = document.getElementById('status-filter-list');
    const badgeEl = document.getElementById('status-filter-count-badge');
    const labelEl = document.getElementById('status-filter-label');
    const summaryEl = document.getElementById('status-filter-summary');
    if (!listEl) return;

    const count = this.selectedStatuses ? this.selectedStatuses.size : 0;
    if (badgeEl) {
      if (count > 0) {
        badgeEl.textContent = count;
        badgeEl.style.display = 'inline-block';
      } else {
        badgeEl.style.display = 'none';
      }
    }

    const tasks = this.snapshot?.tasks || [];
    const activeTasks = tasks.filter(t => !t.archived);

    const statusCounts = {
      waiting: activeTasks.filter(t => t.status === 'Waiting').length,
      running: activeTasks.filter(t => t.status === 'Running').length,
      stale: activeTasks.filter(t => t.status === 'Stale').length,
      completed: activeTasks.filter(t => t.status === 'Completed').length,
      blocked: activeTasks.filter(t => t.status === 'Blocked').length,
      timeout: activeTasks.filter(t => t.status === 'Timeout').length,
      stopped: activeTasks.filter(t => t.stopped).length
    };

    const statusDefs = [
      { id: 'waiting', label: _t('stat.waiting'), icon: '⏳', color: 'var(--status-waiting-fg)' },
      { id: 'running', label: _t('stat.running'), icon: '🚀', color: 'var(--status-running-fg)' },
      { id: 'stale', label: _t('stat.stale'), icon: '⚠️', color: 'var(--status-stale-fg)' },
      { id: 'completed', label: _t('stat.completed'), icon: '✅', color: 'var(--status-completed-fg)' },
      { id: 'blocked', label: _t('stat.blocked'), icon: '🛑', color: 'var(--status-blocked-fg)' },
      { id: 'timeout', label: _t('stat.timeout'), icon: '⏰', color: 'var(--status-timeout-fg)' },
      { id: 'stopped', label: _t('stat.stopped'), icon: '⏹️', color: 'var(--status-stopped-fg)' }
    ];

    if (labelEl) {
      if (count === 0) {
        labelEl.textContent = _t('filter.allStatus');
      } else if (count === 1) {
        const singleId = [...this.selectedStatuses][0];
        const match = statusDefs.find(s => s.id === singleId);
        labelEl.textContent = match ? `${match.icon} ${match.label}` : (_getLanguage() === 'en' ? 'Status Filter' : '状态筛选');
      } else {
        labelEl.textContent = _getLanguage() === 'en' ? `${count} statuses` : `已选 ${count} 种状态`;
      }
    }

    if (summaryEl) {
      if (count === 0) {
        summaryEl.textContent = _t('filter.showAllStatus');
      } else {
        summaryEl.textContent = _getLanguage() === 'en' ? `Filtered by ${count} statuses` : `已筛选 ${count} 种状态`;
      }
    }

    listEl.innerHTML = statusDefs.map(item => {
      const isChecked = Boolean(this.selectedStatuses && this.selectedStatuses.has(item.id));
      const cnt = statusCounts[item.id] ?? 0;
      return `
        <label class="tag-filter-checkbox-item">
          <span style="display: flex; align-items: center; gap: 6px;">
            <input type="checkbox" class="status-filter-checkbox" value="${item.id}" ${isChecked ? 'checked' : ''}>
            <span style="color: ${item.color}; font-weight: 500;">${item.icon} ${item.label}</span>
          </span>
          <span style="font-size: 11px; color: var(--text-muted); background: var(--bg-hover); padding: 1px 5px; border-radius: 8px;">${cnt}</span>
        </label>
      `;
    }).join('');
  }

  updateSourceFilterOptions() {
    const select = document.getElementById('filter-source');
    if (!select) return;

    const sources = new Set(['all']);
    if (this.snapshot && this.snapshot.tasks) {
      this.snapshot.tasks.forEach(t => {
        if (t.source) sources.add(t.source);
      });
    }

    const currentVal = this.filterSource;
    select.innerHTML = '';
    for (const src of sources) {
      const opt = document.createElement('option');
      opt.value = src;
      opt.textContent = src === 'all' ? _t('filter.allSources') : src;
      if (src === 'all') opt.setAttribute('data-i18n', 'filter.allSources');
      if (src === currentVal) opt.selected = true;
      select.appendChild(opt);
    }
  }

  switchView(mode) {
    this.viewMode = mode === 'table' ? 'table' : 'canvas';
    try {
      localStorage.setItem('atb_view_mode', this.viewMode);
    } catch {}
    this.renderTasks();
  }

  renderTasks() {
    const list = this.getFilteredTasks();
    const tableContainer = document.getElementById('tasks-table-container');
    const tableBody = document.getElementById('tasks-table-body');
    const canvasContainer = document.getElementById('tasks-canvas-container');
    const canvasViewport = document.getElementById('canvas-viewport');
    const emptyState = document.getElementById('empty-state');

    if (!list || list.length === 0) {
      if (tableContainer) tableContainer.style.display = 'none';
      if (canvasContainer) canvasContainer.style.display = 'none';
      if (emptyState) {
        emptyState.style.display = 'block';
        if (this.snapshot && this.snapshot.message && this.snapshot.message.includes('不存在')) {
          emptyState.innerHTML = `
            <div class="empty-title" style="color: #EF4444;">⚠️ 当前工作目录在磁盘上不存在</div>
            <p class="form-hint" style="margin: 8px 0 12px 0;">路径：<code style="word-break: break-all;">${escapeHtml(this.snapshot.workDirectory || '')}</code></p>
            <p class="form-hint">请检查磁盘路径是否已移动或删除，或在左侧侧边栏切换至其他工作目录。</p>
          `;
        } else {
          emptyState.innerHTML = `
            <div class="empty-title">${escapeHtml(_t('empty.title'))}</div>
            <p class="form-hint">${escapeHtml(_t('empty.hint'))}</p>
          `;
        }
      }
      return;
    }

    if (emptyState) emptyState.style.display = 'none';
    if (canvasContainer) canvasContainer.style.display = 'flex';

    if (this.viewMode === 'table') {
      if (canvasViewport) canvasViewport.style.display = 'none';
      if (tableContainer) {
        tableContainer.style.display = 'block';
        if (tableBody) {
          tableBody.innerHTML = list.map(t => this.renderTaskTableRowHtml(t)).join('');
        }
      }
      this.syncCanvasToolbarUI();
    } else {
      if (tableContainer) tableContainer.style.display = 'none';
      if (canvasViewport) canvasViewport.style.display = '';
      if (this.activeWorkspaceTab && this.activeWorkspaceTab !== 'tasks') {
        this._needsTaskLayoutRefresh = true;
        this.syncCanvasToolbarUI();
      } else {
        this.renderCanvasView(list);
      }
    }
  }

  getTaskFeedbackProgressData(t, isEn = _getLanguage() === 'en') {
    const isInvalid = t.status === 'Invalid';
    const isScheduled = Boolean(t.scheduledAt && Date.parse(t.scheduledAt) > Date.now());
    const totalStages = Number(t.totalStages) > 0 ? Number(t.totalStages) : 0;
    const completedStages = Math.max(0, Number(t.completedStages) || 0);

    let percent = 0;
    if (t.status === 'Completed') {
      percent = 100;
    } else if (totalStages > 0) {
      percent = Math.max(0, Math.min(100, Math.round((completedStages / totalStages) * 100)));
    }

    let tone = 'waiting';
    if (isInvalid || t.status === 'Blocked' || t.execution?.status === 'Failed') tone = 'blocked';
    else if (t.status === 'Completed') tone = 'completed';
    else if (t.status === 'Stale') tone = 'stale';
    else if (t.status === 'TimedOut') tone = 'timeout';
    else if (isScheduled) tone = 'scheduled';
    else if (t.status === 'Running') tone = 'running';

    const isIndeterminate = tone === 'running' && percent === 0;
    const displayWidth = isIndeterminate ? 44 : percent;
    const segmentCount = (totalStages >= 2 && totalStages <= 12) ? totalStages : 0;
    const filledSegments = segmentCount > 0
      ? (tone === 'completed' ? segmentCount : Math.min(segmentCount, completedStages))
      : 0;

    const previewLine = Array.isArray(t.previewLines)
      ? [...t.previewLines].reverse().map(line => String(line || '').trim()).find(line => line && !/^#{1,6}\s*$/.test(line))
      : '';
    const cleanedPreview = previewLine ? previewLine.replace(/^#+\s*/, '').replace(/^[-*]\s+/, '').trim() : '';
    const rawLastProgress = typeof t.lastProgress === 'string' ? t.lastProgress.trim() : '';
    const cleanedLastProgress = rawLastProgress.replace(/^(?:PROGRESS|进度)\s*:\s*/i, '').trim();

    let summaryText = '';
    if (tone === 'blocked' && t.blockedReason) {
      summaryText = t.blockedReason;
    } else if (cleanedLastProgress) {
      summaryText = cleanedLastProgress;
    } else if (cleanedPreview) {
      summaryText = cleanedPreview;
    } else if (t.progress) {
      summaryText = t.progress;
    } else {
      summaryText = isEn ? 'Waiting for feedback' : '等待回馈更新';
    }

    const stageText = totalStages > 0
      ? `${completedStages}/${totalStages} · ${percent}%`
      : completedStages > 0
        ? (isEn ? `${completedStages} steps` : `${completedStages} 步`)
        : tone === 'running'
          ? (isEn ? 'LIVE' : '执行中')
          : `${percent}%`;

    const kickerText = isEn ? 'Feedback' : '回馈进度';
    const tooltipParts = [
      `${kickerText}: ${rawLastProgress || summaryText}`,
      totalStages > 0 ? `${isEn ? 'Stages' : '阶段'}: ${completedStages}/${totalStages} (${percent}%)` : `${percent}%`,
      t.feedbackDoc ? `${isEn ? 'Doc' : '文档'}: ${t.feedbackDoc}` : ''
    ].filter(Boolean);

    return {
      isInvalid,
      isScheduled,
      totalStages,
      completedStages,
      percent,
      displayWidth,
      isIndeterminate,
      tone,
      segmentCount,
      filledSegments,
      kickerText,
      summaryText,
      stageText,
      tooltipText: tooltipParts.join('\n')
    };
  }

  renderTaskFeedbackFooterHtml(t, { variant = 'canvas', isEn = _getLanguage() === 'en' } = {}) {
    const data = this.getTaskFeedbackProgressData(t, isEn);
    const segmentsHtml = data.segmentCount > 1
      ? `<div class="cool-progress-segments" aria-hidden="true">${Array.from({ length: data.segmentCount }, (_, idx) => (
        `<span class="cool-progress-segment${idx < data.filledSegments ? ' is-done' : ''}"></span>`
      )).join('')}</div>`
      : '';
    const zeroClass = data.displayWidth <= 0 ? ' is-zero' : '';
    const indeterminateClass = data.isIndeterminate ? ' is-indeterminate' : '';
    const showKicker = variant !== 'table';

    return `
      <div class="task-feedback-footer is-${variant} tone-${data.tone}" title="${escapeHtml(data.tooltipText)}">
        <div class="feedback-progress-row">
          <span class="feedback-progress-label">
            <span class="feedback-pulse-dot" aria-hidden="true"></span>
            ${showKicker ? `<span class="feedback-kicker">${escapeHtml(data.kickerText)}</span>` : ''}
            <span class="feedback-summary-text">${escapeHtml(data.summaryText)}</span>
          </span>
          <span class="feedback-progress-metric">${escapeHtml(data.stageText)}</span>
        </div>
        <div class="cool-progress-track${indeterminateClass}${data.segmentCount > 1 ? ' is-segmented' : ''}" role="progressbar" aria-label="${escapeHtml(data.kickerText)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${data.percent}">
          <div class="cool-progress-fill${zeroClass}" style="width: ${data.displayWidth}%">
            <span class="cool-progress-shimmer" aria-hidden="true"></span>
            <span class="cool-progress-glow" aria-hidden="true"></span>
          </div>
          ${segmentsHtml}
        </div>
      </div>
    `;
  }

  renderTaskCardHtml(t) {
    const isInvalid = t.status === 'Invalid';
    const isScheduled = Boolean(t.scheduledAt && Date.parse(t.scheduledAt) > Date.now());
    const statusClass = isScheduled ? 'status-scheduled' : `status-${t.status.toLowerCase()}`;
    const statusText = this.getTaskStatusLabel(t);
    const createdFormatted = formatDateTime(t.createdAt);
    const updatedFormatted = formatDateTime(t.lastChangedAt || t.createdAt);

    const scheduledHtml = isScheduled
      ? `<div class="task-scheduled-box">
          <span>⏰ ${escapeHtml(t.progress || '计划启动中')}</span>
          <button type="button" class="btn btn-sm btn-cancel-schedule" data-id="${escapeHtml(t.id)}" title="取消定时启动">取消定时</button>
        </div>`
      : '';

    const blockedHtml = (t.status === 'Blocked' && t.blockedReason)
      ? `<div class="task-blocked-box"><strong>阻塞原因：</strong>${escapeHtml(t.blockedReason)}</div>`
      : '';
    const chainHtml = t.blockedBy && t.blockedBy.length > 0
      ? `<div class="task-chain-box">🔗 等待前置任务：${escapeHtml(t.blockedBy.join('、'))}</div>`
      : (t.parameterErrors?.length ? `<div class="task-chain-box">等待参数：${escapeHtml(t.parameterErrors[0])}</div>` : t.startRequired ? '<div class="task-chain-box">⏸️ 默认不启动，请点击“启动”放行</div>' : '');

    const warningHtml = (t.warnings && t.warnings.length > 0)
      ? `<div class="form-hint" style="color: #D97706; margin-top: 6px;">⚠️ ${escapeHtml(t.warnings[0])}</div>`
      : '';
    const connections = this.getTaskConnections(t.id);
    const connectionHtml = (connections.incoming.length || connections.outgoing.length)
      ? `<div class="task-connection-summary">
          ${connections.incoming.length ? `<span>↥ ${escapeHtml(connections.incoming.join('、'))}</span>` : ''}
          ${connections.outgoing.length ? `<span>↧ ${escapeHtml(connections.outgoing.join('、'))}</span>` : ''}
        </div>` : '';

    const isEn = _getLanguage() === 'en';
    return `
      <div class="task-card ${t.archived ? 'archived' : ''}" data-id="${escapeHtml(t.id)}" draggable="true">
        <div class="task-port task-port-in" data-task-port="in" data-id="${escapeHtml(t.id)}" draggable="false" title="${isEn ? 'In: Upstream tasks connect here' : '接入：前置任务连接到此处'}">${isEn ? '↥ In' : '↥ 接入'}</div>
        <div class="task-card-header">
          <label class="task-select-wrap" title="${isEn ? 'Select task' : '选择任务启动'}">
            <input type="checkbox" class="task-select" data-id="${escapeHtml(t.id)}" ${this.selectedTaskIds.has(t.id) ? 'checked' : ''}>
          </label>
          <span class="task-id-badge">${escapeHtml(t.id)}</span>
          <div class="task-meta-right">
            <span class="source-badge">${escapeHtml(t.source || 'other')}</span>
            <span class="status-badge ${statusClass}">${statusText}</span>
          </div>
        </div>

        <div class="task-title" title="${escapeHtml(t.title)}">${escapeHtml(t.title)}</div>
        ${this.renderTaskTagsHtml(t)}

        ${isInvalid ? `
          <div class="task-blocked-box" style="background-color: rgba(239, 68, 68, 0.1); border-color: rgba(239, 68, 68, 0.2); color: #EF4444;">
            ${escapeHtml(t.message || (isEn ? 'Invalid card format' : '卡片格式错误'))}
          </div>
        ` : ''}

        ${scheduledHtml}
        ${blockedHtml}
        ${chainHtml}
        ${connectionHtml}
        ${warningHtml}

        <div class="task-card-footer">
          <div class="task-card-times">
            <span class="task-created-time" title="${isEn ? 'Start Time: ' : '开始时间: '}${escapeHtml(createdFormatted)}">${isEn ? '🕒 Start: ' : '🕒 开始: '}${escapeHtml(createdFormatted)}</span>
            <span class="task-updated-time" title="${isEn ? 'Update Time: ' : '更新时间: '}${escapeHtml(updatedFormatted)}">${isEn ? '🔄 Updated: ' : '🔄 更新: '}${escapeHtml(updatedFormatted)}</span>
          </div>
          <div class="card-actions">
            <button class="btn btn-sm btn-detail" data-id="${escapeHtml(t.id)}">${isEn ? 'Details' : '详情'}</button>
            ${!isInvalid ? this.renderTaskChatButton(t, isEn) : ''}
            ${!isInvalid ? `
              ${isScheduled ? `
                <button class="btn btn-sm btn-cancel-schedule" data-id="${escapeHtml(t.id)}" title="${isEn ? 'Cancel schedule' : '取消定时启动'}">${isEn ? 'Cancel' : '取消定时'}</button>
                <button class="btn btn-sm btn-start" data-id="${escapeHtml(t.id)}" title="${isEn ? 'Start immediately' : '立即启动'}">${isEn ? 'Start Now' : '立即启动'}</button>
              ` : t.startRequired ? `
                <button class="btn btn-sm btn-start" data-id="${escapeHtml(t.id)}">${isEn ? 'Start' : '启动'}</button>
              ` : this.canContinueTask(t) ? `
                ${this.renderContinueActionsHtml(t, isEn)}
              ` : t.stopped ? `
                <button class="btn btn-sm btn-resume" data-id="${escapeHtml(t.id)}">${isEn ? 'Resume' : '恢复'}</button>
              ` : t.status === 'Stale' ? `
                <button class="btn btn-sm btn-start" data-id="${escapeHtml(t.id)}" title="${isEn ? 'Click to restart this task' : '点击重新启动执行此任务'}">${isEn ? 'Start' : '启动'}</button>
                <button class="btn btn-sm btn-stop" data-id="${escapeHtml(t.id)}">${isEn ? 'Stop' : '停止'}</button>
              ` : `
                <button class="btn btn-sm btn-stop" data-id="${escapeHtml(t.id)}">${isEn ? 'Stop' : '停止'}</button>
              `}
              <button class="btn btn-sm btn-archive" data-id="${escapeHtml(t.id)}" title="${t.archived ? (isEn ? 'Unarchive' : '取消归档') : (isEn ? 'Archive' : '归档')}">
                ${t.archived ? (isEn ? 'Restore' : '恢复') : (isEn ? 'Archive' : '归档')}
              </button>
            ` : ''}
          </div>
        </div>
        ${!isInvalid ? this.renderTaskFeedbackFooterHtml(t, { variant: 'card', isEn }) : ''}
        <div class="task-port task-port-out" data-task-port="out" data-id="${escapeHtml(t.id)}" draggable="false" title="${isEn ? 'Out: Connect to downstream tasks' : '接出：从此任务连接到后续任务'}">${isEn ? '↧ Out' : '↧ 接出'}</div>
      </div>
    `;
  }

  renderTaskTableRowHtml(t) {
    const isEn = _getLanguage() === 'en';
    const isScheduled = Boolean(t.scheduledAt && Date.parse(t.scheduledAt) > Date.now());
    const statusClass = isScheduled ? 'status-scheduled' : `status-${t.status.toLowerCase()}`;
    const statusText = this.getTaskStatusLabel(t);
    const createdFormatted = formatDateTime(t.createdAt);
    const updatedFormatted = formatDateTime(t.lastChangedAt || t.createdAt);
    const isInvalid = t.status === 'Invalid';
    const executionHint = isScheduled
      ? `<div class="form-hint" style="color: var(--status-scheduled-fg);">⏰ ${isEn ? 'Est. Start: ' : '预计启动: '}${formatDateTime(t.scheduledAt)}</div>`
      : (t.blockedBy?.length
        ? `<div class="form-hint">🔗 ${isEn ? 'Waiting: ' : '等待：'}${escapeHtml(t.blockedBy.join('、'))}</div>`
        : (t.startRequired ? `<div class="form-hint">⏸️ ${isEn ? 'Not Started' : '未启动'}</div>` : ''));

    return `
      <tr data-id="${escapeHtml(t.id)}">
        <td><label class="task-select-wrap" title="${isEn ? 'Select task' : '选择任务启动'}"><input type="checkbox" class="task-select" data-id="${escapeHtml(t.id)}" ${this.selectedTaskIds.has(t.id) ? 'checked' : ''}></label> <span class="task-id-badge">${escapeHtml(t.id)}</span></td>
        <td><div style="font-weight: 600;">${escapeHtml(t.title)}</div>${this.renderTaskTagsHtml(t)}</td>
        <td><span class="source-badge">${escapeHtml(t.source || 'other')}</span></td>
        <td><span class="status-badge ${statusClass}">${statusText}</span></td>
        <td>${!isInvalid ? this.renderTaskFeedbackFooterHtml(t, { variant: 'table', isEn }) : escapeHtml(t.progress || '-')}${executionHint}</td>
        <td class="col-time-cell" title="${isEn ? 'Start Time' : '开始时间'}">${escapeHtml(createdFormatted)}</td>
        <td class="col-time-cell" title="${isEn ? 'Update Time' : '更新时间'}">${escapeHtml(updatedFormatted)}</td>
        <td>
          <div class="card-actions">
            <button class="btn btn-sm btn-detail" data-id="${escapeHtml(t.id)}">${isEn ? 'Details' : '详情'}</button>
            ${!isInvalid ? this.renderTaskChatButton(t, isEn) : ''}
            ${!isInvalid ? `
              ${isScheduled ? `
                <button class="btn btn-sm btn-cancel-schedule" data-id="${escapeHtml(t.id)}" title="${isEn ? 'Cancel schedule' : '取消定时启动'}">${isEn ? 'Cancel' : '取消定时'}</button>
                <button class="btn btn-sm btn-start" data-id="${escapeHtml(t.id)}" title="${isEn ? 'Start immediately' : '立即启动'}">${isEn ? 'Start Now' : '立即启动'}</button>
              ` : t.startRequired ? `
                <button class="btn btn-sm btn-start" data-id="${escapeHtml(t.id)}">${isEn ? 'Start' : '启动'}</button>
              ` : this.canContinueTask(t) ? `
                ${this.renderContinueActionsHtml(t, isEn)}
              ` : t.stopped ? `
                <button class="btn btn-sm btn-resume" data-id="${escapeHtml(t.id)}">${isEn ? 'Resume' : '恢复'}</button>
              ` : t.status === 'Stale' ? `
                <button class="btn btn-sm btn-start" data-id="${escapeHtml(t.id)}" title="${isEn ? 'Click to restart this task' : '点击重新启动执行此任务'}">${isEn ? 'Start' : '启动'}</button>
                <button class="btn btn-sm btn-stop" data-id="${escapeHtml(t.id)}">${isEn ? 'Stop' : '停止'}</button>
              ` : `
                <button class="btn btn-sm btn-stop" data-id="${escapeHtml(t.id)}">${isEn ? 'Stop' : '停止'}</button>
              `}
              <button class="btn btn-sm btn-archive" data-id="${escapeHtml(t.id)}">${t.archived ? (isEn ? 'Restore' : '恢复') : (isEn ? 'Archive' : '归档')}</button>
            ` : ''}
          </div>
        </td>
      </tr>
    `;
  }

  renderTaskLinks() {
    const wrap = document.getElementById('tasks-grid-wrap');
    const svg = document.getElementById('task-links-svg');
    const grid = document.getElementById('tasks-grid');
    if (!wrap || !svg || !grid || this.viewMode !== 'grid') return;
    const wrapRect = wrap.getBoundingClientRect();
    const width = Math.max(wrap.clientWidth, grid.scrollWidth);
    const height = Math.max(wrap.clientHeight, grid.scrollHeight);
    svg.setAttribute('width', String(width));
    svg.setAttribute('height', String(height));
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    const paths = ['<defs><marker id="task-link-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 z" fill="currentColor"></path></marker></defs>'];
    for (const link of this.getAllTaskLinks()) {
      const fromCard = grid.querySelector(`.task-card[data-id="${CSS.escape(link.from)}"]`);
      const toCard = grid.querySelector(`.task-card[data-id="${CSS.escape(link.to)}"]`);
      if (!fromCard || !toCard) continue;
      const from = fromCard.getBoundingClientRect();
      const to = toCard.getBoundingClientRect();
      const x1 = from.left + from.width / 2 - wrapRect.left;
      const y1 = from.bottom - wrapRect.top - 2;
      const x2 = to.left + to.width / 2 - wrapRect.left;
      const y2 = to.top - wrapRect.top + 2;
      const bend = Math.max(28, Math.abs(y2 - y1) * 0.35);
      paths.push(`<path class="task-link-path" d="M ${x1} ${y1} C ${x1} ${y1 + bend}, ${x2} ${y2 - bend}, ${x2} ${y2}" marker-end="url(#task-link-arrow)"></path>`);
    }
    svg.innerHTML = paths.join('');
  }

  initCanvas() {
    let savedZoom = 1.0;
    let savedMode = 'serpentine';
    let savedCompact = false;
    let savedIsolatedCollapsed = false;
    try {
      const z = parseFloat(localStorage.getItem('atb_canvas_zoom'));
      if (!isNaN(z) && z >= 0.25 && z <= 2.0) savedZoom = z;
      const m = localStorage.getItem('atb_canvas_layout_mode');
      if (['serpentine', 'fan', 'layered', 'freeform'].includes(m)) savedMode = m;
      savedCompact = localStorage.getItem('atb_canvas_compact') === 'true';
      savedIsolatedCollapsed = localStorage.getItem('atb_canvas_isolated_collapsed') === 'true';
    } catch {}
    this.canvasZoom = savedZoom;
    this.canvasPan = { x: 20, y: 20 };
    this.canvasLayout = null;
    this.canvasLayoutMode = savedMode;
    this.canvasCompact = savedCompact;
    this.canvasIsolatedCollapsed = savedIsolatedCollapsed;
    this.canvasPositions = {};
    this.canvasPendingLinkFrom = null;
    this._activeNodeDrag = null;
    this._suppressNextCardClick = false;
    this.selectedCanvasTaskIds = new Set();

    this.setupCanvasControls();
    this.setupTemplateModals();
  }

  setupCanvasControls() {
    const viewport = document.getElementById('canvas-viewport');
    const zoomInBtn = document.getElementById('btn-canvas-zoom-in');
    const zoomOutBtn = document.getElementById('btn-canvas-zoom-out');
    const zoomResetBtn = document.getElementById('btn-canvas-zoom-reset');
    const fitBtn = document.getElementById('btn-canvas-fit');
    const selectAllBtn = document.getElementById('btn-canvas-select-all');
    const deselectAllBtn = document.getElementById('btn-canvas-deselect-all');
    const saveTplBtn = document.getElementById('btn-canvas-save-template');
    const openTplBtn = document.getElementById('btn-canvas-open-templates');
    const compactBtn = document.getElementById('btn-canvas-compact');
    const autoArrangeBtn = document.getElementById('btn-canvas-auto-arrange');

    document.querySelectorAll('.canvas-mode-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.layoutMode;
        if (mode === 'table') {
          this.switchView('table');
        } else if (mode) {
          this.setCanvasLayoutMode(mode);
        }
      });
    });

    if (compactBtn) compactBtn.onclick = () => this.toggleCanvasCompact();
    if (autoArrangeBtn) autoArrangeBtn.onclick = () => this.autoArrangeFreeformCanvas();

    if (zoomInBtn) zoomInBtn.onclick = () => this.setCanvasZoom(this.canvasZoom + 0.15);
    if (zoomOutBtn) zoomOutBtn.onclick = () => this.setCanvasZoom(this.canvasZoom - 0.15);
    if (zoomResetBtn) zoomResetBtn.onclick = () => {
      this.canvasPan = { x: 20, y: 20 };
      this.setCanvasZoom(1.0);
    };
    if (fitBtn) fitBtn.onclick = () => this.fitCanvasToScreen();

    if (selectAllBtn) {
      selectAllBtn.onclick = () => {
        const tasks = this.getFilteredTasks();
        this.selectedCanvasTaskIds = new Set(tasks.map(t => t.id));
        tasks.forEach(t => this.selectedTaskIds.add(t.id));
        this.updateCanvasSelectionUI();
      };
    }

    if (deselectAllBtn) {
      deselectAllBtn.onclick = () => {
        this.selectedCanvasTaskIds.clear();
        this.selectedTaskIds.clear();
        this.updateCanvasSelectionUI();
      };
    }

    if (saveTplBtn) {
      saveTplBtn.onclick = () => this.openSaveTemplateModal();
    }

    if (openTplBtn) {
      openTplBtn.onclick = () => this.openTemplateLibraryModal();
    }

    if (viewport) {
      let isPanning = false;
      let isMarquee = false;
      let marqueeEl = null;
      let startX = 0;
      let startY = 0;
      let initialPanX = 0;
      let initialPanY = 0;

      viewport.addEventListener('mousedown', (e) => {
        if (e.target.closest('.canvas-node-card') || e.target.closest('button')) return;
        if (this.canvasPendingLinkFrom) {
          this.setCanvasPendingLinkSource(null);
        }

        startX = e.clientX;
        startY = e.clientY;

        if (e.shiftKey) {
          isMarquee = true;
          marqueeEl = document.createElement('div');
          marqueeEl.className = 'canvas-selection-marquee';
          const vpRect = viewport.getBoundingClientRect();
          marqueeEl.style.left = `${startX - vpRect.left}px`;
          marqueeEl.style.top = `${startY - vpRect.top}px`;
          marqueeEl.style.width = '0px';
          marqueeEl.style.height = '0px';
          viewport.appendChild(marqueeEl);
        } else {
          isPanning = true;
          initialPanX = this.canvasPan.x;
          initialPanY = this.canvasPan.y;
          viewport.classList.add('panning');
        }
      });

      window.addEventListener('mousemove', (e) => {
        if (this._activeNodeDrag) {
          const drag = this._activeNodeDrag;
          const zoom = this.canvasZoom || 1.0;
          const dx = (e.clientX - drag.startX) / zoom;
          const dy = (e.clientY - drag.startY) / zoom;
          if (Math.abs(dx) > 3 || Math.abs(dy) > 3) drag.moved = true;
          if (!drag.moved) return;
          const nx = Math.max(0, Math.round(drag.origX + dx));
          const ny = Math.max(0, Math.round(drag.origY + dy));
          drag.currX = nx;
          drag.currY = ny;
          drag.el.style.left = `${nx}px`;
          drag.el.style.top = `${ny}px`;
          if (drag.boardEl) {
            const needW = nx + drag.el.offsetWidth + 140;
            const needH = ny + drag.el.offsetHeight + 140;
            if (needW > drag.boardEl.offsetWidth) drag.boardEl.style.width = `${needW}px`;
            if (needH > drag.boardEl.offsetHeight) drag.boardEl.style.height = `${needH}px`;
          }
          if (!drag.rafPending) {
            drag.rafPending = true;
            requestAnimationFrame(() => {
              drag.rafPending = false;
              this.renderCanvasEdges();
            });
          }
          return;
        }

        if (isPanning) {
          const dx = e.clientX - startX;
          const dy = e.clientY - startY;
          this.canvasPan.x = initialPanX + dx;
          this.canvasPan.y = initialPanY + dy;
          this.applyCanvasTransform();
        } else if (isMarquee && marqueeEl) {
          const vpRect = viewport.getBoundingClientRect();
          const curX = Math.max(vpRect.left, Math.min(vpRect.right, e.clientX));
          const curY = Math.max(vpRect.top, Math.min(vpRect.bottom, e.clientY));

          const left = Math.min(startX, curX) - vpRect.left;
          const top = Math.min(startY, curY) - vpRect.top;
          const width = Math.abs(curX - startX);
          const height = Math.abs(curY - startY);

          marqueeEl.style.left = `${left}px`;
          marqueeEl.style.top = `${top}px`;
          marqueeEl.style.width = `${width}px`;
          marqueeEl.style.height = `${height}px`;

          const mRect = marqueeEl.getBoundingClientRect();
          document.querySelectorAll('.canvas-node-card').forEach(node => {
            const nRect = node.getBoundingClientRect();
            const overlap = !(nRect.right < mRect.left || nRect.left > mRect.right || nRect.bottom < mRect.top || nRect.top > mRect.bottom);
            const id = node.dataset.id;
            if (overlap) {
              this.selectedCanvasTaskIds.add(id);
              this.selectedTaskIds.add(id);
            }
          });
          this.updateCanvasSelectionUI();
        }
      });

      window.addEventListener('mouseup', () => {
        if (this._activeNodeDrag) {
          const drag = this._activeNodeDrag;
          this._activeNodeDrag = null;
          drag.el.classList.remove('dragging');
          if (drag.moved) {
            this._suppressNextCardClick = true;
            setTimeout(() => { this._suppressNextCardClick = false; }, 60);
            this.canvasPositions = {
              ...(this.canvasPositions || {}),
              [drag.id]: { x: drag.currX, y: drag.currY }
            };
            this.saveCanvasLayout({
              order: this.canvasLayout?.order || [],
              parents: this.canvasLayout?.parentsMap || {},
              positions: this.canvasPositions,
              layoutMode: 'freeform'
            }, { silentRender: true });
          }
        }
        if (isPanning) {
          isPanning = false;
          viewport.classList.remove('panning');
        }
        if (isMarquee) {
          isMarquee = false;
          if (marqueeEl && marqueeEl.parentNode) {
            marqueeEl.parentNode.removeChild(marqueeEl);
          }
          marqueeEl = null;
        }
      });

      viewport.addEventListener('wheel', (e) => {
        e.preventDefault();
        if (e.ctrlKey || e.metaKey) {
          const vpRect = viewport.getBoundingClientRect();
          const mouseX = e.clientX - vpRect.left;
          const mouseY = e.clientY - vpRect.top;
          const oldZoom = this.canvasZoom || 1.0;
          const delta = e.deltaY < 0 ? 0.1 : -0.1;
          const nextZoom = Math.max(0.25, Math.min(2.0, Math.round((oldZoom + delta) * 100) / 100));
          if (nextZoom !== oldZoom) {
            const worldX = (mouseX - this.canvasPan.x) / oldZoom;
            const worldY = (mouseY - this.canvasPan.y) / oldZoom;
            this.canvasPan.x = Math.round(mouseX - worldX * nextZoom);
            this.canvasPan.y = Math.round(mouseY - worldY * nextZoom);
            this.setCanvasZoom(nextZoom);
          }
        } else if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
          const panDelta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
          this.canvasPan.x -= Math.round(panDelta);
          this.applyCanvasTransform();
        } else {
          this.canvasPan.y -= Math.round(e.deltaY);
          this.applyCanvasTransform();
        }
      }, { passive: false });

      window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && this.canvasPendingLinkFrom) {
          this.setCanvasPendingLinkSource(null);
        }
      });
    }
  }

  syncCanvasToolbarUI() {
    const isTable = this.viewMode === 'table';
    const layoutMode = this.canvasLayoutMode || 'serpentine';
    const activeKey = isTable ? 'table' : layoutMode;

    document.querySelectorAll('.canvas-mode-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.layoutMode === activeKey);
    });

    const canvasContainer = document.getElementById('tasks-canvas-container');
    if (canvasContainer) canvasContainer.classList.toggle('is-table-mode', isTable);

    const compactBtn = document.getElementById('btn-canvas-compact');
    if (compactBtn) {
      compactBtn.classList.toggle('active', Boolean(this.canvasCompact));
      compactBtn.style.display = isTable ? 'none' : '';
    }
    const autoArrangeBtn = document.getElementById('btn-canvas-auto-arrange');
    if (autoArrangeBtn) {
      autoArrangeBtn.style.display = (!isTable && layoutMode === 'freeform') ? 'inline-block' : 'none';
    }
    const hintEl = document.getElementById('canvas-toolbar-hint');
    if (hintEl) {
      if (isTable) hintEl.textContent = _t('canvas.hintTable');
      else hintEl.textContent = layoutMode === 'freeform' ? _t('canvas.hintFreeform') : _t('canvas.hint');
    }
  }

  setCanvasLayoutMode(mode) {
    if (mode === 'table') {
      this.switchView('table');
      return;
    }
    if (!['serpentine', 'fan', 'layered', 'freeform'].includes(mode)) return;
    this.canvasLayoutMode = mode;
    this.viewMode = 'canvas';
    try {
      localStorage.setItem('atb_canvas_layout_mode', mode);
      localStorage.setItem('atb_view_mode', 'canvas');
    } catch {}
    this.canvasPan = { x: 20, y: 20 };
    this.renderTasks();
  }

  toggleCanvasCompact() {
    this.canvasCompact = !this.canvasCompact;
    try {
      localStorage.setItem('atb_canvas_compact', String(this.canvasCompact));
    } catch {}
    this.renderCanvasView(this.getFilteredTasks());
  }

  async autoArrangeFreeformCanvas() {
    const tasks = this.getFilteredTasks();
    const parentsMap = this.canvasLayout?.parentsMap || {};
    const order = this.canvasLayout?.order || [];
    const positions = this.computeDefaultFreeformPositions(tasks, parentsMap, order);
    this.canvasPositions = positions;
    this.canvasPan = { x: 20, y: 20 };
    await this.saveCanvasLayout({
      order,
      parents: parentsMap,
      positions,
      layoutMode: 'freeform'
    });
  }

  setCanvasPendingLinkSource(taskId) {
    this.canvasPendingLinkFrom = taskId || null;
    document.querySelectorAll('.canvas-node-card').forEach(card => {
      card.classList.toggle('is-link-source', card.dataset.id === this.canvasPendingLinkFrom);
    });
    document.querySelectorAll('.canvas-port-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.id === this.canvasPendingLinkFrom);
    });
  }

  updateCanvasSelectionUI() {
    const count = this.selectedCanvasTaskIds.size;
    const badge = document.getElementById('canvas-selection-count');
    const saveBtn = document.getElementById('btn-canvas-save-template');

    if (badge) {
      badge.style.display = count > 0 ? 'inline-block' : 'none';
      badge.textContent = _t('canvas.selectedCount', { n: count });
    }
    if (saveBtn) {
      saveBtn.style.display = count > 0 ? 'inline-block' : 'none';
    }
    const scheduleBtn = document.getElementById('btn-canvas-schedule');
    if (scheduleBtn) {
      scheduleBtn.style.display = count > 0 ? 'inline-block' : 'none';
    }

    document.querySelectorAll('.canvas-node-card').forEach(node => {
      const id = node.dataset.id;
      const isSel = this.selectedCanvasTaskIds.has(id);
      node.classList.toggle('is-selected', isSel);
      const chk = node.querySelector('.canvas-task-select');
      if (chk) chk.checked = isSel;
    });

    document.querySelectorAll('#tasks-table-body .task-select').forEach(chk => {
      const id = chk.dataset.id;
      chk.checked = this.selectedTaskIds.has(id);
    });

    this.renderSelectionControls();
  }

  setCanvasZoom(zoom) {
    const clamped = Math.max(0.25, Math.min(2.0, Math.round(zoom * 100) / 100));
    this.canvasZoom = clamped;
    try {
      localStorage.setItem('atb_canvas_zoom', String(clamped));
    } catch {}

    const zoomText = document.getElementById('canvas-zoom-text');
    if (zoomText) {
      zoomText.textContent = `${Math.round(clamped * 100)}%`;
    }

    this.applyCanvasTransform();
    this.renderCanvasEdges();
  }

  applyCanvasTransform() {
    const stage = document.getElementById('canvas-stage');
    if (stage) {
      stage.style.transform = `translate(${this.canvasPan.x}px, ${this.canvasPan.y}px) scale(${this.canvasZoom})`;
    }
  }

  fitCanvasToScreen() {
    const viewport = document.getElementById('canvas-viewport');
    const stage = document.getElementById('canvas-stage');
    const nodesContainer = document.getElementById('canvas-nodes-container');
    if (!viewport || !nodesContainer) return;

    const vpWidth = viewport.clientWidth;
    const vpHeight = viewport.clientHeight;
    const cards = Array.from(document.querySelectorAll('#canvas-nodes-container .canvas-node-card'));
    let minX = 0;
    let minY = 0;
    let contentWidth = nodesContainer.scrollWidth + 60;
    let contentHeight = nodesContainer.scrollHeight + 60;

    if (cards.length > 0 && stage) {
      const stageRect = stage.getBoundingClientRect();
      const zoom = this.canvasZoom || 1.0;
      let maxX = -Infinity;
      let maxY = -Infinity;
      minX = Infinity;
      minY = Infinity;
      for (const card of cards) {
        const r = card.getBoundingClientRect();
        const x1 = (r.left - stageRect.left) / zoom;
        const y1 = (r.top - stageRect.top) / zoom;
        const x2 = x1 + r.width / zoom;
        const y2 = y1 + r.height / zoom;
        if (x1 < minX) minX = x1;
        if (y1 < minY) minY = y1;
        if (x2 > maxX) maxX = x2;
        if (y2 > maxY) maxY = y2;
      }
      if (Number.isFinite(minX) && Number.isFinite(maxX)) {
        contentWidth = Math.max(240, maxX - minX);
        contentHeight = Math.max(160, maxY - minY);
      }
    }

    if (contentWidth <= 0 || contentHeight <= 0) return;

    const pad = 48;
    const scaleX = (vpWidth - pad) / contentWidth;
    const scaleY = (vpHeight - pad) / contentHeight;
    const fitScale = Math.min(1.0, Math.max(0.25, Math.min(scaleX, scaleY)));

    const centeredX = Math.round((vpWidth - contentWidth * fitScale) / 2 - minX * fitScale);
    const centeredY = Math.round((vpHeight - contentHeight * fitScale) / 2 - minY * fitScale);
    this.canvasPan = { x: Math.max(16, centeredX), y: Math.max(16, centeredY) };
    this.setCanvasZoom(fitScale);
  }

  async loadCanvasLayout() {
    try {
      const res = await fetch('/api/layout');
      if (res.ok) {
        const data = await res.json();
        this.canvasLayout = data;
        if (data.positions && typeof data.positions === 'object') {
          this.canvasPositions = { ...data.positions };
        }
        return data;
      }
    } catch {}
    return null;
  }

  computeCanvasGraphLayout(tasks = [], parentsMap = {}, customOrder = []) {
    const validTaskMap = new Map();
    for (const t of tasks) {
      if (t?.id) validTaskMap.set(t.id, t);
    }

    const validParents = {};
    const childrenMap = {};
    for (const id of validTaskMap.keys()) {
      validParents[id] = [];
      childrenMap[id] = [];
    }
    for (const [cid, ps] of Object.entries(parentsMap || {})) {
      if (!validTaskMap.has(cid) || !Array.isArray(ps)) continue;
      const cleaned = Array.from(new Set(ps.filter(p => validTaskMap.has(p) && p !== cid)));
      validParents[cid] = cleaned;
      for (const p of cleaned) childrenMap[p].push(cid);
    }

    const orderIdx = new Map();
    (customOrder || []).forEach((id, i) => {
      if (!orderIdx.has(id)) orderIdx.set(id, i);
    });
    let nextIdx = orderIdx.size;
    for (const id of validTaskMap.keys()) {
      if (!orderIdx.has(id)) orderIdx.set(id, nextIdx++);
    }

    const computeLayersSubset = (subsetTasks) => {
      const subsetSet = new Set(subsetTasks.map(t => t.id));
      const layerOf = {};
      const visiting = new Set();
      const getL = (id) => {
        if (id in layerOf) return layerOf[id];
        if (visiting.has(id)) return 0;
        visiting.add(id);
        let maxP = -1;
        for (const p of validParents[id] || []) {
          if (subsetSet.has(p)) maxP = Math.max(maxP, getL(p));
        }
        const lv = maxP + 1;
        layerOf[id] = lv;
        visiting.delete(id);
        return lv;
      };
      for (const t of subsetTasks) getL(t.id);
      const buckets = new Map();
      for (const t of subsetTasks) {
        const l = layerOf[t.id] || 0;
        if (!buckets.has(l)) buckets.set(l, []);
        buckets.get(l).push(t);
      }
      const layers = Array.from(buckets.keys()).sort((a, b) => a - b).map(layerIndex => {
        const list = buckets.get(layerIndex);
        list.sort((a, b) => (orderIdx.get(a.id) ?? 999999) - (orderIdx.get(b.id) ?? 999999));
        return { layerIndex, tasks: list };
      });
      return { layers, layerOf };
    };

    const sortedIds = Array.from(validTaskMap.keys()).sort((a, b) => (orderIdx.get(a) ?? 999999) - (orderIdx.get(b) ?? 999999));
    const visited = new Set();
    const isolatedTasks = [];
    const clusters = [];

    for (const startId of sortedIds) {
      if (visited.has(startId)) continue;
      if (validParents[startId].length === 0 && childrenMap[startId].length === 0) {
        visited.add(startId);
        isolatedTasks.push(validTaskMap.get(startId));
        continue;
      }
      const compIds = [];
      const queue = [startId];
      visited.add(startId);
      while (queue.length > 0) {
        const curr = queue.shift();
        compIds.push(curr);
        const neighbors = [...validParents[curr], ...childrenMap[curr]]
          .sort((a, b) => (orderIdx.get(a) ?? 999999) - (orderIdx.get(b) ?? 999999));
        for (const n of neighbors) {
          if (!visited.has(n)) {
            visited.add(n);
            queue.push(n);
          }
        }
      }
      const compTasks = compIds
        .sort((a, b) => (orderIdx.get(a) ?? 999999) - (orderIdx.get(b) ?? 999999))
        .map(id => validTaskMap.get(id));
      const { layers } = computeLayersSubset(compTasks);
      clusters.push({
        id: `cluster-${clusters.length + 1}`,
        tasks: layers.flatMap(l => l.tasks),
        layers
      });
    }

    const globalLayered = computeLayersSubset(sortedIds.map(id => validTaskMap.get(id)));
    return {
      clusters,
      isolatedTasks,
      layers: globalLayered.layers,
      validParents,
      childrenMap
    };
  }

  computeSerpentineCoords(cluster, validParents, options = {}) {
    const columnsPerRow = Math.max(1, Math.min(6, options.columnsPerRow || 4));
    const cardWidth = options.cardWidth || 236;
    const cardHeight = options.cardHeight || 114;
    const gapX = options.gapX || 46;
    const gapY = options.gapY || 46;
    const stackGap = options.stackGap || 16;

    const layers = cluster.layers || [];
    const effectiveCols = Math.min(columnsPerRow, Math.max(1, layers.length));
    const bandMaxHeight = new Map();
    const placements = [];

    layers.forEach((bucket, stepIndex) => {
      const bandIndex = Math.floor(stepIndex / columnsPerRow);
      const posInBand = stepIndex % columnsPerRow;
      const dir = bandIndex % 2 === 1 ? 'rtl' : 'ltr';
      const colIndex = dir === 'rtl' ? (effectiveCols - 1 - posInBand) : posInBand;
      const slotH = bucket.tasks.length * cardHeight + Math.max(0, bucket.tasks.length - 1) * stackGap;
      if (slotH > (bandMaxHeight.get(bandIndex) || 0)) {
        bandMaxHeight.set(bandIndex, slotH);
      }
      placements.push({ stepIndex, bandIndex, colIndex, dir, tasks: bucket.tasks });
    });

    const bandY = new Map();
    let curY = 0;
    for (let b = 0; b < bandMaxHeight.size; b++) {
      bandY.set(b, curY);
      curY += (bandMaxHeight.get(b) || cardHeight) + gapY;
    }

    const nodes = [];
    let maxW = 0;
    let maxH = 0;
    let stepCounter = 1;
    for (const slot of placements) {
      const bY = bandY.get(slot.bandIndex) ?? 0;
      const bH = bandMaxHeight.get(slot.bandIndex) ?? cardHeight;
      const slotH = slot.tasks.length * cardHeight + Math.max(0, slot.tasks.length - 1) * stackGap;
      const startY = bY + Math.round((bH - slotH) / 2);
      const x = slot.colIndex * (cardWidth + gapX);
      slot.tasks.forEach((task, sIdx) => {
        const y = startY + sIdx * (cardHeight + stackGap);
        nodes.push({
          task,
          x,
          y,
          width: cardWidth,
          height: cardHeight,
          stepNumber: stepCounter++,
          bandIndex: slot.bandIndex,
          colIndex: slot.colIndex,
          dir: slot.dir
        });
        maxW = Math.max(maxW, x + cardWidth);
        maxH = Math.max(maxH, y + cardHeight);
      });
    }

    return { nodes, width: maxW, height: maxH };
  }

  computeFanOutCoords(cluster, validParents, childrenMap, options = {}) {
    const cardWidth = options.cardWidth || 236;
    const cardHeight = options.cardHeight || 114;
    const gapX = options.gapX || 62;
    const gapY = options.gapY || 22;
    const rowUnit = cardHeight + gapY;

    const layers = (cluster.layers || []).map(l => ({ layerIndex: l.layerIndex, tasks: [...l.tasks] }));
    const yCenter = new Map();

    for (let li = 0; li < layers.length; li++) {
      const layer = layers[li];
      if (li > 0) {
        layer.tasks.sort((a, b) => {
          const pa = validParents[a.id] || [];
          const pb = validParents[b.id] || [];
          const avgA = pa.length ? pa.reduce((s, id) => s + (yCenter.get(id) ?? 0), 0) / pa.length : 999999;
          const avgB = pb.length ? pb.reduce((s, id) => s + (yCenter.get(id) ?? 0), 0) / pb.length : 999999;
          return avgA - avgB;
        });
      }
      layer.tasks.forEach((t, idx) => {
        const ps = validParents[t.id] || [];
        const preferred = ps.length
          ? ps.reduce((s, id) => s + (yCenter.get(id) ?? idx * rowUnit), 0) / ps.length
          : idx * rowUnit;
        yCenter.set(t.id, idx === 0 ? preferred : Math.max(preferred, yCenter.get(layer.tasks[idx - 1].id) + rowUnit));
      });
    }

    const compSet = new Set(cluster.tasks.map(t => t.id));
    for (let li = layers.length - 2; li >= 0; li--) {
      const layer = layers[li];
      layer.tasks.forEach(t => {
        const cs = (childrenMap[t.id] || []).filter(cid => compSet.has(cid));
        if (cs.length > 0) {
          const ys = cs.map(cid => yCenter.get(cid)).filter(v => v !== undefined);
          if (ys.length > 0) yCenter.set(t.id, (Math.min(...ys) + Math.max(...ys)) / 2);
        }
      });
      for (let i = 1; i < layer.tasks.length; i++) {
        const prev = layer.tasks[i - 1].id;
        const curr = layer.tasks[i].id;
        if (yCenter.get(curr) < yCenter.get(prev) + rowUnit) {
          yCenter.set(curr, yCenter.get(prev) + rowUnit);
        }
      }
    }

    const vals = Array.from(yCenter.values());
    const minY = vals.length ? Math.min(...vals) : 0;
    const nodes = [];
    let maxW = 0;
    let maxH = 0;
    let stepCounter = 1;
    for (const layer of layers) {
      const x = layer.layerIndex * (cardWidth + gapX);
      for (const t of layer.tasks) {
        const y = Math.round((yCenter.get(t.id) ?? 0) - minY);
        nodes.push({
          task: t,
          x,
          y,
          width: cardWidth,
          height: cardHeight,
          stepNumber: stepCounter++,
          dir: 'ltr'
        });
        maxW = Math.max(maxW, x + cardWidth);
        maxH = Math.max(maxH, y + cardHeight);
      }
    }
    return { nodes, width: maxW, height: maxH };
  }

  computeDefaultFreeformPositions(tasks = [], parentsMap = {}, customOrder = []) {
    const graph = this.computeCanvasGraphLayout(tasks, parentsMap, customOrder);
    const viewport = document.getElementById('canvas-viewport');
    const cardWidth = this.canvasCompact ? 200 : 256;
    const cardHeight = this.canvasCompact ? 76 : 168;
    const gapX = this.canvasCompact ? 36 : 46;
    const gapY = this.canvasCompact ? 34 : 46;
    const vpW = Math.max(520, (viewport?.clientWidth || 1040) - 96);
    const cols = Math.max(2, Math.min(5, Math.floor((vpW + gapX) / (cardWidth + gapX))));

    const positions = {};
    let cursorY = 16;
    for (const cluster of graph.clusters) {
      const layout = this.computeSerpentineCoords(cluster, graph.validParents, {
        columnsPerRow: cols,
        cardWidth,
        cardHeight,
        gapX,
        gapY
      });
      for (const node of layout.nodes) {
        positions[node.task.id] = { x: Math.round(node.x + 24), y: Math.round(node.y + cursorY) };
      }
      cursorY += layout.height + 54;
    }

    graph.isolatedTasks.forEach((t, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      positions[t.id] = {
        x: Math.round(24 + col * (cardWidth + gapX)),
        y: Math.round(cursorY + row * (cardHeight + 28))
      };
    });
    return positions;
  }

  getConnectedSubgraphIds(startId, parentsMap = {}) {
    const adj = {};
    for (const [cid, ps] of Object.entries(parentsMap || {})) {
      adj[cid] = adj[cid] || [];
      for (const p of ps || []) {
        adj[p] = adj[p] || [];
        adj[cid].push(p);
        adj[p].push(cid);
      }
    }
    const result = new Set([startId]);
    const queue = [startId];
    while (queue.length > 0) {
      const curr = queue.shift();
      for (const n of adj[curr] || []) {
        if (!result.has(n)) {
          result.add(n);
          queue.push(n);
        }
      }
    }
    return result;
  }

  renderCanvasNodeCardHtml(t, parentsMap, options = {}) {
    const isScheduled = Boolean(t.scheduledAt && Date.parse(t.scheduledAt) > Date.now());
    const statusClass = isScheduled ? 'status-scheduled' : `status-${t.status.toLowerCase()}`;
    const statusText = this.getTaskStatusLabel(t);
    const myParents = parentsMap[t.id] || [];
    const isEn = _getLanguage() === 'en';
    const isSelected = this.selectedCanvasTaskIds.has(t.id) || this.selectedTaskIds.has(t.id);
    const isFreeform = this.canvasLayoutMode === 'freeform';
    const isPendingSource = this.canvasPendingLinkFrom === t.id;
    const stepBadge = options.stepNumber
      ? `<span class="canvas-node-step-badge" title="${isEn ? 'Step order' : '链路步骤'}">#${options.stepNumber}</span>`
      : '';

    const dataAttrs = [
      `data-id="${escapeHtml(t.id)}"`,
      options.layerIdx !== undefined ? `data-layer="${options.layerIdx}"` : '',
      options.bandIndex !== undefined ? `data-band="${options.bandIndex}"` : '',
      options.colIndex !== undefined ? `data-col="${options.colIndex}"` : '',
      options.dir ? `data-dir="${options.dir}"` : ''
    ].filter(Boolean).join(' ');

    const styleAttr = options.style ? ` style="${options.style}"` : '';

    const parentSummaryText = myParents.length > 0
      ? (isEn ? `🔗 Parent: ${myParents.join(', ')}` : `🔗 上级: ${myParents.join(', ')}`)
      : (isEn ? 'Root' : '根任务');

    return `
      <div class="canvas-node-card ${isSelected ? 'is-selected' : ''} ${isPendingSource ? 'is-link-source' : ''}" draggable="${isFreeform ? 'false' : 'true'}" ${dataAttrs}${styleAttr}>
        <div class="canvas-node-header">
          <div style="display: flex; align-items: center; gap: 5px; overflow: hidden; max-width: 155px;">
            <label class="task-select-wrap" title="${isEn ? 'Select task' : '选择此任务'}" onclick="event.stopPropagation();">
              <input type="checkbox" class="task-select canvas-task-select" data-id="${escapeHtml(t.id)}" ${isSelected ? 'checked' : ''}>
            </label>
            ${stepBadge}
            <span class="canvas-node-id" title="${escapeHtml(t.id)}">${escapeHtml(t.id)}</span>
          </div>
          <span class="status-badge ${statusClass}" style="font-size: 10px; padding: 1px 6px;">${statusText}</span>
        </div>
        <div class="canvas-node-title" title="${escapeHtml(t.title)}">${escapeHtml(t.title)}</div>
        <div class="canvas-node-actions">
          ${t.status !== 'Invalid' ? this.renderTaskChatButton(t, isEn) : ''}
          <span class="form-hint canvas-node-parent-hint" style="margin: 0; font-size: 11px;" title="${escapeHtml(parentSummaryText)}">
            ${escapeHtml(parentSummaryText)}
          </span>
          <div class="canvas-node-action-btns">
            <button type="button" class="btn btn-sm canvas-port-btn ${isPendingSource ? 'active' : ''}" data-id="${escapeHtml(t.id)}" title="${isEn ? 'Connect to another card' : '点击后选目标卡片建立连线'}">🔗</button>
            ${myParents.length > 0 ? `<button type="button" class="btn btn-sm btn-unlink" data-id="${escapeHtml(t.id)}" style="padding: 1px 5px; font-size: 10.5px;" title="${isEn ? 'Unlink parents' : '解除所有上级'}">${isEn ? 'Unlink' : '断开'}</button>` : ''}
            <button type="button" class="btn btn-sm btn-node-detail" data-id="${escapeHtml(t.id)}" style="padding: 1px 5px; font-size: 10.5px;">${isEn ? 'Details' : '详情'}</button>
          </div>
        </div>
        ${this.renderTaskFeedbackFooterHtml(t, { variant: 'canvas', isEn })}
      </div>
    `;
  }

  async renderCanvasView(tasksList) {
    const nodesContainer = document.getElementById('canvas-nodes-container');
    if (!nodesContainer) return;

    const layoutData = await this.loadCanvasLayout();
    const tasks = (tasksList !== undefined && tasksList !== null) ? tasksList : this.getFilteredTasks();
    this.syncCanvasToolbarUI();

    if (!tasks || tasks.length === 0) {
      nodesContainer.innerHTML = '<div style="color: var(--text-muted); padding: 40px;">暂无匹配当前筛选条件的任务</div>';
      const svg = document.getElementById('canvas-svg-layer');
      if (svg) svg.innerHTML = '';
      return;
    }

    const parentsMap = layoutData?.parentsMap || {};
    const order = layoutData?.order || [];

    // Keep canvas selection in sync with global selectedTaskIds
    for (const id of this.selectedTaskIds) {
      this.selectedCanvasTaskIds.add(id);
    }

    nodesContainer.classList.toggle('is-compact', Boolean(this.canvasCompact));

    const mode = this.canvasLayoutMode || 'serpentine';
    const isEn = _getLanguage() === 'en';
    const viewport = document.getElementById('canvas-viewport');
    const cardWidth = this.canvasCompact ? 200 : 256;
    const cardHeight = this.canvasCompact ? 76 : 168;
    const gapX = this.canvasCompact ? 36 : 46;
    const gapY = this.canvasCompact ? 34 : 46;
    const vpW = Math.max(460, (viewport?.clientWidth || 1040) - 110);
    const autoCols = Math.max(2, Math.min(5, Math.floor((vpW + gapX) / (cardWidth + gapX))));

    const graph = this.computeCanvasGraphLayout(tasks, parentsMap, order);
    let html = '';

    if (mode === 'layered') {
      for (const layer of graph.layers) {
        const layerIdx = layer.layerIndex;
        const layerTasks = layer.tasks || [];
        const title = layerIdx === 0
          ? (isEn ? 'Layer 1 (Root Tasks)' : '第一层 (初始任务)')
          : (isEn ? `Layer ${layerIdx + 1}` : `第 ${layerIdx + 1} 层级`);

        html += `
          <div class="canvas-layer-row" data-layer="${layerIdx}">
            <div class="canvas-layer-header">
              <span>${escapeHtml(title)}</span>
              <span style="font-size: 11px; opacity: 0.7;">(${layerTasks.length})</span>
            </div>
            <div class="canvas-layer-tasks">
              ${layerTasks.map(t => this.renderCanvasNodeCardHtml(t, parentsMap, { layerIdx })).join('')}
            </div>
          </div>
        `;
      }
    } else if (mode === 'freeform') {
      const defaults = this.computeDefaultFreeformPositions(tasks, parentsMap, order);
      const positions = {};
      let maxRight = 800;
      let maxBottom = 460;
      for (const t of tasks) {
        const pos = this.canvasPositions?.[t.id] || defaults[t.id] || { x: 24, y: 24 };
        positions[t.id] = pos;
        maxRight = Math.max(maxRight, pos.x + cardWidth + 140);
        maxBottom = Math.max(maxBottom, pos.y + cardHeight + 140);
      }
      this.canvasPositions = { ...(this.canvasPositions || {}), ...positions };
      html = `
        <div class="canvas-freeform-board" style="width: ${maxRight}px; height: ${maxBottom}px;">
          ${tasks.map(t => {
            const p = positions[t.id];
            return this.renderCanvasNodeCardHtml(t, parentsMap, {
              style: `position: absolute; left: ${p.x}px; top: ${p.y}px; width: ${cardWidth}px;`
            });
          }).join('')}
        </div>
      `;
    } else {
      // 'serpentine' (S形紧凑) or 'fan' (扇形分支)
      if (graph.clusters.length > 0) {
        for (let idx = 0; idx < graph.clusters.length; idx++) {
          const cluster = graph.clusters[idx];
          const computed = mode === 'fan'
            ? this.computeFanOutCoords(cluster, graph.validParents, graph.childrenMap, {
              cardWidth, cardHeight, gapX: gapX + 16, gapY: Math.max(20, Math.round(gapY * 0.5))
            })
            : this.computeSerpentineCoords(cluster, graph.validParents, {
              columnsPerRow: autoCols, cardWidth, cardHeight, gapX, gapY
            });
          const clusterIds = cluster.tasks.map(t => t.id).join(',');
          const headerTitle = isEn
            ? `🔗 Chain #${idx + 1} · ${cluster.tasks.length} tasks`
            : `🔗 已连接任务链 #${idx + 1} · ${cluster.tasks.length} 个任务`;

          html += `
            <div class="canvas-cluster-card">
              <div class="canvas-cluster-header">
                <span>${escapeHtml(headerTitle)}</span>
                <button type="button" class="btn btn-sm btn-cluster-select" data-ids="${escapeHtml(clusterIds)}" style="padding: 1px 7px; font-size: 11px;">
                  ${isEn ? 'Select Chain' : '选中整链'}
                </button>
              </div>
              <div class="canvas-cluster-board" style="width: ${computed.width}px; height: ${computed.height}px;">
                ${computed.nodes.map(node => this.renderCanvasNodeCardHtml(node.task, parentsMap, {
                  stepNumber: node.stepNumber,
                  bandIndex: node.bandIndex,
                  colIndex: node.colIndex,
                  dir: node.dir,
                  style: `position: absolute; left: ${node.x}px; top: ${node.y}px; width: ${node.width}px;`
                })).join('')}
              </div>
            </div>
          `;
        }
      } else {
        html += `<div class="form-hint" style="margin: 0;">${isEn ? 'No connected chains yet. Drag card A onto B or click 🔗 to link tasks.' : '当前暂无已连接链路：可将卡片 A 拖到 B 上，或点击卡片右下角 🔗 按钮建立连线。'}</div>`;
      }

      if (graph.isolatedTasks.length > 0) {
        const hasClusters = graph.clusters.length > 0;
        const collapsed = hasClusters && this.canvasIsolatedCollapsed;
        html += `
          <div class="canvas-isolated-section ${collapsed ? 'is-collapsed' : ''}">
            <div class="canvas-isolated-header">
              <span>${isEn ? `📦 Unlinked Cards (${graph.isolatedTasks.length})` : `📦 未连线卡片池 (${graph.isolatedTasks.length})`}</span>
              ${hasClusters ? `
                <button type="button" class="btn btn-sm btn-toggle-isolated" style="padding: 1px 8px; font-size: 11px;">
                  ${collapsed ? (isEn ? 'Expand' : '展开') : (isEn ? 'Collapse' : '收起')}
                </button>
              ` : ''}
            </div>
            <div class="canvas-isolated-grid">
              ${graph.isolatedTasks.map(t => this.renderCanvasNodeCardHtml(t, parentsMap)).join('')}
            </div>
          </div>
        `;
      }
    }

    nodesContainer.innerHTML = html;
    this.syncCanvasRenderedBounds();
    this.applyCanvasTransform();
    this.bindCanvasNodeEvents();

    requestAnimationFrame(() => {
      this.syncCanvasRenderedBounds();
      this.renderCanvasEdges();
    });
  }

  syncCanvasRenderedBounds() {
    document.querySelectorAll('#canvas-nodes-container .canvas-cluster-board').forEach(board => {
      const cards = Array.from(board.querySelectorAll('.canvas-node-card'));
      if (cards.length === 0) return;

      // 若是 S 形多行（含 data-band），按真实渲染高度动态确保行间不重叠
      const hasBands = cards.some(c => c.dataset?.band !== undefined);
      if (hasBands) {
        const bandCards = new Map();
        for (const card of cards) {
          const b = Number(card.dataset.band || 0);
          if (!bandCards.has(b)) bandCards.set(b, []);
          bandCards.get(b).push(card);
        }
        const sortedBands = Array.from(bandCards.keys()).sort((a, b) => a - b);
        const minGap = this.canvasCompact ? 32 : 42;
        let requiredBandTop = 0;
        for (const b of sortedBands) {
          const list = bandCards.get(b);
          const currentMinTop = Math.min(...list.map(c => parseFloat(c.style.top) || 0));
          const delta = Math.max(0, requiredBandTop - currentMinTop);
          if (delta > 0) {
            for (const c of list) {
              c.style.top = `${Math.round((parseFloat(c.style.top) || 0) + delta)}px`;
            }
          }
          const maxBandBottom = Math.max(...list.map(c => (parseFloat(c.style.top) || 0) + (c.offsetHeight || 0)));
          requiredBandTop = maxBandBottom + minGap;
        }
      }

      const maxBottom = Math.max(...cards.map(c => (parseFloat(c.style.top) || c.offsetTop || 0) + (c.offsetHeight || 0)));
      const maxRight = Math.max(...cards.map(c => (parseFloat(c.style.left) || c.offsetLeft || 0) + (c.offsetWidth || 0)));
      if (maxBottom > 0) board.style.height = `${Math.ceil(maxBottom)}px`;
      if (maxRight > 0) board.style.width = `${Math.max(parseFloat(board.style.width) || 0, Math.ceil(maxRight))}px`;
    });

    const freeBoard = document.querySelector('#canvas-nodes-container .canvas-freeform-board');
    if (freeBoard) {
      const cards = Array.from(freeBoard.querySelectorAll('.canvas-node-card'));
      if (cards.length > 0) {
        const maxBottom = Math.max(...cards.map(c => (parseFloat(c.style.top) || 0) + (c.offsetHeight || 0))) + 100;
        const maxRight = Math.max(...cards.map(c => (parseFloat(c.style.left) || 0) + (c.offsetWidth || 0))) + 100;
        freeBoard.style.height = `${Math.max(parseFloat(freeBoard.style.height) || 0, Math.ceil(maxBottom))}px`;
        freeBoard.style.width = `${Math.max(parseFloat(freeBoard.style.width) || 0, Math.ceil(maxRight))}px`;
      }
    }
  }

  bindCanvasNodeEvents() {
    const nodes = document.querySelectorAll('.canvas-node-card');
    const isFreeform = this.canvasLayoutMode === 'freeform';
    let draggedId = null;

    nodes.forEach(node => {
      if (isFreeform) {
        node.addEventListener('mousedown', (e) => {
          if (e.button !== 0) return;
          if (e.target.closest('button') || e.target.closest('.task-select-wrap') || e.target.closest('input')) return;
          e.stopPropagation();
          const boardEl = node.closest('.canvas-freeform-board');
          const origX = parseFloat(node.style.left) || 0;
          const origY = parseFloat(node.style.top) || 0;
          node.classList.add('dragging');
          this._activeNodeDrag = {
            id: node.dataset.id,
            el: node,
            boardEl,
            startX: e.clientX,
            startY: e.clientY,
            origX,
            origY,
            currX: origX,
            currY: origY,
            moved: false,
            rafPending: false
          };
        });
      } else {
        node.addEventListener('dragstart', (e) => {
          if (e.target?.closest?.('button, input, label')) {
            e.preventDefault();
            return;
          }
          draggedId = node.dataset.id;
          node.classList.add('dragging');
          if (e.dataTransfer) {
            e.dataTransfer.setData('text/plain', draggedId);
            e.dataTransfer.effectAllowed = 'move';
          }
        });

        node.addEventListener('dragend', () => {
          draggedId = null;
          node.classList.remove('dragging');
          document.querySelectorAll('.canvas-node-card').forEach(n => n.classList.remove('drag-over'));
        });

        node.addEventListener('dragover', (e) => {
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
          if (node.dataset.id !== draggedId) {
            node.classList.add('drag-over');
          }
        });

        node.addEventListener('dragleave', () => {
          node.classList.remove('drag-over');
        });

        node.addEventListener('drop', async (e) => {
          e.preventDefault();
          node.classList.remove('drag-over');
          const targetId = node.dataset.id;
          const sourceId = draggedId || e.dataTransfer?.getData('text/plain');
          draggedId = null;
          if (!sourceId || sourceId === targetId) return;

          // Alt/Shift 拖动用于排序；普通拖动将被拖动卡片设为目标卡片的下级。
          if (e.altKey || e.shiftKey) {
            await this.reorderCanvasTasks(sourceId, targetId);
          } else {
            await this.linkCanvasTasks(targetId, sourceId);
          }
        });
      }

      // 悬停卡片高亮所属连通链路
      node.addEventListener('mouseenter', () => {
        const parentsMap = this.canvasLayout?.parentsMap || {};
        const group = this.getConnectedSubgraphIds(node.dataset.id, parentsMap);
        if (group.size <= 1) return;
        document.querySelectorAll('.canvas-node-card').forEach(n => {
          const inGroup = group.has(n.dataset.id);
          n.classList.toggle('is-chain-highlight', inGroup);
          n.classList.toggle('is-chain-dimmed', !inGroup);
        });
        document.querySelectorAll('.canvas-edge-line').forEach(edge => {
          const inGroup = group.has(edge.dataset.parent) && group.has(edge.dataset.child);
          edge.classList.toggle('is-chain-highlight', inGroup);
          edge.classList.toggle('is-chain-dimmed', !inGroup);
        });
      });

      node.addEventListener('mouseleave', () => {
        document.querySelectorAll('.canvas-node-card').forEach(n => {
          n.classList.remove('is-chain-highlight', 'is-chain-dimmed');
        });
        document.querySelectorAll('.canvas-edge-line').forEach(edge => {
          edge.classList.remove('is-chain-highlight', 'is-chain-dimmed');
        });
      });
    });

    document.querySelectorAll('.canvas-port-btn').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const taskId = btn.dataset.id;
        if (!this.canvasPendingLinkFrom) {
          this.setCanvasPendingLinkSource(taskId);
          showToast(`已选中上级 "${taskId}"，请点击目标下级卡片或其 🔗 端口`);
        } else if (this.canvasPendingLinkFrom === taskId) {
          this.setCanvasPendingLinkSource(null);
        } else {
          const from = this.canvasPendingLinkFrom;
          this.setCanvasPendingLinkSource(null);
          await this.linkCanvasTasks(from, taskId);
        }
      });
    });

    document.querySelectorAll('.btn-cluster-select').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const ids = (btn.dataset.ids || '').split(',').filter(Boolean);
        ids.forEach(id => {
          this.selectedCanvasTaskIds.add(id);
          this.selectedTaskIds.add(id);
        });
        this.updateCanvasSelectionUI();
      });
    });

    document.querySelectorAll('.btn-toggle-isolated').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.canvasIsolatedCollapsed = !this.canvasIsolatedCollapsed;
        try {
          localStorage.setItem('atb_canvas_isolated_collapsed', String(this.canvasIsolatedCollapsed));
        } catch {}
        this.renderCanvasView(this.getFilteredTasks());
      });
    });

    document.querySelectorAll('.btn-unlink').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const taskId = btn.dataset.id;
        if (confirm(`确认要断开任务 "${taskId}" 的所有上级连线吗？`)) {
          await this.unlinkCanvasTask(taskId);
        }
      });
    });

    document.querySelectorAll('.btn-node-detail').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.openTaskDetail(btn.dataset.id);
      });
    });

    // Checkbox selection on canvas cards
    document.querySelectorAll('.canvas-task-select').forEach(chk => {
      chk.addEventListener('change', (e) => {
        e.stopPropagation();
        const id = chk.dataset.id;
        if (chk.checked) {
          this.selectedCanvasTaskIds.add(id);
          this.selectedTaskIds.add(id);
        } else {
          this.selectedCanvasTaskIds.delete(id);
          this.selectedTaskIds.delete(id);
        }
        this.updateCanvasSelectionUI();
      });
      chk.addEventListener('click', (e) => e.stopPropagation());
    });

    nodes.forEach(node => {
      node.addEventListener('click', async (e) => {
        if (this._suppressNextCardClick) return;
        if (e.target.closest('button') || e.target.closest('.task-select-wrap') || e.target.closest('input')) return;
        const id = node.dataset.id;
        if (this.canvasPendingLinkFrom && this.canvasPendingLinkFrom !== id) {
          const from = this.canvasPendingLinkFrom;
          this.setCanvasPendingLinkSource(null);
          await this.linkCanvasTasks(from, id);
          return;
        }
        const nowSelected = !this.selectedCanvasTaskIds.has(id);
        if (nowSelected) {
          this.selectedCanvasTaskIds.add(id);
          this.selectedTaskIds.add(id);
        } else {
          this.selectedCanvasTaskIds.delete(id);
          this.selectedTaskIds.delete(id);
        }
        this.updateCanvasSelectionUI();
      });

      node.addEventListener('dblclick', (e) => {
        if (e.target.closest('button') || e.target.closest('input')) return;
        this.openTaskDetail(node.dataset.id);
      });
    });
  }

  buildCanvasLayoutPayload(order, parents) {
    const payload = { order, parents };
    if (this.canvasPositions && Object.keys(this.canvasPositions).length > 0) {
      payload.positions = this.canvasPositions;
    }
    if (this.canvasLayoutMode === 'freeform') {
      payload.layoutMode = 'freeform';
    }
    return payload;
  }

  async linkCanvasTasks(parentId, childId) {
    const parentsMap = { ...(this.canvasLayout?.parentsMap || {}) };

    if (this.wouldCreateCycleClient(parentsMap, parentId, childId)) {
      alert(`⚠️ 循环依赖拦截：任务 "${parentId}" 与 "${childId}" 之间不能建立上下级连线，否则将产生闭环！`);
      return;
    }

    if (!parentsMap[childId]) parentsMap[childId] = [];
    if (parentsMap[childId].includes(parentId)) {
      showToast('依赖关系已存在');
      return;
    }
    parentsMap[childId].push(parentId);

    const payload = this.buildCanvasLayoutPayload(this.canvasLayout?.order || [], parentsMap);
    await this.saveCanvasLayout(payload);
  }

  async unlinkCanvasTask(childId, parentId = null) {
    const parentsMap = { ...(this.canvasLayout?.parentsMap || {}) };
    if (!parentsMap[childId]) return;

    if (parentId) {
      parentsMap[childId] = parentsMap[childId].filter(p => p !== parentId);
    } else {
      parentsMap[childId] = [];
    }

    const payload = this.buildCanvasLayoutPayload(this.canvasLayout?.order || [], parentsMap);
    await this.saveCanvasLayout(payload);
  }

  async reorderCanvasTasks(sourceId, targetId) {
    const order = [...(this.canvasLayout?.order || [])];
    const sIdx = order.indexOf(sourceId);
    const tIdx = order.indexOf(targetId);

    if (sIdx !== -1 && tIdx !== -1) {
      order.splice(sIdx, 1);
      order.splice(tIdx, 0, sourceId);
    }

    const payload = this.buildCanvasLayoutPayload(order, this.canvasLayout?.parentsMap || {});
    await this.saveCanvasLayout(payload);
  }

  async saveCanvasLayout(payload, options = {}) {
    try {
      const res = await fetch('/api/layout', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      if (res.status === 401 || res.status === 403) {
        this.showAuthModal(() => this.saveCanvasLayout(payload, options));
        return;
      }

      let data;
      const text = await res.text();
      try {
        data = JSON.parse(text);
      } catch (parseErr) {
        console.error('保存编排布局：服务端响应非 JSON 数据:', res.status, text);
        showToast(res.status === 404 ? '编排布局接口未就绪，请重启服务端' : `保存失败 (HTTP ${res.status})`);
        return;
      }

      if (!res.ok) {
        alert(data.error || '保存编排布局失败');
        return;
      }

      this.canvasLayout = data;
      if (data.positions && typeof data.positions === 'object') {
        this.canvasPositions = { ...data.positions };
      }
      if (!options.silentRender) {
        showToast('编排布局已更新');
        const tasks = this.getFilteredTasks();
        await this.renderCanvasView(tasks);
      }
    } catch (err) {
      console.error('saveCanvasLayout 异常:', err);
      showToast('网络请求异常: ' + (err.message || ''));
    }
  }

  wouldCreateCycleClient(parentsMap, fromParentId, toChildId) {
    if (!fromParentId || !toChildId) return false;
    if (fromParentId === toChildId) return true;

    const visited = new Set();
    const queue = [fromParentId];

    while (queue.length > 0) {
      const curr = queue.shift();
      if (curr === toChildId) return true;
      if (visited.has(curr)) continue;
      visited.add(curr);

      const parents = parentsMap[curr] || [];
      for (const p of parents) {
        if (p === toChildId) return true;
        if (!visited.has(p)) {
          queue.push(p);
        }
      }
    }
    return false;
  }

  renderCanvasEdges() {
    const svg = document.getElementById('canvas-svg-layer');
    const stage = document.getElementById('canvas-stage');
    if (!svg || !stage) return;

    const defs = svg.querySelector('defs');
    svg.innerHTML = '';
    if (defs) svg.appendChild(defs);

    const zoom = this.canvasZoom || 1.0;
    if (svg.style && stage.scrollWidth && stage.scrollHeight) {
      svg.style.width = `${Math.max(stage.scrollWidth, stage.clientWidth || 0)}px`;
      svg.style.height = `${Math.max(stage.scrollHeight, stage.clientHeight || 0)}px`;
    }

    const parentsMap = this.canvasLayout?.parentsMap || {};
    const stageRect = stage.getBoundingClientRect();

    const getBox = (rect) => {
      const left = (rect.left - stageRect.left) / zoom;
      const top = (rect.top - stageRect.top) / zoom;
      const width = (rect.width ?? (rect.right - rect.left)) / zoom;
      const height = (rect.height ?? (rect.bottom - rect.top)) / zoom;
      return {
        left,
        top,
        right: left + width,
        bottom: top + height,
        width,
        height,
        cx: left + width / 2,
        cy: top + height / 2
      };
    };

    let pathHtml = '';

    for (const [childId, parentList] of Object.entries(parentsMap)) {
      const childEl = document.querySelector(`.canvas-node-card[data-id="${childId}"]`);
      if (!childEl) continue;
      const c = getBox(childEl.getBoundingClientRect());

      for (const parentId of parentList) {
        const parentEl = document.querySelector(`.canvas-node-card[data-id="${parentId}"]`);
        if (!parentEl) continue;
        const p = getBox(parentEl.getBoundingClientRect());

        const pBand = parentEl.dataset?.band;
        const cBand = childEl.dataset?.band;
        const pDir = parentEl.dataset?.dir;
        const cDir = childEl.dataset?.dir;

        let d = '';
        if (
          pBand !== undefined &&
          cBand !== undefined &&
          Number(cBand) > Number(pBand) &&
          pDir && cDir && pDir !== cDir &&
          Math.abs(p.cx - c.cx) < Math.max(p.width, c.width) * 0.65
        ) {
          // S 形换行拐角：在外侧绘制 U 型折返平滑弧线，避免穿过卡片
          const swing = 32;
          if (pDir === 'ltr') {
            d = `M ${p.right} ${p.cy} C ${p.right + swing} ${p.cy}, ${c.right + swing} ${c.cy}, ${c.right} ${c.cy}`;
          } else {
            d = `M ${p.left} ${p.cy} C ${p.left - swing} ${p.cy}, ${c.left - swing} ${c.cy}, ${c.left} ${c.cy}`;
          }
        } else if (c.left >= p.right + 12) {
          // 从左向右水平连线
          const dx = Math.max(24, (c.left - p.right) * 0.5);
          d = `M ${p.right} ${p.cy} C ${p.right + dx} ${p.cy}, ${c.left - dx} ${c.cy}, ${c.left} ${c.cy}`;
        } else if (p.left >= c.right + 12) {
          // S 形偶数行从右向左反向水平连线
          const dx = Math.max(24, (p.left - c.right) * 0.5);
          d = `M ${p.left} ${p.cy} C ${p.left - dx} ${p.cy}, ${c.right + dx} ${c.cy}, ${c.right} ${c.cy}`;
        } else if (c.bottom <= p.top - 12) {
          // 自由画布中子卡片位于父卡片上方
          const dy = Math.max(30, (p.top - c.bottom) / 2);
          d = `M ${p.cx} ${p.top} C ${p.cx} ${p.top - dy}, ${c.cx} ${c.bottom + dy}, ${c.cx} ${c.bottom}`;
        } else {
          // 经典垂直向下连线（父底中 -> 子顶中）
          const dy = Math.max(30, (c.top - p.bottom) / 2);
          d = `M ${p.cx} ${p.bottom} C ${p.cx} ${p.bottom + dy}, ${c.cx} ${c.top - dy}, ${c.cx} ${c.top}`;
        }

        pathHtml += `
          <path class="canvas-edge-line" d="${d}" data-parent="${escapeHtml(parentId)}" data-child="${escapeHtml(childId)}">
            <title>上级: ${escapeHtml(parentId)} → 下级: ${escapeHtml(childId)}（点击解除上下级连线）</title>
          </path>
        `;
      }
    }

    svg.insertAdjacentHTML('beforeend', pathHtml);

    svg.querySelectorAll('.canvas-edge-line').forEach(pathEl => {
      pathEl.addEventListener('click', async (e) => {
        e.stopPropagation();
        const pId = pathEl.dataset.parent;
        const cId = pathEl.dataset.child;
        if (confirm(`确认要解除上级任务 "${pId}" 与下级任务 "${cId}" 的上下级连线吗？`)) {
          await this.unlinkCanvasTask(cId, pId);
        }
      });
    });
  }

  setupTemplateModals() {
    // 1. 保存模板弹窗
    const modalSave = document.getElementById('modal-template-save');
    const closeSaveBtn = document.getElementById('modal-template-save-close-btn');
    const cancelSaveBtn = document.getElementById('btn-template-save-cancel');
    const submitSaveBtn = document.getElementById('btn-template-save-submit');

    const hideSaveModal = () => {
      if (modalSave) modalSave.style.display = 'none';
      const errMsg = document.getElementById('template-save-error-msg');
      if (errMsg) errMsg.style.display = 'none';
    };

    if (closeSaveBtn) closeSaveBtn.onclick = hideSaveModal;
    if (cancelSaveBtn) cancelSaveBtn.onclick = hideSaveModal;
    if (submitSaveBtn) submitSaveBtn.onclick = () => this.submitSaveTemplate();

    // 2. 模板库弹窗
    const modalList = document.getElementById('modal-template-list');
    const closeListBtn = document.getElementById('modal-template-list-close-btn');
    const listCloseFooterBtn = document.getElementById('btn-template-list-close');

    const hideListModal = () => {
      if (modalList) modalList.style.display = 'none';
    };

    if (closeListBtn) closeListBtn.onclick = hideListModal;
    if (listCloseFooterBtn) listCloseFooterBtn.onclick = hideListModal;

    // 3. 实例化弹窗
    const modalInst = document.getElementById('modal-template-instantiate');
    const closeInstBtn = document.getElementById('modal-template-instantiate-close-btn');
    const cancelInstBtn = document.getElementById('btn-instantiate-cancel');
    const submitInstBtn = document.getElementById('btn-instantiate-submit');
    const inputPrefix = document.getElementById('input-instantiate-prefix');

    const hideInstModal = () => {
      if (modalInst) modalInst.style.display = 'none';
      const errMsg = document.getElementById('instantiate-error-msg');
      if (errMsg) errMsg.style.display = 'none';
    };

    if (closeInstBtn) closeInstBtn.onclick = hideInstModal;
    if (cancelInstBtn) cancelInstBtn.onclick = hideInstModal;
    if (submitInstBtn) submitInstBtn.onclick = () => this.submitInstantiateTemplate();

    if (inputPrefix) {
      inputPrefix.oninput = debounce(() => this.triggerInstantiatePreview(), 300);
    }
  }

  openSaveTemplateModal() {
    const count = this.selectedCanvasTaskIds.size;
    if (count === 0) {
      alert('请先选择至少一张任务卡片');
      return;
    }
    const modal = document.getElementById('modal-template-save');
    const countEl = document.getElementById('template-save-selected-count');
    const nameInput = document.getElementById('input-template-name');
    const descInput = document.getElementById('input-template-desc');
    const checkDocs = document.getElementById('check-template-include-docs');
    const errMsg = document.getElementById('template-save-error-msg');

    if (countEl) countEl.textContent = String(count);
    if (nameInput) nameInput.value = '';
    if (descInput) descInput.value = '';
    if (checkDocs) checkDocs.checked = false;
    if (errMsg) {
      errMsg.style.display = 'none';
      errMsg.textContent = '';
    }

    if (modal) {
      modal.style.display = 'flex';
      setTimeout(() => nameInput?.focus(), 50);
    }
  }

  async submitSaveTemplate() {
    const nameInput = document.getElementById('input-template-name');
    const descInput = document.getElementById('input-template-desc');
    const checkDocs = document.getElementById('check-template-include-docs');
    const errMsg = document.getElementById('template-save-error-msg');
    const submitBtn = document.getElementById('btn-template-save-submit');

    const name = nameInput?.value?.trim();
    if (!name) {
      if (errMsg) {
        errMsg.textContent = '请输入模板名称';
        errMsg.style.display = 'block';
      }
      nameInput?.focus();
      return;
    }

    const payload = {
      name,
      description: descInput?.value?.trim() || '',
      taskIds: Array.from(this.selectedCanvasTaskIds),
      includeTaskDocs: checkDocs?.checked === true
    };

    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = '保存中...';
    }

    try {
      const res = await fetch('/api/templates', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      if (res.status === 401 || res.status === 403) {
        this.showAuthModal(() => this.submitSaveTemplate());
        return;
      }

      const data = await res.json();
      if (!res.ok) {
        if (errMsg) {
          errMsg.textContent = data.error || '保存模板失败';
          errMsg.style.display = 'block';
        }
        return;
      }

      showToast(`已成功保存模板：${name}`);
      const modal = document.getElementById('modal-template-save');
      if (modal) modal.style.display = 'none';
    } catch {
      if (errMsg) {
        errMsg.textContent = '网络请求异常，请重试';
        errMsg.style.display = 'block';
      }
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = '保存模板';
      }
    }
  }

  async openTemplateLibraryModal() {
    const modal = document.getElementById('modal-template-list');
    const loadingEl = document.getElementById('template-list-loading');
    const emptyEl = document.getElementById('template-list-empty');
    const container = document.getElementById('template-cards-container');

    if (modal) modal.style.display = 'flex';
    if (loadingEl) loadingEl.style.display = 'block';
    if (emptyEl) emptyEl.style.display = 'none';
    if (container) container.innerHTML = '';

    try {
      const res = await fetch('/api/templates');
      const data = await res.json();
      const templates = data.templates || [];

      if (loadingEl) loadingEl.style.display = 'none';

      if (templates.length === 0) {
        if (emptyEl) emptyEl.style.display = 'block';
        return;
      }

      let html = '';
      for (const tpl of templates) {
        const timeStr = formatDateTime(tpl.createdAt);
        html += `
          <div class="template-card-item" data-id="${escapeHtml(tpl.id)}">
            <div class="template-item-header">
              <div>
                <div class="template-item-title">${escapeHtml(tpl.name)}</div>
                <div class="template-item-meta" style="margin-top: 4px;">
                  <span>📦 包含 ${tpl.taskCount} 个任务卡片</span>
                  <span>🕒 创建于 ${escapeHtml(timeStr)}</span>
                </div>
              </div>
              <div style="display: flex; gap: 6px;">
                <button type="button" class="btn btn-sm btn-primary btn-tpl-instantiate" data-id="${escapeHtml(tpl.id)}" title="基于此模板生成一组新任务卡片">🚀 生成新任务</button>
                <button type="button" class="btn btn-sm btn-tpl-rename" data-id="${escapeHtml(tpl.id)}">重命名</button>
                <button type="button" class="btn btn-sm btn-tpl-delete" data-id="${escapeHtml(tpl.id)}" style="color: #dc3545;">删除</button>
              </div>
            </div>
            ${tpl.description ? `<p style="font-size: 12.5px; color: var(--text-secondary); margin: 6px 0 0; line-height: 1.4;">${escapeHtml(tpl.description)}</p>` : ''}
            <div class="template-preview-slot" style="margin-top: 8px;">
              <button type="button" class="btn btn-sm btn-tpl-toggle-preview" data-id="${escapeHtml(tpl.id)}" style="font-size: 11px; padding: 2px 8px;">👁️ 展开任务清单与层级</button>
              <div class="template-preview-content" style="display: none; margin-top: 8px;"></div>
            </div>
          </div>
        `;
      }
      if (container) {
        container.innerHTML = html;
        this.bindTemplateListCardEvents();
      }
    } catch {
      if (loadingEl) loadingEl.textContent = '❌ 加载模板失败，请重试';
    }
  }

  bindTemplateListCardEvents() {
    document.querySelectorAll('.btn-tpl-toggle-preview').forEach(btn => {
      btn.onclick = async () => {
        const tplId = btn.dataset.id;
        const cardItem = btn.closest('.template-card-item');
        const contentBox = cardItem?.querySelector('.template-preview-content');
        if (!contentBox) return;

        if (contentBox.style.display === 'block') {
          contentBox.style.display = 'none';
          btn.textContent = '👁️ 展开任务清单与层级';
        } else {
          btn.textContent = '⏳ 加载详情...';
          try {
            const res = await fetch(`/api/templates/${encodeURIComponent(tplId)}`);
            const data = await res.json();
            const tpl = data.template;
            let previewHtml = '<div class="template-tasks-preview"><ol style="padding-left: 20px; margin: 4px 0;">';
            for (const t of tpl.tasks || []) {
              const parents = (t.parentIndices || []).map(p => `步骤 ${p + 1}`).join(', ');
              previewHtml += `
                <li style="margin-bottom: 4px;">
                  <strong>${escapeHtml(t.title)}</strong>
                  <span style="color: var(--text-muted); font-size: 11px; margin-left: 6px;">[来源: ${escapeHtml(t.source || 'default')}${t.agent ? `, Agent: ${escapeHtml(t.agent)}` : ''}]</span>
                  ${parents ? `<span style="margin-left: 8px; color: var(--primary); font-size: 11px;">🔗 上级: ${escapeHtml(parents)}</span>` : '<span style="margin-left: 8px; color: var(--text-muted); font-size: 11px;">(初始步骤)</span>'}
                </li>
              `;
            }
            previewHtml += '</ol></div>';
            contentBox.innerHTML = previewHtml;
            contentBox.style.display = 'block';
            btn.textContent = '🔼 收起预览';
          } catch {
            btn.textContent = '👁️ 展开任务清单与层级';
            alert('加载详情失败');
          }
        }
      };
    });

    document.querySelectorAll('.btn-tpl-rename').forEach(btn => {
      btn.onclick = async () => {
        const tplId = btn.dataset.id;
        const currentTitle = btn.closest('.template-card-item')?.querySelector('.template-item-title')?.textContent || '';
        const newName = prompt('请输入模板的新名称：', currentTitle);
        if (!newName || !newName.trim() || newName.trim() === currentTitle) return;

        try {
          const res = await fetch(`/api/templates/${encodeURIComponent(tplId)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: newName.trim() })
          });
          if (res.status === 401 || res.status === 403) {
            this.showAuthModal(() => this.openTemplateLibraryModal());
            return;
          }
          if (res.ok) {
            showToast('模板名称已更新');
            this.openTemplateLibraryModal();
          } else {
            const err = await res.json();
            alert(err.error || '重命名失败');
          }
        } catch {
          alert('请求失败');
        }
      };
    });

    document.querySelectorAll('.btn-tpl-delete').forEach(btn => {
      btn.onclick = async () => {
        const tplId = btn.dataset.id;
        const title = btn.closest('.template-card-item')?.querySelector('.template-item-title')?.textContent || '';
        if (!confirm(`确定要永久删除任务链模板 "${title}" 吗？此操作无法撤销。`)) return;

        try {
          const res = await fetch(`/api/templates/${encodeURIComponent(tplId)}`, {
            method: 'DELETE'
          });
          if (res.status === 401 || res.status === 403) {
            this.showAuthModal(() => this.openTemplateLibraryModal());
            return;
          }
          if (res.ok) {
            showToast('模板已删除');
            this.openTemplateLibraryModal();
          } else {
            const err = await res.json();
            alert(err.error || '删除模板失败');
          }
        } catch {
          alert('删除失败');
        }
      };
    });

    document.querySelectorAll('.btn-tpl-instantiate').forEach(btn => {
      btn.onclick = async () => {
        const tplId = btn.dataset.id;
        try {
          const res = await fetch(`/api/templates/${encodeURIComponent(tplId)}`);
          const data = await res.json();
          if (res.ok && data.template) {
            this.openTemplateInstantiateModal(data.template);
          }
        } catch {
          alert('加载模板失败');
        }
      };
    });
  }

  openTemplateInstantiateModal(template) {
    this.currentInstantiateTemplate = template;

    const modal = document.getElementById('modal-template-instantiate');
    const nameEl = document.getElementById('instantiate-template-name');
    const countEl = document.getElementById('instantiate-task-count');
    const inputPrefix = document.getElementById('input-instantiate-prefix');
    const previewBox = document.getElementById('instantiate-preview-box');
    const conflictAlert = document.getElementById('instantiate-conflict-alert');
    const errMsg = document.getElementById('instantiate-error-msg');
    const submitBtn = document.getElementById('btn-instantiate-submit');

    if (nameEl) nameEl.textContent = template.name;
    if (countEl) countEl.textContent = String(template.tasks?.length || 0);
    if (inputPrefix) {
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      inputPrefix.value = `chain-${today}`;
    }
    if (conflictAlert) conflictAlert.style.display = 'none';
    if (errMsg) errMsg.style.display = 'none';
    if (submitBtn) submitBtn.disabled = true;

    if (modal) {
      modal.style.display = 'flex';
      setTimeout(() => {
        inputPrefix?.focus();
        this.triggerInstantiatePreview();
      }, 50);
    }
  }

  async triggerInstantiatePreview() {
    if (!this.currentInstantiateTemplate) return;

    const inputPrefix = document.getElementById('input-instantiate-prefix');
    const previewBox = document.getElementById('instantiate-preview-box');
    const conflictAlert = document.getElementById('instantiate-conflict-alert');
    const errMsg = document.getElementById('instantiate-error-msg');
    const submitBtn = document.getElementById('btn-instantiate-submit');

    const prefix = inputPrefix?.value?.trim();
    if (!prefix) {
      if (previewBox) previewBox.innerHTML = '<div style="color: var(--text-muted);">请输入批次前缀以查看将生成的文件清单...</div>';
      if (submitBtn) submitBtn.disabled = true;
      return;
    }

    try {
      const res = await fetch(`/api/templates/${encodeURIComponent(this.currentInstantiateTemplate.id)}/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchPrefix: prefix })
      });

      if (res.status === 401 || res.status === 403) {
        this.showAuthModal(() => this.triggerInstantiatePreview());
        return;
      }

      const data = await res.json();
      if (!res.ok) {
        if (previewBox) previewBox.innerHTML = `<div style="color: #dc3545;">❌ ${escapeHtml(data.error || '前缀不合法')}</div>`;
        if (conflictAlert) conflictAlert.style.display = 'none';
        if (submitBtn) submitBtn.disabled = true;
        return;
      }

      if (data.hasConflicts) {
        if (conflictAlert) {
          conflictAlert.style.display = 'block';
          conflictAlert.innerHTML = `⚠️ 检测到已有同名文件冲突（绝不允许覆盖）：<br><code>${data.conflicts.map(escapeHtml).join('<br>')}</code>`;
        }
        if (submitBtn) submitBtn.disabled = true;
      } else {
        if (conflictAlert) conflictAlert.style.display = 'none';
        if (submitBtn) submitBtn.disabled = false;
      }

      if (previewBox) {
        let html = '<div style="font-weight: 600; margin-bottom: 6px;">将要生成的卡片与文档清单：</div><ul style="padding-left: 18px; margin: 0;">';
        for (const f of data.filesToGenerate || []) {
          const isConflict = (data.conflicts || []).includes(f);
          html += `<li style="margin-bottom: 2px; ${isConflict ? 'color: #dc3545; font-weight: bold;' : ''}">${escapeHtml(f)}${isConflict ? ' (已存在冲突)' : ''}</li>`;
        }
        html += '</ul>';
        previewBox.innerHTML = html;
      }
    } catch {
      if (previewBox) previewBox.innerHTML = '<div style="color: #dc3545;">预览请求异常</div>';
      if (submitBtn) submitBtn.disabled = true;
    }
  }

  async submitInstantiateTemplate() {
    if (!this.currentInstantiateTemplate) return;

    const inputPrefix = document.getElementById('input-instantiate-prefix');
    const errMsg = document.getElementById('instantiate-error-msg');
    const submitBtn = document.getElementById('btn-instantiate-submit');

    const prefix = inputPrefix?.value?.trim();
    if (!prefix) return;

    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = '正在生成卡片...';
    }

    try {
      const res = await fetch(`/api/templates/${encodeURIComponent(this.currentInstantiateTemplate.id)}/instantiate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchPrefix: prefix })
      });

      if (res.status === 401 || res.status === 403) {
        this.showAuthModal(() => this.submitInstantiateTemplate());
        return;
      }

      const data = await res.json();
      if (!res.ok) {
        if (errMsg) {
          errMsg.textContent = data.error || '生成失败';
          errMsg.style.display = 'block';
        }
        return;
      }

      showToast(`🎉 成功生成 ${data.createdCount} 张新任务卡片！`);
      const modal = document.getElementById('modal-template-instantiate');
      const listModal = document.getElementById('modal-template-list');
      if (modal) modal.style.display = 'none';
      if (listModal) listModal.style.display = 'none';

      // 自动切回编排画布并加载新数据
      if (this.viewMode !== 'canvas') {
        this.switchView('canvas');
      }
      await this.refreshTasks();
    } catch {
      if (errMsg) {
        errMsg.textContent = '网络请求异常，请重试';
        errMsg.style.display = 'block';
      }
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = '确认生成新任务';
      }
    }
  }

  loadSavedWorkspaceTab() {
    try {
      const saved = typeof localStorage !== 'undefined'
        ? (localStorage.getItem('afe_workspace_tab') || localStorage.getItem('atb_workspace_tab'))
        : null;
      return saved === 'chat' ? 'chat' : 'tasks';
    } catch {
      return 'tasks';
    }
  }

  setupWorkspaceTabs() {
    document.querySelectorAll('.workspace-tab-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const tab = btn.dataset?.workspaceTab;
        if (tab) this.switchWorkspaceTab(tab);
      });
    });
    this.applyWorkspaceTabUI(this.activeWorkspaceTab);
    this.updateWorkspaceTabStatus();
  }

  applyWorkspaceTabUI(tab) {
    const targetTab = tab === 'chat' ? 'chat' : 'tasks';
    const tasksPanel = document.getElementById('panel-tasks');
    const chatPanel = document.getElementById('panel-chat');
    const tasksBtn = document.getElementById('tab-workspace-tasks');
    const chatBtn = document.getElementById('tab-workspace-chat');

    if (tasksPanel) {
      const active = targetTab === 'tasks';
      tasksPanel.classList.toggle('active', active);
      tasksPanel.style.display = active ? 'flex' : 'none';
      tasksPanel.hidden = !active;
    }
    if (chatPanel) {
      const active = targetTab === 'chat';
      chatPanel.classList.toggle('active', active);
      chatPanel.style.display = active ? 'flex' : 'none';
      chatPanel.hidden = !active;
    }
    if (tasksBtn) {
      const active = targetTab === 'tasks';
      tasksBtn.classList.toggle('active', active);
      tasksBtn.setAttribute('aria-selected', String(active));
    }
    if (chatBtn) {
      const active = targetTab === 'chat';
      chatBtn.classList.toggle('active', active);
      chatBtn.setAttribute('aria-selected', String(active));
    }
  }

  updateWorkspaceTabStatus() {
    const tasksBadge = document.getElementById('tab-tasks-badge');
    const chatStatus = document.getElementById('tab-chat-status');

    if (tasksBadge) {
      const tasks = (this.snapshot?.tasks || []).filter(t => !t.archived);
      const runningCount = tasks.filter(t => t.status === 'Running').length;
      const totalActive = tasks.length;
      if (runningCount > 0) {
        tasksBadge.textContent = String(runningCount);
        tasksBadge.classList.add('is-running');
        tasksBadge.style.display = 'inline-flex';
        tasksBadge.title = _t('workspace.tasksRunningTitle', { n: runningCount });
      } else if (totalActive > 0) {
        tasksBadge.textContent = String(totalActive);
        tasksBadge.classList.remove('is-running');
        tasksBadge.style.display = 'inline-flex';
        tasksBadge.title = _t('workspace.tasksActiveTitle', { n: totalActive });
      } else {
        tasksBadge.classList.remove('is-running');
        tasksBadge.style.display = 'none';
        tasksBadge.title = '';
      }
    }

    if (chatStatus) {
      const isSending = Boolean(this._chatSending);
      chatStatus.textContent = _t('workspace.chatRunning');
      chatStatus.style.display = isSending ? 'inline-flex' : 'none';
    }
  }

  updateChatWorkdirBadge() {
    const badge = document.getElementById('chat-workdir-badge');
    if (!badge) return;
    const dir = this.currentDirectory || this.settings?.workDirectory || '';
    if (!dir) {
      badge.textContent = _t('sidebar.noDirSelected');
      badge.title = '';
      return;
    }
    const match = this.directories?.find(d => this.isPathMatch(d.path, dir));
    const label = match?.alias || dir.split(/[\\/]/).filter(Boolean).pop() || dir;
    badge.textContent = `📁 ${label}`;
    badge.title = `${_t('chat.workdirLabel')}: ${dir}`;
  }

  async syncChatForDirectoryChange(prevDir = '') {
    this.updateChatWorkdirBadge();
    const dirChanged = !prevDir || !this.isPathMatch(prevDir, this.currentDirectory);
    if (dirChanged) {
      if (this._chatSending) {
        this.activeChatId = null;
        this.activeChatMeta = null;
      } else {
        this.activeChatId = null;
        this.activeChatMeta = null;
        this.resetNewChat();
      }
      this.chatSessions = [];
      if (this._workspaceScrollPositions) {
        this._workspaceScrollPositions.chatMessages = 0;
        this._workspaceScrollPositions.chatSidebar = 0;
      }
    }
    await this.loadChatHistory();
  }

  async switchWorkspaceTab(tab, options = {}) {
    const targetTab = tab === 'chat' ? 'chat' : 'tasks';
    const prevTab = this.activeWorkspaceTab;
    const { persist = true, loadChat = true, chatId = null } = options;

    if (prevTab !== targetTab && this._workspaceScrollPositions) {
      if (prevTab === 'tasks') {
        const tasksPanel = document.getElementById('panel-tasks');
        if (tasksPanel) this._workspaceScrollPositions.tasks = tasksPanel.scrollTop || 0;
      } else if (prevTab === 'chat') {
        const msgContainer = document.getElementById('chat-messages-container');
        const sidebarScroll = typeof document.querySelector === 'function'
          ? document.querySelector('.chat-sidebar-scroll')
          : null;
        if (msgContainer) this._workspaceScrollPositions.chatMessages = msgContainer.scrollTop || 0;
        if (sidebarScroll) this._workspaceScrollPositions.chatSidebar = sidebarScroll.scrollTop || 0;
      }
    }

    this.activeWorkspaceTab = targetTab;
    if (persist) {
      try {
        localStorage?.setItem?.('afe_workspace_tab', targetTab);
      } catch {}
    }

    this.applyWorkspaceTabUI(targetTab);
    this.updateWorkspaceTabStatus();

    if (targetTab === 'tasks') {
      const tasksPanel = document.getElementById('panel-tasks');
      if (this._needsTaskLayoutRefresh && this.snapshot) {
        this._needsTaskLayoutRefresh = false;
        this.renderTasks();
      } else if (this.viewMode !== 'table') {
        this.applyCanvasTransform?.();
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => this.renderCanvasEdges?.());
        } else {
          this.renderCanvasEdges?.();
        }
      }
      if (tasksPanel && prevTab !== 'tasks' && this._workspaceScrollPositions) {
        tasksPanel.scrollTop = this._workspaceScrollPositions.tasks || 0;
      }
      return;
    }

    this.updateChatWorkdirBadge();
    if (loadChat) {
      const pendingInit = [];
      if (!this._chatParamsLoaded) pendingInit.push(this.initChatParams());
      if (!this._chatHistoryLoaded || chatId) pendingInit.push(this.loadChatHistory());
      if (pendingInit.length) await Promise.all(pendingInit);
    }

    if (chatId) {
      await this.loadChatSession(chatId);
    } else if (prevTab !== 'chat' && this._workspaceScrollPositions) {
      const msgContainer = document.getElementById('chat-messages-container');
      const sidebarScroll = typeof document.querySelector === 'function'
        ? document.querySelector('.chat-sidebar-scroll')
        : null;
      if (msgContainer && this._workspaceScrollPositions.chatMessages) {
        msgContainer.scrollTop = this._workspaceScrollPositions.chatMessages;
      }
      if (sidebarScroll && this._workspaceScrollPositions.chatSidebar) {
        sidebarScroll.scrollTop = this._workspaceScrollPositions.chatSidebar;
      }
    }
  }

  renderTaskChatButton(task, isEn = _getLanguage() === 'en') {
    return `<button type="button" class="btn btn-sm btn-task-chat" data-id="${escapeHtml(task.id)}" title="${isEn ? 'Discuss this task before continuing execution' : '先讨论这个任务，再选择继续执行'}">${isEn ? '💬 Discuss' : '💬 补充聊天'}</button>`;
  }

  async openTaskChat(taskId) {
    const isEn = _getLanguage() === 'en';
    if (this._chatSending || this._taskChatOpening || this._taskChatContinuing) {
      showToast(isEn ? 'Finish or stop the current reply first' : '请先等待当前回复结束或停止对话');
      return;
    }
    this._taskChatOpening = true;
    try {
      const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/chat`, { method: 'POST' });
      if (response.status === 401 || response.status === 403) {
        this.showAuthModal(() => this.openTaskChat(taskId));
        return;
      }
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || (isEn ? 'Failed to open discussion' : '打开补充聊天失败'));
      this.closeTaskDetail();
      await this.switchWorkspaceTab('chat', { chatId: data.chat.id });
    } catch (error) { showToast(error.message); }
    finally { this._taskChatOpening = false; }
  }

  renderTaskChatContext() {
    const banner = document.getElementById('task-chat-context');
    const taskId = this.activeChatMeta?.contextTaskId;
    const bound = Boolean(taskId);
    const permission = document.getElementById('chat-param-permission');
    if (permission) {
      permission.disabled = bound;
      if (bound) permission.value = 'plan';
    }
    const generate = document.getElementById('check-chat-gen-card');
    if (generate) {
      generate.disabled = bound;
      if (bound) generate.checked = false;
    }
    const form = document.getElementById('task-chat-execute');
    if (!bound && form) form.hidden = true;
    const busy = Boolean(this._chatSending || this._taskChatContinuing);
    const send = document.getElementById('btn-chat-send');
    if (send && this._taskChatContinuing) send.disabled = true;
    else if (send && !this._chatSending) send.disabled = false;
    const confirm = document.getElementById('btn-task-chat-confirm');
    if (confirm) confirm.disabled = busy;
    if (!banner) return;
    banner.hidden = !bound;
    if (!bound) { banner.innerHTML = ''; return; }
    const isEn = _getLanguage() === 'en';
    const task = this.snapshot?.tasks?.find(t => t.id === taskId);
    const canContinue = this.canContinueTask(task) || task?.status === 'Completed';
    banner.innerHTML = `<div><strong>${escapeHtml(taskId)} · ${escapeHtml(task?.title || this.activeChatMeta.contextTaskTitle || '')}</strong><p class="form-hint">${isEn
      ? 'Discussion only · Each message includes the latest task and feedback. Confirm follow-up requirements to continue the original task.'
      : '当前仅讨论方案 · 每次发送都会带入最新任务单和回馈。确认补充要求后，再继续执行原卡片。'}</p></div><div class="task-chat-context-actions"><button type="button" class="btn btn-sm task-chat-view-card">${isEn ? 'View card' : '查看卡片'}</button><button type="button" class="btn btn-sm btn-primary task-chat-continue" ${busy || !canContinue ? 'disabled' : ''} title="${isEn ? 'Available after a task finishes or stops' : '任务结束或停止后可以继续执行'}">${isEn ? 'Continue execution' : '继续执行'}</button></div>`;
    banner.querySelector('.task-chat-view-card')?.addEventListener('click', () => this.openTaskDetail(taskId));
    banner.querySelector('.task-chat-continue')?.addEventListener('click', () => this.prepareTaskChatContinuation());
  }

  async prepareTaskChatContinuation() {
    if (this._chatSending || this._taskChatContinuing) return;
    const chatId = this.activeChatId;
    const taskId = this.activeChatMeta?.contextTaskId;
    const task = this.snapshot?.tasks?.find(t => t.id === taskId);
    if (!taskId || !(this.canContinueTask(task) || task?.status === 'Completed')) return;
    try {
      const response = await fetch(`/api/chats/${encodeURIComponent(chatId)}`);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || '读取讨论失败');
      if (this.activeChatId !== chatId || this._chatSending) return;
      const latest = (data.messages || []).filter(m => m.role === 'assistant' && !m.content.startsWith('❌')).at(-1);
      const input = document.getElementById('task-chat-instruction');
      if (input) input.value = (latest?.content || '').slice(0, 1000);
      const form = document.getElementById('task-chat-execute');
      if (form) form.hidden = false;
      input?.focus();
    } catch (error) { showToast(error.message); }
  }

  setupChatPanel() {
    document.addEventListener('click', (event) => {
      const button = event.target.closest('.btn-task-chat');
      if (!button) return;
      event.stopPropagation();
      this.openTaskChat(button.dataset.id);
    });
    document.getElementById('btn-task-chat-cancel')?.addEventListener('click', () => {
      document.getElementById('task-chat-execute').hidden = true;
    });
    document.getElementById('task-chat-execute')?.addEventListener('submit', async event => {
      event.preventDefault();
      const taskId = this.activeChatMeta?.contextTaskId;
      const instruction = document.getElementById('task-chat-instruction')?.value?.trim();
      if (!taskId || !instruction || this._chatSending || this._taskChatContinuing) return;
      this._taskChatContinuing = true;
      this.renderTaskChatContext();
      try {
        if (await this.continueTask(taskId, instruction, this.activeChatId)) {
          document.getElementById('task-chat-execute').hidden = true;
        }
      } finally {
        this._taskChatContinuing = false;
        this.renderTaskChatContext();
      }
    });
    const newBtn = document.getElementById('btn-chat-new');
    const histBtn = document.getElementById('btn-chat-history');
    const sendBtn = document.getElementById('btn-chat-send');
    const stopBtn = document.getElementById('btn-chat-stop');
    const inputContent = document.getElementById('input-chat-content');
    const agentSelect = document.getElementById('chat-param-agent');
    const permSelect = document.getElementById('chat-param-permission');

    if (newBtn) newBtn.onclick = () => this.resetNewChat();
    if (histBtn) histBtn.onclick = () => this.loadChatHistory();
    if (sendBtn) sendBtn.onclick = () => this.sendChatMessage();
    if (stopBtn) stopBtn.onclick = () => this.stopChatExecution();

    if (inputContent) {
      inputContent.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          if (sendBtn && !sendBtn.disabled) sendBtn.click();
          else this.sendChatMessage();
        }
      });
    }

    if (agentSelect) {
      agentSelect.onchange = () => this.updateChatModelOptions();
    }
    const modelSelect = document.getElementById('chat-param-model');
    if (modelSelect) modelSelect.onchange = () => this.syncChatEffortSelect();

    if (permSelect) {
      permSelect.onchange = () => {
        if (permSelect.value === 'auto') {
          if (!confirm('⚠️ 安全确认：选择 auto 权限将跳过所有工具执行批准，命令将自动以全自动模式执行。确认开启吗？')) {
            permSelect.value = '';
          }
        }
      };
    }
  }

  async initChatParams() {
    const agentSelect = document.getElementById('chat-param-agent');
    if (!agentSelect) return;

    try {
      const res = await fetch('/api/agents');
      const data = await res.json();
      const agents = data.agents || [];
      this._chatAgents = agents;
      const isInstalled = a => (a && (a.status === 'installed' || a.installed === true));
      const displayAgents = agents.length > 0 ? agents : [
        { id: 'antigravity', name: 'Antigravity (agy)', status: 'installed', installed: true },
        { id: 'codex', name: 'Codex CLI', status: 'installed', installed: true }
      ];

      const isEn = _getLanguage() === 'en';
      let html = '';
      for (const a of displayAgents) {
        const inst = isInstalled(a);
        const statusLabel = inst ? (isEn ? 'Installed' : '已安装') : (isEn ? 'Not detected' : '未检测到');
        html += `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name || a.id)} (${statusLabel})</option>`;
      }
      agentSelect.innerHTML = html;

      // 默认优先选中已安装的 agent（优先 antigravity/agy，其次首个已安装 agent）
      const preferred = displayAgents.find(a => (a.id === 'antigravity' || a.id === 'agy') && isInstalled(a))
        || displayAgents.find(isInstalled)
        || displayAgents[0];
      if (preferred) {
        agentSelect.value = preferred.id;
      }
      await this.updateChatModelOptions();
      this._chatParamsLoaded = true;
    } catch {}
  }

  /**
   * 两个设置页下拉框以前在 index.html 里写死，新增 agent（codebuddy）后永远选不到，
   * 于是"获取模型列表"拿到的是别的 agent 的空结果。改为跟注册表同源。
   */
  async populateAgentSelects() {
    let agents = [];
    try {
      const response = await fetch('/api/agents');
      const data = await response.json();
      if (Array.isArray(data?.agents)) agents = data.agents;
    } catch {}
    if (!agents.length && Array.isArray(this._cachedAgentsList)) agents = this._cachedAgentsList;
    if (!agents.length) return;

    for (const id of ['cfg-default-agent-select', 'cfg-agent-default-select']) {
      const select = document.getElementById(id);
      if (!select) continue;
      const current = select.value;
      select.innerHTML = agents.map(a => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name || a.id)}</option>`).join('');
      const desired = current || this.settings?.defaultAgent || '';
      if (agents.some(a => a.id === desired)) select.value = desired;
      else if (agents.some(a => a.id === 'codebuddy')) select.value = 'codebuddy';
    }

    const perAgent = document.getElementById('cfg-agent-default-select');
    if (perAgent && perAgent.value !== this._currentEditingAgentDefaultId) {
      perAgent.dispatchEvent(new Event('change'));
    }
  }

  async fetchAgentModels(agentId, refresh = false) {
    const suffix = refresh ? '?refresh=1' : '';
    const response = await fetch(`/api/agents/${encodeURIComponent(agentId)}/models${suffix}`);
    if (!response.ok) throw new Error('无法获取模型列表');
    const { models } = await response.json();
    const list = Array.isArray(models) ? models : [];
    if (agentId === 'codex') this._codexModels = list;
    return list;
  }

  supportsEffort(agentId, modelId, effort, mapping) {
    if (!effort) return true;
    if (effort === 'ultra' && agentId !== 'codex') return false;
    if (mapping && mapping[effort]?.mapped !== true) return false;
    if (agentId !== 'codex') return true;
    const model = this._codexModels?.find(item => item.id === modelId);
    return !model?.supportedReasoningEfforts || model.supportedReasoningEfforts.includes(effort);
  }

  syncEffortSelect(select, agentId, modelId, mapping) {
    if (!select) return;
    for (const option of select.options || []) {
      option.hidden = option.value === 'ultra' && agentId !== 'codex';
      option.disabled = !this.supportsEffort(agentId, modelId, option.value, mapping);
    }
    if (!this.supportsEffort(agentId, modelId, select.value, mapping)) select.value = '';
  }

  syncChatEffortSelect() {
    const agentId = document.getElementById('chat-param-agent')?.value;
    const modelId = document.getElementById('chat-param-model')?.value;
    const mapping = this._chatAgents?.find(agent => agent.id === agentId)?.mappings?.effort;
    this.syncEffortSelect(document.getElementById('chat-param-effort'), agentId, modelId, mapping);
  }

  renderModelPills(containerEl, inputEl, models = [], onPick = null) {
    if (!containerEl) return;
    if (!Array.isArray(models) || models.length === 0) {
      containerEl.innerHTML = '';
      return;
    }
    const current = inputEl?.value?.trim() || '';
    const isEn = _getLanguage() === 'en';
    const sourceBadge = (src) => {
      if (src === 'cli') return 'CLI';
      if (src === 'config') return isEn ? 'Config' : '配置';
      if (src === 'catalog') return isEn ? 'Catalog' : '目录';
      return '';
    };
    containerEl.innerHTML = models.map(m => {
      const id = typeof m === 'string' ? m : m.id;
      const label = typeof m === 'string' ? m : (m.label || m.id);
      const badge = sourceBadge(m?.source);
      const active = current === id;
      return `<button type="button" class="agent-model-pill${active ? ' active' : ''}" data-model-id="${escapeHtml(id)}" title="${escapeHtml(id)}">${escapeHtml(label)}${badge ? `<span class="agent-model-pill-source">${escapeHtml(badge)}</span>` : ''}</button>`;
    }).join('');

    containerEl.querySelectorAll('.agent-model-pill').forEach(btn => {
      btn.onclick = () => {
        const picked = btn.dataset.modelId || '';
        if (inputEl) inputEl.value = picked;
        containerEl.querySelectorAll('.agent-model-pill').forEach(el => {
          el.classList.toggle('active', (el.dataset.modelId || '') === picked);
        });
        if (typeof onPick === 'function') onPick(picked);
      };
    });
  }

  async updateChatModelOptions() {
    const agentSelect = document.getElementById('chat-param-agent');
    const modelSelect = document.getElementById('chat-param-model');
    if (!agentSelect || !modelSelect) return;

    const agentId = agentSelect.value;
    const permissions = this._chatAgents?.find(agent => agent.id === agentId)?.mappings?.permission;
    const permissionSelect = document.getElementById('chat-param-permission');
    if (permissionSelect && permissions) {
      for (const option of permissionSelect.options) option.disabled = Boolean(option.value) && permissions[option.value]?.mapped !== true;
      if (permissionSelect.selectedOptions[0]?.disabled) permissionSelect.value = '';
    }
    const isEn = _getLanguage() === 'en';
    const previousValue = modelSelect.value || '';
    modelSelect.innerHTML = `<option value="">${isEn ? 'Default Model' : '默认模型'}</option>`;
    this.syncChatEffortSelect();

    if (!agentId) return;

    try {
      const models = await this.fetchAgentModels(agentId);
      if (agentSelect.value !== agentId) return;
      for (const m of models) {
        const id = typeof m === 'string' ? m : m.id;
        const name = typeof m === 'string' ? m : (m.label || m.name || m.id);
        modelSelect.insertAdjacentHTML('beforeend', `<option value="${escapeHtml(id)}">${escapeHtml(name)}</option>`);
      }
      const savedDefault = this.settings?.agentDefaults?.[agentId]?.model || '';
      const hasLiveCliModels = models.some(m => m?.source === 'cli');
      const staleDefault = agentId === 'antigravity' && savedDefault === 'gemini-3.8-flash-high'
        && hasLiveCliModels && !models.some(m => m.id === savedDefault);
      if (previousValue && models.some(m => (typeof m === 'string' ? m : m.id) === previousValue)) {
        modelSelect.value = previousValue;
      } else if (!this.activeChatId && staleDefault && models.length > 0) {
        modelSelect.value = typeof models[0] === 'string' ? models[0] : models[0].id;
      } else if (savedDefault && modelSelect.options?.[0]) {
        modelSelect.options[0].textContent = `${isEn ? 'Default' : '默认模型'} (${savedDefault})`;
      }
      this.syncChatEffortSelect();
    } catch {}
  }

  resetNewChat() {
    const isEn = _getLanguage() === 'en';
    if (this._chatSending) {
      showToast(isEn ? 'Please wait for current reply to finish or stop chat first' : '请等待当前回复结束，或先停止当前对话');
      return;
    }
    this._chatLoadSeq = (this._chatLoadSeq || 0) + 1;
    this.activeChatId = null;
    this.activeChatMeta = null;
    this.renderTaskChatContext();

    const titleEl = document.getElementById('chat-current-title');
    const metaEl = document.getElementById('chat-meta-info');
    const msgContainer = document.getElementById('chat-messages-container');
    const statusInd = document.getElementById('chat-status-indicator');
    const stopBtn = document.getElementById('btn-chat-stop');

    if (titleEl) titleEl.textContent = _t('chat.newChatTitle');
    if (metaEl) metaEl.textContent = _t('chat.unboundSession');
    if (statusInd) statusInd.textContent = _t('chat.statusReady');
    if (stopBtn) stopBtn.style.display = 'none';
    this.renderChatHistory();

    if (msgContainer) {
      msgContainer.innerHTML = `
        <div id="chat-welcome-box" style="text-align: center; padding: 40px 16px; color: var(--text-muted);">
          <div style="font-size: 32px; margin-bottom: 8px;">🤖</div>
          <div style="font-weight: 600; font-size: 14px;">${_t('chat.welcomeTitle')}</div>
          <div style="font-size: 12px; margin-top: 4px;">${_t('chat.welcomeHint')}</div>
        </div>
      `;
    }
  }

  async loadChatSession(chatId) {
    if (!chatId) return;
    const isEn = _getLanguage() === 'en';
    if (this._chatSending) {
      showToast(isEn ? 'Please wait for current reply to finish or stop chat first' : '请等待当前回复结束，或先停止当前对话');
      return;
    }
    const loadSeq = (this._chatLoadSeq = (this._chatLoadSeq || 0) + 1);
    const statusInd = document.getElementById('chat-status-indicator');
    if (statusInd) statusInd.textContent = isEn ? 'Loading session...' : '正在切换对话...';
    const historyContainer = document.getElementById('chat-history-container');
    historyContainer?.querySelectorAll?.('.chat-history-item')?.forEach?.(el => {
      const id = el.getAttribute?.('data-id') || el.dataset?.id;
      el.classList?.toggle?.('active', id === chatId);
    });
    try {
      const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}`);
      if (loadSeq !== this._chatLoadSeq) return;
      if (!res.ok) {
        showToast(isEn ? 'Failed to read chat history' : '读取对话历史失败');
        return;
      }
      const data = await res.json();
      if (loadSeq !== this._chatLoadSeq) return;
      this.activeChatId = data.meta.id;
      this.activeChatMeta = data.meta;
      const followup = document.getElementById('task-chat-execute');
      if (followup) followup.hidden = true;
      this.renderTaskChatContext();

      const titleEl = document.getElementById('chat-current-title');
      const metaEl = document.getElementById('chat-meta-info');
      const agentSelect = document.getElementById('chat-param-agent');
      const effortSelect = document.getElementById('chat-param-effort');
      const permSelect = document.getElementById('chat-param-permission');

      if (titleEl) titleEl.textContent = data.meta.title || (isEn ? 'Chat' : '对话');
      if (metaEl) {
        metaEl.textContent = isEn ? `ID: ${data.meta.id} | Updated ${formatDateTime(data.meta.updatedAt)}` : `ID: ${data.meta.id} | 更新于 ${formatDateTime(data.meta.updatedAt)}`;
      }

      if (agentSelect && data.meta.agent) agentSelect.value = data.meta.agent;
      if (effortSelect) effortSelect.value = data.meta.effort || '';
      if (permSelect) permSelect.value = data.meta.permission || '';

      this.syncChatEffortSelect();
      this.renderChatHistory();
      this.renderChatMessages(data.messages || []);

      await this.updateChatModelOptions();
      if (loadSeq !== this._chatLoadSeq) return;
      const modelSelect = document.getElementById('chat-param-model');
      if (modelSelect && data.meta.model) modelSelect.value = data.meta.model;
      this.syncChatEffortSelect();
      this.renderTaskChatContext();
    } catch {
      if (loadSeq === this._chatLoadSeq) {
        showToast(isEn ? 'Failed to load session' : '加载会话失败');
      }
    } finally {
      if (loadSeq === this._chatLoadSeq && statusInd && !this._chatSending) {
        statusInd.textContent = isEn ? 'Ready' : '就绪';
      }
    }
  }

  formatTraceDuration(durationMs, isEn) {
    if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return '';
    if (durationMs < 1000) return '<1s';
    const totalSec = Math.round(durationMs / 1000);
    if (totalSec < 60) return `${totalSec}s`;
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  }

  formatTraceUsageText(usage, isEn) {
    if (!usage || typeof usage !== 'object') return '';
    const parts = [];
    if (typeof usage.totalTokens === 'number') parts.push(`${isEn ? 'Total' : '总计'} ${usage.totalTokens.toLocaleString()}`);
    if (typeof usage.inputTokens === 'number') parts.push(`${isEn ? 'In' : '输入'} ${usage.inputTokens.toLocaleString()}`);
    if (typeof usage.outputTokens === 'number') parts.push(`${isEn ? 'Out' : '输出'} ${usage.outputTokens.toLocaleString()}`);
    if (typeof usage.cachedTokens === 'number' && usage.cachedTokens > 0) parts.push(`${isEn ? 'Cached' : '缓存'} ${usage.cachedTokens.toLocaleString()}`);
    if (typeof usage.thinkingTokens === 'number' && usage.thinkingTokens > 0) parts.push(`${isEn ? 'Think' : '思考'} ${usage.thinkingTokens.toLocaleString()}`);
    return parts.join(' · ');
  }

  formatTraceSummary(trace, isEn, fallbackStepCount = null, fallbackDurationMs = null) {
    const steps = Array.isArray(trace?.steps) ? trace.steps : [];
    const total = fallbackStepCount !== null ? fallbackStepCount : steps.length;
    const done = fallbackStepCount !== null ? fallbackStepCount : steps.filter(s => s?.status !== 'active').length;
    const durMs = typeof trace?.durationMs === 'number' ? trace.durationMs : fallbackDurationMs;
    const dur = this.formatTraceDuration(durMs, isEn);
    const stepText = total > 0 ? (isEn ? `${done}/${total} steps` : `${done}/${total} 步`) : '';
    if (dur && stepText) return isEn ? `Worked for ${dur} · ${stepText}` : `耗时 ${dur} · ${stepText}`;
    if (dur) return isEn ? `Worked for ${dur}` : `耗时 ${dur}`;
    if (stepText) return isEn ? `Execution · ${stepText}` : `执行过程 · ${stepText}`;
    return isEn ? 'Execution Stats' : '执行统计';
  }

  renderTraceStepHtml(step, isEn) {
    if (!step || typeof step !== 'object') return '';
    if (step.kind === 'thought') {
      return `<div class="chat-trace-entry kind-thought"><div class="chat-trace-entry-head">💭 ${isEn ? 'Thinking' : '思考过程'}</div><div>${escapeHtml(step.text || '')}</div></div>`;
    }
    if (step.kind === 'tool') {
      const st = step.status || 'done';
      const icon = st === 'error' ? '❌' : (st === 'done' ? '✅' : '🔧');
      const detailHtml = step.detail ? `<pre class="chat-trace-entry-output">${escapeHtml(step.detail)}</pre>` : '';
      return `<div class="chat-trace-entry kind-tool status-${escapeHtml(st)}"><div class="chat-trace-entry-head">${icon} ${escapeHtml(step.title || (isEn ? 'Tool Call' : '工具执行'))}</div>${detailHtml}</div>`;
    }
    if (step.kind === 'status') {
      return `<div class="chat-trace-entry${step.stderr ? ' is-stderr' : ''}"><span>• ${escapeHtml(step.text || '')}</span></div>`;
    }
    if (step.text) {
      return `<div class="chat-trace-entry${step.stderr ? ' is-stderr' : ''}"><span>${escapeHtml(step.text)}</span></div>`;
    }
    return '';
  }

  renderTraceBlockHtml(trace, isEn) {
    if (!trace || typeof trace !== 'object') return '';
    const steps = Array.isArray(trace.steps) ? trace.steps : [];
    const usageText = this.formatTraceUsageText(trace.usage, isEn);
    if (steps.length === 0 && !usageText) return '';
    const hasError = steps.some(s => s?.status === 'error' || s?.stderr);
    const summary = this.formatTraceSummary(trace, isEn);
    const badge = typeof trace.usage?.totalTokens === 'number'
      ? `${trace.usage.totalTokens.toLocaleString()} tok`
      : '';
    const stepsHtml = steps.map(s => this.renderTraceStepHtml(s, isEn)).join('');
    const usageRowHtml = usageText
      ? `<div class="chat-trace-usage">📊 ${escapeHtml(usageText)}</div>`
      : '';
    return `
      <details class="chat-live-trace chat-history-trace">
        <summary class="chat-trace-summary">
          <span class="chat-trace-dot ${hasError ? 'error' : 'done'}"></span>
          <span class="chat-trace-heading">${escapeHtml(summary)}</span>
          <span class="chat-trace-count">${escapeHtml(badge)}</span>
        </summary>
        <div class="chat-trace-list">
          ${stepsHtml}
          ${usageRowHtml}
        </div>
      </details>
    `;
  }

  renderChatMessages(messages = []) {
    const container = document.getElementById('chat-messages-container');
    if (!container) return;

    if (messages.length === 0) {
      container.innerHTML = `<div id="chat-welcome-box" class="empty-state"><div class="empty-title">${this.activeChatMeta?.contextTaskId
        ? (_getLanguage() === 'en' ? 'What needs to improve in this task?' : '这个任务哪里需要改进？') : _t('chat.welcomeTitle')}</div><p class="form-hint">${this.activeChatMeta?.contextTaskId
        ? (_getLanguage() === 'en' ? 'Discuss the result or blocker first. Execution starts only after you confirm the follow-up requirements.' : '可以直接讨论结果、卡点和解决方案。确认补充要求后，再选择继续执行。') : _t('chat.welcomeHint')}</p></div>`;
      return;
    }

    const isEn = _getLanguage() === 'en';
    let html = '';
    for (const msg of messages) {
      const isUser = msg.role === 'user';
      const roleName = isUser ? _t('chat.userLabel') : (isEn ? 'Agent Assistant' : 'Agent 助手');
      const timeStr = formatRelativeTime(msg.time);

      let contentHtml = '';
      if (isUser) {
        contentHtml = escapeHtml(msg.content);
      } else {
        const traceHtml = msg.trace ? this.renderTraceBlockHtml(msg.trace, isEn) : '';
        contentHtml = `${traceHtml}${renderMarkdown(msg.content)}`;
      }

      html += `
        <div class="chat-message-item ${isUser ? 'user' : 'assistant'}">
          <div class="chat-bubble">
            ${contentHtml}
          </div>
          <div class="chat-bubble-meta">
            <span>${roleName}</span>
            <span>${timeStr}</span>
            ${msg.contextMode === 'history' ? `<span title="${isEn ? 'Context stitched from history since this agent lacks native session continuity' : '由于本 Agent 未提供原生会话延续，通过前文拼接保持记忆'}" style="color: #f59e0b;">(${isEn ? 'History Stitched Context' : '历史拼接上下文'})</span>` : ''}
          </div>
        </div>
      `;
    }

    container.innerHTML = html;
    container.scrollTop = container.scrollHeight;
  }

  async showCliConfirmDialog(payload = {}) {
    const modal = document.getElementById('modal-cli-confirm');
    const isEn = (typeof _getLanguage === 'function' && _getLanguage() === 'en')
      || (typeof getLanguage === 'function' && getLanguage() === 'en');
    if (!modal) {
      const ok = typeof window !== 'undefined' && typeof window.confirm === 'function'
        ? window.confirm(`${payload.title || 'CLI Confirmation'}\n\n${payload.detail || ''}`)
        : false;
      const firstPrimary = payload.options?.find(o => o.style === 'primary')?.id || payload.options?.[0]?.id || 'accept';
      return ok ? { decision: firstPrimary, choice: firstPrimary } : { decision: 'cancel', choice: 'cancel' };
    }

    const titleEl = document.getElementById('cli-confirm-title');
    const badgeEl = document.getElementById('cli-confirm-agent-badge');
    const kindEl = document.getElementById('cli-confirm-kind-label');
    const detailEl = document.getElementById('cli-confirm-detail');
    const cwdWrap = document.getElementById('cli-confirm-cwd-wrap');
    const cwdEl = document.getElementById('cli-confirm-cwd');
    const cmdWrap = document.getElementById('cli-confirm-command-wrap');
    const cmdEl = document.getElementById('cli-confirm-command');
    const filesWrap = document.getElementById('cli-confirm-files-wrap');
    const filesEl = document.getElementById('cli-confirm-files');
    const qWrap = document.getElementById('cli-confirm-questions-wrap');
    const actionsEl = document.getElementById('cli-confirm-actions');
    const closeBtn = document.getElementById('modal-cli-confirm-close-btn');

    const kindLabels = {
      command: isEn ? 'Command Execution' : '终端命令执行',
      fileChange: isEn ? 'File Change' : '文件写入修改',
      permissions: isEn ? 'Permissions Request' : '沙箱权限申请',
      userInput: isEn ? 'User Input' : '确认与输入',
      escalation: isEn ? 'Permission Mode Escalation' : '无头模式权限切换',
      risk: isEn ? 'Safety Confirmation' : '安全风险确认'
    };

    if (titleEl) titleEl.textContent = payload.title || (isEn ? 'CLI Confirmation Required' : 'CLI 需要确认授权');
    if (badgeEl) badgeEl.textContent = String(payload.agent || 'cli').toUpperCase();
    if (kindEl) kindEl.textContent = kindLabels[payload.kind] || '';
    if (detailEl) detailEl.textContent = payload.detail || '';

    if (cwdWrap && cwdEl) {
      cwdWrap.style.display = payload.cwd ? 'block' : 'none';
      cwdEl.textContent = payload.cwd || '';
    }
    if (cmdWrap && cmdEl) {
      cmdWrap.style.display = payload.command ? 'block' : 'none';
      cmdEl.textContent = payload.command || '';
    }
    if (filesWrap && filesEl) {
      const files = Array.isArray(payload.files) ? payload.files : [];
      filesWrap.style.display = files.length > 0 ? 'block' : 'none';
      filesEl.innerHTML = files.map(f => `<span class="cli-confirm-file-chip">${escapeHtml(f)}</span>`).join('');
    }

    const questions = Array.isArray(payload.questions) ? payload.questions : [];
    if (qWrap) {
      if (questions.length > 0) {
        qWrap.style.display = 'block';
        qWrap.innerHTML = questions.map((q, idx) => {
          const qId = escapeHtml(q.id || `q_${idx}`);
          const opts = Array.isArray(q.options) ? q.options : [];
          const control = opts.length > 0
            ? `<select class="form-input cli-confirm-q-input" data-qid="${qId}">${opts.map(o => `<option value="${escapeHtml(o.label || o)}">${escapeHtml(o.label || o)}</option>`).join('')}</select>`
            : `<input type="text" class="form-input cli-confirm-q-input" data-qid="${qId}" placeholder="${escapeHtml(q.header || '')}">`;
          return `<div class="cli-confirm-question"><div class="cli-confirm-label">${escapeHtml(q.header || q.question || '')}</div>${q.question ? `<div style="font-size:12px;margin-bottom:6px;">${escapeHtml(q.question)}</div>` : ''}${control}</div>`;
        }).join('');
      } else {
        qWrap.style.display = 'none';
        qWrap.innerHTML = '';
      }
    }

    return new Promise((resolve) => {
      let finished = false;
      const finish = (result) => {
        if (finished) return;
        finished = true;
        modal.style.display = 'none';
        this._dismissActiveCliConfirm = null;
        document.removeEventListener('keydown', onKeyDown);
        resolve(result);
      };

      const onKeyDown = (e) => {
        if (e.key === 'Escape') finish({ decision: 'cancel', choice: 'cancel' });
      };
      document.addEventListener('keydown', onKeyDown);
      this._dismissActiveCliConfirm = () => finish({ decision: 'cancel', choice: 'cancel' });
      if (closeBtn) closeBtn.onclick = () => finish({ decision: 'cancel', choice: 'cancel' });

      if (actionsEl) {
        if (questions.length > 0) {
          actionsEl.innerHTML = `
            <button type="button" class="btn" data-choice="cancel">${isEn ? 'Cancel' : '取消'}</button>
            <button type="button" class="btn btn-primary" data-choice="submit">${isEn ? 'Submit' : '提交确认'}</button>
          `;
          actionsEl.querySelectorAll('button').forEach(btn => {
            btn.onclick = () => {
              if (btn.dataset.choice === 'cancel') {
                finish({ decision: 'cancel', choice: 'cancel' });
                return;
              }
              const answers = {};
              qWrap?.querySelectorAll('.cli-confirm-q-input').forEach(el => {
                const qid = el.dataset.qid;
                if (qid) answers[qid] = { answers: [el.value] };
              });
              finish({ decision: 'accept', choice: 'accept', answers });
            };
          });
        } else {
          const opts = Array.isArray(payload.options) && payload.options.length > 0
            ? payload.options
            : [
                { id: 'accept', label: isEn ? 'Allow Once' : '允许本次', style: 'primary' },
                { id: 'decline', label: isEn ? 'Decline' : '拒绝', style: 'secondary' }
              ];
          actionsEl.innerHTML = opts.map(opt => {
            const cls = opt.style === 'primary'
              ? 'btn btn-primary'
              : (opt.style === 'danger' ? 'btn btn-danger-outline' : 'btn');
            return `<button type="button" class="${cls}" data-choice="${escapeHtml(opt.id)}">${escapeHtml(opt.label)}</button>`;
          }).join('');
          actionsEl.querySelectorAll('button').forEach(btn => {
            btn.onclick = () => finish({ decision: btn.dataset.choice, choice: btn.dataset.choice });
          });
        }
      }

      modal.style.display = 'flex';
    });
  }

  async sendChatMessage(pending = null) {
    if (this._chatSending || this._taskChatContinuing) return;
    const isEn = (typeof _getLanguage === 'function' && _getLanguage() === 'en') || (typeof getLanguage === 'function' && getLanguage() === 'en');
    const tr = (k, fallback) => (typeof _t === 'function' ? _t(k) : fallback);
    const inputContent = document.getElementById('input-chat-content');
    const explicitPending = pending && typeof pending.content === 'string' ? pending : null;
    const request = explicitPending || {
      content: inputContent?.value?.trim(),
      agent: document.getElementById('chat-param-agent')?.value || 'antigravity',
      model: document.getElementById('chat-param-model')?.value || undefined,
      effort: document.getElementById('chat-param-effort')?.value || null,
      permission: document.getElementById('chat-param-permission')?.value || undefined,
      generateCard: document.getElementById('check-chat-gen-card')?.checked === true,
      chatId: this.activeChatId
    };
    if (this.activeChatMeta?.contextTaskId) {
      request.permission = 'plan';
      request.generateCard = false;
    }
    if (!request.content) return;

    if (!explicitPending && inputContent) {
      inputContent.value = '';
    }

    const effectivePermission = request.permission
      || this.activeChatMeta?.permission
      || this.settings?.agentDefaults?.[request.agent]?.permission
      || '';
    if (effectivePermission === 'auto' && !request.riskConfirmed && this.settings?.allowAutoApprovalDefault !== true) {
      const choice = await this.showCliConfirmDialog({
        kind: 'risk',
        agent: request.agent,
        title: isEn ? 'Confirm High-Risk Auto Approval' : '⚠️ 高危自动批准模式确认',
        detail: isEn
          ? 'The selected "auto" permission lets the CLI edit files and execute commands without asking for per-action approval. Continue?'
          : '当前选择了 auto（全部自动批准）权限，CLI 将在不弹窗确认的情况下直接执行命令和修改文件。是否继续？',
        options: [
          { id: 'auto', label: isEn ? 'Confirm Auto Mode' : '确认以 auto 模式执行', style: 'danger' },
          { id: 'accept-edits', label: isEn ? 'Switch to accept-edits' : '改用 accept-edits 模式', style: 'primary' },
          { id: 'cancel', label: isEn ? 'Cancel' : '取消发送', style: 'secondary' }
        ]
      });
      if (choice?.choice === 'auto') {
        request.riskConfirmed = true;
      } else if (choice?.choice === 'accept-edits') {
        request.permission = 'accept-edits';
        const permSel = document.getElementById('chat-param-permission');
        if (permSel) permSel.value = 'accept-edits';
      } else {
        if (!explicitPending && inputContent && !inputContent.value) {
          inputContent.value = request.content;
        }
        return;
      }
    }

    const statusInd = document.getElementById('chat-status-indicator');
    const stopBtn = document.getElementById('btn-chat-stop');
    const sendBtn = document.getElementById('btn-chat-send');
    const container = document.getElementById('chat-messages-container');
    const notice = (text, isError = false) => {
      const bubble = document.createElement('div');
      bubble.className = 'chat-message-item assistant';
      bubble.innerHTML = `<div class="chat-bubble"${isError ? ' style="color: #dc3545;"' : ''}>${escapeHtml(text)}</div><div class="chat-bubble-meta"><span>${isEn ? 'System Notice' : '系统提示'}</span></div>`;
      container?.appendChild(bubble);
      if (container) container.scrollTop = container.scrollHeight;
    };
    this._chatSending = true;
    this.renderTaskChatContext?.();
    this.updateWorkspaceTabStatus?.();
    if (sendBtn) sendBtn.disabled = true;
    const controller = new AbortController();
    this.chatRequestController = controller;
    let timedOut = false;
    let pausedConfirm = false;
    let timer = null;
    const chatStartedAt = Date.now();
    const chatIdleMs = Math.max(Number(this.settings?.chatTimeoutSeconds) || 600, 30) * 1000 + 60000;
    const armTimer = () => {
      if (timer) clearTimeout(timer);
      if (pausedConfirm) return;
      timer = setTimeout(() => { timedOut = true; controller.abort(); }, chatIdleMs);
    };
    armTimer();

    const retryAfterLogin = () => {
      if (inputContent && !explicitPending) inputContent.value = request.content;
      this.showAuthModal(() => this.sendChatMessage(request));
    };

    let liveBubble = null;
    try {
      if (!request.chatId) {
        if (statusInd) statusInd.textContent = isEn ? 'Creating session...' : '正在创建会话...';
        const createRes = await fetch('/api/chats', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            title: request.content.slice(0, 30), agent: request.agent,
            model: request.model, effort: request.effort, permission: request.permission
          })
        });
        if (createRes.status === 401 || createRes.status === 403) { retryAfterLogin(); return; }
        const createData = await createRes.json();
        if (!createRes.ok) throw new Error(createData.error || (isEn ? 'Failed to create session' : '创建会话失败'));
        request.chatId = createData.chat.id;
        this.activeChatId = createData.chat.id;
        this.activeChatMeta = createData.chat;
        document.getElementById('chat-current-title').textContent = createData.chat.title;
        document.getElementById('chat-meta-info').textContent = `ID: ${createData.chat.id}`;
      }
      if (!request.userShown) {
        const userBubble = document.createElement('div');
        userBubble.className = 'chat-message-item user';
        userBubble.innerHTML = `<div class="chat-bubble">${escapeHtml(request.content)}</div><div class="chat-bubble-meta"><span>${tr('chat.userLabel', isEn ? 'User' : '用户')}</span><span>${tr('time.justNow', isEn ? 'just now' : '刚刚')}</span></div>`;
        document.getElementById('chat-welcome-box')?.remove();
        container?.appendChild(userBubble);
        request.userShown = true;
      }
      if (request.generateCard && !request.card) {
        if (statusInd) statusInd.textContent = tr('chat.savingCard', isEn ? 'Saving task card...' : '正在保存任务卡片...');
        const cardRes = await fetch(`/api/chats/${encodeURIComponent(request.chatId)}/cards`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
          body: JSON.stringify({ content: request.content, agent: request.agent, model: request.model, effort: request.effort, permission: request.permission })
        });
        if (cardRes.status === 401 || cardRes.status === 403) { retryAfterLogin(); return; }
        const saved = await cardRes.json();
        if (!cardRes.ok) throw new Error(saved.error || (isEn ? 'Failed to generate task card' : '生成任务卡片失败'));
        request.card = saved.card;
        if (saved.snapshot) this.handleSnapshot(saved.snapshot);
        notice(isEn ? `Generated task card ${saved.card.cardId}, waiting for ${request.agent} reply.` : `已生成待启动任务卡片 ${saved.card.cardId}，现在等待 ${request.agent} 回复。`);
        showToast(isEn ? `Generated task card ${saved.card.cardId}` : `已生成任务卡片 ${saved.card.cardId}`);
      }
      if (statusInd) statusInd.textContent = isEn ? `⏳ Streaming ${request.agent} reply...` : `⏳ 正在实时接收 ${request.agent} 执行与回复...`;
      if (stopBtn) stopBtn.style.display = 'inline-block';
      const res = await fetch(`/api/chats/${encodeURIComponent(request.chatId)}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'text/event-stream'
        },
        signal: controller.signal,
        body: JSON.stringify({
          content: request.content,
          agent: request.agent,
          model: request.model,
          effort: request.effort,
          permission: request.permission,
          riskConfirmed: Boolean(request.riskConfirmed),
          generateCard: false
        })
      });
      if (res.status === 401 || res.status === 403) { retryAfterLogin(); return; }

      const contentType = res.headers?.get?.('content-type') || '';
      if (!contentType.includes('text/event-stream') || !res.body?.getReader) {
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || (isEn ? 'Execution error' : '执行出错'));

        const assistBubble = document.createElement('div');
        assistBubble.className = 'chat-message-item assistant';
        const traceHtml = data.assistantMessage?.trace ? this.renderTraceBlockHtml(data.assistantMessage.trace, isEn) : '';
        let assistHtml = `${traceHtml}${renderMarkdown(data.assistantMessage?.content || '')}`;
        if (data.card) {
          assistHtml += `
            <div style="margin-top: 10px; padding: 8px 10px; background: var(--bg-card); border-left: 3px solid var(--primary); border-radius: 4px; font-size: 12px;">
              📄 <strong>${isEn ? 'Task card created' : '已固化为任务卡片'}</strong>：<code>${escapeHtml(data.card.cardId)}</code>
            </div>
          `;
        }
        assistBubble.innerHTML = `
          <div class="chat-bubble">${assistHtml}</div>
          <div class="chat-bubble-meta">
            <span>${isEn ? 'Agent Assistant' : 'Agent 助手'}</span>
            <span>${tr('time.justNow', isEn ? 'just now' : '刚刚')}</span>
            ${data.contextMode === 'history' ? `<span style="color: #f59e0b;">(${isEn ? 'History Stitched Context' : '历史拼接上下文'})</span>` : ''}
          </div>
        `;
        container?.appendChild(assistBubble);
        if (container) container.scrollTop = container.scrollHeight;
        if (data.card) {
          showToast(isEn ? `Generated task card ${data.card.cardId}` : `已生成任务卡片 ${data.card.cardId}`);
        }
        return;
      }

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(errText || (isEn ? 'Streaming connection failed' : '流式连接失败'));
      }

      liveBubble = document.createElement('div');
      liveBubble.className = 'chat-message-item assistant';
      liveBubble.innerHTML = `
        <div class="chat-bubble">
          <details class="chat-live-trace" open>
            <summary class="chat-trace-summary">
              <span class="chat-trace-dot"></span>
              <span class="chat-trace-heading">${isEn ? 'CLI Execution Trace' : 'CLI 实时执行过程'}</span>
              <span class="chat-trace-count"></span>
            </summary>
            <div class="chat-trace-list"></div>
          </details>
          <div class="chat-live-answer"><span style="color: var(--text-muted); font-size: 12px;">${isEn ? 'Waiting for CLI output...' : '正在启动 CLI，等待实时输出...'}</span></div>
          <div class="chat-live-card-slot"></div>
        </div>
        <div class="chat-bubble-meta">
          <span>${isEn ? 'Agent Assistant' : 'Agent 助手'}</span>
          <span class="chat-live-time">${isEn ? 'streaming...' : '实时生成中...'}</span>
        </div>
      `;
      container?.appendChild(liveBubble);
      if (container) container.scrollTop = container.scrollHeight;

      const traceDetails = liveBubble.querySelector('.chat-live-trace');
      const traceDot = liveBubble.querySelector('.chat-trace-dot');
      const traceHeading = liveBubble.querySelector('.chat-trace-heading');
      const traceCountEl = liveBubble.querySelector('.chat-trace-count');
      const traceListEl = liveBubble.querySelector('.chat-trace-list');
      const liveAnswerEl = liveBubble.querySelector('.chat-live-answer');
      const liveCardSlot = liveBubble.querySelector('.chat-live-card-slot');
      const metaEl = liveBubble.querySelector('.chat-bubble-meta');

      const traceItems = new Map();
      const answerBuckets = new Map();
      let traceCount = 0;

      liveBubble._hasAnswer = () => answerBuckets.size > 0;

      const scrollToBottom = () => {
        if (container) container.scrollTop = container.scrollHeight;
      };

      const renderLiveAnswer = () => {
        const combined = Array.from(answerBuckets.values()).join('');
        if (!combined || !liveAnswerEl) return;
        liveAnswerEl.innerHTML = renderMarkdown(combined);
        scrollToBottom();
      };

      const upsertTraceEntry = (key, html, extraClass = '') => {
        if (!traceListEl) return;
        let el = key ? traceItems.get(key) : null;
        if (!el) {
          el = document.createElement('div');
          el.className = `chat-trace-entry ${extraClass}`.trim();
          traceListEl.appendChild(el);
          if (key) traceItems.set(key, el);
          traceCount += 1;
          if (traceCountEl) traceCountEl.textContent = isEn ? `${traceCount} steps` : `${traceCount} 步`;
        } else if (extraClass) {
          el.className = `chat-trace-entry ${extraClass}`.trim();
        }
        el.innerHTML = html;
        traceListEl.scrollTop = traceListEl.scrollHeight;
        scrollToBottom();
      };

      const appendChunkEvent = (chunk) => {
        if (!chunk || typeof chunk !== 'object') return;
        armTimer();
        const kind = chunk.kind || 'raw';
        if (kind === 'delta') {
          const bucket = chunk.itemId || '_default';
          const prev = answerBuckets.get(bucket) || '';
          answerBuckets.set(bucket, chunk.replace ? String(chunk.text || '') : `${prev}${String(chunk.text || '')}`);
          renderLiveAnswer();
          if (statusInd) statusInd.textContent = isEn ? '✍️ Receiving reply...' : '✍️ 正在实时生成回复...';
          return;
        }
        if (kind === 'thought') {
          const id = chunk.itemId ? `thought:${chunk.itemId}` : null;
          const prev = id ? (traceItems.get(id)?.dataset?.rawText || '') : '';
          const full = chunk.replace ? String(chunk.text || '') : `${prev}${String(chunk.text || '')}`;
          const key = id || `thought:${traceCount}`;
          upsertTraceEntry(key, `<div class="chat-trace-entry-head">💭 ${isEn ? 'Thinking' : '思考过程'}</div><div>${escapeHtml(full)}</div>`, 'kind-thought');
          const el = traceItems.get(key);
          if (el) el.dataset.rawText = full;
          return;
        }
        if (kind === 'tool') {
          const st = chunk.status || 'active';
          const icon = st === 'error' ? '❌' : (st === 'done' ? '✅' : '🔧');
          const key = chunk.itemId ? `tool:${chunk.itemId}` : null;
          const detailHtml = chunk.detail ? `<pre class="chat-trace-entry-output">${escapeHtml(chunk.detail)}</pre>` : '';
          upsertTraceEntry(
            key,
            `<div class="chat-trace-entry-head">${icon} ${escapeHtml(chunk.title || (isEn ? 'Tool Call' : '工具执行'))}</div>${detailHtml}`,
            `kind-tool status-${st}`
          );
          if (statusInd && chunk.title) statusInd.textContent = `${icon} ${chunk.title}`;
          return;
        }
        if (kind === 'tool_output' && chunk.itemId && chunk.text) {
          const el = traceItems.get(`tool:${chunk.itemId}`);
          if (el) {
            let pre = el.querySelector('.chat-trace-entry-output');
            if (!pre) {
              pre = document.createElement('pre');
              pre.className = 'chat-trace-entry-output';
              el.appendChild(pre);
            }
            pre.textContent = (pre.textContent + chunk.text).slice(-4000);
            traceListEl.scrollTop = traceListEl.scrollHeight;
          }
          return;
        }
        if (kind === 'status' && chunk.text) {
          if (statusInd) statusInd.textContent = chunk.text;
          upsertTraceEntry(null, `<span>• ${escapeHtml(chunk.text)}</span>`, chunk.stderr ? 'is-stderr' : '');
          return;
        }
        if (chunk.text) {
          upsertTraceEntry(null, `<span>${escapeHtml(chunk.text)}</span>`, chunk.stderr ? 'is-stderr' : '');
        }
      };

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let sseBuffer = '';
      let finalResult = null;
      let streamError = null;

      const processSseFrame = async (rawFrame) => {
        const lines = rawFrame.split(/\r?\n/);
        let eventName = 'message';
        const dataLines = [];
        for (const line of lines) {
          if (!line || line.startsWith(':')) continue;
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        }
        if (dataLines.length === 0) return;
        let payload = null;
        try { payload = JSON.parse(dataLines.join('\n')); } catch { payload = { text: dataLines.join('\n') }; }

        if (eventName === 'chunk') {
          appendChunkEvent(payload);
        } else if (eventName === 'confirm') {
          pausedConfirm = true;
          if (timer) clearTimeout(timer);
          if (statusInd) statusInd.textContent = isEn ? '⚠️ Waiting for your confirmation...' : '⚠️ 等待您的授权确认...';
          upsertTraceEntry(
            null,
            `<div class="chat-trace-entry-head">⚠️ ${escapeHtml(payload.title || (isEn ? 'Confirmation requested' : '请求用户确认'))}</div>`,
            'kind-tool'
          );
          const choice = await this.showCliConfirmDialog(payload);
          pausedConfirm = false;
          armTimer();
          if (!controller.signal.aborted && payload.confirmId) {
            await fetch(`/api/chats/${encodeURIComponent(request.chatId)}/confirm`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              signal: controller.signal,
              body: JSON.stringify({
                confirmId: payload.confirmId,
                decision: choice?.decision || choice?.choice || 'cancel',
                choice: choice?.choice || choice?.decision || 'cancel',
                answers: choice?.answers
              })
            }).catch(() => {});
          }
        } else if (eventName === 'result') {
          finalResult = payload;
        } else if (eventName === 'error') {
          streamError = payload?.error || (isEn ? 'Execution error' : '执行出错');
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        armTimer();
        sseBuffer += decoder.decode(value, { stream: true });
        const frames = sseBuffer.split(/\r?\n\r?\n/);
        sseBuffer = frames.pop() ?? '';
        for (const frame of frames) {
          if (frame.trim()) await processSseFrame(frame);
        }
      }
      if (sseBuffer.trim()) {
        await processSseFrame(sseBuffer);
      }

      if (streamError) {
        throw new Error(streamError);
      }

      const finalText = finalResult?.assistantMessage?.content || Array.from(answerBuckets.values()).join('');
      const finalTrace = finalResult?.assistantMessage?.trace || null;
      if (liveAnswerEl && finalText) {
        liveAnswerEl.innerHTML = renderMarkdown(finalText);
      }
      if (finalResult?.card && liveCardSlot) {
        liveCardSlot.innerHTML = `
          <div style="margin-top: 10px; padding: 8px 10px; background: var(--bg-card); border-left: 3px solid var(--primary); border-radius: 4px; font-size: 12px;">
            📄 <strong>${isEn ? 'Task card created' : '已固化为任务卡片'}</strong>：<code>${escapeHtml(finalResult.card.cardId)}</code>
          </div>
        `;
        showToast(isEn ? `Generated task card ${finalResult.card.cardId}` : `已生成任务卡片 ${finalResult.card.cardId}`);
      }
      if (traceDot) traceDot.classList.add('done');
      if (traceHeading) {
        traceHeading.textContent = this.formatTraceSummary(
          finalTrace,
          isEn,
          finalTrace ? null : traceCount,
          Date.now() - chatStartedAt
        );
      }
      if (traceCountEl && finalTrace?.usage && typeof finalTrace.usage.totalTokens === 'number') {
        traceCountEl.textContent = `${finalTrace.usage.totalTokens.toLocaleString()} tok`;
      }
      const usageText = finalTrace?.usage ? this.formatTraceUsageText(finalTrace.usage, isEn) : '';
      if (usageText && traceListEl) {
        const usageRow = document.createElement('div');
        usageRow.className = 'chat-trace-usage';
        usageRow.textContent = `📊 ${usageText}`;
        traceListEl.appendChild(usageRow);
      }
      if (traceDetails) {
        const totalSteps = finalTrace?.steps?.length ?? traceCount;
        if (totalSteps === 0 && !usageText) traceDetails.style.display = 'none';
        else traceDetails.open = false;
      }
      if (metaEl) {
        metaEl.innerHTML = `
          <span>${isEn ? 'Agent Assistant' : 'Agent 助手'}</span>
          <span>${tr('time.justNow', isEn ? 'just now' : '刚刚')}</span>
          ${finalResult?.contextMode === 'history' ? `<span style="color: #f59e0b;">(${isEn ? 'History Stitched Context' : '历史拼接上下文'})</span>` : ''}
        `;
      }
      if (finalResult?.snapshot) this.handleSnapshot(finalResult.snapshot);
      scrollToBottom();
    } catch (error) {
      if (liveBubble) {
        const dot = liveBubble.querySelector('.chat-trace-dot');
        if (dot) dot.classList.add('error');
        if (typeof liveBubble._hasAnswer === 'function' && !liveBubble._hasAnswer()) {
          liveBubble.remove();
        }
      }
      const message = error.name === 'AbortError'
        ? (timedOut ? (isEn ? 'Timeout waiting for reply, please check agent status' : '等待回复超时，请检查 Agent 状态后重试') : (isEn ? 'Chat execution stopped' : '本次对话已停止'))
        : error.message || (isEn ? 'Network error, please retry' : '网络请求异常，请重试');
      notice(`❌ ${message}${request.card ? (isEn ? '; generated task card kept as pending.' : '；已生成的任务卡片保留为待启动。') : ''}`, true);
      showToast(message);
    } finally {
      if (timer) clearTimeout(timer);
      if (typeof this._dismissActiveCliConfirm === 'function') this._dismissActiveCliConfirm();
      this._chatSending = false;
      this.renderTaskChatContext?.();
      this.updateWorkspaceTabStatus?.();
      if (this.chatRequestController === controller) this.chatRequestController = null;
      if (statusInd) statusInd.textContent = tr('chat.statusReady', isEn ? 'Ready' : '就绪');
      if (stopBtn) stopBtn.style.display = 'none';
      if (sendBtn) sendBtn.disabled = false;
      inputContent?.focus();
      this.loadChatHistory?.();
    }
  }

  async stopChatExecution() {
    if (typeof this._dismissActiveCliConfirm === 'function') this._dismissActiveCliConfirm();
    this.chatRequestController?.abort();
    if (!this.activeChatId) return;
    const isEn = _getLanguage() === 'en';
    try {
      const res = await fetch(`/api/chats/${encodeURIComponent(this.activeChatId)}/stop`, {
        method: 'POST'
      });
      const data = await res.json();
      showToast(data.message || (isEn ? 'Execution terminated' : '已终止执行'));
    } catch {
      showToast(isEn ? 'Failed to request termination' : '请求终止失败');
    }
  }

  async loadChatHistory() {
    const isEn = _getLanguage() === 'en';
    const loading = document.getElementById('chat-list-loading');
    const empty = document.getElementById('chat-list-empty');
    const container = document.getElementById('chat-history-container');

    if (loading) {
      loading.style.display = 'block';
      loading.textContent = _t('chat.loading');
    }
    if (empty) empty.style.display = 'none';
    if (container && !this.chatSessions.length) container.innerHTML = '';

    try {
      const res = await fetch('/api/chats');
      if (!res.ok) throw new Error(isEn ? 'Failed to read chat sessions' : '读取会话列表失败');
      const data = await res.json();
      this.chatSessions = (data.chats || []).sort((a, b) =>
        (Date.parse(b.updatedAt || b.createdAt) || 0) - (Date.parse(a.updatedAt || a.createdAt) || 0)
        || a.id.localeCompare(b.id));

      if (loading) loading.style.display = 'none';
      this._chatHistoryLoaded = true;
      if (this.chatSessions.length === 0) {
        if (empty) empty.style.display = 'block';
      }
      this.renderChatHistory();
    } catch {
      if (loading) loading.textContent = isEn ? 'Failed to load, click refresh to retry' : '加载失败，请点击刷新重试';
    }
  }

  async renameChatSession(id) {
    if (!id) return;
    const isEn = _getLanguage() === 'en';
    const currentTitle = this.chatSessions.find(chat => chat.id === id)?.title || '';
    const newName = prompt(_t('chat.renamePrompt'), currentTitle);
    if (!newName || !newName.trim() || newName.trim() === currentTitle) return;

    try {
      const updRes = await fetch(`/api/chats/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: newName.trim() })
      });
      if (updRes.status === 401 || updRes.status === 403) {
        this.showAuthModal(() => this.loadChatHistory());
        return;
      }
      if (updRes.ok) {
        showToast(isEn ? 'Chat session renamed' : '会话已改名');
        if (this.activeChatId === id) {
          if (this.activeChatMeta) this.activeChatMeta.title = newName.trim();
          const titleEl = document.getElementById('chat-current-title');
          if (titleEl) titleEl.textContent = newName.trim();
        }
        this.loadChatHistory();
      }
    } catch {}
  }

  async deleteChatSession(id) {
    if (!id) return;
    if (!confirm(_t('chat.deleteConfirm'))) return;
    try {
      const delRes = await fetch(`/api/chats/${encodeURIComponent(id)}`, {
        method: 'DELETE'
      });
      if (delRes.status === 401 || delRes.status === 403) {
        this.showAuthModal(() => this.loadChatHistory());
        return;
      }
      if (delRes.ok) {
        showToast(_t('chat.deletedToast'));
        if (this.activeChatId === id) {
          this.resetNewChat();
        }
        this.loadChatHistory();
      }
    } catch {}
  }

  renderChatHistory() {
    const isEn = _getLanguage() === 'en';
    const container = document.getElementById('chat-history-container');
    const newButton = document.getElementById('btn-chat-new');
    if (newButton) {
      newButton.classList.toggle('active', !this.activeChatId);
      newButton.setAttribute('aria-selected', String(!this.activeChatId));
    }
    if (!container) return;
    container.innerHTML = (this.chatSessions || []).map(c => `
          <div class="chat-history-item ${c.id === this.activeChatId ? 'active' : ''}" data-id="${escapeHtml(c.id)}">
            <button type="button" class="chat-session-tab btn-chat-select" role="tab" aria-selected="${c.id === this.activeChatId}" aria-controls="chat-main" data-id="${escapeHtml(c.id)}" title="${escapeHtml(c.title)}">
              <span class="chat-session-title">${escapeHtml(c.title || _t('chat.newChatTitle'))}</span>
              <span class="chat-session-meta">${escapeHtml(c.agent)} · ${formatRelativeTime(c.updatedAt || c.createdAt)}</span>
            </button>
            <div class="chat-history-actions">
              <button type="button" class="btn-chat-rename" data-id="${escapeHtml(c.id)}" title="${isEn ? 'Rename' : '改名'}" aria-label="${isEn ? 'Rename' : '改名'} ${escapeHtml(c.title)}">✎</button>
              <button type="button" class="btn-chat-delete" data-id="${escapeHtml(c.id)}" title="${isEn ? 'Delete' : '删除'}" aria-label="${isEn ? 'Delete' : '删除'} ${escapeHtml(c.title)}">×</button>
            </div>
          </div>
        `).join('');

    if (typeof container.addEventListener === 'function') {
      if (!container._delegatedBound) {
        container._delegatedBound = true;
        container.addEventListener('click', (e) => {
          const target = e.target;
          if (!target || typeof target.closest !== 'function') return;
          const renameBtn = target.closest('.btn-chat-rename');
          if (renameBtn) {
            e.stopPropagation();
            this.renameChatSession(renameBtn.getAttribute?.('data-id') || renameBtn.dataset?.id);
            return;
          }
          const deleteBtn = target.closest('.btn-chat-delete');
          if (deleteBtn) {
            e.stopPropagation();
            this.deleteChatSession(deleteBtn.getAttribute?.('data-id') || deleteBtn.dataset?.id);
            return;
          }
          if (target.closest('.chat-history-actions')) return;
          const itemEl = target.closest('.btn-chat-select, .chat-history-item');
          const id = itemEl?.getAttribute?.('data-id') || itemEl?.dataset?.id;
          if (id) this.loadChatSession(id);
        });
      }
      return;
    }

    container.querySelectorAll('.btn-chat-select').forEach(btn => {
      btn.onclick = () => this.loadChatSession(btn.dataset.id);
    });
    container.querySelectorAll('.btn-chat-rename').forEach(btn => {
      btn.onclick = () => this.renameChatSession(btn.dataset.id);
    });
    container.querySelectorAll('.btn-chat-delete').forEach(btn => {
      btn.onclick = () => this.deleteChatSession(btn.dataset.id);
    });
  }

  getTaskStatusLabel(task) {
    if (task.stopped) return _t('stat.stopped');
    if (task.scheduledAt && Date.parse(task.scheduledAt) > Date.now()) {
      return _t('stat.scheduled');
    }
    return task.execution?.label || this.getStatusLabel(task.status, task.stopped);
  }

  getStatusLabel(status, isStopped) {
    if (isStopped) return _t('stat.stopped');
    const map = {
      Waiting: _t('stat.waiting'),
      Running: _t('stat.running'),
      Stale: _t('stat.stale'),
      Completed: _t('stat.completed'),
      Blocked: _t('stat.blocked'),
      TimedOut: _t('stat.timeout'),
      Stopped: _t('stat.stopped'),
      Invalid: _t('stat.invalid')
    };
    return map[status] || status;
  }

  async openTaskDetail(taskId) {
    const requestId = ++this._drawerRequestId;
    try {
      if (this._execSettingsMutation?.taskId === taskId) await this._execSettingsMutation.request.catch(() => null);
      if (requestId !== this._drawerRequestId) return;
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}`);
      if (requestId !== this._drawerRequestId) return;
      if (!res.ok) {
        showToast('无法读取任务详情');
        return;
      }
      const data = await res.json();
      if (requestId !== this._drawerRequestId) return;
      this.activeTask = data;

      document.getElementById('drawer-task-id').textContent = data.task.id;
      document.getElementById('drawer-task-title').textContent = data.task.title;

      // Switch to feedback tab by default
      this.switchDrawerTab('feedback');

      const drawer = document.getElementById('task-drawer');
      const backdrop = document.getElementById('drawer-backdrop');
      if (drawer && backdrop) {
        drawer.classList.add('open');
        backdrop.classList.add('open');
      }
    } catch {
      showToast('获取详情失败');
    }
  }

  async refreshOpenFeedbackDetail(taskId) {
    if (!taskId || this._execSettingsMutation?.taskId === taskId) return;
    const requestId = this._drawerRequestId;
    const version = this._execDetailVersion;
    if (this._feedbackDetailRequest?.requestId === requestId) return;
    const pending = { taskId, requestId };
    this._feedbackDetailRequest = pending;
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}`);
      if (!res.ok) return;
      const data = await res.json();
      if (requestId !== this._drawerRequestId || version !== this._execDetailVersion || this.activeTask?.task?.id !== taskId) return;
      this.activeTask = data;
      if (document.querySelector('.drawer-tab.active')?.dataset?.tab === 'feedback') this.renderDrawerContent('feedback');
    } catch {
      // Feedback will refresh again with the next snapshot.
    } finally {
      if (this._feedbackDetailRequest === pending) this._feedbackDetailRequest = null;
    }
  }

  closeTaskDetail() {
    this._drawerRequestId++;
    const drawer = document.getElementById('task-drawer');
    const backdrop = document.getElementById('drawer-backdrop');
    if (drawer && backdrop) {
      drawer.classList.remove('open');
      backdrop.classList.remove('open');
    }
    this.activeTask = null;
  }

  switchDrawerTab(tabName) {
    document.querySelectorAll('.drawer-tab').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    this.renderDrawerContent(tabName);
  }

  renderDrawerContent(tabName) {
    const container = document.getElementById('drawer-body');
    if (!container || !this.activeTask) return;

    const t = this.activeTask.task;

    if (tabName === 'overview') {
      const isEn = _getLanguage() === 'en';
      const isScheduled = Boolean(t.scheduledAt && Date.parse(t.scheduledAt) > Date.now());
      const statusText = this.getTaskStatusLabel(t);
      const statusClass = isScheduled ? 'status-scheduled' : `status-${t.status.toLowerCase()}`;
      container.innerHTML = `
        <div class="form-group">
          <div style="display: flex; gap: 8px; align-items: center; margin-bottom: 12px;">
            <span class="status-badge ${statusClass}">${statusText}</span>
            <span class="source-badge">${isEn ? 'Source: ' : '来源: '}${escapeHtml(t.source)}</span>
          </div>
        </div>

        ${isScheduled ? `
          <div class="task-scheduled-box" style="margin-bottom: 12px;">
            <div>
              <strong>${isEn ? '⏰ Scheduled to Start' : '⏰ 已设置计划启动'}</strong><br>
              <span>${isEn ? 'Estimated: ' : '预计时间：'}${escapeHtml(formatDateTime(t.scheduledAt))} (${escapeHtml(t.progress || (isEn ? 'Scheduled' : '计划启动中'))})</span>
            </div>
            <div style="display: flex; gap: 6px;">
              <button type="button" class="btn btn-sm btn-drawer-cancel-schedule" data-id="${escapeHtml(t.id)}">${isEn ? 'Cancel Plan' : '取消计划'}</button>
              <button type="button" class="btn btn-sm btn-drawer-edit-schedule" data-id="${escapeHtml(t.id)}">${isEn ? 'Change Time' : '修改时间'}</button>
            </div>
          </div>
        ` : `
          <div style="margin-bottom: 12px;">
            <button type="button" class="btn btn-sm btn-drawer-edit-schedule" data-id="${escapeHtml(t.id)}">${isEn ? '⏰ Schedule / Delay Start' : '⏰ 设置定时/延时启动'}</button>
          </div>
        `}

        ${this.canContinueTask(t) ? `<div class="drawer-continue-bar">
          ${this.renderContinueActionsHtml(t, isEn)}
        </div>` : ''}
        ${t.status !== 'Invalid' ? `<div class="drawer-continue-bar">${this.renderTaskChatButton(t, isEn)}</div>` : ''}

        ${t.execution ? `<div class="task-chain-box">
          <strong>${escapeHtml(t.execution.label)}</strong> · ${isEn ? `Attempt ${t.execution.attempt || 0}` : `第 ${t.execution.attempt || 0} 次尝试`}<br>
          <span class="form-hint">${isEn ? 'Run: ' : '运行：'}${escapeHtml(t.execution.runId)}${t.execution.pid ? ` · PID ${t.execution.pid}` : ''}</span>
          ${t.execution.error ? `<div>${escapeHtml(t.execution.error)}</div>` : ''}
          ${t.execution.inputFile ? `<div class="form-hint">${isEn ? 'Input file: ' : '输入文档：'}${escapeHtml(t.execution.inputFile)}</div>` : ''}
        </div>` : ''}
        ${this.activeTask.runs?.length ? `<details class="parameter-section"><summary>${isEn ? `Run History (${this.activeTask.runs.length})` : `运行历史（${this.activeTask.runs.length}）`}</summary>
          ${this.activeTask.runs.map(run => `<div class="form-hint" style="padding:8px 0;">${escapeHtml(run.createdAt)} · ${escapeHtml(run.status)} · ${isEn ? `Attempt ${run.attempt}` : `尝试 ${run.attempt}`}<br><code>${escapeHtml(run.runId)}</code>${run.error ? `<br>${escapeHtml(run.error)}` : ''}</div>`).join('')}
        </details>` : ''}
        <div class="form-group">
          <label class="form-label">${isEn ? 'Task Title' : '任务标题'}</label>
          <div style="font-size: 15px; font-weight: 600;">${escapeHtml(t.title)}</div>
        </div>

        <div class="form-group">
          <label class="form-label">${isEn ? 'Tags' : '卡片标签'}</label>
          ${this.renderTaskTagsHtml(t)}
        </div>

        <div class="form-group">
          <label class="form-label">${isEn ? 'Progress Status' : '进度状态'}</label>
          <div>${escapeHtml(t.progress || (isEn ? 'Waiting' : '等待中'))}</div>
          ${t.totalStages ? `<div class="form-hint">${isEn ? 'Completed stages: ' : '已完成阶段: '}${t.completedStages} / ${t.totalStages}</div>` : ''}
          ${t.startRequired ? `<div class="task-chain-box">${isEn ? '⏸️ Task not started yet. Click Start button on card.' : '⏸️ 任务尚未启动，请点击任务卡片上的“启动”。'}</div>` : ''}
          ${t.blockedBy?.length ? `<div class="task-chain-box">${isEn ? '🔗 Waiting for parents: ' : '🔗 等待前置任务：'}${escapeHtml(t.blockedBy.join('、'))}</div>` : ''}
        </div>

        ${t.blockedReason ? `
          <div class="form-group">
            <label class="form-label" style="color: #DC2626;">${isEn ? 'Blocked Reason' : '阻塞原因'}</label>
            <div class="task-blocked-box">${escapeHtml(t.blockedReason)}</div>
          </div>
        ` : ''}

        <div class="form-group">
          <label class="form-label">${isEn ? 'Card Path' : '卡片路径'}</label>
          <code style="word-break: break-all;">${escapeHtml(t.cardPath || '-')}</code>
        </div>

        <div class="form-group">
          <label class="form-label">${isEn ? 'Feedback Doc Path' : '反馈文档路径'}</label>
          <code style="word-break: break-all;">${escapeHtml(t.feedbackDoc || '-')}</code>
        </div>

        ${t.taskDoc ? `
          <div class="form-group">
            <label class="form-label">${isEn ? 'Task Doc Path' : '任务单路径'}</label>
            <code style="word-break: break-all;">${escapeHtml(t.taskDoc)}</code>
          </div>
        ` : ''}

        ${t.conversationId ? `
          <div class="form-group">
            <label class="form-label">${isEn ? 'Source Conversation' : '来源对话'}</label>
            <div style="display: flex; align-items: center; gap: 8px;">
              <code style="font-size: 11.5px;">${escapeHtml(t.conversationId)}</code>
              <button type="button" class="btn btn-sm btn-open-task-chat" data-chat-id="${escapeHtml(t.conversationId)}" style="font-size: 11px; padding: 2px 8px;">${isEn ? '💬 Open Chat' : '💬 打开该对话'}</button>
            </div>
          </div>
        ` : ''}

        <div class="form-group">
          <label class="form-label">${isEn ? 'Created At' : '创建时间'}</label>
          <div>${escapeHtml(formatDateTime(t.createdAt))}</div>
        </div>

        <div class="form-group">
          <label class="form-label">${isEn ? 'Last Updated' : '最近更新'}</label>
          <div>${escapeHtml(formatDateTime(t.lastChangedAt || t.createdAt))}</div>
        </div>
      `;
    } else if (tabName === 'feedback') {
      const isEn = _getLanguage() === 'en';
      const content = this.activeTask.feedbackDocContent;
      const isScheduled = Boolean(t.scheduledAt && Date.parse(t.scheduledAt) > Date.now());
      const statusText = this.getTaskStatusLabel(t);
      const statusClass = isScheduled ? 'status-scheduled' : `status-${t.status.toLowerCase()}`;
      const feedbackBannerHtml = `
        <div class="drawer-feedback-summary">
          <div class="drawer-feedback-summary-head">
            <span class="status-badge ${statusClass}">${statusText}</span>
            <code class="drawer-feedback-doc-path" title="${escapeHtml(t.feedbackDoc || '-')}">${escapeHtml(t.feedbackDoc || '-')}</code>
          </div>
          ${this.renderTaskFeedbackFooterHtml(t, { variant: 'drawer', isEn })}
        </div>
      `;
      if (!content) {
        container.innerHTML = `${feedbackBannerHtml}<div class="empty-state"><div class="empty-title">${isEn ? 'Feedback doc not yet generated' : '反馈文档尚未生成或不存在'}</div><p class="form-hint">${isEn ? 'Feedback content will be displayed here once Agent starts execution.' : '当 Agent 开始执行并创建反馈文档后，内容将实时展示在此。'}</p></div>`;
      } else {
        container.innerHTML = `${feedbackBannerHtml}<div class="markdown-body">${renderMarkdown(content)}</div>`;
      }
    } else if (tabName === 'taskdoc') {
      const content = this.activeTask.taskDocContent;
      if (!content) {
        container.innerHTML = '<div class="empty-state"><div class="empty-title">未指定任务单文档或文件不存在</div></div>';
      } else {
        container.innerHTML = `<div class="markdown-body">${renderMarkdown(content)}</div>`;
      }
    } else if (tabName === 'command') {
      const content = this.activeTask.commandContent;
      const cmdPath = this.activeTask.commandPath || (t.cardPath ? `${t.cardPath.replace(/\.json$/i, '')}.command.txt` : '');
      if (!content || !content.trim()) {
        container.innerHTML = `
          <div class="empty-state">
            <div class="empty-title">该任务尚未写入执行命令</div>
            <p class="form-hint" style="margin-top: 8px;">
              需要在派发 prompt 里要求 Agent 将执行命令、前置条件与返回值写入卡片同目录下的 <code>&lt;任务id&gt;.command.txt</code> 文件。
            </p>
            ${cmdPath ? `<p class="form-hint" style="margin-top: 6px;">约定路径：<code style="word-break: break-all;">${escapeHtml(cmdPath)}</code></p>` : ''}
          </div>
        `;
      } else {
        container.innerHTML = `
          <div class="command-content-box">
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px;">
              <span class="form-label" style="margin-bottom: 0;">Agent 执行命令记录</span>
              <button id="btn-copy-command" class="btn btn-sm">📋 复制</button>
            </div>
            ${cmdPath ? `<div class="form-hint" style="margin-bottom: 8px;">来源文件：<code style="word-break: break-all;">${escapeHtml(cmdPath)}</code></div>` : ''}
            <pre class="command-pre"><code id="task-command-text">${escapeHtml(content)}</code></pre>
          </div>
        `;
        document.getElementById('btn-copy-command')?.addEventListener('click', async () => {
          const ok = await copyToClipboard(content);
          if (ok) showToast('已复制执行命令记录');
          else showToast('复制失败，请手动选取复制');
        });
      }
    } else if (tabName === 'parameters') {
      const input = t.inputParameters || {};
      const inputFiles = t.inputParameterFiles || {};
      const output = t.outputParameters;
      const missing = t.missingInputParameters || [];
      container.innerHTML = `
        <div class="parameter-panel">
          <div class="parameter-section">
            <div class="form-label">启动参数校验</div>
            <label><input type="checkbox" id="contract-require-inputs" ${t.requireInputParameters !== false ? 'checked' : ''}> 前置任务必须提供有效参数文档</label>
            <div class="form-hint">输入 Schema 校验按前置任务 ID 分组的 inputParameters；输出 Schema 校验本任务的 parameters。支持 type、properties、required、items、enum、const、范围和长度；留空表示不指定 Schema。</div>
            <label class="form-label" for="contract-input-schema">输入 Schema</label>
            <textarea id="contract-input-schema" class="form-input" rows="5" spellcheck="false">${escapeHtml(t.inputSchema ? JSON.stringify(t.inputSchema, null, 2) : '')}</textarea>
            <label class="form-label" for="contract-output-schema">输出 Schema</label>
            <textarea id="contract-output-schema" class="form-input" rows="5" spellcheck="false">${escapeHtml(t.outputSchema ? JSON.stringify(t.outputSchema, null, 2) : '')}</textarea>
            <label class="form-label" for="contract-version">本任务输出版本</label>
            <input id="contract-version" class="form-input" maxlength="64" value="${escapeHtml(t.parameterVersion || '')}" placeholder="例如 v1，输出文档的 version 须一致">
            <label class="form-label" for="contract-input-versions">期望的输入版本</label>
            <textarea id="contract-input-versions" class="form-input" rows="2" spellcheck="false" placeholder='{"前置任务ID":"v1"}'>${escapeHtml(Object.keys(t.inputVersions || {}).length ? JSON.stringify(t.inputVersions, null, 2) : '')}</textarea>
            <label class="form-label" for="contract-retries">失败自动重试次数</label>
            <input id="contract-retries" class="form-input" type="number" min="0" max="10" value="${t.maxRetries ?? this.settings?.taskMaxRetries ?? 0}">
            <label class="form-label" for="contract-retry-delay">重试间隔（秒）</label>
            <input id="contract-retry-delay" class="form-input" type="number" min="0" max="3600" value="${t.retryDelaySeconds ?? this.settings?.taskRetryDelaySeconds ?? 5}">
            <button class="btn btn-primary" id="btn-save-task-contract" style="margin-top:12px;">保存参数规则</button>
            ${t.parameterErrors?.length ? `<div class="task-chain-box">${t.parameterErrors.map(escapeHtml).join('<br>')}</div>` : ''}
            ${t.outputErrors?.length ? `<div class="task-chain-box">输出校验：${t.outputErrors.map(escapeHtml).join('<br>')}</div>` : ''}
          </div>
          <div class="parameter-section">
            <div class="form-label">接收到的前置参数</div>
            ${Object.keys(input).length
              ? `<pre class="command-pre"><code>${escapeHtml(JSON.stringify(input, null, 2))}</code></pre>`
              : '<div class="empty-state" style="padding: 22px 12px;"><div class="empty-title">暂无可用前置参数</div><p class="form-hint">所有前置任务完成并写入 output.json 后，这里会按任务 ID 聚合参数。</p></div>'}
            ${Object.keys(inputFiles).length ? `<div class="form-hint">来源：${Object.entries(inputFiles).map(([id, file]) => `${escapeHtml(id)} → <code>${escapeHtml(file)}</code>`).join('<br>')}</div>` : ''}
            ${missing.length ? `<div class="task-chain-box">⚠️ 已完成但缺少参数文档：${escapeHtml(missing.join('、'))}</div>` : ''}
          </div>
          <div class="parameter-section">
            <div class="form-label">本任务输出参数</div>
            <div class="form-hint" style="margin-bottom: 6px;">输出文件：<code style="word-break: break-all;">${escapeHtml(t.outputDoc || '-')}</code></div>
            ${output ? `<pre class="command-pre"><code>${escapeHtml(JSON.stringify(output, null, 2))}</code></pre>` : '<div class="form-hint">任务完成后由 Agent 写入固定 JSON 参数文档。</div>'}
          </div>
        </div>
      `;
    } else if (tabName === 'exec') {
      this.renderDrawerExecContent(container);
    } else if (tabName === 'raw') {
      container.innerHTML = `
        <pre><code class="language-json">${escapeHtml(JSON.stringify(t, null, 2))}</code></pre>
      `;
    }

    container.querySelector('#btn-save-task-contract')?.addEventListener('click', () => this.saveTaskContract(t.id));

    container.querySelectorAll('.btn-open-task-chat').forEach(btn => {
      btn.onclick = () => {
        const cId = btn.dataset.chatId;
        this.closeTaskDetail();
        return this.switchWorkspaceTab('chat', { chatId: cId });
      };
    });
  }

  async saveTaskContract(taskId) {
    const readJson = id => { const value = document.getElementById(id)?.value.trim(); return value ? JSON.parse(value) : null; };
    try {
      const payload = {
        requireInputParameters: document.getElementById('contract-require-inputs').checked,
        inputSchema: readJson('contract-input-schema'), outputSchema: readJson('contract-output-schema'),
        parameterVersion: document.getElementById('contract-version').value.trim() || null,
        inputVersions: readJson('contract-input-versions') || {},
        maxRetries: Number(document.getElementById('contract-retries').value),
        retryDelaySeconds: Number(document.getElementById('contract-retry-delay').value)
      };
      const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/contract`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      if (response.status === 401 || response.status === 403) { this.showAuthModal(() => this.saveTaskContract(taskId)); return; }
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || '保存失败');
      this.handleSnapshot(data.snapshot);
      showToast('参数规则已保存');
    } catch (error) { showToast(error instanceof SyntaxError ? 'Schema 或输入版本不是有效 JSON' : error.message); }
  }

  renderDrawerExecContent(container) {
    if (!this.activeTask) return;
    const t = this.activeTask.task;
    const exec = this.activeTask.execSettings || {};
    const resolved = exec.resolved || {
      agent: { value: 'antigravity', source: 'default' },
      model: { value: null, source: 'none' },
      effort: { value: null, source: 'none' },
      permission: { value: null, source: 'none' }
    };
    const overrides = exec.overrides || {};
    const effectiveValues = exec.effectiveValues || {};
    const preview = exec.preview || { commandLineText: '', error: null };
    const agents = this._cachedAgentsList || [];

    const isEn = _getLanguage() === 'en';
    const sourceBadge = (src) => {
      if (src === 'override') return `<span class="status-badge" style="background: rgba(14, 165, 233, 0.15); color: #0284c7; border: 1px solid rgba(14, 165, 233, 0.3); font-size: 11px; padding: 1px 6px;">${isEn ? 'Override' : '单次覆盖'}</span>`;
      if (src === 'card') return `<span class="status-badge" style="background: rgba(16, 185, 129, 0.15); color: #059669; border: 1px solid rgba(16, 185, 129, 0.3); font-size: 11px; padding: 1px 6px;">${isEn ? 'Card' : '卡片配置'}</span>`;
      if (src === 'default') return `<span class="status-badge" style="background: rgba(245, 158, 11, 0.15); color: #d97706; border: 1px solid rgba(245, 158, 11, 0.3); font-size: 11px; padding: 1px 6px;">${isEn ? 'Default' : '默认设置'}</span>`;
      return `<span class="status-badge" style="background: rgba(107, 114, 128, 0.15); color: #6b7280; border: 1px solid rgba(107, 114, 128, 0.3); font-size: 11px; padding: 1px 6px;">${isEn ? 'Unset' : '未设置'}</span>`;
    };

    const curAgent = resolved.agent.value || 'antigravity';
    const explicit = field => resolved[field].source === 'default' ? '' : (resolved[field].value || '');
    const curModel = explicit('model');
    const curEffort = explicit('effort');
    const curPerm = explicit('permission');
    const defaultOption = isEn ? 'Use Agent default' : '使用目标 Agent 默认值';
    const noPreset = isEn ? 'No readable command.txt' : '暂无可读取的 command.txt';
    const proxy = exec.proxy || { enabled: Boolean(this.settings?.proxyEnabled), httpProxy: this.settings?.httpProxy || '' };

    container.innerHTML = `
      <div class="form-group" style="margin-bottom: 14px;">
        <div style="font-weight: 600; font-size: 14px; margin-bottom: 4px;">当前生效执行设置</div>
        <div class="form-hint" style="margin-bottom: 10px;">${isEn ? 'Saving updates the card and command preset. Blank fields use the selected Agent defaults.' : '保存会同步卡片与预置命令。留空的参数使用目标 Agent 默认值。'}</div>

        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 8px; font-size: 12.5px;">
          <div style="padding: 6px 10px; background: var(--bg-muted); border-radius: 4px; display: flex; justify-content: space-between; align-items: center;">
            <span>Agent: <strong>${escapeHtml(resolved.agent.value || '-')}</strong></span>
            ${sourceBadge(resolved.agent.source)}
          </div>
          <div style="padding: 6px 10px; background: var(--bg-muted); border-radius: 4px; display: flex; justify-content: space-between; align-items: center;">
            <span>模型: <strong>${escapeHtml(resolved.model.value || '(未指定)')}</strong></span>
            ${sourceBadge(resolved.model.source)}
          </div>
          <div style="padding: 6px 10px; background: var(--bg-muted); border-radius: 4px; display: flex; justify-content: space-between; align-items: center;">
            <span>强度: <strong>${escapeHtml(resolved.effort.value || '(未指定)')}</strong></span>
            ${sourceBadge(resolved.effort.source)}
          </div>
          <div style="padding: 6px 10px; background: var(--bg-muted); border-radius: 4px; display: flex; justify-content: space-between; align-items: center;">
            <span>权限: <strong>${escapeHtml(resolved.permission.value || '(未指定)')}</strong></span>
            ${sourceBadge(resolved.permission.source)}
          </div>
          <div style="grid-column: span 2; padding: 6px 10px; background: ${proxy.enabled ? 'rgba(16, 185, 129, 0.08)' : 'var(--bg-muted)'}; border: 1px solid ${proxy.enabled ? 'rgba(16, 185, 129, 0.3)' : 'var(--border-color)'}; border-radius: 4px; display: flex; justify-content: space-between; align-items: center;">
            <span>🌐 网络代理: <strong>${escapeHtml(proxy.enabled ? (proxy.httpProxy || '已启用') : '未启用')}</strong></span>
            <span class="status-badge" style="background: ${proxy.enabled ? 'rgba(16, 185, 129, 0.2)' : 'rgba(107, 114, 128, 0.15)'}; color: ${proxy.enabled ? '#059669' : '#6b7280'}; font-size: 11px; padding: 1px 6px;">${proxy.enabled ? '启动自动注入' : '直连'}</span>
          </div>
        </div>
      </div>

      <div class="form-group" style="border-top: 1px solid var(--border-color); padding-top: 14px; margin-bottom: 14px;">
        <div style="font-weight: 600; font-size: 13.5px; margin-bottom: 10px;">调整本次执行参数（单次覆盖）</div>

        <div class="form-group">
          <label class="form-label" for="task-exec-agent-select">目标 Agent</label>
          <select id="task-exec-agent-select" class="form-input">
            ${(agents.length > 0 ? agents : [
              { id: 'antigravity', name: 'Antigravity (agy)', status: 'installed' },
              { id: 'codex', name: 'Codex CLI', status: 'installed' },
              { id: 'gemini', name: 'Gemini CLI', status: 'not_installed' },
              { id: 'claude', name: 'Claude Code', status: 'not_installed' },
              { id: 'deepseek', name: 'DeepSeek', status: 'unconfigured' },
              { id: 'workbuddy', name: 'WorkBuddy', status: 'unconfigured' }
            ]).map(a => {
              const isInstalled = a.status === 'installed';
              const label = `${a.name}${isInstalled ? '' : ' (未安装)'}`;
              const isSel = a.id === curAgent || (curAgent === 'agy' && a.id === 'antigravity');
              return `<option value="${escapeHtml(a.id)}" ${isInstalled ? '' : 'disabled'} ${isSel ? 'selected' : ''}>${escapeHtml(label)}</option>`;
            }).join('')}
          </select>
        </div>

        <div class="form-group">
          <label class="form-label" for="task-exec-model-input">模型 (Model)</label>
          <div style="display: flex; gap: 6px;">
            <input type="text" id="task-exec-model-input" class="form-input" value="${escapeHtml(curModel || '')}" placeholder="手动输入或获取建议" list="task-exec-models-datalist">
            <button type="button" id="btn-task-exec-fetch-models" class="btn btn-sm" style="white-space: nowrap;">获取模型列表</button>
          </div>
          <datalist id="task-exec-models-datalist"></datalist>
          <div id="task-exec-model-pills" class="agent-model-pills"></div>
        </div>

        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
          <div class="form-group">
            <label class="form-label" for="task-exec-effort-select">推理强度 (Effort)</label>
            <select id="task-exec-effort-select" class="form-input">
              <option value="">${defaultOption}</option>
              <option value="low" ${curEffort === 'low' ? 'selected' : ''}>low</option>
              <option value="medium" ${curEffort === 'medium' ? 'selected' : ''}>medium</option>
              <option value="high" ${curEffort === 'high' ? 'selected' : ''}>high</option>
              <option value="xhigh" ${curEffort === 'xhigh' ? 'selected' : ''}>xhigh</option>
              <option value="max" ${curEffort === 'max' ? 'selected' : ''}>max</option>
              <option value="ultra" ${curEffort === 'ultra' ? 'selected' : ''}>Ultra</option>
            </select>
          </div>

          <div class="form-group">
            <label class="form-label" for="task-exec-perm-select">执行权限 (Permission)</label>
            <select id="task-exec-perm-select" class="form-input">
              <option value="">${defaultOption}</option>
              <option value="ask" ${curPerm === 'ask' ? 'selected' : ''}>ask (每步询问)</option>
              <option value="accept-edits" ${curPerm === 'accept-edits' ? 'selected' : ''}>accept-edits (自动批准编辑)</option>
              <option value="plan" ${curPerm === 'plan' ? 'selected' : ''}>plan (只读规划)</option>
              <option value="auto" ${curPerm === 'auto' ? 'selected' : ''}>auto (全部自动批准，高危)</option>
            </select>
          </div>
        </div>

        <div id="task-exec-risk-banner" style="display: ${resolved.permission.value === 'auto' ? 'block' : 'none'}; padding: 10px 12px; background: rgba(239, 68, 68, 0.08); border: 1px solid rgba(239, 68, 68, 0.3); border-radius: var(--radius-sm); margin-bottom: 12px;">
          <div style="color: #dc2626; font-weight: 600; font-size: 13px; margin-bottom: 4px;">⚠️ 高危风险提示</div>
          <div class="form-hint" style="color: #b91c1c; margin-bottom: 8px;">auto 权限将自动跳过所有工具安全确认，直接对系统执行修改。必须确认已知晓风险方可保存。</div>
          <label class="form-checkbox-row" style="color: #b91c1c; font-weight: 600;">
            <input type="checkbox" id="task-exec-risk-confirm" ${overrides.riskConfirmed ? 'checked' : ''}> 我了解风险，确认启用全部自动批准
          </label>
        </div>

        <div style="display: flex; gap: 8px;">
          <button type="button" id="btn-save-task-exec" class="btn btn-primary" style="flex: 1;">💾 ${isEn ? 'Save execution settings' : '保存单次执行设置'}</button>
          <button type="button" id="btn-reset-task-exec" class="btn" style="flex: 1;">🔄 ${isEn ? 'Clear override (keep synced card)' : '清除覆盖（保留已同步卡片）'}</button>
        </div>
      </div>

      <div class="form-group" style="border-top: 1px solid var(--border-color); padding-top: 14px;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; flex-wrap: wrap; gap: 6px;">
          <label class="form-label" style="margin-bottom: 0;">最终生效的命令行预览</label>
          <div style="display: flex; gap: 6px;">
            <button type="button" id="btn-copy-preview-cmd" class="btn btn-sm">📋 复制命令</button>
            ${proxy.enabled ? `<button type="button" id="btn-copy-preview-proxy-cmd" class="btn btn-sm" title="复制包含设置代理前缀的命令">🌐 复制带代理命令</button>` : ''}
          </div>
        </div>
        <div class="form-hint" style="margin-bottom: 8px;">纯参数化构造，参数含空格与特殊字符将严格作为单个参数传递。</div>
        <pre id="task-exec-preview-box" class="command-pre ${curPerm === 'auto' ? 'command-pre-danger' : ''}"><code id="task-exec-preview-code">${escapeHtml(preview.commandLineText || preview.error || '暂无可预览命令行')}</code></pre>
      </div>

      <div class="form-group" style="border-top: 1px solid var(--border-color); padding-top: 14px; margin-top: 14px;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
          <div>
            <label class="form-label" style="margin-bottom: 0; font-weight: 600;">预置命令文件 (<code>command.txt</code>)</label>
            <div class="form-hint" style="margin-top: 2px;">卡片生成时提前写入，用于上游依赖完成后自动触发运行。</div>
          </div>
          <div style="display: flex; gap: 6px;">
            <button type="button" id="btn-sync-task-cmd-file" class="btn btn-sm">🔄 同步写入命令</button>
            <button type="button" id="btn-copy-task-cmd-file" class="btn btn-sm">📋 复制</button>
          </div>
        </div>
        <pre id="task-exec-file-cmd-box" class="command-pre" style="max-height: 140px; overflow-y: auto; font-size: 11.5px;"><code id="task-exec-file-cmd-code">${escapeHtml(this.activeTask.presetCommandLine || noPreset)}</code></pre>
      </div>
    `;

    const agentSel = document.getElementById('task-exec-agent-select');
    const modelInp = document.getElementById('task-exec-model-input');
    const effortSel = document.getElementById('task-exec-effort-select');
    const permSel = document.getElementById('task-exec-perm-select');
    const riskBanner = document.getElementById('task-exec-risk-banner');
    const riskChk = document.getElementById('task-exec-risk-confirm');
    const previewBox = document.getElementById('task-exec-preview-box');
    const previewCode = document.getElementById('task-exec-preview-code');
    const copyBtn = document.getElementById('btn-copy-preview-cmd');
    const saveBtn = document.getElementById('btn-save-task-exec');
    const resetBtn = document.getElementById('btn-reset-task-exec');
    const fetchModelsBtn = document.getElementById('btn-task-exec-fetch-models');

    const syncExecControlsForAgent = (agentId) => {
      const agentDef = agents.find(a => a.id === agentId || (agentId === 'agy' && a.id === 'antigravity'));
      const effortMap = agentDef?.mappings?.effort || null;
      const permMap = agentDef?.mappings?.permission || null;

      if (effortSel) {
        const supportsAnyEffort = !effortMap || Object.values(effortMap).some(item => item?.mapped === true);
        effortSel.disabled = !supportsAnyEffort;
        effortSel.title = supportsAnyEffort ? '' : '当前 Agent 不支持命令行推理强度参数';
        const modelId = modelInp?.value.trim() || this.settings?.agentDefaults?.[agentId]?.model;
        this.syncEffortSelect(effortSel, agentId, modelId, effortMap);
      }

      if (permSel && permMap) {
        Array.from(permSel.options).forEach((opt) => {
          if (!opt.value) return;
          const mapped = permMap[opt.value]?.mapped !== false;
          opt.disabled = !mapped;
        });
        if (permSel.value && permMap[permSel.value]?.mapped === false) {
          permSel.value = '';
        }
      }
      return effortMap;
    };

    let hasLocalPreview = false;
    const defaultsFor = agentId => this.settings?.agentDefaults?.[agentId] || {};
    const updatePreviewAndRisk = () => {
      hasLocalPreview = true;
      const selectedAgent = agentSel?.value || curAgent;
      const effortMap = syncExecControlsForAgent(selectedAgent);
      const defaults = defaultsFor(selectedAgent);
      const selectedPerm = permSel?.value || defaults.permission;
      const selectedModel = modelInp?.value.trim() || defaults.model;
      const requestedEffort = effortSel?.value || defaults.effort;
      const selectedEffort = this.supportsEffort(selectedAgent, selectedModel, requestedEffort, effortMap) ? requestedEffort : null;
      const isAuto = selectedPerm === 'auto';
      if (riskBanner) riskBanner.style.display = isAuto ? 'block' : 'none';
      if (previewBox) previewBox.classList.toggle('command-pre-danger', isAuto);
      if (previewCode) previewCode.textContent = this.computeCommandPreview(selectedAgent, {
        model: selectedModel, effort: selectedEffort, permission: selectedPerm
      }, preview.prompt || (isEn ? 'Task prompt' : '执行当前任务'));
    };

    if (permSel) permSel.onchange = updatePreviewAndRisk;
    if (effortSel) effortSel.onchange = updatePreviewAndRisk;
    if (modelInp) modelInp.oninput = updatePreviewAndRisk;
    if (agentSel) {
      agentSel.onchange = () => {
        if (modelInp) modelInp.value = '';
        if (effortSel) effortSel.value = '';
        if (permSel) permSel.value = '';
        if (riskChk) riskChk.checked = false;
        updatePreviewAndRisk();
        loadCodexEffortOptions();
      };
    }
    const loadCodexEffortOptions = () => {
      if ((agentSel?.value || curAgent) !== 'codex' || this._codexModels) return;
      this.fetchAgentModels('codex').then(() => {
        if (!agentSel?.isConnected || agentSel.value !== 'codex') return;
        if (hasLocalPreview) updatePreviewAndRisk();
        else syncExecControlsForAgent('codex');
      }).catch(() => {});
    };
    syncExecControlsForAgent(agentSel?.value || curAgent);
    loadCodexEffortOptions();

    if (fetchModelsBtn) {
      fetchModelsBtn.onclick = async () => {
        const agentId = agentSel?.value || 'antigravity';
        fetchModelsBtn.disabled = true;
        fetchModelsBtn.textContent = '⏳ 获取中...';
        try {
          const models = await this.fetchAgentModels(agentId, true);
          if (!agentSel?.isConnected || agentSel.value !== agentId) return;
          const datalist = document.getElementById('task-exec-models-datalist');
          if (datalist) {
            datalist.innerHTML = models.map(m => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label || m.id)}</option>`).join('');
          }
          const curVal = modelInp?.value?.trim() || '';
          if (models.length > 0 && (!curVal || !models.some(m => m.id === curVal))) {
            modelInp.value = models[0].id;
          }
          this.renderModelPills(
            document.getElementById('task-exec-model-pills'),
            modelInp,
            models,
            () => updatePreviewAndRisk()
          );
          updatePreviewAndRisk();
          showToast(`已获取到 ${models.length} 个推荐模型`);
        } catch {
          showToast('获取模型列表失败');
        } finally {
          fetchModelsBtn.disabled = false;
          fetchModelsBtn.textContent = '获取模型列表';
        }
      };
    }

    if (copyBtn) {
      copyBtn.onclick = async () => {
        const text = previewCode?.textContent;
        if (text) {
          const ok = await copyToClipboard(text);
          if (ok) showToast('已复制完整执行命令');
          else showToast('复制失败，请手动选取复制');
        }
      };
    }

    const copyProxyBtn = document.getElementById('btn-copy-preview-proxy-cmd');
    if (copyProxyBtn) {
      copyProxyBtn.onclick = async () => {
        const text = previewCode?.textContent;
        if (text) {
          const proxyCmd = this.generateProxyCommandText('cmd', text);
          const ok = await copyToClipboard(proxyCmd);
          if (ok) showToast('已复制带代理环境变量的执行命令');
          else showToast('复制失败，请手动选取复制');
        }
      };
    }

    if (saveBtn) {
      saveBtn.onclick = () => {
        const perm = permSel?.value || null;
        const isAuto = (perm || defaultsFor(agentSel?.value || curAgent).permission) === 'auto';
        if (isAuto && (!riskChk || !riskChk.checked)) {
          showToast('选择全部自动批准 (auto) 必须勾选“我了解风险”确认框！');
          return;
        }

        const payload = {
          agent: agentSel?.value || null,
          model: modelInp?.value?.trim() || null,
          effort: effortSel?.disabled ? null : (effortSel?.value || null),
          permission: perm,
          riskConfirmed: isAuto ? Boolean(riskChk?.checked) : false
        };

        this.saveTaskExecSettings(t.id, payload);
      };
    }

    if (resetBtn) {
      resetBtn.onclick = () => {
        this.resetTaskExecSettings(t.id);
      };
    }

    const fileCmdCode = document.getElementById('task-exec-file-cmd-code');
    const syncCmdBtn = document.getElementById('btn-sync-task-cmd-file');
    const copyCmdBtn = document.getElementById('btn-copy-task-cmd-file');

    if (syncCmdBtn) syncCmdBtn.onclick = () => this.writeTaskExecutionSettings(t.id, 'command', 'POST', {});

    if (copyCmdBtn) {
      copyCmdBtn.onclick = () => {
        const text = fileCmdCode?.textContent || '';
        if (text) {
          navigator.clipboard?.writeText(text);
          showToast('已复制预置命令');
        }
      };
    }
  }

  computeCommandPreview(agentId, settings, prompt) {
    const isAgy = agentId === 'antigravity' || agentId === 'agy';
    const isCodex = agentId === 'codex';
    const isGemini = agentId === 'gemini';

    const cmd = this.settings?.agentCustomPaths?.[agentId] || (isAgy ? 'agy' : agentId);
    const parts = [cmd];

    if (isCodex) {
      parts.push('exec');
    }

    if (settings.model) {
      if (isAgy) parts.push('--model', settings.model);
      else if (isCodex || isGemini) parts.push('-m', settings.model);
    }

    if (settings.effort) {
      const allowed = ['low', 'medium', 'high', 'xhigh', 'max'];
      if (isAgy && allowed.includes(settings.effort)) {
        const cap = /-(low|medium|high)$/i.exec(settings.model || '')?.[1].toLowerCase();
        parts.push('--effort', cap && allowed.indexOf(cap) < allowed.indexOf(settings.effort) ? cap : settings.effort);
      } else if (isCodex) parts.push('-c', `model_reasoning_effort=${settings.effort}`);
    }

    if (settings.permission) {
      if (isAgy) {
        if (settings.permission === 'accept-edits') parts.push('--mode', 'accept-edits');
        else if (settings.permission === 'plan') parts.push('--mode', 'plan');
        else if (settings.permission === 'auto') parts.push('--dangerously-skip-permissions');
      } else if (isCodex) {
        if (settings.permission === 'accept-edits') parts.push('-s', 'workspace-write');
        else if (settings.permission === 'plan') parts.push('-s', 'read-only');
        else if (settings.permission === 'auto') parts.push('-s', 'workspace-write');
      } else if (isGemini) {
        if (settings.permission === 'ask') parts.push('--approval-mode', 'default');
        else if (settings.permission === 'accept-edits') parts.push('--approval-mode', 'auto_edit');
        else if (settings.permission === 'plan') parts.push('--approval-mode', 'plan');
        else if (settings.permission === 'auto') parts.push('--approval-mode', 'yolo');
      }
    } else if (isCodex) {
      parts.push('-s', 'workspace-write');
    }

    if (isAgy) {
      parts.push('--print');
    } else if (isCodex) {
      parts.push('--skip-git-repo-check');
    } else if (isGemini) {
      parts.push('--skip-trust', '-p');
    }

    if (prompt) {
      if (isCodex && prompt.startsWith('-')) parts.push('--');
      parts.push(prompt);
    }

    return parts.map(p => /[\s"']/.test(p) ? `"${p.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"` : p).join(' ');
  }

  saveTaskExecSettings(taskId, payload) {
    return this.writeTaskExecutionSettings(taskId, 'exec-settings', 'POST', payload);
  }

  resetTaskExecSettings(taskId) {
    return this.writeTaskExecutionSettings(taskId, 'exec-settings', 'DELETE');
  }

  async writeTaskExecutionSettings(taskId, section, method, payload) {
    if (this._execSettingsMutation || this.activeTask?.task?.id !== taskId) return;
    const drawerRequestId = this._drawerRequestId;
    const workDirectory = this.currentDirectory;
    const isCurrentDrawer = () => drawerRequestId === this._drawerRequestId && this.activeTask?.task?.id === taskId;
    const buttons = ['btn-save-task-exec', 'btn-reset-task-exec', 'btn-sync-task-cmd-file']
      .map(id => document.getElementById(id)).filter(Boolean);
    buttons.forEach(button => { button.disabled = true; });
    this._execDetailVersion++;
    const isEn = _getLanguage() === 'en';
    const pending = { taskId, request: fetch(`/api/tasks/${encodeURIComponent(taskId)}/${section}`, {
      method,
      ...(payload ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } : {})
    }) };
    this._execSettingsMutation = pending;
    try {
      const res = await pending.request;
      if (res.status === 401) {
        if (isCurrentDrawer()) this.showAuthModal(() => {
          if (isCurrentDrawer()) this.writeTaskExecutionSettings(taskId, section, method, payload);
        });
        return;
      }
      const data = await res.json();
      if (!res.ok || !data.success) {
        showToast(data.error || (isEn ? 'Could not save the execution settings' : '保存执行设置失败'));
        return;
      }
      if (data.snapshot && (!workDirectory || this.isPathMatch(workDirectory, this.currentDirectory))) this.handleSnapshot(data.snapshot);
      if (isCurrentDrawer()) {
        this._execDetailVersion++;
        const task = this.snapshot?.tasks?.find(item => item.id === taskId) || data.task;
        this.activeTask = {
          ...this.activeTask, task, execSettings: data,
          commandContent: data.commandContent, commandPath: data.commandPath, presetCommandLine: data.presetCommandLine
        };
        const tab = document.querySelector('.drawer-tab.active')?.dataset?.tab;
        if (tab) this.renderDrawerContent(tab);
      }
      if (method === 'DELETE') {
        showToast(isEn ? 'Override cleared. The synchronized card and preset remain in effect.' : '已清除覆盖，继续使用已同步的卡片与预置命令');
      } else if (data.sync) {
        const label = status => isEn ? (status === 'updated' ? 'updated' : 'already current') : (status === 'updated' ? '已更新' : '已一致');
        const command = isEn ? `Command preset ${label(data.sync.command)}` : `预置命令${label(data.sync.command)}`;
        if (section === 'command') showToast(command);
        else showToast(isEn ? `Settings saved. Card ${label(data.sync.card)}. ${command}.` : `设置已保存，任务卡片${label(data.sync.card)}，${command}`);
      } else {
        showToast(isEn ? 'Settings saved. Reload the board server to verify card and command sync.' : '设置已保存。请重载看板服务后核对卡片和预置命令');
      }
    } catch {
      showToast(isEn ? 'Network request failed' : '网络请求异常');
    } finally {
      if (this._execSettingsMutation === pending) this._execSettingsMutation = null;
      buttons.forEach(button => { button.disabled = false; });
    }
  }

  async stopTask(id) {
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(id)}/stop`, { method: 'POST' });
      if (res.ok) {
        const snapshot = await res.json();
        this.handleSnapshot(snapshot);
        showToast('任务已停止监控');
      }
    } catch {
      showToast('操作失败');
    }
  }

  async startTask(id) {
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(id)}/start`, { method: 'POST' });
      if (res.ok) {
        const snapshot = await res.json();
        this.handleSnapshot(snapshot);
        showToast('任务已放行；若配置了串联，将等待前置任务完成');
      } else {
        const data = await res.json().catch(() => ({}));
        showToast(data.error || '启动任务失败');
      }
    } catch {
      showToast('操作失败');
    }
  }

  async startSelectedTasks() {
    const ids = [...this.selectedTaskIds];
    if (ids.length === 0) return;
    try {
      const res = await fetch('/api/tasks/start-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids })
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || '启动选中任务失败');
        return;
      }
      this.selectedTaskIds.clear();
      this.handleSnapshot(data);
      showToast(`已放行 ${ids.length} 个任务`);
    } catch {
      showToast('启动选中任务失败');
    }
  }

  canContinueTask(task) {
    return Boolean(task) && ['Blocked', 'TimedOut', 'Stopped'].includes(task.status);
  }

  renderContinueActionsHtml(t, isEn = _getLanguage() === 'en') {
    if (!this.canContinueTask(t)) return '';
    return `
      <button class="btn btn-sm btn-continue" data-id="${escapeHtml(t.id)}" title="${isEn ? 'Continue from the previous run' : '从上次中断处继续执行'}">${isEn ? 'Continue' : '继续跑'}</button>
      <button class="btn btn-sm btn-restart" data-id="${escapeHtml(t.id)}" title="${isEn ? 'Run again from scratch' : '重新完整执行一次'}">${isEn ? 'Rerun' : '重新跑'}</button>
    `;
  }

  promptContinueInstruction(task) {
    const isEn = _getLanguage() === 'en';
    if (typeof window === 'undefined' || typeof window.prompt !== 'function') {
      return { cancelled: false, instruction: null };
    }
    const hint = task?.cliSessionId
      ? (isEn
        ? 'A previous session will be resumed.\nOptional note for the agent (leave empty to continue directly):'
        : '将从上次会话继续。\n可选补充说明（留空直接继续）：')
      : (isEn
        ? 'Optional note for the agent (leave empty to continue directly):'
        : '可选补充说明（留空直接继续）：');
    const input = window.prompt(hint, '');
    if (input === null) return { cancelled: true, instruction: null };
    return { cancelled: false, instruction: input.trim() || null };
  }

  async handleContinueTask(id) {
    const task = this.snapshot?.tasks?.find(t => t.id === id);
    const { cancelled, instruction } = this.promptContinueInstruction(task);
    if (cancelled) return;
    await this.continueTask(id, instruction);
  }

  async continueTask(id, instruction = null, chatId = null) {
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(id)}/continue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instruction: instruction || null, ...(chatId ? { chatId } : {}) })
      });
      if (res.ok) {
        const snapshot = await res.json();
        this.handleSnapshot(snapshot);
        showToast(_getLanguage() === 'en' ? 'Task continued' : '已继续执行该任务');
        return true;
      } else {
        const data = await res.json().catch(() => ({}));
        showToast(data.error || (_getLanguage() === 'en' ? 'Failed to continue' : '继续执行失败'));
      }
    } catch {
      showToast(_getLanguage() === 'en' ? 'Operation failed' : '操作失败');
    }
    return false;
  }

  async resumeTask(id) {
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(id)}/resume`, { method: 'POST' });
      if (res.ok) {
        const snapshot = await res.json();
        this.handleSnapshot(snapshot);
        showToast('任务已恢复监控');
      }
    } catch {
      showToast('操作失败');
    }
  }

  async archiveTask(id, archived) {
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(id)}/archive`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ archived })
      });
      if (res.ok) {
        const snapshot = await res.json();
        this.handleSnapshot(snapshot);
        showToast(archived ? '任务已归档' : '任务已取消归档');
      }
    } catch {
      showToast('操作失败');
    }
  }

  async openSettingsModal() {
    await this.loadSettings();
    if (!this.settings) return;
    const s = this.settings;

    // Fill form fields
    const setVal = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.value = val ?? '';
    };

    const setChecked = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.checked = Boolean(val);
    };

    // General Tab: display actual active configured directory (never with doc-agent)
    const activeDir = this.currentDirectory || s.workDirectory;
    setVal('cfg-workdir', activeDir);
    setVal('cfg-poll', s.pollIntervalSeconds);
    setVal('cfg-maxwatch', s.defaultMaxWatchHours);
    setVal('cfg-stale', s.defaultStaleAfterMinutes);
    setVal('cfg-chat-timeout', s.chatTimeoutSeconds ?? 600);
    setChecked('cfg-notify-completed', s.notifyCompleted);
    setChecked('cfg-notify-blocked', s.notifyBlocked);
    setChecked('cfg-notify-stale', s.notifyStale);
    setChecked('cfg-bark-enabled', s.barkEnabled);
    setVal('cfg-bark-addr', s.barkAddress);
    setVal('cfg-bark-key', s.barkDeviceKeyMasked || s.barkDeviceKey);
    setChecked('cfg-allow-lan', s.allowLan);
    this._initialAllowLan = Boolean(s.allowLan);

    const pwdContainer = document.getElementById('password-display-container');
    if (pwdContainer) pwdContainer.style.display = 'none';
    const pwdText = document.getElementById('text-access-password');
    if (pwdText) pwdText.textContent = '';

    // Advanced Tab
    setVal('cfg-adv-subdir', s.taskSubdirectory || 'tasks');
    setVal('cfg-adv-source', s.defaultSource || 'custom-agent');
    setVal('cfg-adv-sources', s.customSources || 'codex, agy, claude');
    setVal('cfg-adv-marker', s.defaultDoneMarkerTemplate || 'DONE-{id}');
    setVal('cfg-adv-blocked', s.defaultBlockedPrefix || 'BLOCKED:');
    setVal('cfg-adv-progress', s.defaultProgressPrefix || 'PROGRESS:');
    setChecked('cfg-adv-auto-start', s.defaultAutoStart === true);
    setChecked('cfg-auto-trigger-pipeline', s.autoTriggerOnParentDone === true);
    setVal('cfg-task-concurrency', s.maxConcurrentTasks ?? 5);
    setVal('cfg-task-retries', s.taskMaxRetries ?? 0);
    setVal('cfg-task-retry-delay', s.taskRetryDelaySeconds ?? 5);

    // Agent Defaults
    setVal('cfg-default-agent-select', s.defaultAgent || 'antigravity');
    this._agentDefaults = JSON.parse(JSON.stringify(s.agentDefaults || {}));
    setChecked('cfg-allow-auto-default', s.allowAutoApprovalDefault === true);
    this.bindAgentDefaultsUI();

    // Agent Proxy Settings
    setChecked('cfg-proxy-enabled', s.proxyEnabled === true);
    setVal('cfg-proxy-http', s.httpProxy || '');
    setVal('cfg-proxy-https', s.httpsProxy || '');
    setVal('cfg-proxy-all', s.allProxy || '');
    setVal('cfg-proxy-no', s.noProxy || 'localhost,127.0.0.1,::1');
    this.bindProxySettingsUI();
    this.updateProxyPreview();

    this.switchSettingsTab('general');
    this.updatePromptPreview();

    const modal = document.getElementById('settings-modal');
    if (modal) modal.classList.add('open');
  }

  closeSettingsModal() {
    const modal = document.getElementById('settings-modal');
    if (modal) modal.classList.remove('open');
  }

  switchSettingsTab(tabName) {
    document.querySelectorAll('.modal-tab-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });

    const generalBody = document.getElementById('tab-settings-general');
    const advancedBody = document.getElementById('tab-settings-advanced');
    const agentsBody = document.getElementById('tab-settings-agents');

    if (generalBody) generalBody.style.display = tabName === 'general' ? 'block' : 'none';
    if (advancedBody) advancedBody.style.display = tabName === 'advanced' ? 'block' : 'none';
    if (agentsBody) agentsBody.style.display = tabName === 'agents' ? 'block' : 'none';

    if (tabName === 'advanced') {
      this.updatePromptPreview();
    } else if (tabName === 'agents') {
      this.loadAgentsTable();
    }
  }

  saveCurrentAgentDefaultInputs() {
    const sel = document.getElementById('cfg-agent-default-select');
    if (!sel) return;
    const agentId = this._currentEditingAgentDefaultId || sel.value;
    const model = document.getElementById('cfg-agent-default-model')?.value?.trim() || null;
    const effort = document.getElementById('cfg-agent-default-effort')?.value || null;
    const perm = document.getElementById('cfg-agent-default-perm')?.value || null;
    if (!this._agentDefaults) this._agentDefaults = {};
    this._agentDefaults[agentId] = { model, effort, permission: perm };
  }

  bindAgentDefaultsUI() {
    const sel = document.getElementById('cfg-agent-default-select');
    const modelInp = document.getElementById('cfg-agent-default-model');
    const effortInp = document.getElementById('cfg-agent-default-effort');
    const permInp = document.getElementById('cfg-agent-default-perm');
    const fetchBtn = document.getElementById('btn-fetch-agent-models');
    if (!sel || !modelInp || !effortInp || !permInp) return;

    this._currentEditingAgentDefaultId = sel.value;

    const standardDefaults = {
      antigravity: { model: 'gemini-3.8-flash-high', effort: 'high', permission: 'ask' },
      codex: { model: 'gpt-6.1-sol', effort: '', permission: 'ask' },
      // codebuddy 的模型清单由 CLI 实时提供，默认留空让它用 CLI 自带默认值，不写死具体模型名
      codebuddy: { model: '', effort: '', permission: 'accept-edits' },
      gemini: { model: 'gemini-2.5-pro', effort: '', permission: 'ask' },
      claude: { model: 'claude-3-7-sonnet-20250219', effort: '', permission: 'ask' }
    };

    const loadModelSuggestions = async (agentId, showNotification = false, replaceIfStale = false, refresh = false) => {
      const hintEl = document.getElementById('agent-model-hint');
      if (hintEl && !hintEl.textContent) {
        hintEl.textContent = _getLanguage() === 'en' ? '⏳ Fetching models from CLI...' : '⏳ 正在获取可用模型列表...';
      }
      try {
        const models = await this.fetchAgentModels(agentId, refresh);
        if (sel.value !== agentId) return [];
        const datalist = document.getElementById('agent-model-suggestions');
        if (datalist) {
          datalist.innerHTML = models.map(m => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label || m.id)}</option>`).join('');
        }
        const curModel = modelInp.value.trim();
        const hasLiveCli = models.some(m => m?.source === 'cli');
        const legacyDefault = standardDefaults[agentId]?.model || '';
        const shouldAutoReplace = models.length > 0 && (
          !curModel
          || (replaceIfStale && !models.some(m => m.id === curModel))
          || (hasLiveCli && curModel === legacyDefault && !models.some(m => m.id === curModel))
        );
        if (shouldAutoReplace) {
          modelInp.value = models[0].id;
          this.saveCurrentAgentDefaultInputs();
        }
        const pillsEl = document.getElementById('agent-model-pills');
        const hintEl = document.getElementById('agent-model-hint');
        this.renderModelPills(pillsEl, modelInp, models, () => {
          syncDefaultEffort();
          this.saveCurrentAgentDefaultInputs();
        });
        if (hintEl) {
          const isEn = _getLanguage() === 'en';
          const sourceText = hasLiveCli
            ? (isEn ? `Live CLI models (${models.length}) — click a pill to apply:` : `已从 CLI 实时获取 ${models.length} 个可用模型（点击直接选用）：`)
            : (models.some(m => m?.source === 'config' || m?.source === 'catalog')
              ? (isEn ? `Loaded ${models.length} local config/catalog models:` : `已从本地配置加载 ${models.length} 个模型（点击直接选用）：`)
              : (isEn ? `Suggested built-in models (${models.length}):` : `候选模型列表（${models.length} 项，点击直接选用）：`));
          hintEl.textContent = models.length > 0 ? sourceText : '';
        }
        syncDefaultEffort();
        if (showNotification) {
          const preview = models.slice(0, 3).map(m => m.id).join('、');
          const appliedNote = shouldAutoReplace ? `，已选用 ${models[0].id}` : '';
          showToast(`已获取到 ${models.length} 个模型${preview ? `（${preview}${models.length > 3 ? ' 等' : ''}）` : ''}${appliedNote}`);
        }
        return models;
      } catch {
        if (showNotification) {
          showToast('获取模型列表失败');
        }
      }
      return [];
    };

    const syncDefaultEffort = () => {
      const mapping = this._cachedAgentsList?.find(agent => agent.id === sel.value)?.mappings?.effort;
      this.syncEffortSelect(effortInp, sel.value, modelInp.value.trim(), mapping);
    };

    const loadAgentValues = (agentId) => {
      this._currentEditingAgentDefaultId = agentId;
      const def = this._agentDefaults?.[agentId] || standardDefaults[agentId] || {};
      modelInp.value = def.model ?? '';
      effortInp.value = def.effort ?? '';
      permInp.value = def.permission ?? '';
      const hintEl = document.getElementById('agent-model-hint');
      const pillsEl = document.getElementById('agent-model-pills');
      if (hintEl) hintEl.textContent = '';
      if (pillsEl) pillsEl.innerHTML = '';
      syncDefaultEffort();
      loadModelSuggestions(agentId);
    };

    sel.onchange = () => {
      loadAgentValues(sel.value);
    };

    const defAgentSel = document.getElementById('cfg-default-agent-select');
    if (defAgentSel) {
      defAgentSel.onchange = () => this.updatePromptPreview();
    }

    modelInp.oninput = () => {
      const pillsEl = document.getElementById('agent-model-pills');
      if (pillsEl) {
        const val = modelInp.value.trim();
        pillsEl.querySelectorAll('.agent-model-pill').forEach(el => {
          el.classList.toggle('active', (el.dataset.modelId || '') === val);
        });
      }
      syncDefaultEffort();
      this.saveCurrentAgentDefaultInputs();
    };
    effortInp.onchange = () => this.saveCurrentAgentDefaultInputs();
    permInp.onchange = () => this.saveCurrentAgentDefaultInputs();
    modelInp.addEventListener('focus', () => {
      modelInp.select();
    });

    if (fetchBtn) {
      fetchBtn.onclick = async () => {
        const agentId = sel.value;
        fetchBtn.disabled = true;
        fetchBtn.textContent = '⏳ 获取中...';
        try {
          await loadModelSuggestions(agentId, true, true, true);
        } finally {
          fetchBtn.disabled = false;
          fetchBtn.textContent = '获取模型列表';
        }
      };
    }

    loadAgentValues(sel.value);
    // 静态 HTML 里只有老 agent；这里按注册表补齐（含 codebuddy）。
    this.populateAgentSelects();
  }

  bindProxySettingsUI() {
    const chk = document.getElementById('cfg-proxy-enabled');
    const httpInp = document.getElementById('cfg-proxy-http');
    const httpsInp = document.getElementById('cfg-proxy-https');
    const allInp = document.getElementById('cfg-proxy-all');
    const noInp = document.getElementById('cfg-proxy-no');
    const gotoBtn = document.getElementById('btn-goto-proxy-settings');

    const copyCmdWin = document.getElementById('btn-copy-proxy-cmd-win');
    const copyCmdPs = document.getElementById('btn-copy-proxy-cmd-ps');
    const copyCmdBash = document.getElementById('btn-copy-proxy-cmd-bash');

    if (chk) {
      chk.onchange = () => this.updateProxyPreview();
    }
    if (httpInp) {
      httpInp.oninput = () => {
        if (httpInp.value.trim() && chk && !chk.checked) {
          chk.checked = true;
        }
        this.updateProxyPreview();
      };
    }
    if (httpsInp) {
      httpsInp.oninput = () => {
        if (httpsInp.value.trim() && chk && !chk.checked) {
          chk.checked = true;
        }
        this.updateProxyPreview();
      };
    }
    if (allInp) {
      allInp.oninput = () => {
        if (allInp.value.trim() && chk && !chk.checked) {
          chk.checked = true;
        }
        this.updateProxyPreview();
      };
    }
    if (noInp) noInp.oninput = () => this.updateProxyPreview();

    if (gotoBtn) {
      gotoBtn.onclick = () => {
        this.switchSettingsTab('agents');
        const container = document.getElementById('cfg-proxy-enabled');
        if (container) {
          container.scrollIntoView({ behavior: 'smooth', block: 'center' });
          container.focus();
        }
      };
    }

    if (copyCmdWin) {
      copyCmdWin.onclick = () => {
        const text = this.generateProxyCommandText('cmd');
        navigator.clipboard.writeText(text).then(() => showToast('已复制 Windows CMD 代理启动命令'));
      };
    }
    if (copyCmdPs) {
      copyCmdPs.onclick = () => {
        const text = this.generateProxyCommandText('powershell');
        navigator.clipboard.writeText(text).then(() => showToast('已复制 PowerShell 代理启动命令'));
      };
    }
    if (copyCmdBash) {
      copyCmdBash.onclick = () => {
        const text = this.generateProxyCommandText('bash');
        navigator.clipboard.writeText(text).then(() => showToast('已复制 Bash 代理启动命令'));
      };
    }
  }

  generateProxyCommandText(shellType = 'cmd', sampleCmd = '<agent_cli> <args>') {
    const enabled = document.getElementById('cfg-proxy-enabled')?.checked;
    const http = document.getElementById('cfg-proxy-http')?.value?.trim();
    const https = document.getElementById('cfg-proxy-https')?.value?.trim() || http;
    const all = document.getElementById('cfg-proxy-all')?.value?.trim();
    const no = document.getElementById('cfg-proxy-no')?.value?.trim();

    if (!enabled || (!http && !https && !all)) {
      return sampleCmd;
    }

    if (shellType === 'powershell') {
      const parts = [];
      if (http) parts.push(`$env:HTTP_PROXY="${http}"`, `$env:http_proxy="${http}"`);
      if (https) parts.push(`$env:HTTPS_PROXY="${https}"`, `$env:https_proxy="${https}"`);
      if (all) parts.push(`$env:ALL_PROXY="${all}"`, `$env:all_proxy="${all}"`);
      if (no) parts.push(`$env:NO_PROXY="${no}"`, `$env:no_proxy="${no}"`);
      return `${parts.join('; ')}; ${sampleCmd}`;
    }

    if (shellType === 'bash') {
      const parts = [];
      if (http) parts.push(`HTTP_PROXY="${http}"`, `http_proxy="${http}"`);
      if (https) parts.push(`HTTPS_PROXY="${https}"`, `https_proxy="${https}"`);
      if (all) parts.push(`ALL_PROXY="${all}"`, `all_proxy="${all}"`);
      if (no) parts.push(`NO_PROXY="${no}"`, `no_proxy="${no}"`);
      return `${parts.join(' ')} ${sampleCmd}`;
    }

    // Windows CMD
    const parts = [];
    if (http) parts.push(`set HTTP_PROXY=${http}`, `set http_proxy=${http}`);
    if (https) parts.push(`set HTTPS_PROXY=${https}`, `set https_proxy=${https}`);
    if (all) parts.push(`set ALL_PROXY=${all}`, `set all_proxy=${all}`);
    if (no) parts.push(`set NO_PROXY=${no}`, `set no_proxy=${no}`);
    return `${parts.join(' && ')} && ${sampleCmd}`;
  }

  updateProxyPreview() {
    const isEn = _getLanguage() === 'en';
    const chk = document.getElementById('cfg-proxy-enabled');
    const enabled = Boolean(chk?.checked);
    const http = document.getElementById('cfg-proxy-http')?.value?.trim() || '';
    const https = document.getElementById('cfg-proxy-https')?.value?.trim() || (http ? (isEn ? `${http} (Auto reuse HTTP)` : `${http} (自动复用 HTTP)`) : '');
    const all = document.getElementById('cfg-proxy-all')?.value?.trim() || '';
    const no = document.getElementById('cfg-proxy-no')?.value?.trim() || 'localhost,127.0.0.1,::1';

    const pill = document.getElementById('proxy-status-pill');
    if (pill) {
      if (enabled && (http || all)) {
        pill.textContent = isEn ? '✅ Proxy Enabled' : '✅ 代理已开启';
        pill.style.background = 'rgba(16, 185, 129, 0.15)';
        pill.style.color = '#059669';
      } else if (enabled) {
        pill.textContent = isEn ? '⚠️ Proxy Address Required' : '⚠️ 请填写代理地址';
        pill.style.background = 'rgba(245, 158, 11, 0.15)';
        pill.style.color = '#d97706';
      } else {
        pill.textContent = isEn ? 'Proxy Disabled' : '未启用代理';
        pill.style.background = 'rgba(107, 114, 128, 0.15)';
        pill.style.color = '#6b7280';
      }
    }

    const generalHint = document.getElementById('general-proxy-status-hint');
    if (generalHint) {
      if (enabled && http) {
        generalHint.textContent = isEn ? `Current Status: Enabled (${http})` : `当前状态：已启用 (${http})`;
        generalHint.style.color = '#059669';
      } else {
        generalHint.textContent = isEn ? 'Current Status: Proxy Disabled' : '当前状态：未启用代理';
        generalHint.style.color = 'var(--text-muted)';
      }
    }

    const previewEl = document.getElementById('proxy-env-code-preview');
    if (previewEl) {
      if (!enabled) {
        previewEl.textContent = isEn
          ? '[Proxy Disabled] When launching Agent CLI, the board connects directly without proxy.'
          : '【未启用代理】看板启动 Agent CLI 时将直接连接网络，不注入额外代理环境变量。';
      } else if (!http && !all) {
        previewEl.textContent = isEn
          ? '[Proxy Enabled, but no address specified] Please enter HTTP or SOCKS5 proxy address above.'
          : '【已启用代理，但尚未输入代理地址】请在上方输入 HTTP 代理或 SOCKS5 代理地址。';
      } else {
        const lines = [
          isEn ? '# Environment variables automatically injected when launching Agent CLI:' : '# 看板启动 Agent CLI 进程时自动注入的环境变量：',
          http ? `HTTP_PROXY=${http}` : '',
          http ? `http_proxy=${http}` : '',
          (https && https !== http) ? `HTTPS_PROXY=${https}` : (http ? `HTTPS_PROXY=${http}` : ''),
          (https && https !== http) ? `https_proxy=${https}` : (http ? `https_proxy=${http}` : ''),
          all ? `ALL_PROXY=${all}` : '',
          all ? `all_proxy=${all}` : '',
          no ? `NO_PROXY=${no}` : '',
          no ? `no_proxy=${no}` : '',
          '',
          isEn ? '# Terminal command examples with proxy prefix:' : '# 终端手动执行时前置代理命令示例：',
          `CMD:        ${this.generateProxyCommandText('cmd', 'agy "prompt"')}`,
          `PowerShell: ${this.generateProxyCommandText('powershell', 'agy "prompt"')}`,
          `Bash:       ${this.generateProxyCommandText('bash', 'agy "prompt"')}`
        ].filter(Boolean);
        previewEl.textContent = lines.join('\n');
      }
    }
  }

  async saveSettings() {
    const getVal = (id) => document.getElementById(id)?.value?.trim();
    const getChecked = (id) => document.getElementById(id)?.checked;

    this.saveCurrentAgentDefaultInputs();
    const allowAutoDefault = getChecked('cfg-allow-auto-default');
    if (!allowAutoDefault) {
      for (const [aId, def] of Object.entries(this._agentDefaults || {})) {
        if (def?.permission === 'auto') {
          showToast(`Agent "${aId}" 的默认权限已配置为 auto，必须先勾选允许高危默认值方可保存`);
          return;
        }
      }
    }

    const payload = {
      workDirectory: getVal('cfg-workdir'),
      pollIntervalSeconds: parseInt(getVal('cfg-poll'), 10),
      defaultMaxWatchHours: parseFloat(getVal('cfg-maxwatch')),
      defaultStaleAfterMinutes: parseFloat(getVal('cfg-stale')),
      chatTimeoutSeconds: parseInt(getVal('cfg-chat-timeout'), 10) || 600,
      notifyCompleted: getChecked('cfg-notify-completed'),
      notifyBlocked: getChecked('cfg-notify-blocked'),
      notifyStale: getChecked('cfg-notify-stale'),
      barkEnabled: getChecked('cfg-bark-enabled'),
      barkAddress: getVal('cfg-bark-addr'),
      barkDeviceKey: getVal('cfg-bark-key'),
      darkMode: this.darkMode,
      taskSubdirectory: getVal('cfg-adv-subdir') || 'tasks',
      defaultSource: getVal('cfg-adv-source'),
      customSources: getVal('cfg-adv-sources'),
      defaultDoneMarkerTemplate: getVal('cfg-adv-marker'),
      defaultBlockedPrefix: getVal('cfg-adv-blocked'),
      defaultProgressPrefix: getVal('cfg-adv-progress'),
      defaultAutoStart: getChecked('cfg-adv-auto-start'),
      autoTriggerOnParentDone: getChecked('cfg-auto-trigger-pipeline'),
      maxConcurrentTasks: Number(getVal('cfg-task-concurrency')),
      taskMaxRetries: Number(getVal('cfg-task-retries')),
      taskRetryDelaySeconds: Number(getVal('cfg-task-retry-delay')),
      allowLan: getChecked('cfg-allow-lan'),
      agentDefaults: this._agentDefaults || {},
      allowAutoApprovalDefault: allowAutoDefault,
      defaultAgent: getVal('cfg-default-agent-select') || 'antigravity',
      proxyEnabled: getChecked('cfg-proxy-enabled'),
      httpProxy: getVal('cfg-proxy-http'),
      httpsProxy: getVal('cfg-proxy-https'),
      allProxy: getVal('cfg-proxy-all'),
      noProxy: getVal('cfg-proxy-no'),
      workspaceDirectories: (this.directories && this.directories.length > 0)
        ? this.directories.map(d => ({ path: d.path, alias: d.alias || null }))
        : (this.settings?.workspaceDirectories || [])
    };

    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || '保存设置失败');
        return;
      }

      const prevDir = this.currentDirectory;
      this.settings = data.settings;
      if (data.settings?.workDirectory) {
        this.currentDirectory = data.settings.workDirectory;
      }
      if (data.snapshot) {
        this.handleSnapshot(data.snapshot);
      }
      await this.loadDirectories();
      this.renderSidebar();
      if (!this.isPathMatch(prevDir, this.currentDirectory)) {
        await this.syncChatForDirectoryChange(prevDir);
      }
      this.closeSettingsModal();
      showToast('设置已成功保存');

      if (Boolean(payload.allowLan) !== Boolean(this._initialAllowLan)) {
        showToast('局域网访问设置已变更，需要重启服务才生效');
      }
    } catch {
      showToast('网络请求异常');
    }
  }

  async viewAccessPassword() {
    if (!confirm('确认要在屏幕上显示访问口令吗？请确保无人在注视您的屏幕。')) return;
    try {
      const res = await fetch('/api/auth/password');
      if (res.status === 401 || res.status === 403) {
        this.showAuthModal(() => this.viewAccessPassword());
        return;
      }
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        showToast(err.error || '获取口令失败');
        return;
      }
      const data = await res.json();
      const container = document.getElementById('password-display-container');
      const textEl = document.getElementById('text-access-password');
      if (container && textEl) {
        textEl.textContent = data.password;
        container.style.display = 'flex';
      }
    } catch {
      showToast('获取口令网络请求失败');
    }
  }

  copyAccessPassword() {
    const text = document.getElementById('text-access-password')?.textContent;
    if (text) {
      copyToClipboard(text).then(() => {
        showToast('已复制访问口令到剪贴板');
      }).catch(() => {
        showToast('复制失败，请手动复制');
      });
    }
  }

  async resetAccessPassword() {
    if (!confirm('确定要重置访问口令吗？重置后所有已登录的设备均需重新登录。')) return;
    try {
      const res = await fetch('/api/auth/reset-password', { method: 'POST' });
      if (res.status === 401 || res.status === 403) {
        this.showAuthModal(() => this.resetAccessPassword());
        return;
      }
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        showToast(err.error || '重置口令失败');
        return;
      }
      const data = await res.json();
      const container = document.getElementById('password-display-container');
      const textEl = document.getElementById('text-access-password');
      if (container && textEl) {
        textEl.textContent = data.password;
        container.style.display = 'flex';
      }
      showToast('访问口令已成功重置');
    } catch {
      showToast('重置口令网络请求失败');
    }
  }

  async loadAgentsTable(forceDetect = false) {
    const tbody = document.getElementById('agents-table-body');
    if (!tbody) return;

    if (forceDetect) {
      tbody.innerHTML = '<tr><td colspan="5" style="text-align: center; color: var(--text-muted); padding: 18px;">⏳ 正在检测各 Agent CLI 与 winget 状态，请稍候...</td></tr>';
    }

    try {
      const url = forceDetect ? '/api/agents/detect' : '/api/agents';
      const method = forceDetect ? 'POST' : 'GET';
      const res = await fetch(url, { method });
      if (!res.ok) {
        tbody.innerHTML = '<tr><td colspan="5" style="text-align: center; color: #dc2626; padding: 18px;">' + (_getLanguage() === 'en' ? 'Failed to load Agent list' : '加载 Agent 列表失败') + '</td></tr>';
        return;
      }
      const data = await res.json();
      this._wingetInfo = data.winget || { available: false, version: null };
      this.renderAgentsTable(data.agents || []);
    } catch {
      tbody.innerHTML = '<tr><td colspan="5" style="text-align: center; color: #dc2626; padding: 18px;">' + (_getLanguage() === 'en' ? 'Network error, cannot fetch Agent status' : '网络异常，无法获取 Agent 状态') + '</td></tr>';
    }
  }

  renderAgentsTable(agents) {
    const isEn = _getLanguage() === 'en';
    const tbody = document.getElementById('agents-table-body');
    if (!tbody) return;

    if (!agents || agents.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" style="text-align: center; color: var(--text-muted); padding: 18px;">' + (isEn ? 'No Agent registry data' : '暂无 Agent 注册表数据') + '</td></tr>';
      return;
    }

    this._cachedAgentsList = agents;
    const wingetAvail = Boolean(this._wingetInfo?.available);

    const rows = agents.map(agent => {
      let statusBadge = '';
      if (agent.status === 'installed') {
        statusBadge = `<span class="status-badge" style="background: rgba(16, 185, 129, 0.15); color: #059669; border: 1px solid rgba(16, 185, 129, 0.3);">${isEn ? '✔ Installed' : '✔ 已安装'}</span>`;
      } else if (agent.status === 'not_installed') {
        statusBadge = `<span class="status-badge" style="background: rgba(107, 114, 128, 0.15); color: #6b7280; border: 1px solid rgba(107, 114, 128, 0.3);">${isEn ? 'Not Installed' : '未安装'}</span>`;
      } else if (agent.status === 'unconfigured') {
        statusBadge = `<span class="status-badge" style="background: rgba(245, 158, 11, 0.15); color: #d97706; border: 1px solid rgba(245, 158, 11, 0.3);">${isEn ? 'Configure Manually' : '需手动配置'}</span>`;
      } else if (agent.status === 'failed') {
        statusBadge = `<span class="status-badge" style="background: rgba(239, 68, 68, 0.15); color: #dc2626; border: 1px solid rgba(239, 68, 68, 0.3);" title="${escapeHtml(agent.error || (isEn ? 'Detection failed' : '检测失败'))}">${isEn ? '✕ Failed' : '✕ 检测失败'}</span>`;
      } else {
        statusBadge = `<span class="status-badge" style="background: rgba(59, 130, 246, 0.15); color: #2563eb; border: 1px solid rgba(59, 130, 246, 0.3);">${isEn ? '⏳ Pending' : '⏳ 待检测'}</span>`;
      }

      let pathCell = '';
      if (agent.path) {
        pathCell = `
          <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
            <code style="font-size: 11px; word-break: break-all;">${escapeHtml(agent.path)}</code>
            ${agent.isCustom ? `<span style="font-size: 10px; background: rgba(99, 102, 241, 0.12); color: #4f46e5; padding: 1px 4px; border-radius: 3px; font-weight: 500;">${isEn ? 'Custom' : '手动指定'}</span>` : ''}
          </div>
        `;
      } else {
        pathCell = `
          <div style="color: var(--text-muted); font-size: 11.5px; line-height: 1.4;">
            ${escapeHtml(agent.manualInstall || '-')}
          </div>
        `;
      }

      const versionCell = agent.version
        ? `<span style="font-family: var(--font-mono); font-size: 12px; font-weight: 600; color: var(--text-primary);">${escapeHtml(agent.version)}</span>`
        : '<span style="color: var(--text-muted);">-</span>';

      let installBtnHtml = '';
      if (agent.status === 'not_installed' && agent.wingetId) {
        if (wingetAvail) {
          installBtnHtml = `<button type="button" class="btn btn-sm btn-primary btn-install-agent" data-id="${escapeHtml(agent.id)}" title="${isEn ? 'Install this Agent CLI via winget' : '通过 winget 安装该 Agent CLI'}">${isEn ? '⬇️ Install' : '⬇️ 安装'}</button>`;
        } else {
          installBtnHtml = `<button type="button" class="btn btn-sm btn-install-agent" disabled title="${isEn ? 'winget not detected, please install manually' : '未检测到 winget，请手动安装'}">${isEn ? '⬇️ Install' : '⬇️ 安装'}</button>`;
        }
      }

      const cmdLabel = isEn ? 'Cmd' : '命令';
      const detectTitle = isEn ? 'Re-detect this Agent' : '重新检测该 Agent';
      const detectLabel = isEn ? '🔄 Detect' : '🔄 检测';
      const pathTitle = isEn ? 'Specify local executable absolute path' : '指定本地可执行文件绝对路径';
      const pathLabel = isEn ? '⚙️ Path' : '⚙️ 路径';

      return `
        <tr data-agent-id="${escapeHtml(agent.id)}">
          <td>
            <div style="font-weight: 600; font-size: 13px;">${escapeHtml(agent.name)}</div>
            <div style="font-size: 11px; color: var(--text-muted); margin-top: 2px;">
              <code>${escapeHtml(agent.id)}</code>${agent.command ? ` · ${cmdLabel}: <code>${escapeHtml(agent.command)}</code>` : ''}
            </div>
          </td>
          <td>${statusBadge}</td>
          <td>${pathCell}</td>
          <td>${versionCell}</td>
          <td style="text-align: right;">
            <div style="display: flex; gap: 6px; justify-content: flex-end; align-items: center;">
              ${installBtnHtml}
              <button type="button" class="btn btn-sm btn-detect-agent" data-id="${escapeHtml(agent.id)}" title="${detectTitle}">${detectLabel}</button>
              <button type="button" class="btn btn-sm btn-path-agent" data-id="${escapeHtml(agent.id)}" title="${pathTitle}">${pathLabel}</button>
            </div>
          </td>
        </tr>
      `;
    }).join('');

    tbody.innerHTML = rows;

    tbody.querySelectorAll('.btn-detect-agent').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const id = e.currentTarget.dataset.id;
        this.detectSingleAgent(id);
      });
    });

    tbody.querySelectorAll('.btn-path-agent').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const id = e.currentTarget.dataset.id;
        const agent = (this._cachedAgentsList || []).find(a => a.id === id);
        if (agent) this.openAgentPathModal(agent);
      });
    });

    tbody.querySelectorAll('.btn-install-agent').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const id = e.currentTarget.dataset.id;
        this.requestInstallPreview(id);
      });
    });
  }

  async detectSingleAgent(agentId) {
    const tr = document.querySelector(`tr[data-agent-id="${agentId}"]`);
    if (tr) {
      const statusCell = tr.children[1];
      if (statusCell) statusCell.innerHTML = '<span class="status-badge" style="background: rgba(59, 130, 246, 0.15); color: #2563eb; border: 1px solid rgba(59, 130, 246, 0.3);">⏳ 检测中...</span>';
    }

    try {
      const res = await fetch('/api/agents/detect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId })
      });
      if (res.ok) {
        const data = await res.json();
        showToast(`Agent "${agentId}" 检测完成`);
        this.renderAgentsTable(data.agents || []);
      } else {
        showToast('检测失败');
        this.loadAgentsTable();
      }
    } catch {
      showToast('网络请求异常');
      this.loadAgentsTable();
    }
  }

  async detectAllAgents() {
    const btn = document.getElementById('btn-detect-all-agents');
    if (btn) {
      btn.disabled = true;
      btn.textContent = '⏳ 检测中...';
    }

    try {
      await this.loadAgentsTable(true);
      showToast('全部 Agent 检测完成');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = '🔄 全部重新检测';
      }
    }
  }

  openAgentPathModal(agent) {
    this._activeAgentForPath = agent;
    const modal = document.getElementById('modal-agent-path');
    const title = document.getElementById('modal-agent-path-title');
    const input = document.getElementById('input-agent-custom-path');
    const errorEl = document.getElementById('agent-path-error-msg');

    if (title) title.textContent = `指定 ${agent.name} 路径`;
    if (input) input.value = agent.isCustom && agent.path ? agent.path : '';
    if (errorEl) {
      errorEl.style.display = 'none';
      errorEl.textContent = '';
    }

    if (modal) {
      modal.style.display = 'flex';
      modal.classList.add('open');
      if (input) input.focus();
    }
  }

  closeAgentPathModal() {
    const modal = document.getElementById('modal-agent-path');
    if (modal) {
      modal.style.display = 'none';
      modal.classList.remove('open');
    }
    this._activeAgentForPath = null;
  }

  async submitAgentPath(customPath) {
    const agent = this._activeAgentForPath;
    if (!agent) return;

    const errorEl = document.getElementById('agent-path-error-msg');
    if (errorEl) {
      errorEl.style.display = 'none';
      errorEl.textContent = '';
    }

    try {
      const res = await fetch(`/api/agents/${encodeURIComponent(agent.id)}/path`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: customPath || '' })
      });

      if (res.status === 401 || res.status === 403) {
        this.showAuthModal(() => this.submitAgentPath(customPath));
        return;
      }

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (errorEl) {
          errorEl.textContent = data.error || '设置路径失败';
          errorEl.style.display = 'block';
        }
        return;
      }

      this.closeAgentPathModal();
      showToast(`已成功配置 ${agent.name} 命令路径`);
      await this.loadAgentsTable();
    } catch {
      if (errorEl) {
        errorEl.textContent = '网络请求异常，请稍后再试';
        errorEl.style.display = 'block';
      }
    }
  }

  async requestInstallPreview(agentId) {
    const agent = (this._cachedAgentsList || []).find(a => a.id === agentId);
    const agentName = agent?.name || agentId;

    try {
      const res = await fetch(`/api/agents/${encodeURIComponent(agentId)}/install-preview`, {
        method: 'POST'
      });

      if (res.status === 401 || res.status === 403) {
        this.showAuthModal(() => this.requestInstallPreview(agentId));
        return;
      }

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast(data.error || '获取安装预览失败');
        return;
      }

      this._pendingInstallToken = data.token;
      this._pendingInstallAgentId = data.agentId;
      this._pendingInstallAgentName = agentName;
      this._pendingInstallCommand = data.commandText;

      const modal = document.getElementById('modal-agent-install-confirm');
      const title = document.getElementById('install-confirm-title');
      const cmdPre = document.getElementById('install-confirm-command');
      const errBox = document.getElementById('install-confirm-error-msg');

      if (title) title.textContent = `⬇️ 确认安装 ${agentName}`;
      if (cmdPre) cmdPre.textContent = data.commandText;
      if (errBox) {
        errBox.style.display = 'none';
        errBox.textContent = '';
      }

      if (modal) {
        modal.style.display = 'flex';
        modal.classList.add('open');
      }
    } catch {
      showToast('网络请求异常');
    }
  }

  closeInstallConfirmModal() {
    const modal = document.getElementById('modal-agent-install-confirm');
    if (modal) {
      modal.style.display = 'none';
      modal.classList.remove('open');
    }
  }

  async confirmAndStartInstall() {
    const agentId = this._pendingInstallAgentId;
    const token = this._pendingInstallToken;
    const agentName = this._pendingInstallAgentName || agentId;
    const commandText = this._pendingInstallCommand;

    if (!agentId || !token) {
      showToast('缺少安装凭据，请重新发起');
      return;
    }

    const errBox = document.getElementById('install-confirm-error-msg');
    if (errBox) {
      errBox.style.display = 'none';
      errBox.textContent = '';
    }

    try {
      const res = await fetch(`/api/agents/${encodeURIComponent(agentId)}/install`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token })
      });

      if (res.status === 401 || res.status === 403) {
        this.showAuthModal(() => this.confirmAndStartInstall());
        return;
      }

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (errBox) {
          errBox.textContent = data.error || '启动安装失败';
          errBox.style.display = 'block';
        }
        return;
      }

      this.closeInstallConfirmModal();
      this.openInstallProgressModal(agentId, agentName, commandText);
    } catch {
      if (errBox) {
        errBox.textContent = '网络请求异常，请稍后再试';
        errBox.style.display = 'block';
      }
    }
  }

  openInstallProgressModal(agentId, agentName, commandText) {
    const modal = document.getElementById('modal-agent-install-progress');
    const title = document.getElementById('install-progress-title');
    const badge = document.getElementById('install-status-badge');
    const info = document.getElementById('install-progress-info');
    const exitInfo = document.getElementById('install-exitcode-info');
    const outputPre = document.getElementById('install-progress-output');
    const closeBtn = document.getElementById('btn-install-progress-close');
    const retryBtn = document.getElementById('btn-install-progress-retry');
    const topCloseBtn = document.getElementById('modal-install-progress-close-btn');

    if (title) title.textContent = `⏳ 正在安装 ${agentName}`;
    if (badge) {
      badge.textContent = '⏳ 执行中...';
      badge.style.background = 'rgba(59, 130, 246, 0.15)';
      badge.style.color = '#2563eb';
      badge.style.border = '1px solid rgba(59, 130, 246, 0.3)';
    }
    if (info) info.textContent = `正在执行命令：${commandText}`;
    if (exitInfo) exitInfo.textContent = '';
    if (outputPre) outputPre.textContent = '正在连接 winget 启动安装...\n';
    if (closeBtn) closeBtn.style.display = 'none';
    if (retryBtn) retryBtn.style.display = 'none';
    if (topCloseBtn) topCloseBtn.style.display = 'none';

    if (modal) {
      modal.style.display = 'flex';
      modal.classList.add('open');
    }

    if (this._installPollTimer) {
      clearInterval(this._installPollTimer);
    }

    this._installPollTimer = setInterval(() => this.pollInstallStatus(agentId), 1000);
    this.pollInstallStatus(agentId);
  }

  async pollInstallStatus(agentId) {
    try {
      const res = await fetch('/api/agents/install-status');
      if (!res.ok) return;
      const data = await res.json();
      const task = data.task;
      if (!task) return;

      const badge = document.getElementById('install-status-badge');
      const info = document.getElementById('install-progress-info');
      const exitInfo = document.getElementById('install-exitcode-info');
      const outputPre = document.getElementById('install-progress-output');
      const closeBtn = document.getElementById('btn-install-progress-close');
      const retryBtn = document.getElementById('btn-install-progress-retry');
      const topCloseBtn = document.getElementById('modal-install-progress-close-btn');

      if (outputPre && task.output) {
        outputPre.textContent = task.output;
        outputPre.scrollTop = outputPre.scrollHeight;
      }

      if (exitInfo && task.exitCode !== null) {
        exitInfo.textContent = `退出码: ${task.exitCode}`;
      }

      if (!task.active) {
        if (this._installPollTimer) {
          clearInterval(this._installPollTimer);
          this._installPollTimer = null;
        }

        if (task.status === 'succeeded') {
          if (badge) {
            badge.textContent = '✔ 安装成功';
            badge.style.background = 'rgba(16, 185, 129, 0.15)';
            badge.style.color = '#059669';
            badge.style.border = '1px solid rgba(16, 185, 129, 0.3)';
          }
          if (info) info.textContent = '已成功通过 winget 完成安装并自动刷新检测';
          if (closeBtn) closeBtn.style.display = 'inline-block';
          if (topCloseBtn) topCloseBtn.style.display = 'inline-block';
          showToast('Agent CLI 安装成功');
          await this.loadAgentsTable();
        } else if (task.status === 'failed') {
          if (badge) {
            badge.textContent = '✕ 安装失败';
            badge.style.background = 'rgba(239, 68, 68, 0.15)';
            badge.style.color = '#dc2626';
            badge.style.border = '1px solid rgba(239, 68, 68, 0.3)';
          }
          if (info) info.textContent = task.error || '安装执行失败';
          if (closeBtn) closeBtn.style.display = 'inline-block';
          if (retryBtn) retryBtn.style.display = 'inline-block';
          if (topCloseBtn) topCloseBtn.style.display = 'inline-block';
        }
      }
    } catch {}
  }

  closeInstallProgressModal() {
    if (this._installPollTimer) {
      clearInterval(this._installPollTimer);
      this._installPollTimer = null;
    }
    const modal = document.getElementById('modal-agent-install-progress');
    if (modal) {
      modal.style.display = 'none';
      modal.classList.remove('open');
    }
  }

  showAuthModal(onSuccess = null) {
    this._authSuccessCallback = onSuccess;
    const modal = document.getElementById('modal-auth');
    const input = document.getElementById('input-auth-password');
    const errorEl = document.getElementById('auth-error-msg');
    const toggleBtn = document.getElementById('btn-toggle-auth-pwd');
    if (errorEl) {
      errorEl.style.display = 'none';
      errorEl.textContent = '';
    }
    if (input) {
      input.value = '';
      input.type = 'password';
    }
    if (toggleBtn) {
      toggleBtn.textContent = '👁️';
      toggleBtn.title = '显示明文口令';
    }
    if (modal) {
      modal.style.display = 'flex';
      modal.classList.add('open');
    }
    setTimeout(() => input?.focus(), 100);
  }

  closeAuthModal() {
    const modal = document.getElementById('modal-auth');
    if (modal) {
      modal.style.display = 'none';
      modal.classList.remove('open');
    }
    this._authSuccessCallback = null;
  }

  async submitAuthLogin() {
    const input = document.getElementById('input-auth-password');
    const errorEl = document.getElementById('auth-error-msg');
    const password = input?.value?.trim();

    if (!password) {
      if (errorEl) {
        errorEl.textContent = '请输入访问口令';
        errorEl.style.display = 'block';
      }
      return;
    }

    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password })
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        if (errorEl) {
          errorEl.textContent = data.error || '口令错误';
          errorEl.style.display = 'block';
        }
        return;
      }

      const callback = this._authSuccessCallback;
      this.closeAuthModal();
      showToast('登录验证成功');
      if (typeof callback === 'function') await callback();
    } catch {
      if (errorEl) {
        errorEl.textContent = '网络错误，请稍后再试';
        errorEl.style.display = 'block';
      }
    }
  }

  async ensureAuthenticated(actionCallback) {
    try {
      const res = await fetch('/api/auth/status');
      if (res.ok) {
        const data = await res.json();
        if (data.loggedIn) {
          if (typeof actionCallback === 'function') actionCallback();
          return;
        }
      }
    } catch {}
    this.showAuthModal(actionCallback);
  }

  getLiveAgentPrompt() {
    const rawWorkDir = document.getElementById('cfg-workdir')?.value?.trim() || this.currentDirectory || this.settings?.workDirectory || '';
    const dir = rawWorkDir.replace(/[\\/]doc-agent[\\/]?$/i, '');
    const subdir = document.getElementById('cfg-adv-subdir')?.value?.trim() || this.settings?.taskSubdirectory || 'tasks';
    const source = document.getElementById('cfg-adv-source')?.value?.trim() || this.settings?.defaultSource || 'custom-agent';
    const markerTpl = document.getElementById('cfg-adv-marker')?.value?.trim() || this.settings?.defaultDoneMarkerTemplate || 'DONE-{id}';
    const blockedPrefix = document.getElementById('cfg-adv-blocked')?.value?.trim() || this.settings?.defaultBlockedPrefix || 'BLOCKED:';
    const progressPrefix = document.getElementById('cfg-adv-progress')?.value?.trim() || this.settings?.defaultProgressPrefix || 'PROGRESS:';
    const autoStart = document.getElementById('cfg-adv-auto-start')?.checked ?? (this.settings?.defaultAutoStart === true);
    const staleVal = document.getElementById('cfg-stale')?.value?.trim();
    const staleMins = staleVal && !isNaN(parseFloat(staleVal)) ? parseFloat(staleVal) : (this.settings?.defaultStaleAfterMinutes || 30);
    const maxWatchVal = document.getElementById('cfg-maxwatch')?.value?.trim();
    const maxWatch = maxWatchVal && !isNaN(parseFloat(maxWatchVal)) ? parseFloat(maxWatchVal) : (this.settings?.defaultMaxWatchHours || 30);
    const defaultAgent = document.getElementById('cfg-default-agent-select')?.value?.trim() || this.settings?.defaultAgent || 'antigravity';
    const taskRetries = Number(document.getElementById('cfg-task-retries')?.value ?? this.settings?.taskMaxRetries ?? 0);
    const retryDelay = Number(document.getElementById('cfg-task-retry-delay')?.value ?? this.settings?.taskRetryDelaySeconds ?? 5);

    const isWindows = /^[a-zA-Z]:[\\/]/.test(dir) || dir.includes('\\');
    const sep = isWindows ? '\\' : '/';
    const cleanDir = dir ? (dir.endsWith('\\') || dir.endsWith('/') ? dir.slice(0, -1) : dir) : '';
    const cleanSubdir = subdir.replace(/^[\\/]+|[\\/]+$/g, '') || 'tasks';
    const tasksPath = cleanDir ? `${cleanDir}${sep}${cleanSubdir}` : cleanSubdir;
    const isEn = _getLanguage() === 'en';
    const sampleMarker = markerTpl.replace('{id}', isEn ? 'TASK_UNIQUE_ID' : '任务唯一标识');

    if (isEn) {
      return `# Agent Task Board Unified Collaboration Protocol

When dispatching tasks, executing tasks, or receiving commands in this project, please adhere to the following standard collaboration protocol so that the Agent Task Board can track and orchestrate everything accurately.

## 1. Task Dispatching Specification (Creating Task Cards)
Create \`<id>.json\` (UTF-8 encoding, without BOM) inside the task directory \`${tasksPath}\`. The board uses the file creation timestamp as the task start time, so createdAt is not required:
\`\`\`json
{
  "schema": 1,
  "id": "Unique task identifier (e.g. feat-auth-20261105, safe file name characters only)",
  "title": "Brief task title",
  "source": "${source}",
  "agent": "Optional, target Agent to execute this task (e.g. codex / antigravity / gemini / claude; defaults to board default: ${defaultAgent})",
  "taskDoc": "${cleanSubdir}/task-doc-filename.md",
  "feedbackDoc": "${cleanSubdir}/feedback-doc-filename.md",
  "outputDoc": "${cleanSubdir}/unique-task-id.output.json",
  "doneMarker": "${sampleMarker}",
  "blockedPrefix": "${blockedPrefix}",
  "progressPrefix": "${progressPrefix}",
  "autoStart": ${autoStart},
  "autoTrigger": false,
  "parentIds": [],
  "dependsOn": [],
  "inputSchema": null,
  "outputSchema": null,
  "parameterVersion": null,
  "inputVersions": {},
  "requireInputParameters": true,
  "maxRetries": ${taskRetries},
  "retryDelaySeconds": ${retryDelay},
  "totalStages": 4,
  "staleAfterMinutes": ${staleMins},
  "maxWatchHours": ${maxWatch}
}
\`\`\`
- **Execution Parameter Inheritance**:
  - Task cards **do not need** \`model\`, \`effort\`, or \`permission\` fields. Generated execution commands (\`command.txt\`) also **do not need** these 3 parameters.
  - When a task starts, the system directly applies default configurations set on the board and within local Agent CLI environments (e.g., Codex automatically reads model configuration from \`~/.codex/config.toml\`), avoiding hardcoded values that break when switching models later.
- **Chaining & Pipeline Automation (Mode A)**:
  - Independent or initial tasks: keep \`"autoTrigger": false, "parentIds": [], "dependsOn": []\`.
  - Downstream dependent tasks (triggered automatically once upstream finishes): set \`"autoTrigger": true\`, and list upstream task IDs in \`"parentIds"\` and \`"dependsOn"\` arrays (e.g. \`["docs-reorg-20261116"]\`).
  - Supports 1-to-N and N-to-1 dependencies. Downstream executes only after all direct parent tasks complete and required parameters validate. Dependency fields are merged and deduplicated; the board DAG and scheduler share the same dependency graph.
  - \`inputSchema\` validates inputs grouped by parent task ID, while \`outputSchema\` validates this task's output parameters (or null if unspecified). Supports type, properties, required, additionalProperties, items, enum, const, numeric ranges, and string lengths.
  - \`parameterVersion\` declares this task's output version; \`inputVersions\` declares expected parent task versions, e.g., \`{"upstreamTaskId":"v1"}\`. Valid parameter documents are required by default for linked tasks; missing, invalid, or mismatched versions will block dispatch.
  - \`maxRetries\` (0–10) and \`retryDelaySeconds\` (0–3600s) override board defaults; 0 retries means failure will not auto-retry.

## 2. Task Execution & Status Feedback Protocol (Write to feedbackDoc)
The executing Agent reports progress in the Markdown document specified by \`feedbackDoc\`:
- **Progress Stage**: Append \`${progressPrefix} Stage description\` at the start of a line (append one line per stage).
- **Task Completed**: Once all work is done and verified, append the completion marker on its own line at the end of the document (matching doneMarker exactly):
  \`${sampleMarker}\`
- **Encountered Blocked**: If blocked and unable to continue, append the blocked reason on its own line at the end:
  \`${blockedPrefix} Specific reason for blockage\`
- **Security Constraints**: Never enclose completion or blocked markers within Markdown code blocks (\`\`\`). The board only reads cards and documents and will not modify your task documents.
- **Reading Current Input**: Upon startup, read the UTF-8 JSON document referenced by the environment variable \`AGENT_TASK_INPUT\`, using \`inputParameters\` grouped by parent task ID (\`inputParameterFiles\` is for provenance tracking). Each execution attempt receives an isolated input snapshot.
- **Output Parameters**: Before finishing, write a UTF-8 JSON object to \`outputDoc\`: \`{ "schema": 1, "taskId": "THIS_TASK_ID", "runId": "ACTUAL_AGENT_TASK_RUN_ID", "version": "configured parameterVersion", "completedAt": "ISO_TIMESTAMP", "parameters": { ... } }\`. If no version is configured, omit version. Parameters must satisfy outputSchema. Append the completion marker only after parameters are written, then exit with code 0. Downstream tasks receive these parameters; do not expose secrets or passwords.
- **Completion Criteria**: Tasks launched by the board must both exit with status code 0 and contain the completion marker in this run's feedback; legacy markers or markers from failed runs will not unlock downstream tasks.

## 3. Command Recording Protocol (Pre-generated command.txt)
When dispatching/generating a task card, the dispatching Agent (e.g. Claude) **must simultaneously create \`<task-id>.command.txt\` in the same directory** (\`${tasksPath}${sep}<task-id>.command.txt\`, UTF-8 without BOM). Write the complete single-line CLI command and prerequisites in advance (return value placeholder: "To be filled after execution"). The task board can then directly read and execute this command upon manual start or upstream auto-trigger!
- **[Command] Must be a Pure Single-Line CLI String**:
  Directly beneath the \`[Command]\` block, write **one single complete CLI command line** (starting directly with an executable, e.g. \`codex exec ... "prompt..."\` or \`agy ... "prompt..."\`). The executor passes arguments directly without a shell; do not use pipes, redirections, compound commands, or shell variable expansions.
  ⚠️ **Strictly forbidden** to write segmented Chinese/English labels like "Tool:", "Args:", "Prompt:" inside this block; otherwise the process executor will fail to parse and execute!
- **[Prerequisites] Specification**:
  Must include working directory, upstream dependencies, and auto-trigger mode (e.g., \`- Auto-trigger: Enabled (executes automatically when upstream tasks finish)\`).
- **[Return Value] Placeholder**:
  Initially fill with "To be filled after execution". The executing Agent will append exit code and summary upon completion.
- **Security Reminder**: Never write passwords, tokens, or sensitive credentials into \`command.txt\`.
- **Parameter Conventions**: Prompts must instruct the executing Agent to read \`AGENT_TASK_INPUT\` and include the runtime \`AGENT_TASK_RUN_ID\` in its output. Agents/scripts should inspect env vars directly rather than relying on shell expansion. If \`command.txt\` is missing, the board generates a command based on card parameters and the default Agent settings.

## 4. Launch & Chaining (Fully Automated Mode A Pipeline)
- New task cards use the current default \`autoStart\` (${autoStart}). If false, tasks wait for user click "Start" (supports multi-selection batch start).
- **Mode A (Fully Automated Pipeline Flow)**:
  1. The initial task starts with the executing Agent, continuously appending \`${progressPrefix}\` to feedback;
  2. The initial task writes output parameters, appends \`${sampleMarker}\`, and exits normally with code 0; the board verifies completion and marks it \`Completed\`;
  3. Downstream tasks with \`"autoTrigger": true\` (or global auto-trigger enabled) enter the execution queue once all upstream dependencies complete and parameter schemas pass, scheduling up to maximum concurrency;
  4. The board provides an input snapshot for each attempt and launches the child process. Stopping a task cancels queuing or terminates the process; failed tasks retry according to limits. Queued tasks resume after service restart; interrupted tasks pause for manual recovery.

Example 1 (Codex command):
\`\`\`text
[Command]
codex exec -s workspace-write --skip-git-repo-check "Read input from AGENT_TASK_INPUT first, then execute task doc ${cleanSubdir}/task-doc.md. Write feedback to ${cleanSubdir}/feedback-doc.md, appending ${progressPrefix} at each stage. Upon completion, write outputDoc according to outputSchema and parameterVersion using AGENT_TASK_RUN_ID, append ${sampleMarker} on a new line and exit with code 0; write ${blockedPrefix} reason if blocked. Do not put markers in code blocks."

[Prerequisites]
- Workspace: Project root
- Dependencies: UpstreamTaskId (or 'None')
- Auto-trigger: Enabled (executes automatically when upstream tasks finish)
- Environment: Node.js, Git, Codex CLI
- Notes: Must be single-line CLI format (no hardcoded model/effort/permission)

[Return Value]
To be filled after execution
\`\`\`

Example 2 (Agy command):
\`\`\`text
[Command]
agy --print "Read input from AGENT_TASK_INPUT first, then execute task doc ${cleanSubdir}/task-doc.md. Write feedback to ${cleanSubdir}/feedback-doc.md, appending ${progressPrefix} at each stage. Upon completion, write outputDoc according to outputSchema and parameterVersion using AGENT_TASK_RUN_ID, append ${sampleMarker} on a new line and exit with code 0; write ${blockedPrefix} reason if blocked. Do not put markers in code blocks."

[Prerequisites]
- Workspace: Project root
- Dependencies: None
- Auto-trigger: Disabled (manual launch)
- Environment: Node.js, Git, Agy CLI configured and authenticated
- Notes: Must be single-line CLI format (no hardcoded --effort or --model)

[Return Value]
To be filled after execution
\`\`\`
The "Execution Command" tab in the task drawer reads and displays content from this file.
`;
    }

    return `# 任务看板 Agent 统一协作协议

当你在本项目中派发任务、执行任务或接收命令时，请遵守以下标准协议规范，确保任务看板可统一识别。

## 1. 任务派发规范（创建卡片）
在任务目录 \`${tasksPath}\` 下创建 \`<id>.json\`（UTF-8 编码，无 BOM）。开始时间由看板读取卡片文件的创建时间，无需填写 createdAt（填了也不作为开始时间）：
\`\`\`json
{
  "schema": 1,
  "id": "任务唯一标识（如 feat-auth-20261105，仅限安全文件名字符）",
  "title": "简要任务标题",
  "source": "${source}",
  "agent": "可选，执行此任务的目标 Agent（如 codex / antigravity / gemini / claude；不写则自动使用看板配置的默认 Agent: ${defaultAgent}）",
  "taskDoc": "${cleanSubdir}/任务单文件名.md",
  "feedbackDoc": "${cleanSubdir}/回馈文档文件名.md",
  "outputDoc": "${cleanSubdir}/任务唯一标识.output.json",
  "doneMarker": "${sampleMarker}",
  "blockedPrefix": "${blockedPrefix}",
  "progressPrefix": "${progressPrefix}",
  "autoStart": ${autoStart},
  "autoTrigger": false,
  "parentIds": [],
  "dependsOn": [],
  "inputSchema": null,
  "outputSchema": null,
  "parameterVersion": null,
  "inputVersions": {},
  "requireInputParameters": true,
  "maxRetries": ${taskRetries},
  "retryDelaySeconds": ${retryDelay},
  "totalStages": 4,
  "staleAfterMinutes": ${staleMins},
  "maxWatchHours": ${maxWatch}
}
\`\`\`
- **执行参数继承说明**：
  - 卡片**无需填写** \`model\`、\`effort\`、\`permission\` 这 3 个字段，生成的执行命令（\`command.txt\`）也**无需书写**这 3 个参数。
  - 任务启动时，系统将直接读取看板与各 Agent 本地配置的默认配置（例如 Codex 会自动读取 \`~/.codex/config.toml\` 中配置的当前模型），避免硬编码导致后续在设置中切换模型时失效。
- **串联与自动触发（A模式）特别说明**：
  - 独立或初始任务：保持 \`"autoTrigger": false, "parentIds": [], "dependsOn": []\`。
  - 下游依赖任务（需在上游完成后自动执行）：必须显式声明 \`"autoTrigger": true\`，并在 \`"parentIds"\` 与 \`"dependsOn"\` 中填入直接前置任务的 ID 数组（如 \`["docs-reorg-20261116"]\`）。
  - 支持一对多和多对一；所有直接前置任务都完成且所需参数有效后，下游才允许执行。两种依赖字段会合并去重，页面连线与执行判断使用同一张依赖图。
  - \`inputSchema\` 校验按前置任务 ID 分组的输入对象，\`outputSchema\` 校验本任务输出的 parameters；留 null 表示不指定 Schema。支持 type、properties、required、additionalProperties、items、enum、const、数值范围和长度限制，不支持的规则会被拒绝。
  - \`parameterVersion\` 声明本任务输出版本；\`inputVersions\` 按前置任务 ID 声明期望版本，例如 \`{"上游任务ID":"v1"}\`。有连入任务时默认要求有效参数文档；缺失、类型错误、必填项缺失或版本不符都会阻止启动。
  - \`maxRetries\`（0–10 次）与 \`retryDelaySeconds\`（0–3600 秒）可覆盖看板默认值；0 次表示失败后不自动重试。不要通过复制任务或重新派发命令自行绕过重试限制。

## 2. 任务执行与状态回馈规范（写入 feedbackDoc）
执行 Agent 在 \`feedbackDoc\` 指定的 Markdown 文档中汇报进展：
- **推进阶段**：在行首写入 \`${progressPrefix} 阶段说明\`（每次推进追加一行）。
- **任务完成**：任务全部完成且验收通过后，在文档末尾独占一行写入完成标记（与 card 中 doneMarker 完全一致）：
  \`${sampleMarker}\`
- **遇到阻塞**：若遇到阻塞无法继续，在文档末尾独占一行写入阻塞原因：
  \`${blockedPrefix} 具体阻塞原因说明\`
- **安全约束**：不得将完成或阻塞标记包裹在 Markdown 代码块（\`\`\`）内部。看板对卡片及文档只读，不修改你的任务文档。
- **读取本次输入**：启动后先读取环境变量 \`AGENT_TASK_INPUT\` 指向的 UTF-8 JSON 文档，使用其中按前置任务 ID 分组的 \`inputParameters\`；\`inputParameterFiles\` 仅用于追溯来源。每次尝试有独立输入快照，不要沿用上次运行的输入。
- **完成参数**：完成后先在 \`outputDoc\` 写入 UTF-8 JSON 对象，格式为 \`{ "schema": 1, "taskId": "本任务ID", "runId": "AGENT_TASK_RUN_ID 的实际值", "version": "配置的 parameterVersion", "completedAt": "ISO 时间", "parameters": { ... } }\`。未配置版本时可省略 version。parameters 须符合 outputSchema；写完参数再追加本次完成标记，然后以退出码 0 正常结束进程。下游收到其中的 parameters，不要输出密钥或口令。
- **完成判定**：看板启动的任务必须同时满足本次进程成功退出和本次反馈中出现完成标记；旧标记或失败进程写出的完成标记不能放行下游。看板只读取卡片和反馈，运行记录与输入快照存入 .state，不会自动追加反馈进度。

## 3. 执行命令记录规范（预先生成与记录 command.txt）
在派发/生成任务卡片时，派发 Agent（如 Claude）**必须同时在卡片同目录下预先创建 \`<任务id>.command.txt\`**（即 \`${tasksPath}${sep}<任务唯一标识>.command.txt\`，UTF-8 编码，无 BOM），提前写入执行此任务所使用的完整命令行与前置条件（返回值写“待执行结束后补充”）。这样任务看板在人工启动或上游依赖自动完成后，可直接读取并执行该命令！
- **【命令】必须为纯 CLI 单行命令行**：
  \`【命令】\` 块下方**必须且仅能写一行完整 CLI 命令行**（以可执行文件直接开头，如 \`codex exec ... "提示词..."\` 或 \`agy ... "提示词..."\`）。执行器直接传递参数，不通过 shell 执行；不要使用管道、重定向、命令串联或 shell 环境变量展开。
  ⚠️ **严禁**在此块内写入“工具：”、“参数：”、“提示词：”等分段中文标签或键值对，否则看板底层子进程执行器将无法解析命令并报错！
- **【前置条件】规范**：
  必须包含工作目录、依赖前置任务及自动触发模式（若为下游串联自动触发任务，务必写入 \`- 自动触发模式: 开启（上游依赖任务全部完成时自动执行）\`）。
- **【返回值】占位**：
  派发生成时统一填“待执行结束后补充”；后续执行 Agent 在任务结束后再补写最终退出码与结果摘要。
- **安全提醒**：严禁将密钥、口令、Token 等敏感信息写入 \`command.txt\`。
- **自定义命令的参数约定**：命令提示词必须要求执行 Agent 读取 AGENT_TASK_INPUT 指向的文档，并在输出中写入 AGENT_TASK_RUN_ID 的实际值；由 Agent 或脚本读取环境变量，不要把 shell 展开表达式写进命令。没有 command.txt 时，看板会根据任务与默认 Agent 设置生成执行命令。

## 4. 启动与串联（全自动 A 模式串联规范）
- 新建卡片使用当前 \`autoStart\` 默认值 ${autoStart}；false 时等待用户点击“启动”，支持多选后一键启动。autoStart 控制反馈监控是否需要手动放行，本身不会立即创建执行进程。
- **A 模式（全自动串联执行流程）**：
  1. 初始任务启动后由执行 Agent 执行，并在回馈中持续追加 \`${progressPrefix}\`；
  2. 初始任务先写有效输出参数，再追加 \`${sampleMarker}\` 并正常退出；看板确认本次执行完成后将其标记为 \`Completed\`；
  3. 下游配置了 \`"autoTrigger": true\`（或开启看板的上游完成自动触发设置），且所有上游完成、参数校验通过后进入执行队列，按最大并发数调度；手动批量启动的依赖任务也会等待上述条件；
  4. 看板为每次尝试生成输入快照并启动子进程。停止任务会取消排队或终止进程；失败时按配置限次重试。服务重启后恢复排队任务，执行中断的任务保留记录并等待用户手动恢复，Agent 不应自行重复启动。

推荐内容格式示例：

示例 1（调用 Codex 命令）：
\`\`\`text
【命令】
codex exec -s workspace-write --skip-git-repo-check "先读取环境变量 AGENT_TASK_INPUT 指向的输入文档，再执行任务单 ${cleanSubdir}/任务单文件名.md。回馈写入 ${cleanSubdir}/回馈文档文件名.md，每阶段追加 ${progressPrefix}。完成后按本任务 outputSchema 和 parameterVersion 写入 outputDoc，runId 使用环境变量 AGENT_TASK_RUN_ID 的实际值，再独占一行追加 ${sampleMarker} 并以退出码 0 结束；阻塞时写 ${blockedPrefix} 原因。标记不要放进代码块。"

【前置条件】
- 工作目录: 项目根目录
- 依赖前置任务: 上游任务ID（无前置任务则写“无”）
- 自动触发模式: 开启（上游依赖任务全部完成时自动执行）
- 环境依赖: Node.js、Git、Codex CLI
- 备注说明: 必须写成上述单行 CLI 格式（不写 model/effort/permission，直接读取默认配置）

【返回值】
待执行结束后补充
\`\`\`

示例 2（调用 Agy 命令）：
\`\`\`text
【命令】
agy --print "先读取环境变量 AGENT_TASK_INPUT 指向的输入文档，再执行任务单 ${cleanSubdir}/任务单文件名.md。回馈写入 ${cleanSubdir}/回馈文档文件名.md，每阶段追加 ${progressPrefix}。完成后按本任务 outputSchema 和 parameterVersion 写入 outputDoc，runId 使用环境变量 AGENT_TASK_RUN_ID 的实际值，再独占一行追加 ${sampleMarker} 并以退出码 0 结束；阻塞时写 ${blockedPrefix} 原因。标记不要放进代码块。"

【前置条件】
- 工作目录: 项目根目录
- 依赖前置任务: 无
- 自动触发模式: 未开启（需手动执行）
- 环境依赖: Node.js、Git、Agy 运行环境可用并已登录
- 备注说明: 必须写成上述单行 CLI 格式（不写 --effort 或 --model，直接读取默认配置；对应 MCP 工具 mcp__claude-device__lcl-agy-agy_run）

【返回值】
待执行结束后补充
\`\`\`
看板的“执行命令”标签页将读取并展示该文件中的内容；若未写入，看板将提示该任务尚未写入执行命令。
`;
  }

  updatePromptPreview() {
    const previewEl = document.getElementById('preview-agent-prompt');
    if (previewEl) {
      previewEl.value = this.getLiveAgentPrompt();
    }
  }

  async copyAgentPrompt() {
    try {
      const text = this.getLiveAgentPrompt();
      const previewEl = document.getElementById('preview-agent-prompt');
      if (previewEl) {
        previewEl.value = text;
      }
      const success = await copyToClipboard(text);
      if (success) {
        showToast(_getLanguage() === 'en' ? 'Copied Agent Collaboration Protocol Prompt' : '已复制 Agent 标准协作协议 Prompt');
      } else {
        showToast(_getLanguage() === 'en' ? 'Copy failed, please copy manually' : '复制失败，请手动从下方预览框复制');
      }
    } catch {
      showToast(_getLanguage() === 'en' ? 'Copy failed' : '获取 Prompt 失败');
    }
  }

  downloadProtocolJson() {
    const workDir = document.getElementById('cfg-workdir')?.value?.trim() || this.currentDirectory || this.settings?.workDirectory;
    const taskSubdir = document.getElementById('cfg-adv-subdir')?.value?.trim() || this.settings?.taskSubdirectory || 'tasks';
    const params = new URLSearchParams({
      workDir: workDir || '',
      taskSubdirectory: taskSubdir,
      download: '1'
    });
    window.location.href = `/api/settings/protocol?${params.toString()}`;
    showToast('正在下载 .agent-protocol.json');
  }

  setupPullToRefresh() {
    let startY = 0;
    let currentY = 0;
    let isPulling = false;
    const indicator = document.getElementById('pull-refresh-bar');
    const getTasksScrollTop = () => {
      const panel = document.getElementById('panel-tasks');
      return panel ? panel.scrollTop : 0;
    };
    const isAtTop = () => window.scrollY === 0 && getTasksScrollTop() === 0;
    const canStartPull = (target) => {
      if (this.activeWorkspaceTab !== 'tasks') return false;
      if (!isAtTop()) return false;
      if (!target || typeof target.closest !== 'function') return true;
      if (target.closest('#app-sidebar, #task-drawer, .modal-overlay, .modal-backdrop, #canvas-viewport, #panel-chat')) {
        return false;
      }
      return true;
    };

    window.addEventListener('touchstart', (e) => {
      if (e.touches?.[0] && canStartPull(e.target)) {
        startY = e.touches[0].pageY;
        currentY = startY;
        isPulling = true;
      }
    }, { passive: true });

    window.addEventListener('touchmove', (e) => {
      if (!isPulling || !e.touches?.[0]) return;
      currentY = e.touches[0].pageY;
      const pullDist = currentY - startY;

      if (pullDist > 10 && isAtTop() && this.activeWorkspaceTab === 'tasks') {
        if (indicator) {
          indicator.style.display = 'flex';
          indicator.textContent = pullDist > 70
            ? (_getLanguage() === 'en' ? 'Release to refresh...' : '松开立即刷新看板...')
            : _t('pull.refresh');
        }
      } else if (pullDist < 0) {
        isPulling = false;
        if (indicator) indicator.style.display = 'none';
      }
    }, { passive: true });

    window.addEventListener('touchend', async () => {
      if (!isPulling) return;
      const pullDist = currentY - startY;
      isPulling = false;
      startY = 0;
      currentY = 0;

      if (pullDist > 70 && isAtTop() && this.activeWorkspaceTab === 'tasks') {
        if (indicator) indicator.textContent = _getLanguage() === 'en' ? 'Refreshing...' : '正在刷新...';
        await this.triggerManualRefresh();
      }

      if (indicator) {
        setTimeout(() => {
          indicator.style.display = 'none';
        }, 300);
      }
    });
  }

  // =================== 标签管理与筛选 (Task 08) ===================

  renderTaskTagsHtml(t) {
    const tags = Array.isArray(t.tags) ? t.tags : [];
    const tagsHtml = tags.map(tag => `
      <span class="task-tag-badge">
        ${escapeHtml(tag)}
        <span class="task-tag-remove" data-task-id="${escapeHtml(t.id)}" data-tag="${escapeHtml(tag)}" title="删除标签">&times;</span>
      </span>
    `).join('');
    return `
      <div class="task-tags-container">
        ${tagsHtml}
        <button type="button" class="btn-add-tag-inline" data-id="${escapeHtml(t.id)}" data-task-id="${escapeHtml(t.id)}" title="添加标签">＋</button>
      </div>
    `;
  }

  async fetchTags() {
    try {
      const res = await fetch('/api/tags');
      if (!res.ok) return;
      const data = await res.json();
      this.allTags = Array.isArray(data.tags) ? data.tags : [];
      this.renderTagFilterDropdown();
      this.updateHistoryTagFilterOptions();
    } catch {}
  }

  renderTagFilterDropdown() {
    const listEl = document.getElementById('tag-filter-list');
    const badgeEl = document.getElementById('tag-filter-count-badge');
    if (!listEl) return;

    if (badgeEl) {
      if (this.selectedTags && this.selectedTags.size > 0) {
        badgeEl.textContent = this.selectedTags.size;
        badgeEl.style.display = 'inline-block';
      } else {
        badgeEl.style.display = 'none';
      }
    }

    if (!this.allTags || this.allTags.length === 0) {
      listEl.innerHTML = '<div style="font-size: 12px; color: var(--text-muted); padding: 8px;">暂无标签</div>';
      return;
    }

    listEl.innerHTML = this.allTags.map(item => {
      const isChecked = this.selectedTags && this.selectedTags.has(item.tag.toLowerCase());
      return `
        <label class="tag-filter-checkbox-item">
          <span style="display: flex; align-items: center; gap: 6px;">
            <input type="checkbox" class="tag-filter-checkbox" value="${escapeHtml(item.tag)}" ${isChecked ? 'checked' : ''}>
            <span>${escapeHtml(item.tag)}</span>
          </span>
          <span style="font-size: 11px; color: var(--text-muted); background: var(--bg-hover); padding: 1px 5px; border-radius: 8px;">${item.count}</span>
        </label>
      `;
    }).join('');
  }

  updateHistoryTagFilterOptions() {
    const select = document.getElementById('history-filter-tag');
    if (!select) return;
    const currentVal = select.value;
    select.innerHTML = '<option value="">全部标签</option>' + (this.allTags || []).map(item => `
      <option value="${escapeHtml(item.tag)}" ${currentVal === item.tag ? 'selected' : ''}>${escapeHtml(item.tag)} (${item.count})</option>
    `).join('');
  }

  async handleAddTag(taskId) {
    if (!taskId) return;
    const task = this.snapshot?.tasks?.find(t => t.id === taskId);
    const currentTags = Array.isArray(task?.tags) ? [...task.tags] : [];

    const input = window.prompt('请输入新标签（1~20字符，不区分大小写）：');
    if (input === null) return;
    const trimmed = input.trim();
    if (!trimmed) {
      showToast('标签不能为空');
      return;
    }
    if (trimmed.length > 20) {
      showToast('标签长度不能超过 20 个字符');
      return;
    }
    if (currentTags.some(t => t.toLowerCase() === trimmed.toLowerCase())) {
      showToast('该任务已存在此标签');
      return;
    }
    if (currentTags.length >= 10) {
      showToast('每张卡片最多添加 10 个标签');
      return;
    }

    const updatedTags = [...currentTags, trimmed];
    await this.saveTaskTags(taskId, updatedTags);
  }

  async handleRemoveTag(taskId, tagToRemove) {
    if (!taskId || !tagToRemove) return;
    const task = this.snapshot?.tasks?.find(t => t.id === taskId);
    const currentTags = Array.isArray(task?.tags) ? [...task.tags] : [];
    const updatedTags = currentTags.filter(t => t.toLowerCase() !== tagToRemove.toLowerCase());
    await this.saveTaskTags(taskId, updatedTags);
  }

  async saveTaskTags(taskId, newTags) {
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/tags`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tags: newTags })
      });
      if (res.status === 401) {
        this.ensureAuthenticated(() => this.saveTaskTags(taskId, newTags));
        return;
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        showToast(data.error || '更新标签失败');
        return;
      }
      showToast('标签已更新');
      await this.fetchTags();
      if (this.activeTask?.task?.id === taskId) {
        await this.openTaskDetail(taskId);
      }
    } catch {
      showToast('网络请求失败');
    }
  }

  async openTagManageModal() {
    await this.fetchTags();
    const modal = document.getElementById('modal-tag-manage');
    const tbody = document.getElementById('tag-manage-tbody');
    const emptyEl = document.getElementById('tag-manage-empty');
    const tableWrap = document.getElementById('tag-manage-table-wrap');

    if (modal) modal.style.display = 'flex';

    if (!this.allTags || this.allTags.length === 0) {
      if (tableWrap) tableWrap.style.display = 'none';
      if (emptyEl) emptyEl.style.display = 'block';
      return;
    }

    if (tableWrap) tableWrap.style.display = 'block';
    if (emptyEl) emptyEl.style.display = 'none';

    const isEn = _getLanguage() === 'en';
    if (tbody) {
      tbody.innerHTML = this.allTags.map(item => `
        <tr style="border-bottom: 1px solid var(--border-color);">
          <td style="padding: 8px 12px; font-weight: 600;">
            <span class="task-tag-badge">${escapeHtml(item.tag)}</span>
          </td>
          <td style="padding: 8px 12px; text-align: center; color: var(--text-secondary);">${item.count}</td>
          <td style="padding: 8px 12px; text-align: right;">
            <button type="button" class="btn btn-sm btn-rename-tag" data-tag="${escapeHtml(item.tag)}" style="margin-right: 6px; font-size: 11.5px; padding: 2px 6px;">${isEn ? 'Rename' : '重命名'}</button>
            <button type="button" class="btn btn-sm btn-merge-tag" data-tag="${escapeHtml(item.tag)}" style="margin-right: 6px; font-size: 11.5px; padding: 2px 6px;">${isEn ? 'Merge' : '合并'}</button>
            <button type="button" class="btn btn-sm btn-delete-tag" data-tag="${escapeHtml(item.tag)}" style="font-size: 11.5px; padding: 2px 6px; color: #dc3545;">${isEn ? 'Delete' : '删除'}</button>
          </td>
        </tr>
      `).join('');
    }
  }

  closeTagManageModal() {
    const modal = document.getElementById('modal-tag-manage');
    if (modal) modal.style.display = 'none';
  }

  async handleRenameTag(oldTag) {
    const isEn = _getLanguage() === 'en';
    const newName = window.prompt(isEn ? `Rename tag "${oldTag}":` : `重命名标签 "${oldTag}"：`, oldTag);
    if (newName === null) return;
    const trimmed = newName.trim();
    if (!trimmed) {
      showToast(_t('tagManage.emptyName'));
      return;
    }
    if (trimmed.toLowerCase() === oldTag.toLowerCase()) return;

    try {
      const res = await fetch('/api/tags/rename', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ oldTag, newTag: trimmed })
      });
      if (res.status === 401) {
        this.ensureAuthenticated(() => this.handleRenameTag(oldTag));
        return;
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        showToast(data.error || _t('tagManage.renameFailed'));
        return;
      }
      showToast(_t('tagManage.renamedToast', { tag: trimmed }));
      await this.openTagManageModal();
    } catch {
      showToast(isEn ? 'Network error' : '网络请求失败');
    }
  }

  async handleMergeTag(sourceTag) {
    const isEn = _getLanguage() === 'en';
    const targetTag = window.prompt(_t('tagManage.mergePrompt', { tag: sourceTag }));
    if (targetTag === null) return;
    const trimmed = targetTag.trim();
    if (!trimmed) {
      showToast(_t('tagManage.emptyTarget'));
      return;
    }
    if (trimmed.toLowerCase() === sourceTag.toLowerCase()) {
      showToast(_t('tagManage.sameTarget'));
      return;
    }

    try {
      const res = await fetch('/api/tags/merge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceTags: [sourceTag], targetTag: trimmed })
      });
      if (res.status === 401) {
        this.ensureAuthenticated(() => this.handleMergeTag(sourceTag));
        return;
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        showToast(data.error || _t('tagManage.mergeFailed'));
        return;
      }
      showToast(_t('tagManage.mergedToast', { tag: trimmed }));
      await this.openTagManageModal();
    } catch {
      showToast(isEn ? 'Network error' : '网络请求失败');
    }
  }

  async handleDeleteTag(tagToDelete) {
    const isEn = _getLanguage() === 'en';
    if (!window.confirm(_t('tagManage.deleteConfirm', { tag: tagToDelete }))) {
      return;
    }

    try {
      const res = await fetch(`/api/tags/${encodeURIComponent(tagToDelete)}`, {
        method: 'DELETE'
      });
      if (res.status === 401) {
        this.ensureAuthenticated(() => this.handleDeleteTag(tagToDelete));
        return;
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        showToast(data.error || _t('tagManage.deleteFailed'));
        return;
      }
      showToast(_t('tagManage.deletedToast', { tag: tagToDelete }));
      await this.openTagManageModal();
    } catch {
      showToast(isEn ? 'Network error' : '网络请求失败');
    }
  }

  // =================== 历史卡片检索与快速新建/复制 (Task 08) ===================

  async openHistoryModal() {
    await this.fetchTags();
    const modal = document.getElementById('modal-history-tasks');
    if (modal) modal.style.display = 'flex';

    const agentSelect = document.getElementById('history-new-agent');
    if (agentSelect) {
      const knownAgents = ['custom-agent', 'codex', 'antigravity', 'gemini', 'claude', 'deepseek', 'workbuddy'];
      agentSelect.innerHTML = knownAgents.map(ag => `<option value="${ag}">${ag}</option>`).join('');
    }

    await this.fetchHistoryTasks();
  }

  closeHistoryModal() {
    const modal = document.getElementById('modal-history-tasks');
    if (modal) modal.style.display = 'none';
    this.selectedHistoryTask = null;
  }

  async fetchHistoryTasks() {
    const isEn = _getLanguage() === 'en';
    const q = document.getElementById('history-filter-q')?.value?.trim() || '';
    const tag = document.getElementById('history-filter-tag')?.value?.trim() || '';
    const status = document.getElementById('history-filter-status')?.value?.trim() || '';

    const listEl = document.getElementById('history-task-list');
    const countEl = document.getElementById('history-task-count');
    if (listEl) {
      listEl.innerHTML = `<div style="padding: 16px; text-align: center; color: var(--text-muted); font-size: 12px;">${_t('history.loading')}</div>`;
    }

    try {
      const params = new URLSearchParams();
      if (q) params.set('q', q);
      if (tag) params.set('tag', tag);
      if (status) params.set('status', status);

      const res = await fetch(`/api/tasks/history?${params.toString()}`);
      if (!res.ok) return;
      const data = await res.json();
      const tasks = Array.isArray(data.tasks) ? data.tasks : [];

      if (countEl) countEl.textContent = tasks.length;
      this.historyTasks = tasks;

      if (!listEl) return;
      if (tasks.length === 0) {
        listEl.innerHTML = `<div style="padding: 24px; text-align: center; color: var(--text-muted); font-size: 12px;">${_t('history.noMatches')}</div>`;
        return;
      }

      listEl.innerHTML = tasks.map(t => {
        const isSelected = this.selectedHistoryTask?.id === t.id;
        const statusClass = `status-${t.status.toLowerCase()}`;
        const statusLabel = this.getStatusLabel(t.status);
        const tagsHtml = (t.tags || []).slice(0, 3).map(tg => `
          <span style="font-size: 10px; padding: 1px 4px; border-radius: 3px; background: rgba(37,99,235,0.08); color: var(--primary);">${escapeHtml(tg)}</span>
        `).join('');

        return `
          <div class="history-task-item ${isSelected ? 'active' : ''}" data-id="${escapeHtml(t.id)}">
            <div class="history-item-top">
              <span class="history-item-title" title="${escapeHtml(t.title)}">${escapeHtml(t.title)}</span>
              <span class="status-badge ${statusClass}" style="font-size: 10px; padding: 1px 5px;">${statusLabel}</span>
            </div>
            <div class="history-item-meta">
              <span style="font-family: monospace;">${escapeHtml(t.id)}</span>
              ${t.archived ? `<span style="color: #D97706;">${_t('history.archivedBadge')}</span>` : ''}
              <span>${formatRelativeTime(t.createdAt)}</span>
            </div>
            ${tagsHtml ? `<div style="display: flex; gap: 4px; margin-top: 4px;">${tagsHtml}</div>` : ''}
          </div>
        `;
      }).join('');
    } catch {
      if (listEl) {
        listEl.innerHTML = `<div style="padding: 16px; text-align: center; color: #dc3545; font-size: 12px;">${_t('history.loadFailed')}</div>`;
      }
    }
  }

  async selectHistoryTask(taskId) {
    const isEn = _getLanguage() === 'en';
    const task = this.historyTasks?.find(t => t.id === taskId);
    if (!task) return;
    this.selectedHistoryTask = task;

    document.querySelectorAll('.history-task-item').forEach(el => {
      el.classList.toggle('active', el.dataset.id === taskId);
    });

    const emptyPrompt = document.getElementById('history-empty-prompt');
    const form = document.getElementById('history-duplicate-form');
    if (emptyPrompt) emptyPrompt.style.display = 'none';
    if (form) form.style.display = 'block';

    const sourceBadge = document.getElementById('history-source-badge');
    if (sourceBadge) sourceBadge.textContent = `${_t('history.fromPrefix')}${task.id}`;

    const newIdInput = document.getElementById('history-new-id');
    const newTitleInput = document.getElementById('history-new-title');
    const newAgentSelect = document.getElementById('history-new-agent');
    const newTagsInput = document.getElementById('history-new-tags');
    const newTaskContent = document.getElementById('history-new-task-content');

    if (newIdInput) newIdInput.value = `${task.id}-copy-${Date.now().toString(36).slice(-4)}`;
    if (newTitleInput) newTitleInput.value = `${task.title}${_t('history.copySuffix')}`;
    if (newAgentSelect) newAgentSelect.value = task.agent || task.source || 'custom-agent';
    if (newTagsInput) newTagsInput.value = (task.tags || []).join(', ');

    if (newTaskContent) {
      newTaskContent.value = _t('history.readingDoc');
      try {
        const detailRes = await fetch(`/api/tasks/${encodeURIComponent(task.id)}`);
        if (detailRes.ok) {
          const detailData = await detailRes.json();
          newTaskContent.value = detailData.taskContent || `# ${task.title}\n\n${isEn ? 'Task ID' : '任务 ID'}：\`${task.id}\`\n\n## ${isEn ? 'Requirements' : '需求'}\n`;
        } else {
          newTaskContent.value = `# ${task.title}\n\n## ${isEn ? 'Requirements' : '需求'}\n`;
        }
      } catch {
        newTaskContent.value = `# ${task.title}\n\n## ${isEn ? 'Requirements' : '需求'}\n`;
      }
    }
  }

  async submitDuplicateTask() {
    const isEn = _getLanguage() === 'en';
    const newTaskId = document.getElementById('history-new-id')?.value?.trim();
    const title = document.getElementById('history-new-title')?.value?.trim();
    const agent = document.getElementById('history-new-agent')?.value?.trim();
    const rawTags = document.getElementById('history-new-tags')?.value?.trim() || '';
    const taskDocContent = document.getElementById('history-new-task-content')?.value || '';
    const errorEl = document.getElementById('history-duplicate-error');

    if (errorEl) errorEl.style.display = 'none';

    if (!newTaskId) {
      if (errorEl) {
        errorEl.textContent = _t('history.emptyIdError');
        errorEl.style.display = 'block';
      }
      return;
    }

    if (!/^[a-zA-Z0-9_\-]+$/.test(newTaskId)) {
      if (errorEl) {
        errorEl.textContent = _t('history.invalidIdError');
        errorEl.style.display = 'block';
      }
      return;
    }

    const tags = rawTags
      ? rawTags.split(/[,，]/).map(t => t.trim()).filter(Boolean)
      : [];

    const payload = {
      sourceTaskId: this.selectedHistoryTask?.id,
      newTaskId,
      title: title || (isEn ? 'New Task' : '新任务'),
      agent: agent || 'custom-agent',
      tags,
      taskDocContent
    };

    try {
      const res = await fetch('/api/tasks/duplicate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      if (res.status === 401) {
        this.ensureAuthenticated(() => this.submitDuplicateTask());
        return;
      }

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (errorEl) {
          errorEl.textContent = data.error || (isEn ? 'Failed to create task' : '创建任务失败');
          errorEl.style.display = 'block';
        }
        return;
      }

      showToast(_t('history.createdSuccess', { id: newTaskId }));
      this.closeHistoryModal();
      await this.triggerManualRefresh();
    } catch {
      if (errorEl) {
        errorEl.textContent = '网络请求异常，请稍后重试';
        errorEl.style.display = 'block';
      }
    }
  }

  bindEvents() {
    // Theme toggle
    document.getElementById('btn-toggle-theme')?.addEventListener('click', () => this.toggleTheme());

    // Manual Refresh
    document.getElementById('btn-refresh')?.addEventListener('click', () => this.triggerManualRefresh());
    document.getElementById('btn-start-selected')?.addEventListener('click', () => this.startSelectedTasks());
    document.getElementById('btn-toggle-chains')?.addEventListener('click', () => this.toggleChainPanel(true));
    document.getElementById('btn-close-chains')?.addEventListener('click', () => this.toggleChainPanel(false));
    document.getElementById('chain-select')?.addEventListener('change', (e) => {
      this.activeChainId = e.target.value || null;
      this.renderChainPanel();
    });
    document.getElementById('btn-new-chain')?.addEventListener('click', () => this.createChain());
    document.getElementById('btn-delete-chain')?.addEventListener('click', () => this.deleteActiveChain());
    document.getElementById('btn-start-chain')?.addEventListener('click', () => this.startActiveChain());
    document.getElementById('btn-save-chains')?.addEventListener('click', () => this.saveChains());
    document.getElementById('btn-add-chain-task')?.addEventListener('click', () => {
      const id = document.getElementById('chain-task-select')?.value;
      this.addTaskToChain(id);
    });

    const chainDropzone = document.getElementById('chain-dropzone');
    chainDropzone?.addEventListener('dragover', (e) => {
      e.preventDefault();
      chainDropzone.classList.add('drag-over');
    });
    chainDropzone?.addEventListener('dragleave', () => chainDropzone.classList.remove('drag-over'));
    chainDropzone?.addEventListener('drop', (e) => {
      e.preventDefault();
      chainDropzone.classList.remove('drag-over');
      const raw = e.dataTransfer?.getData('text/plain') || '';
      const target = e.target.closest('.chain-task-chip');
      if (raw.startsWith('chain:')) {
        this.reorderChainTask(raw.slice(6), Number(target?.dataset.index ?? -1));
      } else if (raw) {
        this.addTaskToChain(raw, target ? Number(target.dataset.index) : null);
      }
    });
    chainDropzone?.addEventListener('click', (e) => {
      const remove = e.target.closest('.chain-task-remove');
      if (remove) this.removeTaskFromChain(remove.dataset.id);
    });
    chainDropzone?.addEventListener('dragstart', (e) => {
      const chip = e.target.closest('.chain-task-chip');
      if (chip) e.dataTransfer?.setData('text/plain', `chain:${chip.dataset.id}`);
    });

    // Settings Modal Open/Close
    document.getElementById('btn-settings')?.addEventListener('click', () => this.openSettingsModal());
    document.getElementById('modal-close-btn')?.addEventListener('click', () => this.closeSettingsModal());
    document.getElementById('modal-cancel-btn')?.addEventListener('click', () => this.closeSettingsModal());
    document.getElementById('modal-save-btn')?.addEventListener('click', () => this.saveSettings());

    // Security & Access Password actions
    document.getElementById('btn-view-password')?.addEventListener('click', () => this.viewAccessPassword());
    document.getElementById('btn-copy-password')?.addEventListener('click', () => this.copyAccessPassword());
    document.getElementById('btn-reset-password')?.addEventListener('click', () => this.resetAccessPassword());

    // Auth Modal actions
    document.getElementById('modal-auth-close-btn')?.addEventListener('click', () => this.closeAuthModal());
    document.getElementById('btn-auth-cancel')?.addEventListener('click', () => this.closeAuthModal());
    document.getElementById('btn-auth-submit')?.addEventListener('click', () => this.submitAuthLogin());
    document.getElementById('input-auth-password')?.addEventListener('keyup', (e) => {
      if (e.key === 'Enter') this.submitAuthLogin();
      if (e.key === 'Escape') this.closeAuthModal();
    });
    document.getElementById('modal-auth')?.addEventListener('click', (e) => {
      if (e.target.id === 'modal-auth') this.closeAuthModal();
    });
    document.getElementById('btn-toggle-auth-pwd')?.addEventListener('click', () => {
      const input = document.getElementById('input-auth-password');
      const btn = document.getElementById('btn-toggle-auth-pwd');
      if (!input) return;
      if (input.type === 'password') {
        input.type = 'text';
        if (btn) {
          btn.textContent = '🙈';
          btn.title = '隐藏明文口令';
        }
      } else {
        input.type = 'password';
        if (btn) {
          btn.textContent = '👁️';
          btn.title = '显示明文口令';
        }
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        const authModal = document.getElementById('modal-auth');
        if (authModal && authModal.style.display !== 'none') {
          this.closeAuthModal();
        }
      }
    });

    // Agent CLI Detection & Custom Path actions
    document.getElementById('btn-detect-all-agents')?.addEventListener('click', () => this.detectAllAgents());
    document.getElementById('modal-agent-path-close-btn')?.addEventListener('click', () => this.closeAgentPathModal());
    document.getElementById('btn-agent-path-cancel')?.addEventListener('click', () => this.closeAgentPathModal());
    document.getElementById('btn-agent-path-clear')?.addEventListener('click', () => this.submitAgentPath(''));
    document.getElementById('btn-agent-path-submit')?.addEventListener('click', () => {
      const val = document.getElementById('input-agent-custom-path')?.value?.trim() || '';
      this.submitAgentPath(val);
    });
    document.getElementById('input-agent-custom-path')?.addEventListener('keyup', (e) => {
      if (e.key === 'Enter') {
        const val = document.getElementById('input-agent-custom-path')?.value?.trim() || '';
        this.submitAgentPath(val);
      }
    });

    // Winget Install Confirm Modal actions
    document.getElementById('modal-install-confirm-close-btn')?.addEventListener('click', () => this.closeInstallConfirmModal());
    document.getElementById('btn-install-confirm-cancel')?.addEventListener('click', () => this.closeInstallConfirmModal());
    document.getElementById('btn-install-confirm-ok')?.addEventListener('click', () => this.confirmAndStartInstall());

    // Winget Install Progress Modal actions
    document.getElementById('modal-install-progress-close-btn')?.addEventListener('click', () => this.closeInstallProgressModal());
    document.getElementById('btn-install-progress-close')?.addEventListener('click', () => this.closeInstallProgressModal());
    document.getElementById('btn-install-progress-retry')?.addEventListener('click', () => {
      this.closeInstallProgressModal();
      if (this._pendingInstallAgentId) {
        this.requestInstallPreview(this._pendingInstallAgentId);
      }
    });

    // Settings Tabs
    document.querySelectorAll('.modal-tab-btn').forEach(btn => {
      btn.addEventListener('click', (e) => this.switchSettingsTab(e.currentTarget.dataset.tab));
    });

    // Copy Agent Prompt & Download JSON
    document.getElementById('btn-copy-prompt')?.addEventListener('click', () => this.copyAgentPrompt());
    document.getElementById('btn-download-protocol')?.addEventListener('click', () => this.downloadProtocolJson());

    // Live update prompt preview on advanced inputs
    const livePromptInputs = [
      'cfg-workdir',
      'cfg-adv-subdir',
      'cfg-adv-source',
      'cfg-adv-marker',
      'cfg-adv-blocked',
      'cfg-adv-progress',
      'cfg-adv-auto-start',
      'cfg-stale',
      'cfg-maxwatch',
      'cfg-task-retries',
      'cfg-task-retry-delay'
    ];
    livePromptInputs.forEach(id => {
      document.getElementById(id)?.addEventListener('input', () => {
        this.updatePromptPreview();
      });
    });

    document.getElementById('preview-agent-prompt')?.addEventListener('focus', (e) => {
      e.target.select();
    });

    // Filter Status click on Stat cards (multi-select toggle)
    document.querySelectorAll('.stat-card').forEach(card => {
      card.addEventListener('click', (e) => {
        const status = e.currentTarget.dataset.status;
        if (status === 'all') {
          this.selectedStatuses.clear();
          this.filterStatus = 'all';
        } else {
          if (this.selectedStatuses.has(status)) {
            this.selectedStatuses.delete(status);
          } else {
            this.selectedStatuses.add(status);
          }
          this.filterStatus = this.selectedStatuses.size === 1
            ? [...this.selectedStatuses][0]
            : (this.selectedStatuses.size === 0 ? 'all' : 'multiple');
        }
        const selectEl = document.getElementById('filter-status');
        if (selectEl) selectEl.value = this.selectedStatuses.size === 1 ? [...this.selectedStatuses][0] : (this.selectedStatuses.size === 0 ? 'all' : '');
        this.renderStatusFilterDropdown();
        this.renderStats();
        this.renderTasks();
      });
    });

    // Status Filter Dropdown Toggle & Actions
    const statusFilterToggle = document.getElementById('btn-status-filter-toggle');
    const statusFilterDropdown = document.getElementById('status-filter-dropdown');
    statusFilterToggle?.addEventListener('click', (e) => {
      e.stopPropagation();
      const isHidden = statusFilterDropdown.style.display === 'none';
      statusFilterDropdown.style.display = isHidden ? 'block' : 'none';
      const tagDropdown = document.getElementById('tag-filter-dropdown');
      if (tagDropdown && isHidden) tagDropdown.style.display = 'none';
    });

    document.getElementById('status-filter-list')?.addEventListener('change', (e) => {
      const cb = e.target.closest('.status-filter-checkbox');
      if (!cb) return;
      const val = cb.value;
      if (cb.checked) {
        this.selectedStatuses.add(val);
      } else {
        this.selectedStatuses.delete(val);
      }
      this.filterStatus = this.selectedStatuses.size === 1
        ? [...this.selectedStatuses][0]
        : (this.selectedStatuses.size === 0 ? 'all' : 'multiple');
      const selectEl = document.getElementById('filter-status');
      if (selectEl) selectEl.value = this.selectedStatuses.size === 1 ? [...this.selectedStatuses][0] : (this.selectedStatuses.size === 0 ? 'all' : '');
      this.renderStatusFilterDropdown();
      this.renderStats();
      this.renderTasks();
    });

    document.getElementById('btn-select-all-status')?.addEventListener('click', () => {
      const allIds = ['waiting', 'running', 'stale', 'completed', 'blocked', 'timeout', 'stopped'];
      this.selectedStatuses = new Set(allIds);
      this.filterStatus = 'multiple';
      const selectEl = document.getElementById('filter-status');
      if (selectEl) selectEl.value = '';
      this.renderStatusFilterDropdown();
      this.renderStats();
      this.renderTasks();
    });

    document.getElementById('btn-clear-status-filter')?.addEventListener('click', () => {
      this.selectedStatuses.clear();
      this.filterStatus = 'all';
      const selectEl = document.getElementById('filter-status');
      if (selectEl) selectEl.value = 'all';
      this.renderStatusFilterDropdown();
      this.renderStats();
      this.renderTasks();
    });

    document.getElementById('btn-close-status-filter')?.addEventListener('click', () => {
      if (statusFilterDropdown) statusFilterDropdown.style.display = 'none';
    });

    // Filter Dropdowns & Inputs
    document.getElementById('filter-status')?.addEventListener('change', (e) => {
      const val = e.target.value;
      this.selectedStatuses.clear();
      if (val && val !== 'all') {
        this.selectedStatuses.add(val);
      }
      this.filterStatus = val;
      this.renderStatusFilterDropdown();
      this.renderStats();
      this.renderTasks();
    });

    document.getElementById('filter-source')?.addEventListener('change', (e) => {
      this.filterSource = e.target.value;
      this.renderTasks();
    });

    document.getElementById('filter-date-start')?.addEventListener('change', (e) => {
      this.setDateRange(e.target.value, this.filterDateEnd);
    });
    document.getElementById('filter-date-end')?.addEventListener('change', (e) => {
      this.setDateRange(this.filterDateStart, e.target.value);
    });
    document.getElementById('btn-date-today')?.addEventListener('click', () => {
      const today = formatLocalDate(new Date());
      this.setDateRange(today, today);
    });
    document.getElementById('btn-date-all')?.addEventListener('click', () => {
      this.setDateRange('', '');
    });

    document.getElementById('filter-search')?.addEventListener('input', debounce((e) => {
      this.filterSearch = e.target.value.trim();
      this.renderTasks();
    }, 200));

    document.getElementById('filter-archived')?.addEventListener('change', (e) => {
      this.showArchived = e.target.checked;
      this.renderTasks();
    });

    // Tag Filter Toggle & Menu
    const tagFilterToggle = document.getElementById('btn-tag-filter-toggle');
    const tagFilterDropdown = document.getElementById('tag-filter-dropdown');
    tagFilterToggle?.addEventListener('click', (e) => {
      e.stopPropagation();
      const isHidden = tagFilterDropdown.style.display === 'none';
      tagFilterDropdown.style.display = isHidden ? 'block' : 'none';
    });

    document.addEventListener('click', (e) => {
      if (!e.target.closest('.tag-filter-wrap')) {
        if (tagFilterDropdown) tagFilterDropdown.style.display = 'none';
      }
      if (!e.target.closest('.status-filter-wrap')) {
        const sDropdown = document.getElementById('status-filter-dropdown');
        if (sDropdown) sDropdown.style.display = 'none';
      }
    });

    document.getElementById('btn-close-tags-filter')?.addEventListener('click', () => {
      if (tagFilterDropdown) tagFilterDropdown.style.display = 'none';
    });

    document.getElementById('btn-clear-tags-filter')?.addEventListener('click', () => {
      this.selectedTags.clear();
      this.renderTagFilterDropdown();
      this.renderTasks();
    });

    document.querySelectorAll('input[name="tag-filter-mode"]').forEach(radio => {
      radio.addEventListener('change', (e) => {
        this.tagFilterMode = e.target.value;
        this.renderTasks();
      });
    });

    document.getElementById('tag-filter-list')?.addEventListener('change', (e) => {
      const checkbox = e.target.closest('.tag-filter-checkbox');
      if (checkbox) {
        const val = checkbox.value.toLowerCase();
        if (checkbox.checked) {
          this.selectedTags.add(val);
        } else {
          this.selectedTags.delete(val);
        }
        const badgeEl = document.getElementById('tag-filter-count-badge');
        if (badgeEl) {
          if (this.selectedTags.size > 0) {
            badgeEl.textContent = this.selectedTags.size;
            badgeEl.style.display = 'inline-block';
          } else {
            badgeEl.style.display = 'none';
          }
        }
        this.renderTasks();
      }
    });

    // Tag Management Modal
    document.getElementById('btn-tag-manage')?.addEventListener('click', () => this.openTagManageModal());
    document.getElementById('modal-tag-manage-close-btn')?.addEventListener('click', () => this.closeTagManageModal());
    document.getElementById('btn-tag-manage-close')?.addEventListener('click', () => this.closeTagManageModal());

    document.getElementById('tag-manage-tbody')?.addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      const tag = btn.dataset.tag;
      if (!tag) return;
      if (btn.classList.contains('btn-rename-tag')) {
        this.handleRenameTag(tag);
      } else if (btn.classList.contains('btn-merge-tag')) {
        this.handleMergeTag(tag);
      } else if (btn.classList.contains('btn-delete-tag')) {
        this.handleDeleteTag(tag);
      }
    });

    // History Task Modal
    document.getElementById('btn-history-task')?.addEventListener('click', () => this.openHistoryModal());
    document.getElementById('modal-history-tasks-close-btn')?.addEventListener('click', () => this.closeHistoryModal());
    document.getElementById('btn-history-tasks-close')?.addEventListener('click', () => this.closeHistoryModal());
    document.getElementById('btn-history-refresh')?.addEventListener('click', () => this.fetchHistoryTasks());

    document.getElementById('history-filter-q')?.addEventListener('input', debounce(() => this.fetchHistoryTasks(), 250));
    document.getElementById('history-filter-tag')?.addEventListener('change', () => this.fetchHistoryTasks());
    document.getElementById('history-filter-status')?.addEventListener('change', () => this.fetchHistoryTasks());

    document.getElementById('history-task-list')?.addEventListener('click', (e) => {
      const item = e.target.closest('.history-task-item');
      if (item && item.dataset.id) {
        this.selectHistoryTask(item.dataset.id);
      }
    });

    document.getElementById('btn-history-gen-id')?.addEventListener('click', () => {
      const idInput = document.getElementById('history-new-id');
      if (idInput) {
        const randStr = Math.random().toString(36).slice(2, 6);
        idInput.value = `task-${Date.now().toString(36)}-${randStr}`;
      }
    });

    document.getElementById('btn-history-submit-duplicate')?.addEventListener('click', () => this.submitDuplicateTask());

    // Task Card delegation (Detail, Stop, Resume, Archive, Tags)
    const handleTaskAction = (e) => {
      const removeTagEl = e.target.closest('.task-tag-remove');
      if (removeTagEl) {
        e.stopPropagation();
        const taskId = removeTagEl.dataset.taskId;
        const tag = removeTagEl.dataset.tag;
        if (taskId && tag) {
          this.handleRemoveTag(taskId, tag);
        }
        return;
      }

      const btn = e.target.closest('button');
      if (!btn) return;

      const id = btn.dataset.id || btn.dataset.taskId;
      if (!id) return;

      if (btn.classList.contains('btn-add-tag-inline')) {
        e.stopPropagation();
        this.handleAddTag(id);
        return;
      }

      if (btn.classList.contains('btn-detail')) {
        this.openTaskDetail(id);
      } else if (btn.classList.contains('btn-cancel-schedule')) {
        e.stopPropagation();
        this.cancelScheduleTasks([id]);
      } else if (btn.classList.contains('btn-continue')) {
        this.handleContinueTask(id);
      } else if (btn.classList.contains('btn-restart')) {
        this.startTask(id);
      } else if (btn.classList.contains('btn-start')) {
        this.startTask(id);
      } else if (btn.classList.contains('btn-stop')) {
        this.stopTask(id);
      } else if (btn.classList.contains('btn-resume')) {
        this.resumeTask(id);
      } else if (btn.classList.contains('btn-archive')) {
        const task = this.snapshot?.tasks?.find(t => t.id === id);
        this.archiveTask(id, !task?.archived);
      }
    };

    document.getElementById('tasks-table-body')?.addEventListener('click', handleTaskAction);
    const handleTaskSelection = (e) => {
      const input = e.target.closest('.task-select');
      if (input) {
        e.stopPropagation();
        this.toggleTaskSelection(input.dataset.id, input.checked);
      }
    };
    document.getElementById('tasks-table-body')?.addEventListener('change', handleTaskSelection);
    window.addEventListener('resize', debounce(() => {
      if (this.activeWorkspaceTab && this.activeWorkspaceTab !== 'tasks') {
        this._needsTaskLayoutRefresh = true;
        return;
      }
      if (this.viewMode !== 'table') this.renderCanvasEdges();
    }, 100));

    // Drawer Tabs
    document.querySelectorAll('.drawer-tab').forEach(tab => {
      tab.addEventListener('click', (e) => {
        this.switchDrawerTab(e.currentTarget.dataset.tab);
      });
    });

    // Drawer Close
    document.getElementById('drawer-close-btn')?.addEventListener('click', () => this.closeTaskDetail());
    document.getElementById('drawer-backdrop')?.addEventListener('click', () => this.closeTaskDetail());

    // Drawer Body Tag events
    document.getElementById('drawer-body')?.addEventListener('click', (e) => {
      const cancelSchedBtn = e.target.closest('.btn-drawer-cancel-schedule');
      if (cancelSchedBtn && this.activeTask?.task?.id) {
        e.stopPropagation();
        this.cancelScheduleTasks([this.activeTask.task.id]).then(() => {
          if (this.activeTask?.task?.id) this.openTaskDetail(this.activeTask.task.id);
        });
        return;
      }
      const editSchedBtn = e.target.closest('.btn-drawer-edit-schedule');
      if (editSchedBtn && this.activeTask?.task?.id) {
        e.stopPropagation();
        this.openScheduleModal([this.activeTask.task.id]);
        return;
      }
      const continueBtn = e.target.closest('.btn-continue');
      if (continueBtn) {
        e.stopPropagation();
        const continueId = continueBtn.dataset.id || this.activeTask?.task?.id;
        if (continueId) this.handleContinueTask(continueId);
        return;
      }
      const restartBtn = e.target.closest('.btn-restart');
      if (restartBtn) {
        e.stopPropagation();
        const restartId = restartBtn.dataset.id || this.activeTask?.task?.id;
        if (restartId) this.startTask(restartId);
        return;
      }
      const addBtn = e.target.closest('.btn-add-tag-inline');
      if (addBtn && this.activeTask?.task?.id) {
        e.stopPropagation();
        this.handleAddTag(this.activeTask.task.id);
        return;
      }
      const removeTagEl = e.target.closest('.task-tag-remove');
      if (removeTagEl && this.activeTask?.task?.id) {
        e.stopPropagation();
        const tag = removeTagEl.dataset.tag;
        if (tag) this.handleRemoveTag(this.activeTask.task.id, tag);
        return;
      }
    });

    // Sidebar: Toggle Add Directory Panel
    document.getElementById('btn-show-add-dir')?.addEventListener('click', () => {
      const panel = document.getElementById('sidebar-add-panel');
      const input = document.getElementById('input-new-dir');
      const aliasInput = document.getElementById('input-dir-alias');
      if (panel) {
        const isHidden = panel.style.display === 'none';
        panel.style.display = isHidden ? 'flex' : 'none';
        if (isHidden) {
          if (aliasInput) aliasInput.value = '';
          if (input) input.value = '';
          const browseBtn = document.getElementById('btn-browse-dir');
          if (browseBtn) browseBtn.focus();
        }
      }
    });

    // Sidebar: Browse native folder picker
    document.getElementById('btn-browse-dir')?.addEventListener('click', () => {
      this.browseNativeDirectory();
    });

    // Sidebar: Toggle manual path editing
    document.getElementById('btn-toggle-manual-path')?.addEventListener('click', () => {
      const input = document.getElementById('input-new-dir');
      if (input) {
        input.focus();
        input.select();
      }
    });

    // Sidebar: Cancel Add
    document.getElementById('btn-cancel-add-dir')?.addEventListener('click', () => {
      const panel = document.getElementById('sidebar-add-panel');
      const input = document.getElementById('input-new-dir');
      const aliasInput = document.getElementById('input-dir-alias');
      if (panel) panel.style.display = 'none';
      if (input) input.value = '';
      if (aliasInput) aliasInput.value = '';
    });

    // Sidebar: Confirm Add
    const handleConfirmAdd = () => {
      const input = document.getElementById('input-new-dir');
      const aliasInput = document.getElementById('input-dir-alias');
      if (input) {
        this.addDirectory(input.value, aliasInput ? aliasInput.value : null);
      }
    };

    document.getElementById('btn-confirm-add-dir')?.addEventListener('click', handleConfirmAdd);

    const handleKeySubmit = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        handleConfirmAdd();
      } else if (e.key === 'Escape') {
        const panel = document.getElementById('sidebar-add-panel');
        if (panel) panel.style.display = 'none';
      }
    };

    document.getElementById('input-new-dir')?.addEventListener('keydown', handleKeySubmit);
    document.getElementById('input-dir-alias')?.addEventListener('keydown', handleKeySubmit);

    // Sidebar: Click directory item or delete button (Delegation)
    document.getElementById('sidebar-dir-list')?.addEventListener('click', (e) => {
      const delBtn = e.target.closest('.btn-del-dir');
      if (delBtn) {
        e.stopPropagation();
        const dirPath = delBtn.dataset.path;
        if (dirPath) this.removeDirectory(dirPath);
        return;
      }

      const item = e.target.closest('.dir-item');
      if (item) {
        const dirPath = item.dataset.path;
        if (dirPath) this.switchDirectory(dirPath);
      }
    });

    // Mobile Sidebar Drawer Toggle & Backdrop
    document.getElementById('btn-toggle-sidebar')?.addEventListener('click', () => this.toggleMobileSidebar());
    document.getElementById('sidebar-backdrop')?.addEventListener('click', () => this.closeMobileSidebar());
  }

  initScheduleModal() {
    this.scheduleModalTaskIds = [];
    this.scheduleActiveTab = 'delay';
    this.scheduleSelectedDelay = 15;

    const modal = document.getElementById('modal-schedule-tasks');
    if (!modal) return;

    // Close & Cancel buttons
    document.getElementById('modal-schedule-close-btn')?.addEventListener('click', () => this.closeScheduleModal());
    document.getElementById('btn-schedule-modal-cancel')?.addEventListener('click', () => this.closeScheduleModal());

    // Tabs
    modal.querySelectorAll('.schedule-tab-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.scheduleTab;
        this.scheduleActiveTab = tab;
        modal.querySelectorAll('.schedule-tab-btn').forEach(b => b.classList.toggle('active', b === btn));
        const delayPanel = document.getElementById('schedule-panel-delay');
        const clockPanel = document.getElementById('schedule-panel-clock');
        if (delayPanel) delayPanel.style.display = tab === 'delay' ? 'block' : 'none';
        if (clockPanel) clockPanel.style.display = tab === 'clock' ? 'block' : 'none';
        this.updateSchedulePreview();
      });
    });

    // Delay presets
    modal.querySelectorAll('#schedule-panel-delay .schedule-preset-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        modal.querySelectorAll('#schedule-panel-delay .schedule-preset-btn').forEach(b => b.classList.toggle('active', b === btn));
        this.scheduleSelectedDelay = Number(btn.dataset.delay);
        const customInput = document.getElementById('schedule-custom-delay');
        if (customInput) customInput.value = '';
        this.updateSchedulePreview();
      });
    });

    // Custom delay input
    const customDelayInput = document.getElementById('schedule-custom-delay');
    customDelayInput?.addEventListener('input', () => {
      const val = parseFloat(customDelayInput.value);
      if (!Number.isNaN(val) && val > 0) {
        this.scheduleSelectedDelay = val;
        modal.querySelectorAll('#schedule-panel-delay .schedule-preset-btn').forEach(b => b.classList.remove('active'));
      } else {
        this.scheduleSelectedDelay = null;
      }
      this.updateSchedulePreview();
    });

    // Datetime input
    const dtInput = document.getElementById('schedule-datetime-input');
    dtInput?.addEventListener('input', () => {
      modal.querySelectorAll('#schedule-clock-presets .schedule-preset-btn').forEach(b => b.classList.remove('active'));
      this.updateSchedulePreview();
    });

    // Clock presets
    modal.querySelectorAll('#schedule-clock-presets .schedule-preset-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        modal.querySelectorAll('#schedule-clock-presets .schedule-preset-btn').forEach(b => b.classList.toggle('active', b === btn));
        const preset = btn.dataset.presetTime;
        const now = new Date();
        const target = new Date();
        if (preset === 'tonight-23') {
          target.setHours(23, 0, 0, 0);
          if (target.getTime() <= now.getTime()) {
            target.setDate(target.getDate() + 1);
          }
        } else if (preset === 'tomorrow-09') {
          target.setDate(target.getDate() + 1);
          target.setHours(9, 0, 0, 0);
        } else if (preset === 'tomorrow-14') {
          target.setDate(target.getDate() + 1);
          target.setHours(14, 0, 0, 0);
        } else if (preset === 'tomorrow-20') {
          target.setDate(target.getDate() + 1);
          target.setHours(20, 0, 0, 0);
        }
        const pad = n => String(n).padStart(2, '0');
        const dtStr = `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(target.getDate())}T${pad(target.getHours())}:${pad(target.getMinutes())}`;
        if (dtInput) dtInput.value = dtStr;
        this.updateSchedulePreview();
      });
    });

    // Submit button
    document.getElementById('btn-schedule-modal-submit')?.addEventListener('click', () => this.submitSchedule());

    // Clear existing schedule button
    document.getElementById('btn-schedule-modal-clear')?.addEventListener('click', () => {
      if (this.scheduleModalTaskIds.length) {
        this.cancelScheduleTasks(this.scheduleModalTaskIds);
      }
    });

    // Toolbar buttons
    document.getElementById('btn-schedule-selected')?.addEventListener('click', () => {
      this.openScheduleModal([...this.selectedTaskIds]);
    });
    document.getElementById('btn-canvas-schedule')?.addEventListener('click', () => {
      const ids = this.selectedCanvasTaskIds?.size ? [...this.selectedCanvasTaskIds] : [...this.selectedTaskIds];
      this.openScheduleModal(ids);
    });
  }

  openScheduleModal(taskIds = null) {
    const isEn = _getLanguage() === 'en';
    const ids = taskIds && taskIds.length ? taskIds : [...this.selectedTaskIds];
    if (!ids || ids.length === 0) {
      showToast(isEn ? 'Please select at least one task card first' : '请先选择至少一个任务卡片');
      return;
    }
    this.scheduleModalTaskIds = ids;
    const modal = document.getElementById('modal-schedule-tasks');
    if (!modal) return;

    const countEl = document.getElementById('schedule-selected-count');
    if (countEl) countEl.textContent = String(ids.length);

    const tasksEl = document.getElementById('schedule-selected-tasks');
    if (tasksEl) tasksEl.textContent = ids.join(', ');

    // Check if any tasks already scheduled
    const allTasks = this.snapshot?.tasks || [];
    const scheduledCount = ids.filter(id => {
      const t = allTasks.find(x => x.id === id);
      return t?.scheduledAt && Date.parse(t.scheduledAt) > Date.now();
    }).length;

    const clearBtn = document.getElementById('btn-schedule-modal-clear');
    if (clearBtn) {
      if (scheduledCount > 0) {
        clearBtn.style.display = 'inline-block';
        clearBtn.textContent = isEn ? `✕ Cancel Scheduled (${scheduledCount})` : `✕ 取消已设定时 (${scheduledCount})`;
      } else {
        clearBtn.style.display = 'none';
      }
    }

    const errEl = document.getElementById('schedule-error-msg');
    if (errEl) errEl.style.display = 'none';

    // Reset to delay 15min by default
    this.scheduleActiveTab = 'delay';
    modal.querySelectorAll('.schedule-tab-btn').forEach(b => b.classList.toggle('active', b.dataset.scheduleTab === 'delay'));
    const delayPanel = document.getElementById('schedule-panel-delay');
    const clockPanel = document.getElementById('schedule-panel-clock');
    if (delayPanel) delayPanel.style.display = 'block';
    if (clockPanel) clockPanel.style.display = 'none';

    modal.querySelectorAll('#schedule-panel-delay .schedule-preset-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.delay === '15');
    });
    this.scheduleSelectedDelay = 15;
    const customInput = document.getElementById('schedule-custom-delay');
    if (customInput) customInput.value = '';

    // Initialize datetime picker with default +15m
    const defaultDate = new Date(Date.now() + 15 * 60 * 1000);
    const pad = n => String(n).padStart(2, '0');
    const dtStr = `${defaultDate.getFullYear()}-${pad(defaultDate.getMonth() + 1)}-${pad(defaultDate.getDate())}T${pad(defaultDate.getHours())}:${pad(defaultDate.getMinutes())}`;
    const dtInput = document.getElementById('schedule-datetime-input');
    if (dtInput) dtInput.value = dtStr;

    modal.style.display = 'flex';
    this.updateSchedulePreview();
  }

  closeScheduleModal() {
    const modal = document.getElementById('modal-schedule-tasks');
    if (modal) modal.style.display = 'none';
    this.scheduleModalTaskIds = [];
  }

  updateSchedulePreview() {
    const isEn = _getLanguage() === 'en';
    const previewText = document.getElementById('schedule-preview-text');
    const previewHint = document.getElementById('schedule-preview-hint');
    const submitBtn = document.getElementById('btn-schedule-modal-submit');
    const errEl = document.getElementById('schedule-error-msg');
    if (errEl) errEl.style.display = 'none';

    const now = Date.now();

    if (this.scheduleActiveTab === 'delay') {
      if (this.scheduleSelectedDelay && this.scheduleSelectedDelay > 0) {
        const targetTime = now + this.scheduleSelectedDelay * 60 * 1000;
        const d = new Date(targetTime);
        const diffMin = Math.round(this.scheduleSelectedDelay);
        if (previewText) {
          previewText.textContent = isEn ? `${formatDateTime(d.toISOString())} (in ${diffMin} mins)` : `${formatDateTime(d.toISOString())} (${diffMin} 分钟后)`;
        }
        if (previewHint) {
          previewHint.textContent = isEn ? `When the scheduled time arrives, the system will wake up and execute these ${this.scheduleModalTaskIds.length} tasks.` : `到达预定时间后，系统将自动唤醒并调度执行这 ${this.scheduleModalTaskIds.length} 个任务。`;
        }
        submitBtn?.removeAttribute('disabled');
      } else {
        if (previewText) previewText.textContent = isEn ? 'Please select or enter delay duration' : '请选择或输入延时时长';
        submitBtn?.setAttribute('disabled', 'true');
      }
    } else {
      const dtInput = document.getElementById('schedule-datetime-input');
      const val = dtInput?.value;
      if (val) {
        const parsed = new Date(val).getTime();
        if (Number.isNaN(parsed)) {
          if (previewText) previewText.textContent = isEn ? 'Invalid datetime format' : '无效的时间格式';
          submitBtn?.setAttribute('disabled', 'true');
        } else if (parsed <= now) {
          if (previewText) previewText.textContent = isEn ? '⚠️ Scheduled time must be later than current time' : '⚠️ 启动时间必须晚于当前时间';
          submitBtn?.setAttribute('disabled', 'true');
        } else {
          const diffSec = Math.round((parsed - now) / 1000);
          let diffStr = '';
          if (diffSec < 60) diffStr = isEn ? `${diffSec} seconds` : `${diffSec} 秒`;
          else if (diffSec < 3600) diffStr = isEn ? `${Math.ceil(diffSec / 60)} minutes` : `${Math.ceil(diffSec / 60)} 分钟`;
          else {
            const h = Math.floor(diffSec / 3600);
            const m = Math.ceil((diffSec % 3600) / 60);
            diffStr = isEn ? `${h}h${m > 0 ? ' ' + m + 'm' : ''}` : `${h} 小时${m > 0 ? m + '分' : ''}`;
          }
          if (previewText) {
            previewText.textContent = isEn ? `${formatDateTime(new Date(parsed).toISOString())} (in ~${diffStr})` : `${formatDateTime(new Date(parsed).toISOString())} (约 ${diffStr}后)`;
          }
          if (previewHint) {
            previewHint.textContent = isEn ? `When the scheduled time arrives, the system will wake up and execute these ${this.scheduleModalTaskIds.length} tasks.` : `到达预定时间后，系统将自动唤醒并调度执行这 ${this.scheduleModalTaskIds.length} 个任务。`;
          }
          submitBtn?.removeAttribute('disabled');
        }
      } else {
        if (previewText) previewText.textContent = isEn ? 'Please select a specific start time' : '请选择指定时间点';
        submitBtn?.setAttribute('disabled', 'true');
      }
    }
  }

  async submitSchedule() {
    const isEn = _getLanguage() === 'en';
    const ids = this.scheduleModalTaskIds;
    if (!ids || ids.length === 0) return;

    let payload = { ids };
    if (this.scheduleActiveTab === 'delay') {
      if (!this.scheduleSelectedDelay || this.scheduleSelectedDelay <= 0) {
        showToast(isEn ? 'Please select or enter a valid delay' : '请选择或输入有效的延时时长');
        return;
      }
      payload.delayMinutes = this.scheduleSelectedDelay;
    } else {
      const dtInput = document.getElementById('schedule-datetime-input');
      const val = dtInput?.value;
      if (!val) {
        showToast(isEn ? 'Please select a specific start time' : '请选择指定启动时间');
        return;
      }
      const parsed = new Date(val);
      if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= Date.now()) {
        showToast(isEn ? 'Start time must be later than current time' : '启动时间必须晚于当前时间');
        return;
      }
      payload.scheduledAt = parsed.toISOString();
    }

    const submitBtn = document.getElementById('btn-schedule-modal-submit');
    if (submitBtn) submitBtn.disabled = true;

    try {
      const res = await fetch('/api/tasks/schedule', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok) {
        const errEl = document.getElementById('schedule-error-msg');
        if (errEl) {
          errEl.textContent = data.error || (isEn ? 'Failed to set schedule' : '设置定时失败');
          errEl.style.display = 'block';
        } else {
          showToast(data.error || (isEn ? 'Failed to set schedule' : '设置定时失败'));
        }
        return;
      }

      this.closeScheduleModal();
      this.selectedTaskIds.clear();
      this.selectedCanvasTaskIds.clear();
      this.renderSelectionControls();
      this.updateCanvasSelectionUI();
      if (data.snapshot) this.handleSnapshot(data.snapshot);
      showToast(_t('schedule.successToast', { n: ids.length }));
    } catch {
      showToast(isEn ? 'Schedule request failed' : '设置定时启动请求失败');
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  }

  async cancelScheduleTasks(ids) {
    const isEn = _getLanguage() === 'en';
    const targetIds = Array.isArray(ids) ? ids : [ids];
    if (!targetIds.length) return;
    try {
      const res = await fetch('/api/tasks/cancel-schedule', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: targetIds })
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || (isEn ? 'Failed to cancel schedule' : '取消定时启动失败'));
        return;
      }
      this.closeScheduleModal();
      if (data.snapshot) this.handleSnapshot(data.snapshot);
      showToast(_t('schedule.cancelToast'));
    } catch {
      showToast(isEn ? 'Cancel schedule request failed' : '取消定时启动请求失败');
    }
  }
}

// Instantiate on DOM ready
document.addEventListener('DOMContentLoaded', () => {
  window.app = new AgentTaskBoardApp();
});
