/**
 * Notifier module for Bark mobile notifications.
 */

export class TaskNotifier {
  constructor(getSettings) {
    this.getSettings = getSettings;
  }

  /**
   * Dispatches a notification if the event type is enabled.
   *
   * @param {{ id: string, title: string, status: string }} event
   */
  async notify(event) {
    const settings = this.getSettings();
    if (!settings) return;

    const { status, title, id } = event;
    const shouldSend =
      (status === 'Completed' && settings.notifyCompleted) ||
      (status === 'Blocked' && settings.notifyBlocked) ||
      (status === 'Stale' && settings.notifyStale);

    if (!shouldSend) return;

    if (settings.barkEnabled && settings.barkAddress && settings.barkDeviceKey) {
      await this.sendBark(settings.barkAddress, settings.barkDeviceKey, title, status, id);
    }
  }

  async sendBark(address, deviceKey, title, status, id) {
    try {
      const statusTextMap = {
        Completed: '已完成',
        Blocked: '已阻塞',
        Stale: '已停滞'
      };
      const text = statusTextMap[status] || status;
      const url = new URL(address.replace(/\/+$/, '') + '/' + encodeURIComponent(deviceKey));

      const payload = {
        title: `任务 ${text}: ${title}`,
        body: `任务 [${id}] 当前状态已变更为: ${text}`,
        group: 'AgentTaskBoard',
        icon: 'https://cdn-icons-png.flaticon.com/512/2099/2099058.png'
      };

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);

      const resp = await fetch(url.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      clearTimeout(timeoutId);
      if (!resp.ok) {
        // Log internally without leaking full endpoint
      }
    } catch {
      // Do not expose endpoint or fail the process
    }
  }
}
