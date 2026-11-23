/**
 * AgentFlowEditor (AFE) - Lightweight i18n Module
 * Supports Chinese (zh) and English (en) with live switching.
 */

const STORAGE_KEY = 'afe_lang';

export const translations = {
  zh: {
    // Header & Brand
    'app.title': 'AgentFlowEditor (AFE) - AI Agent 编排工作流与监控看板',
    'brand.title': 'AgentFlowEditor',
    'brand.badge': 'AFE',
    'btn.toggleSidebar': '工作目录列表',
    'btn.toggleLang': '🌐 EN',
    'btn.toggleLangTitle': '切换语言 (English / 中文)',
    'btn.toggleThemeTitle': '切换暗黑/亮色模式',
    'btn.themeDark': '🌙 暗黑',
    'btn.themeLight': '☀️ 亮色',
    'btn.refresh': '🔄 刷新',
    'btn.refreshTitle': '立即刷新',
    'btn.historyTask': '📋 历史/新建',
    'btn.historyTaskTitle': '历史卡片检索与新建复制',
    'btn.tagManage': '🏷️ 标签管理',
    'btn.tagManageTitle': '管理所有标签',
    'btn.chains': '🔗 串联',
    'btn.chainsTitle': '配置任务串联',
    'btn.openChat': '💬 对话',
    'btn.openChatTitle': '打开 Agent 对话面板',
    'btn.settings': '⚙️ 设置',
    'btn.settingsTitle': '系统设置',
    'conn.connecting': '连接中...',
    'conn.connected': '实时已连接',
    'conn.disconnected': '连接已断开',
    'pull.refresh': '下拉以刷新看板...',

    // Sidebar
    'sidebar.title': '📁 工作目录',
    'sidebar.add': '➕ 添加',
    'sidebar.addTitle': '添加新工作目录',
    'sidebar.selectLocal': '1. 选择本地工作目录',
    'sidebar.browseBtn': '📁 浏览选择文件夹...',
    'sidebar.aliasLabel': '2. 目录别名 (可选)',
    'sidebar.aliasPlaceholder': '如：在线课堂、Codex开发（选填）',
    'sidebar.selectedPath': '选定路径',
    'sidebar.manualEdit': '手动编辑',
    'sidebar.pathPlaceholder': '选择后自动填充，或在此粘贴路径',
    'sidebar.cancel': '取消',
    'sidebar.confirmAdd': '确认添加',
    'sidebar.currentPath': '当前监控路径',
    'sidebar.noDirs': '暂无工作目录，点击上方“添加”新增',
    'sidebar.removeDir': '移除此工作目录',
    'sidebar.pathNotFound': '路径不存在',

    // Stats
    'stat.all': '全部任务',
    'stat.waiting': '等待中',
    'stat.running': '执行中',
    'stat.stale': '已停滞',
    'stat.completed': '已完成',
    'stat.blocked': '已阻塞',
    'stat.stopped': '已停止',
    'stat.scheduled': '已定时',
    'stat.timeout': '已超时',
    'stat.invalid': '卡片无效',

    // Toolbar
    'search.placeholder': '搜索任务标题或 ID...',
    'date.created': '创建日期',
    'date.to': '至',
    'date.today': '今天',
    'date.todayTitle': '只显示今天创建的任务',
    'date.all': '全部',
    'date.allTitle': '显示全部日期的任务',
    'filter.statusBtn': '按状态筛选（支持多选）',
    'filter.allStatus': '全部状态',
    'filter.selectStatus': '选择显示状态（可多选）',
    'filter.selectAll': '全选',
    'filter.clear': '清空',
    'filter.done': '完成',
    'filter.showAllStatus': '显示全部状态',
    'filter.allSources': '全部来源',
    'filter.tagBtn': '按标签筛选',
    'filter.tagFilter': '🏷️ 标签筛选',
    'filter.matchMode': '匹配模式：',
    'filter.matchAnd': '同时满足 (AND)',
    'filter.matchOr': '任一满足 (OR)',
    'filter.noTags': '暂无标签',
    'filter.clearSelection': '清空选择',
    'filter.showArchived': '显示已归档',
    'toolbar.startSelected': '▶ 启动选中',
    'toolbar.scheduleSelected': '⏰ 定时/延时启动',
    'toolbar.scheduleSelectedTitle': '对选中的任务设置定时或延时启动',
    'view.grid': '▦ 卡片',
    'view.gridTitle': '看板卡片视图',
    'view.table': '☰ 列表',
    'view.tableTitle': '列表表格视图',
    'view.canvas': '🗺️ 编排',
    'view.canvasTitle': '编排画布视图',

    // Canvas
    'canvas.title': '🗺️ 任务编排画布',
    'canvas.hint': '将 A 拖到 B 上，A 成为 B 的下级；按住 Alt/Shift 拖动调整顺序',
    'canvas.selectedCount': '已选 {n} 项',
    'canvas.selectAll': '全选',
    'canvas.selectAllTitle': '选中当前画布上所有卡片',
    'canvas.deselectAll': '取消选择',
    'canvas.deselectAllTitle': '取消所有选择',
    'canvas.schedule': '⏰ 定时/延时启动',
    'canvas.saveTemplate': '💾 保存为模板',
    'canvas.saveTemplateTitle': '将选中的卡片保存为可复用的任务链模板',
    'canvas.templates': '📋 模板库',
    'canvas.templatesTitle': '查看与管理任务链模板库',
    'canvas.zoomOut': '缩小 (Ctrl + 滚轮向下)',
    'canvas.zoomIn': '放大 (Ctrl + 滚轮向上)',
    'canvas.zoomReset': '重置缩放',
    'canvas.fit': '适应屏幕',

    // Table
    'table.id': 'ID',
    'table.title': '标题',
    'table.source': '来源',
    'table.status': '状态',
    'table.progress': '当前进度',
    'table.created': '开始时间',
    'table.updated': '更新时间',
    'table.actions': '操作',
    'table.details': '详情',
    'table.start': '启动',
    'table.schedule': '定时',
    'table.noTasks': '暂无任务',

    // Drawer
    'drawer.tabOverview': '任务概览',
    'drawer.tabExec': '执行设置',
    'drawer.tabFeedback': '回馈文档',
    'drawer.tabTaskdoc': '任务单',
    'drawer.tabCommand': '执行命令',
    'drawer.tabParameters': '参数',
    'drawer.tabRaw': '卡片 JSON',
    'drawer.startTask': '▶ 开始执行',
    'drawer.stopWatch': '⏹ 停止监视',
    'drawer.resumeWatch': '▶ 恢复监视',
    'drawer.archive': '📦 归档',
    'drawer.unarchive': '📂 取消归档',
    'drawer.copyCommand': '📋 复制命令',
    'drawer.copied': '✅ 已复制',
    'drawer.running': '正在执行...',
    'drawer.untitled': '未命名任务',
    'drawer.model': '模型',
    'drawer.effort': '推理强度',
    'drawer.permission': '执行权限',
    'drawer.source': '来源 Agent',
    'drawer.stages': '阶段进度',
    'drawer.createdTime': '开始时间',
    'drawer.updatedTime': '最后更新',
    'drawer.repoRoot': '仓库根路径',
    'drawer.feedbackDoc': '回馈文档',
    'drawer.taskDoc': '任务单路径',
    'drawer.note': '任务备注',
    'drawer.parents': '前置依赖',
    'drawer.downstream': '下游任务',
    'drawer.scheduledAt': '定时计划时刻',
    'drawer.cancelSchedule': '取消定时',
    'drawer.none': '无',
    'drawer.noFeedback': '暂无回馈文档内容',
    'drawer.noTaskDoc': '暂无任务单内容',
    'drawer.noCommand': '暂无执行命令记录',

    // Empty State
    'empty.title': '当前暂无匹配的任务',
    'empty.hint': '工作目录下没有符合筛选条件的任务卡片。可通过右上方设置修改工作目录或创建新卡片。',

    // Modals
    'modal.cancel': '取消',
    'modal.confirm': '确认',
    'modal.save': '保存',
    'modal.close': '关闭',

    // Schedule Modal
    'schedule.title': '⏰ 定时 / 延时启动任务',
    'schedule.targetSummary': '已选 <strong id="schedule-task-count">{n}</strong> 个任务将按设定的时间统一解锁启动。',
    'schedule.tabDelay': '⏱️ 延时启动',
    'schedule.tabClock': '🕒 指定时刻',
    'schedule.delayLabel': '从现在开始等待：',
    'schedule.customMin': '自定义 (分钟)：',
    'schedule.clockLabel': '在指定日期与具体时刻启动：',
    'schedule.presets': '快捷预设：',
    'schedule.tonight': '今晚 23:00',
    'schedule.tomorrowMorning': '明天 09:00',
    'schedule.tomorrowNoon': '明天 12:00',
    'schedule.tomorrowEvening': '明天 18:00',
    'schedule.previewLabel': '预计启动时刻：',
    'schedule.btnConfirm': '确认定时启动',
    'schedule.successToast': '已为 {n} 个任务设定定时启动',
    'schedule.cancelToast': '已取消定时计划',

    // Auth Modal
    'auth.title': '🔒 访问验证',
    'auth.label': '访问口令',
    'auth.placeholder': '请输入访问口令',
    'auth.submit': '验证并继续',
    'auth.tip': '保护敏感操作（如启动任务、保存设置等），口令仅保存在本地 settings.json',
    'auth.failed': '口令错误，请重试',

    // Settings Modal
    'settings.modalTitle': '⚙️ 系统设置',
    'settings.tabGeneral': '常规与目录',
    'settings.tabAgents': 'Agent 协议与参数',
    'settings.tabSecurity': '安全与网络',
    'settings.tabNotifications': '通知推送',
    'settings.tabAbout': '关于',
    'settings.save': '保存设置',
    'settings.saveSuccess': '设置已成功保存',

    // Common Toasts & Labels
    'toast.copied': '已成功复制到剪贴板',
    'toast.opFailed': '操作失败，请重试',
    'time.justNow': '刚刚',
    'time.secondsAgo': '{n} 秒前',
    'time.minutesAgo': '{n} 分钟前',
    'time.hoursAgo': '{n} 小时前',
    'time.daysAgo': '{n} 天前'
  },

  en: {
    // Header & Brand
    'app.title': 'AgentFlowEditor (AFE) - AI Agent Workflow Orchestration & Monitoring Board',
    'brand.title': 'AgentFlowEditor',
    'brand.badge': 'AFE',
    'btn.toggleSidebar': 'Work Directories',
    'btn.toggleLang': '🌐 中文',
    'btn.toggleLangTitle': 'Switch Language (中文 / English)',
    'btn.toggleThemeTitle': 'Toggle Dark / Light Mode',
    'btn.themeDark': '🌙 Dark',
    'btn.themeLight': '☀️ Light',
    'btn.refresh': '🔄 Refresh',
    'btn.refreshTitle': 'Refresh Now',
    'btn.historyTask': '📋 History/New',
    'btn.historyTaskTitle': 'Search History & Duplicate Task',
    'btn.tagManage': '🏷️ Tags',
    'btn.tagManageTitle': 'Manage All Tags',
    'btn.chains': '🔗 Chains',
    'btn.chainsTitle': 'Configure Task Chains',
    'btn.openChat': '💬 Chat',
    'btn.openChatTitle': 'Open Agent Chat Panel',
    'btn.settings': '⚙️ Settings',
    'btn.settingsTitle': 'System Settings',
    'conn.connecting': 'Connecting...',
    'conn.connected': 'Live Connected',
    'conn.disconnected': 'Disconnected',
    'pull.refresh': 'Pull down to refresh...',

    // Sidebar
    'sidebar.title': '📁 Directories',
    'sidebar.add': '➕ Add',
    'sidebar.addTitle': 'Add New Directory',
    'sidebar.selectLocal': '1. Select Local Directory',
    'sidebar.browseBtn': '📁 Browse Folder...',
    'sidebar.aliasLabel': '2. Directory Alias (Optional)',
    'sidebar.aliasPlaceholder': 'e.g. Doc Agent, Project Flow',
    'sidebar.selectedPath': 'Selected Path',
    'sidebar.manualEdit': 'Manual Edit',
    'sidebar.pathPlaceholder': 'Auto-filled on select, or paste path here',
    'sidebar.cancel': 'Cancel',
    'sidebar.confirmAdd': 'Confirm',
    'sidebar.currentPath': 'Current Monitored Path',
    'sidebar.noDirs': 'No work directories yet. Click "+ Add" above.',
    'sidebar.removeDir': 'Remove this directory',
    'sidebar.pathNotFound': 'Path does not exist',

    // Stats
    'stat.all': 'All Tasks',
    'stat.waiting': 'Waiting',
    'stat.running': 'Running',
    'stat.stale': 'Stale',
    'stat.completed': 'Completed',
    'stat.blocked': 'Blocked',
    'stat.stopped': 'Stopped',
    'stat.scheduled': 'Scheduled',
    'stat.timeout': 'Timeout',
    'stat.invalid': 'Invalid',

    // Toolbar
    'search.placeholder': 'Search task title or ID...',
    'date.created': 'Created Date',
    'date.to': 'to',
    'date.today': 'Today',
    'date.todayTitle': 'Show tasks created today only',
    'date.all': 'All',
    'date.allTitle': 'Show tasks across all dates',
    'filter.statusBtn': 'Filter by status (multi-select)',
    'filter.allStatus': 'All Statuses',
    'filter.selectStatus': 'Select Statuses (Multi-select)',
    'filter.selectAll': 'Select All',
    'filter.clear': 'Clear',
    'filter.done': 'Done',
    'filter.showAllStatus': 'Show all statuses',
    'filter.allSources': 'All Sources',
    'filter.tagBtn': 'Filter by tags',
    'filter.tagFilter': '🏷️ Filter Tags',
    'filter.matchMode': 'Match Mode:',
    'filter.matchAnd': 'Match All (AND)',
    'filter.matchOr': 'Match Any (OR)',
    'filter.noTags': 'No tags yet',
    'filter.clearSelection': 'Clear Selection',
    'filter.showArchived': 'Show Archived',
    'toolbar.startSelected': '▶ Start Selected',
    'toolbar.scheduleSelected': '⏰ Schedule / Delay',
    'toolbar.scheduleSelectedTitle': 'Schedule or delay execution for selected tasks',
    'view.grid': '▦ Cards',
    'view.gridTitle': 'Board card view',
    'view.table': '☰ Table',
    'view.tableTitle': 'Table list view',
    'view.canvas': '🗺️ Flow',
    'view.canvasTitle': 'Flow canvas view',

    // Canvas
    'canvas.title': '🗺️ Task Flow Canvas',
    'canvas.hint': 'Drag A onto B to make A child of B; Alt/Shift drag to reorder',
    'canvas.selectedCount': '{n} selected',
    'canvas.selectAll': 'Select All',
    'canvas.selectAllTitle': 'Select all cards on canvas',
    'canvas.deselectAll': 'Deselect',
    'canvas.deselectAllTitle': 'Deselect all cards',
    'canvas.schedule': '⏰ Schedule / Delay',
    'canvas.saveTemplate': '💾 Save Template',
    'canvas.saveTemplateTitle': 'Save selected cards as reusable workflow template',
    'canvas.templates': '📋 Templates',
    'canvas.templatesTitle': 'View and manage template library',
    'canvas.zoomOut': 'Zoom out (Ctrl + Wheel Down)',
    'canvas.zoomIn': 'Zoom in (Ctrl + Wheel Up)',
    'canvas.zoomReset': 'Reset zoom',
    'canvas.fit': 'Fit Screen',

    // Table
    'table.id': 'ID',
    'table.title': 'Title',
    'table.source': 'Source',
    'table.status': 'Status',
    'table.progress': 'Progress',
    'table.created': 'Start Time',
    'table.updated': 'Updated',
    'table.actions': 'Actions',
    'table.details': 'Details',
    'table.start': 'Start',
    'table.schedule': 'Schedule',
    'table.noTasks': 'No tasks found',

    // Drawer
    'drawer.tabOverview': 'Overview',
    'drawer.tabExec': 'Execution',
    'drawer.tabFeedback': 'Feedback',
    'drawer.tabTaskdoc': 'Task Doc',
    'drawer.tabCommand': 'Command',
    'drawer.tabParameters': 'Parameters',
    'drawer.tabRaw': 'Card JSON',
    'drawer.startTask': '▶ Start Task',
    'drawer.stopWatch': '⏹ Stop Watching',
    'drawer.resumeWatch': '▶ Resume Watching',
    'drawer.archive': '📦 Archive',
    'drawer.unarchive': '📂 Unarchive',
    'drawer.copyCommand': '📋 Copy Command',
    'drawer.copied': '✅ Copied',
    'drawer.running': 'Running...',
    'drawer.untitled': 'Untitled Task',
    'drawer.model': 'Model',
    'drawer.effort': 'Effort',
    'drawer.permission': 'Permission',
    'drawer.source': 'Agent Source',
    'drawer.stages': 'Stages Progress',
    'drawer.createdTime': 'Start Time',
    'drawer.updatedTime': 'Last Updated',
    'drawer.repoRoot': 'Repo Root',
    'drawer.feedbackDoc': 'Feedback Doc',
    'drawer.taskDoc': 'Task Doc Path',
    'drawer.note': 'Note',
    'drawer.parents': 'Dependencies',
    'drawer.downstream': 'Downstream Tasks',
    'drawer.scheduledAt': 'Scheduled Time',
    'drawer.cancelSchedule': 'Cancel Schedule',
    'drawer.none': 'None',
    'drawer.noFeedback': 'No feedback document content yet',
    'drawer.noTaskDoc': 'No task document content yet',
    'drawer.noCommand': 'No command record yet',

    // Empty State
    'empty.title': 'No matching tasks found',
    'empty.hint': 'No task cards match current filters in this workspace. Modify directory in settings or create cards.',

    // Modals
    'modal.cancel': 'Cancel',
    'modal.confirm': 'Confirm',
    'modal.save': 'Save',
    'modal.close': 'Close',

    // Schedule Modal
    'schedule.title': '⏰ Schedule / Delay Task Execution',
    'schedule.targetSummary': '<strong id="schedule-task-count">{n}</strong> selected tasks will be scheduled to start at the specified time.',
    'schedule.tabDelay': '⏱️ Relative Delay',
    'schedule.tabClock': '🕒 Exact Clock Time',
    'schedule.delayLabel': 'Delay starting from now:',
    'schedule.customMin': 'Custom (minutes):',
    'schedule.clockLabel': 'Start on specific date and time:',
    'schedule.presets': 'Quick Presets:',
    'schedule.tonight': 'Tonight 23:00',
    'schedule.tomorrowMorning': 'Tomorrow 09:00',
    'schedule.tomorrowNoon': 'Tomorrow 12:00',
    'schedule.tomorrowEvening': 'Tomorrow 18:00',
    'schedule.previewLabel': 'Estimated start time:',
    'schedule.btnConfirm': 'Confirm Schedule',
    'schedule.successToast': 'Scheduled {n} tasks successfully',
    'schedule.cancelToast': 'Schedule plan cancelled',

    // Auth Modal
    'auth.title': '🔒 Authentication Required',
    'auth.label': 'Access Password',
    'auth.placeholder': 'Enter access password',
    'auth.submit': 'Authenticate & Continue',
    'auth.tip': 'Protects sensitive operations (start task, save settings, etc.). Stored in local settings.json',
    'auth.failed': 'Incorrect password, please try again',

    // Settings Modal
    'settings.modalTitle': '⚙️ Settings',
    'settings.tabGeneral': 'General & Dirs',
    'settings.tabAgents': 'Agent Protocols',
    'settings.tabSecurity': 'Security & Network',
    'settings.tabNotifications': 'Notifications',
    'settings.tabAbout': 'About',
    'settings.save': 'Save Settings',
    'settings.saveSuccess': 'Settings saved successfully',

    // Common Toasts & Labels
    'toast.copied': 'Copied to clipboard',
    'toast.opFailed': 'Operation failed, please try again',
    'time.justNow': 'just now',
    'time.secondsAgo': '{n}s ago',
    'time.minutesAgo': '{n}m ago',
    'time.hoursAgo': '{n}h ago',
    'time.daysAgo': '{n}d ago'
  }
};

let currentLang = 'zh';
const listeners = new Set();

/**
 * Initializes the language preference from storage or browser.
 */
export function initLanguage() {
  if (typeof localStorage !== 'undefined') {
    const saved = localStorage.getItem(STORAGE_KEY) || localStorage.getItem('atb_lang');
    if (saved === 'en' || saved === 'zh') {
      currentLang = saved;
      return currentLang;
    }
  }
  if (typeof navigator !== 'undefined') {
    const navLang = (navigator.language || navigator.userLanguage || '').toLowerCase();
    currentLang = navLang.startsWith('zh') ? 'zh' : 'en';
  }
  return currentLang;
}

/**
 * Gets the current active language code ('zh' or 'en').
 */
export function getLanguage() {
  return currentLang;
}

/**
 * Translates a key with optional interpolation params.
 */
export function t(key, params = {}) {
  const dict = translations[currentLang] || translations.zh;
  let text = dict[key] ?? translations.zh[key] ?? key;
  if (params && typeof params === 'object') {
    for (const [k, v] of Object.entries(params)) {
      text = text.replace(new RegExp(`\\{${k}\\}`, 'g'), v);
    }
  }
  return text;
}

/**
 * Sets the active language and notifies all subscribers.
 */
export function setLanguage(lang) {
  if (lang !== 'zh' && lang !== 'en') return;
  currentLang = lang;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEY, lang);
    }
  } catch (err) {
    // Ignore storage errors in restrictive modes
  }
  if (typeof document !== 'undefined') {
    document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
    applyTranslations();
  }
  for (const fn of listeners) {
    try {
      fn(currentLang);
    } catch (e) {
      console.error('[i18n] listener error:', e);
    }
  }
}

/**
 * Subscribes to language changes.
 */
export function onLanguageChange(fn) {
  if (typeof fn === 'function') {
    listeners.add(fn);
  }
  return () => listeners.delete(fn);
}

/**
 * Scans DOM elements with data-i18n attributes and updates text/attributes.
 */
export function applyTranslations(root = (typeof document !== 'undefined' ? document : null)) {
  if (!root) return;
  // Elements with data-i18n (sets textContent)
  root.querySelectorAll('[data-i18n]').forEach(el => {
    const key = el.getAttribute('data-i18n');
    if (key) {
      el.textContent = t(key);
    }
  });

  // Elements with data-i18n-html (sets innerHTML)
  root.querySelectorAll('[data-i18n-html]').forEach(el => {
    const key = el.getAttribute('data-i18n-html');
    if (key) {
      el.innerHTML = t(key);
    }
  });

  // Elements with data-i18n-placeholder
  root.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
    const key = el.getAttribute('data-i18n-placeholder');
    if (key) {
      el.setAttribute('placeholder', t(key));
    }
  });

  // Elements with data-i18n-title
  root.querySelectorAll('[data-i18n-title]').forEach(el => {
    const key = el.getAttribute('data-i18n-title');
    if (key) {
      el.setAttribute('title', t(key));
    }
  });

  // Elements with data-i18n-aria
  root.querySelectorAll('[data-i18n-aria]').forEach(el => {
    const key = el.getAttribute('data-i18n-aria');
    if (key) {
      el.setAttribute('aria-label', t(key));
    }
  });

  // Synchronize language switcher button itself
  const langBtn = document.getElementById('btn-toggle-lang');
  if (langBtn) {
    langBtn.textContent = currentLang === 'zh' ? '🌐 EN' : '🌐 中文';
    langBtn.title = t('btn.toggleLangTitle');
  }

  // Synchronize document title
  document.title = t('app.title');
}
