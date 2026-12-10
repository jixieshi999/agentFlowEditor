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
    'btn.settings': '⚙️ 设置',
    'btn.settingsTitle': '系统设置',
    'workspace.tabsAria': '工作区切换',
    'workspace.tabTasks': '任务卡片',
    'workspace.tabTasksTitle': '切换到任务卡片与编排工作区',
    'workspace.tabChat': '聊天',
    'workspace.tabChatTitle': '切换到 Agent 对话工作区',
    'workspace.chatRunning': '进行中',
    'workspace.tasksRunningTitle': '运行中任务：{n}',
    'workspace.tasksActiveTitle': '当前活跃任务：{n}',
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
    'sidebar.aliasBadge': '别名',
    'sidebar.noDirSelected': '未选择工作目录',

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
    'filter.allTags': '全部标签',
    'filter.tagBtn': '按标签筛选',
    'filter.tagFilter': '🏷️ 标签筛选',
    'filter.tagFilterText': '标签筛选',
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
    'canvas.hint': '拖 A 到 B 建立上下级，或点端口连线；滚轮平移，Ctrl+滚轮缩放',
    'canvas.hintTable': '列表视图展示任务状态、进度、时间与操作，可勾选后启动、定时或保存为模板',
    'canvas.hintFreeform': '拖动卡片自由摆放位置；点击卡片🔗连线端口建立上下级',
    'canvas.modeSerpentine': '〰️ S形',
    'canvas.modeSerpentineTitle': 'S形折返紧凑排列已连接链路，无需拖屏即可全览',
    'canvas.modeFan': '🌿 扇形',
    'canvas.modeFanTitle': '左父右子扇形展开，直观查看一对多分支',
    'canvas.modeLayered': '⇶ 层级',
    'canvas.modeLayeredTitle': '按拓扑层级从上到下排列',
    'canvas.modeFreeform': '✋ 自由',
    'canvas.modeFreeformTitle': '自由拖动卡片位置并记忆坐标，通过连接端口建立连线',
    'canvas.compact': '⊡ 精简',
    'canvas.compactTitle': '精简卡片只展示状态、ID与标题，一屏容纳更多节点',
    'canvas.autoArrange': '✨ 一键整理',
    'canvas.autoArrangeTitle': '将自由画布节点一键整理为整齐的S形排布',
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
    'empty.hint': '工作目录下没有符合筛选条件的任务卡片。可通过左侧边栏切换工作目录，或在聊天工作区创建新卡片。',

    // Modals Common
    'modal.cancel': '取消',
    'modal.confirm': '确认',
    'modal.save': '保存',
    'modal.close': '关闭',

    // Schedule Modal
    'schedule.title': '⏰ 定时与延时启动设置',
    'schedule.targetSummary': '已选 <strong id="schedule-task-count">{n}</strong> 个任务将按设定的时间统一解锁启动。',
    'schedule.tabDelay': '⏳ 延时启动',
    'schedule.tabClock': '📅 指定时间启动',
    'schedule.delayLabel': '快捷延时选项',
    'schedule.customMin': '自定义延时时长（分钟）',
    'schedule.clockLabel': '选择启动时间点',
    'schedule.presets': '智能快捷时间',
    'schedule.tonight': '今晚 23:00',
    'schedule.tomorrowMorning': '明天 09:00',
    'schedule.tomorrowNoon': '明天 14:00',
    'schedule.tomorrowEvening': '明天 20:00',
    'schedule.previewLabel': '预计触发时间：',
    'schedule.previewDefault': '请选择延时时长或指定时间',
    'schedule.previewHint': '到达预定时间后，系统将自动唤醒并调度执行该任务。',
    'schedule.customDelayUnit': '分钟后启动',
    'schedule.clearBtn': '✕ 取消现有定时',
    'schedule.btnConfirm': '确认定时启动',
    'schedule.successToast': '已为 {n} 个任务设定定时启动',
    'schedule.cancelToast': '已取消定时计划',

    // Auth Modal
    'auth.title': '🔒 输入访问口令',
    'auth.label': '访问口令',
    'auth.placeholder': '请输入访问口令',
    'auth.submit': '验证并登录',
    'auth.tip': '此操作需要执行权限。请输入看板的访问口令以继续。可在“系统设置”中查看或重置口令。',
    'auth.failed': '口令错误，请重试',

    // Settings Modal
    'settings.modalTitle': '系统与 Agent 设置',
    'settings.tabGeneral': '常规设置',
    'settings.tabAgents': 'Agent CLI',
    'settings.tabAdvanced': '高级设置 (Agent 协议)',
    'settings.workdirLabel': '任务监控工作目录 (必须为绝对路径)',
    'settings.workdirHint': '包含任务卡片子目录与任务/回馈文档的项目根目录。',
    'settings.pollLabel': '轮询间隔 (秒)',
    'settings.maxwatchLabel': '最长监视时长 (小时)',
    'settings.staleLabel': '停滞判定阈值 (分钟)',
    'settings.chatTimeoutLabel': '对话空闲超时 (秒)',
    'settings.notifyTitle': '事件推送通知',
    'settings.notifyCompleted': '任务完成时通知',
    'settings.notifyBlocked': '任务阻塞时通知',
    'settings.notifyStale': '任务停滞超时时通知',
    'settings.barkTitle': '启用 Bark 手机即时推送',
    'settings.barkAddrLabel': 'Bark 服务器地址 (例如: https://api.day.app)',
    'settings.barkKeyLabel': 'Bark 设备 Key',
    'settings.barkKeyPlaceholder': '输入设备标识 Key',
    'settings.barkHint': '仅向指定设备推送任务标题与状态变更，保护隐私安全。',
    'settings.secTitle': '🔒 安全与访问控制',
    'settings.secPasswordLabel': '访问口令',
    'settings.btnViewPassword': '👁️ 查看口令',
    'settings.btnResetPassword': '🔄 重置口令',
    'settings.btnCopy': '复制',
    'settings.secPasswordHint': '首次启动已自动生成安全随机口令。调用执行类或写入类接口时需验证口令。',
    'settings.allowLan': '允许局域网设备访问 (监听 0.0.0.0)',
    'settings.lanWarningHtml': '⚠️ <strong>安全风险提示</strong>：开启局域网访问后，同一局域网内的其他设备均可连接本看板。请务必妥善保管好上方访问口令。<strong>修改此选项后需要重启服务才生效</strong>。',
    'settings.proxyTitle': '🌐 Agent CLI 网络代理',
    'settings.btnConfigureProxy': '前往配置代理',
    'settings.agentsTitle': '本机 Agent CLI 检测与管理',
    'settings.agentsHint': '检测各 Agent 的 CLI 安装情况与版本号。支持为每个 Agent 手动指定绝对路径。',
    'settings.btnDetectAll': '🔄 全部重新检测',
    'settings.agentCol': 'Agent',
    'settings.statusCol': '状态',
    'settings.commandCol': '命令路径',
    'settings.versionCol': '版本',
    'settings.actionCol': '操作',
    'settings.agentManualHint': '💡 <strong>说明</strong>：未安装或未配置的 Agent 支持手动指定本地封装的 CLI/脚本路径；保存手动路径需验证访问口令。',
    'settings.proxySectionTitle': '🌐 Agent CLI 网络代理设置 (Proxy)',
    'settings.proxySectionHint': '启动 Agent CLI（如 agy、codex、gemini、claude 等）执行任务、会话对话或拉取模型时，自动先读取此配置并注入代理环境变量，确保外网模型 API 连接顺畅。',
    'settings.proxyEnable': '启用 Agent CLI 网络代理（启动前注入 HTTP_PROXY / HTTPS_PROXY 等）',
    'settings.proxyEnableHint': '开启后，看板启动 Agent 子进程时将附带代理环境变量；关闭时恢复直连。',
    'settings.proxyHttpLabel': 'HTTP 代理 (HTTP_PROXY) *',
    'settings.proxyHttpHint': '常见本地代理端口如 7890 (Clash)、10809 (v2ray) 等。',
    'settings.proxyHttpsLabel': 'HTTPS 代理 (HTTPS_PROXY)',
    'settings.proxyHttpsPlaceholder': '留空则自动复用 HTTP 代理',
    'settings.proxyHttpsHint': '若与 HTTP 代理相同可留空。',
    'settings.proxyAllLabel': 'SOCKS5 / 全局代理 (ALL_PROXY)',
    'settings.proxyAllPlaceholder': '例如: socks5://127.0.0.1:10808 (可选)',
    'settings.proxyAllHint': '支持 socks5:// 协议，可选配置。',
    'settings.proxyNoLabel': '绕过代理列表 (NO_PROXY)',
    'settings.proxyNoHint': '不走代理的地址，逗号分隔。',
    'settings.proxyPreviewTitle': '💡 启动注入的环境变量与终端命令示例',
    'settings.copyCmd': '复制 CMD',
    'settings.copyPs': '复制 PS',
    'settings.copyBash': '复制 Bash',
    'settings.defaultsTitle': 'Agent 默认执行参数配置',
    'settings.defaultsHint': '指定任务未声明 Agent 时的全局默认执行者，并为每个 Agent 配置默认模型、强度与权限。',
    'settings.globalDefaultAgent': '📌 看板全局默认 Agent (Default Agent)',
    'settings.globalDefaultAgentBadge': '卡片未指定 agent 时生效',
    'settings.globalDefaultAgentHint': '当任务卡片 JSON 中未指定 <code>agent</code> 字段时，系统将默认使用此 Agent 执行任务与生成命令。',
    'settings.taskConcurrency': '任务最大并发数',
    'settings.taskRetries': '失败默认重试次数',
    'settings.taskRetryDelay': '重试间隔（秒）',
    'settings.taskRetryHint': '任务可单独覆盖重试设置。已排队任务在重启后继续调度；执行中断的任务保留记录，等待手动恢复。',
    'settings.perAgentTitle': '⚙️ 各 Agent 个性化默认参数 (Model / Effort / Permission)',
    'settings.selectAgentToConfig': '选择配置的 Agent',
    'settings.defaultModel': '默认模型 (Model)',
    'settings.defaultModelPlaceholder': '手动输入或从建议选择',
    'settings.btnFetchModels': '获取模型列表',
    'settings.defaultEffort': '默认强度 (Effort)',
    'settings.effortNone': '(不设置)',
    'settings.effortLow': 'low (低推理强度)',
    'settings.effortMedium': 'medium (中推理强度)',
    'settings.effortHigh': 'high (高推理强度)',
    'settings.effortXhigh': 'xhigh (极高推理强度)',
    'settings.effortMax': 'max (最大推理强度)',
    'settings.defaultPerm': '默认权限 (Permission)',
    'settings.permNone': '(不设置)',
    'settings.permAsk': 'ask (每步询问确认)',
    'settings.permAcceptEdits': 'accept-edits (自动批准编辑)',
    'settings.permPlan': 'plan (只读规划模式)',
    'settings.permAuto': 'auto (全部自动批准，高危)',
    'settings.allowAutoDefault': '允许把“全部自动批准 (auto)”设为默认值',
    'settings.allowAutoDefaultWarning': '⚠️ <strong>高危提示</strong>：默认禁止将 auto 设为全局默认权限。勾选此项后，才允许在上方默认权限中选择 auto。未开启时若保存 auto 默认值将被系统安全策略直接拒绝。',
    'settings.advBanner': '💡 配置任意外部 Agent（如 Claude、Codex、Agy、自定义 LLM Agent）写入任务卡片与状态汇报的统一规范。',
    'settings.advSubdir': '任务卡片子目录名',
    'settings.advSubdirHint': '工作目录下的相对路径，所有任务卡片存储于此。',
    'settings.advSource': '默认 Agent 来源 (source)',
    'settings.advSources': '常用来源列表 (逗号分隔)',
    'settings.advAutoStart': '新建任务允许自动启动',
    'settings.advAutoStartHint': '默认关闭。关闭时，Agent 任务必须在看板点击“启动”后才会进入执行监控。',
    'settings.advAutoTrigger': '任务依赖完成自动触发（下游任务自动执行已预写命令）',
    'settings.advAutoTriggerHint': '开启后，当某一上游任务完成（检测到 DONE-）且下游任务的所有前置依赖全部就绪时，系统自动执行其预写入的 command.txt 命令并启动监控。',
    'settings.advDoneMarker': '完成标记模板 (doneMarker)',
    'settings.advDoneMarkerHint': '{id} 会自动替换为具体任务标识，需为单行。',
    'settings.advBlocked': '默认阻塞标记前缀',
    'settings.advProgress': '默认推进阶段前缀',
    'settings.btnCopyPrompt': '📋 复制 Agent 派发 Prompt',
    'settings.btnDownloadProtocol': '📥 导出 .agent-protocol.json',
    'settings.advPromptPreview': '📋 Agent 协作语录实时预览',
    'settings.advPromptSync': '上方修改实时同步',
    'settings.advPromptPlaceholder': '正在生成 Agent 协作语录...',
    'settings.btnCancel': '取消',
    'settings.btnSave': '保存设置',
    'settings.saveSuccess': '设置已成功保存',

    // Chat Workspace Panel
    'chat.panelAria': 'Agent 对话工作区',
    'chat.workdirLabel': '当前工作目录',
    'chat.newChatTitle': '新对话',
    'chat.unboundSession': '未绑定会话',
    'chat.btnNew': '＋ 新对话',
    'chat.historyHeading': '历史对话',
    'chat.refreshBtn': '刷新',
    'chat.refreshTitle': '刷新历史对话',
    'chat.loading': '正在加载…',
    'chat.emptyHistory': '暂无历史对话',
    'chat.welcomeTitle': '已就绪，请输入消息开始对话',
    'chat.welcomeHint': '可勾选底部“同时生成任务卡片”，将对话直接固化为任务单。',
    'chat.genCardLabel': '同时生成任务卡片 (写入 tasks 目录)',
    'chat.statusReady': '就绪',
    'chat.followupInstruction': '确认交给原卡片执行的补充要求',
    'chat.followupHint': '请检查并修改要求。确认后将携带最近讨论记录，继续执行原任务。',
    'chat.followupCancel': '取消',
    'chat.followupConfirm': '确认并继续执行',
    'chat.inputPlaceholder': '输入消息... (Enter 发送，Shift + Enter 换行)',
    'chat.btnStop': '⏹️ 停止',
    'chat.btnStopTitle': '中断当前执行',
    'chat.btnSend': '发送',
    'chat.agentLabel': 'Agent',
    'chat.modelLabel': 'Model',
    'chat.effortLabel': '强度',
    'chat.permLabel': '权限',
    'chat.defaultParam': '默认',
    'chat.permAuto': 'auto (自动批准)',
    'chat.userLabel': '用户',
    'chat.savingCard': '正在保存任务卡片...',
    'chat.executing': 'Agent 执行中...',
    'chat.execFinished': '执行结束',
    'chat.renamePrompt': '重命名会话标题：',
    'chat.deleteConfirm': '确定要删除该会话吗？',
    'chat.deletedToast': '会话已删除',

    // Tag Management Modal
    'tagManage.title': '🏷️ 标签全局管理',
    'tagManage.desc': '在此可以全局重命名、合并或删除标签。修改将直接同步更新工作目录 <code>.state/tags.json</code> 中所有关联卡片。',
    'tagManage.colName': '标签名称',
    'tagManage.colCount': '关联任务',
    'tagManage.colActions': '操作',
    'tagManage.empty': '当前没有已创建的标签',
    'tagManage.btnRename': '重命名',
    'tagManage.btnMerge': '合并',
    'tagManage.btnDelete': '删除',
    'tagManage.renamePrompt': '重命名标签 "{tag}"：',
    'tagManage.emptyName': '新标签名称不能为空',
    'tagManage.renamedToast': '已重命名为 "{tag}"',
    'tagManage.renameFailed': '重命名失败',
    'tagManage.mergePrompt': '请指定将标签 "{tag}" 合并入的目标标签名称：',
    'tagManage.emptyTarget': '目标标签名称不能为空',
    'tagManage.sameTarget': '不能与原标签相同',
    'tagManage.mergedToast': '已成功合并入 "{tag}"',
    'tagManage.mergeFailed': '合并失败',
    'tagManage.deleteConfirm': '确定要全局删除标签 "{tag}" 吗？所有卡片将不再包含此标签。',
    'tagManage.deletedToast': '标签 "{tag}" 已删除',
    'tagManage.deleteFailed': '删除失败',

    // History & Duplicate Modal
    'history.modalTitle': '📋 历史卡片检索与快速新建',
    'history.searchPlaceholder': '搜索历史卡片标题或 ID...',
    'history.listTitle': '历史卡片列表',
    'history.selectPrompt': '👈 请在左侧列表中选择一张卡片查看详情或复制',
    'history.duplicateTitle': '✨ 复制为新卡片',
    'history.fromPrefix': '来自: ',
    'history.newIdLabel': '新任务 ID',
    'history.newIdPlaceholder': '例如：feat-auth-v2',
    'history.btnRandom': '🎲 随机',
    'history.btnRandomTitle': '生成安全随机ID',
    'history.idHint': '仅限字母、数字、中划线和下划线，禁止重复与路径穿越。',
    'history.newTitleLabel': '任务标题',
    'history.agentLabel': '执行 Agent',
    'history.tagsLabel': '卡片标签 (逗号分隔)',
    'history.tagsPlaceholder': '如：ui, login, v2',
    'history.taskDocLabel': '任务单内容 (Markdown)',
    'history.btnConfirm': '🚀 确认创建新卡片',
    'history.loading': '加载中...',
    'history.noMatches': '没有匹配的历史卡片',
    'history.archivedBadge': '[已归档]',
    'history.loadFailed': '加载历史卡片失败',
    'history.copySuffix': ' (副本)',
    'history.readingDoc': '读取中...',
    'history.emptyIdError': '新任务 ID 不能为空',
    'history.invalidIdError': '任务 ID 仅允许包含字母、数字、下划线和短横线',
    'history.createdSuccess': '新卡片 "{id}" 创建成功',
    'history.createFailed': '创建卡片失败',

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
    'btn.settings': '⚙️ Settings',
    'btn.settingsTitle': 'System Settings',
    'workspace.tabsAria': 'Workspace Views',
    'workspace.tabTasks': 'Task Cards',
    'workspace.tabTasksTitle': 'Switch to task cards and orchestration workspace',
    'workspace.tabChat': 'Chat',
    'workspace.tabChatTitle': 'Switch to Agent chat workspace',
    'workspace.chatRunning': 'Running',
    'workspace.tasksRunningTitle': 'Running tasks: {n}',
    'workspace.tasksActiveTitle': 'Active tasks: {n}',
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
    'sidebar.aliasBadge': 'Alias',
    'sidebar.noDirSelected': 'No directory selected',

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
    'filter.allTags': 'All Tags',
    'filter.tagBtn': 'Filter by tags',
    'filter.tagFilter': '🏷️ Filter Tags',
    'filter.tagFilterText': 'Filter Tags',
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
    'canvas.hint': 'Drag A onto B to link, or use link ports; Wheel to pan, Ctrl+Wheel to zoom',
    'canvas.hintTable': 'Table view displays task status, progress, timestamps and actions; select rows to start, schedule or save template',
    'canvas.hintFreeform': 'Drag cards anywhere to arrange; click 🔗 link ports to connect tasks',
    'canvas.modeSerpentine': '〰️ S-Flow',
    'canvas.modeSerpentineTitle': 'Serpentine compact flow for connected chains without panning',
    'canvas.modeFan': '🌿 Fan',
    'canvas.modeFanTitle': 'Left-to-right fan-out tree for branching workflows',
    'canvas.modeLayered': '⇶ Layered',
    'canvas.modeLayeredTitle': 'Traditional top-to-bottom topological layers',
    'canvas.modeFreeform': '✋ Free',
    'canvas.modeFreeformTitle': 'Drag cards freely to custom positions and link via ports',
    'canvas.compact': '⊡ Compact',
    'canvas.compactTitle': 'Compact cards to fit more nodes on screen',
    'canvas.autoArrange': '✨ Arrange',
    'canvas.autoArrangeTitle': 'Auto-arrange freeform nodes into clean S-flow layout',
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
    'empty.hint': 'No task cards match current filters in this workspace. Switch directory in the left sidebar or create cards in Chat.',

    // Modals Common
    'modal.cancel': 'Cancel',
    'modal.confirm': 'Confirm',
    'modal.save': 'Save',
    'modal.close': 'Close',

    // Schedule Modal
    'schedule.title': '⏰ Schedule / Delay Start Settings',
    'schedule.targetSummary': '<strong id="schedule-task-count">{n}</strong> selected tasks will be scheduled to start at the specified time.',
    'schedule.tabDelay': '⏳ Relative Delay',
    'schedule.tabClock': '📅 Specific Date & Time',
    'schedule.delayLabel': 'Quick Delay Options',
    'schedule.customMin': 'Custom Delay Duration (minutes)',
    'schedule.clockLabel': 'Select Start Time',
    'schedule.presets': 'Quick Presets',
    'schedule.tonight': 'Tonight 23:00',
    'schedule.tomorrowMorning': 'Tomorrow 09:00',
    'schedule.tomorrowNoon': 'Tomorrow 14:00',
    'schedule.tomorrowEvening': 'Tomorrow 20:00',
    'schedule.previewLabel': 'Estimated Start Time:',
    'schedule.previewDefault': 'Please select delay or specific time',
    'schedule.previewHint': 'When the scheduled time arrives, the system will wake up and execute this task.',
    'schedule.customDelayUnit': 'minutes later',
    'schedule.clearBtn': '✕ Clear Existing Schedule',
    'schedule.btnConfirm': 'Confirm Schedule',
    'schedule.successToast': 'Scheduled {n} tasks successfully',
    'schedule.cancelToast': 'Schedule plan cancelled',

    // Auth Modal
    'auth.title': '🔒 Authentication Required',
    'auth.label': 'Access Password',
    'auth.placeholder': 'Enter access password',
    'auth.submit': 'Authenticate & Login',
    'auth.tip': 'This operation requires permission. Enter the access password to continue. View or reset in System Settings.',
    'auth.failed': 'Incorrect password, please try again',

    // Settings Modal
    'settings.modalTitle': 'System & Agent Settings',
    'settings.tabGeneral': 'General Settings',
    'settings.tabAgents': 'Agent CLI',
    'settings.tabAdvanced': 'Advanced (Agent Protocol)',
    'settings.workdirLabel': 'Task Monitoring Workspace (Absolute Path Required)',
    'settings.workdirHint': 'Project root directory containing task card subdirectories and task/feedback documents.',
    'settings.pollLabel': 'Polling Interval (seconds)',
    'settings.maxwatchLabel': 'Max Watch Time (hours)',
    'settings.staleLabel': 'Stale Threshold (minutes)',
    'settings.chatTimeoutLabel': 'Chat Idle Timeout (s)',
    'settings.notifyTitle': 'Event Push Notifications',
    'settings.notifyCompleted': 'Notify on task completion',
    'settings.notifyBlocked': 'Notify on task blocked',
    'settings.notifyStale': 'Notify on task stale timeout',
    'settings.barkTitle': 'Enable Bark mobile instant push',
    'settings.barkAddrLabel': 'Bark Server Address (e.g. https://api.day.app)',
    'settings.barkKeyLabel': 'Bark Device Key',
    'settings.barkKeyPlaceholder': 'Enter device key',
    'settings.barkHint': 'Pushes task titles and status changes to designated device only to protect privacy.',
    'settings.secTitle': '🔒 Security & Access Control',
    'settings.secPasswordLabel': 'Access Password',
    'settings.btnViewPassword': '👁️ View Password',
    'settings.btnResetPassword': '🔄 Reset Password',
    'settings.btnCopy': 'Copy',
    'settings.secPasswordHint': 'A secure random password was generated on initial launch. Required for execution and modification APIs.',
    'settings.allowLan': 'Allow Local Network Access (Bind 0.0.0.0)',
    'settings.lanWarningHtml': '⚠️ <strong>Security Risk Warning</strong>: Enabling LAN access allows other devices on the same local network to connect to this board. Please keep your access password secure. <strong>Restarting the service is required after changing this setting</strong>.',
    'settings.proxyTitle': '🌐 Agent CLI Network Proxy',
    'settings.btnConfigureProxy': 'Configure Proxy',
    'settings.agentsTitle': 'Local Agent CLI Detection & Management',
    'settings.agentsHint': 'Detect CLI installation status and version for each Agent. Manually specify absolute paths if needed.',
    'settings.btnDetectAll': '🔄 Detect All',
    'settings.agentCol': 'Agent',
    'settings.statusCol': 'Status',
    'settings.commandCol': 'Command Path',
    'settings.versionCol': 'Version',
    'settings.actionCol': 'Actions',
    'settings.agentManualHint': '💡 <strong>Note</strong>: You can specify custom local CLI/script paths for uninstalled or unconfigured agents; saving paths requires access password.',
    'settings.proxySectionTitle': '🌐 Agent CLI Network Proxy Settings',
    'settings.proxySectionHint': 'When launching Agent CLIs (e.g. agy, codex, gemini, claude) for tasks, chat, or model pulling, proxy environment variables are automatically injected.',
    'settings.proxyEnable': 'Enable Agent CLI Proxy (Inject HTTP_PROXY / HTTPS_PROXY before launch)',
    'settings.proxyEnableHint': 'When enabled, agent child processes inherit proxy environment variables; when disabled, direct connection is restored.',
    'settings.proxyHttpLabel': 'HTTP Proxy (HTTP_PROXY) *',
    'settings.proxyHttpHint': 'Common local proxy ports: 7890 (Clash), 10809 (v2ray), etc.',
    'settings.proxyHttpsLabel': 'HTTPS Proxy (HTTPS_PROXY)',
    'settings.proxyHttpsPlaceholder': 'Leave empty to reuse HTTP proxy',
    'settings.proxyHttpsHint': 'Can be left empty if identical to HTTP proxy.',
    'settings.proxyAllLabel': 'SOCKS5 / Global Proxy (ALL_PROXY)',
    'settings.proxyAllPlaceholder': 'e.g. socks5://127.0.0.1:10808 (optional)',
    'settings.proxyAllHint': 'Supports socks5:// protocol (optional).',
    'settings.proxyNoLabel': 'Bypass List (NO_PROXY)',
    'settings.proxyNoHint': 'Addresses that bypass proxy, separated by commas.',
    'settings.proxyPreviewTitle': '💡 Injected Environment Variables & Command Preview',
    'settings.copyCmd': 'Copy CMD',
    'settings.copyPs': 'Copy PS',
    'settings.copyBash': 'Copy Bash',
    'settings.defaultsTitle': 'Agent Default Execution Parameters',
    'settings.defaultsHint': 'Configure global fallback Agent when tasks omit agent, and configure default model, effort, and permissions per Agent.',
    'settings.globalDefaultAgent': '📌 Board Global Default Agent',
    'settings.globalDefaultAgentBadge': 'Applied when card omits agent',
    'settings.globalDefaultAgentHint': 'When a task card JSON does not specify an <code>agent</code> field, the system defaults to this Agent.',
    'settings.taskConcurrency': 'Max Task Concurrency',
    'settings.taskRetries': 'Default Failure Retries',
    'settings.taskRetryDelay': 'Retry Interval (seconds)',
    'settings.taskRetryHint': 'Tasks can override retry settings individually. Queued tasks resume after restart; interrupted tasks are recorded for manual recovery.',
    'settings.perAgentTitle': '⚙️ Per-Agent Default Parameters (Model / Effort / Permission)',
    'settings.selectAgentToConfig': 'Select Agent to Configure',
    'settings.defaultModel': 'Default Model (Model)',
    'settings.defaultModelPlaceholder': 'Enter manually or select from suggestions',
    'settings.btnFetchModels': 'Fetch Models',
    'settings.defaultEffort': 'Default Effort (Effort)',
    'settings.effortNone': '(None)',
    'settings.effortLow': 'low (Low Reasoning Effort)',
    'settings.effortMedium': 'medium (Medium Reasoning Effort)',
    'settings.effortHigh': 'high (High Reasoning Effort)',
    'settings.effortXhigh': 'xhigh (Extra High Reasoning Effort)',
    'settings.effortMax': 'max (Max Reasoning Effort)',
    'settings.defaultPerm': 'Default Permission (Permission)',
    'settings.permNone': '(None)',
    'settings.permAsk': 'ask (Ask Every Step)',
    'settings.permAcceptEdits': 'accept-edits (Auto Accept Edits)',
    'settings.permPlan': 'plan (Read-Only Plan Mode)',
    'settings.permAuto': 'auto (Auto Accept All, High Risk)',
    'settings.allowAutoDefault': 'Allow setting "auto accept all (auto)" as default',
    'settings.allowAutoDefaultWarning': '⚠️ <strong>High Risk Warning</strong>: Setting auto as global default is disabled by default. Check this box to unlock auto in the dropdown above. Unchecked auto settings will be rejected by security policy.',
    'settings.advBanner': '💡 Unified specification for external Agents (Claude, Codex, Agy, custom LLM Agents) to write cards and status reports.',
    'settings.advSubdir': 'Task Card Subdirectory',
    'settings.advSubdirHint': 'Relative path under workspace directory where task cards are stored.',
    'settings.advSource': 'Default Agent Source (source)',
    'settings.advSources': 'Common Sources (comma-separated)',
    'settings.advAutoStart': 'Allow newly created tasks to start automatically',
    'settings.advAutoStartHint': 'Disabled by default. When disabled, Agent tasks must be manually started from the board.',
    'settings.advAutoTrigger': 'Auto-trigger dependent tasks upon upstream completion',
    'settings.advAutoTriggerHint': 'When enabled, once an upstream task completes (detecting DONE-) and all dependencies are met, the downstream command.txt executes automatically.',
    'settings.advDoneMarker': 'Completion Marker Template (doneMarker)',
    'settings.advDoneMarkerHint': '{id} is automatically replaced with specific task ID; must be a single line.',
    'settings.advBlocked': 'Default Blocked Prefix',
    'settings.advProgress': 'Default Progress Prefix',
    'settings.btnCopyPrompt': '📋 Copy Agent Dispatch Prompt',
    'settings.btnDownloadProtocol': '📥 Export .agent-protocol.json',
    'settings.advPromptPreview': '📋 Agent Collaboration Prompt Live Preview',
    'settings.advPromptSync': 'Live synchronized with changes above',
    'settings.advPromptPlaceholder': 'Generating Agent prompt...',
    'settings.btnCancel': 'Cancel',
    'settings.btnSave': 'Save Settings',
    'settings.saveSuccess': 'Settings saved successfully',

    // Chat Workspace Panel
    'chat.panelAria': 'Agent Chat Workspace',
    'chat.workdirLabel': 'Workspace',
    'chat.newChatTitle': 'New Chat',
    'chat.unboundSession': 'Unbound session',
    'chat.btnNew': '＋ New Chat',
    'chat.historyHeading': 'History',
    'chat.refreshBtn': 'Refresh',
    'chat.refreshTitle': 'Refresh chat history',
    'chat.loading': 'Loading…',
    'chat.emptyHistory': 'No chat history',
    'chat.welcomeTitle': 'Ready, enter a message to begin conversation',
    'chat.welcomeHint': 'Check "Generate task card" below to solidify conversation into a task doc.',
    'chat.genCardLabel': 'Generate task card (write to tasks directory)',
    'chat.statusReady': 'Ready',
    'chat.followupInstruction': 'Review follow-up requirements for the original task',
    'chat.followupHint': 'Review and edit these requirements. Confirmation continues the original task with recent discussion context.',
    'chat.followupCancel': 'Cancel',
    'chat.followupConfirm': 'Confirm and continue execution',
    'chat.inputPlaceholder': 'Type message... (Enter to send, Shift + Enter for new line)',
    'chat.btnStop': '⏹️ Stop',
    'chat.btnStopTitle': 'Stop current execution',
    'chat.btnSend': 'Send',
    'chat.agentLabel': 'Agent',
    'chat.modelLabel': 'Model',
    'chat.effortLabel': 'Effort',
    'chat.permLabel': 'Permission',
    'chat.defaultParam': 'Default',
    'chat.permAuto': 'auto (Auto Accept)',
    'chat.userLabel': 'User',
    'chat.savingCard': 'Saving task card...',
    'chat.executing': 'Agent executing...',
    'chat.execFinished': 'Execution finished',
    'chat.renamePrompt': 'Rename chat session:',
    'chat.deleteConfirm': 'Delete this chat session?',
    'chat.deletedToast': 'Chat session deleted',

    // Tag Management Modal
    'tagManage.title': '🏷️ Tag Management',
    'tagManage.desc': 'Rename, merge, or delete tags globally. Changes directly sync to all associated cards in <code>.state/tags.json</code>.',
    'tagManage.colName': 'Tag Name',
    'tagManage.colCount': 'Linked Tasks',
    'tagManage.colActions': 'Actions',
    'tagManage.empty': 'No tags created yet',
    'tagManage.btnRename': 'Rename',
    'tagManage.btnMerge': 'Merge',
    'tagManage.btnDelete': 'Delete',
    'tagManage.renamePrompt': 'Rename tag "{tag}":',
    'tagManage.emptyName': 'New tag name cannot be empty',
    'tagManage.renamedToast': 'Renamed to "{tag}"',
    'tagManage.renameFailed': 'Rename failed',
    'tagManage.mergePrompt': 'Specify target tag name to merge "{tag}" into:',
    'tagManage.emptyTarget': 'Target tag name cannot be empty',
    'tagManage.sameTarget': 'Cannot be the same as original tag',
    'tagManage.mergedToast': 'Successfully merged into "{tag}"',
    'tagManage.mergeFailed': 'Merge failed',
    'tagManage.deleteConfirm': 'Are you sure you want to delete tag "{tag}"? It will be removed from all cards.',
    'tagManage.deletedToast': 'Tag "{tag}" deleted',
    'tagManage.deleteFailed': 'Delete failed',

    // History & Duplicate Modal
    'history.modalTitle': '📋 Historical Task Search & Duplicate',
    'history.searchPlaceholder': 'Search history task title or ID...',
    'history.listTitle': 'History Cards',
    'history.selectPrompt': '👈 Select a card from the left list to view or duplicate',
    'history.duplicateTitle': '✨ Duplicate as New Card',
    'history.fromPrefix': 'From: ',
    'history.newIdLabel': 'New Task ID',
    'history.newIdPlaceholder': 'e.g. feat-auth-v2',
    'history.btnRandom': '🎲 Random',
    'history.btnRandomTitle': 'Generate safe random ID',
    'history.idHint': 'Alphanumeric, dashes and underscores only. No duplicates or path traversal.',
    'history.newTitleLabel': 'Task Title',
    'history.agentLabel': 'Executing Agent',
    'history.tagsLabel': 'Tags (comma-separated)',
    'history.tagsPlaceholder': 'e.g. ui, login, v2',
    'history.taskDocLabel': 'Task Document (Markdown)',
    'history.btnConfirm': '🚀 Confirm Create Card',
    'history.loading': 'Loading...',
    'history.noMatches': 'No matching historical cards',
    'history.archivedBadge': '[Archived]',
    'history.loadFailed': 'Failed to load historical cards',
    'history.copySuffix': ' (Copy)',
    'history.readingDoc': 'Loading content...',
    'history.emptyIdError': 'New task ID cannot be empty',
    'history.invalidIdError': 'Task ID only allows letters, numbers, underscores and dashes',
    'history.createdSuccess': 'Task "{id}" created successfully',
    'history.createFailed': 'Failed to create task card',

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
