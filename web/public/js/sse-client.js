/**
 * Client for Server-Sent Events (SSE) with auto-reconnection and status callbacks.
 */
export class SSEClient {
  constructor(url = '/api/events') {
    this.url = url;
    this.eventSource = null;
    this.onSnapshotCallback = null;
    this.onStatusCallback = null;
    this.reconnectTimer = null;
    this.isExplicitClose = false;
  }

  connect(onSnapshot, onStatus) {
    this.onSnapshotCallback = onSnapshot;
    this.onStatusCallback = onStatus;
    this.isExplicitClose = false;

    this.initSource();
  }

  initSource() {
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }

    if (this.onStatusCallback) {
      this.onStatusCallback('connecting');
    }

    try {
      this.eventSource = new EventSource(this.url);

      this.eventSource.onopen = () => {
        if (this.onStatusCallback) {
          this.onStatusCallback('connected');
        }
      };

      this.eventSource.onmessage = (event) => {
        if (!event.data) return;
        try {
          const snapshot = JSON.parse(event.data);
          if (this.onSnapshotCallback) {
            this.onSnapshotCallback(snapshot);
          }
        } catch {
          // Ignore parse errors on ping
        }
      };

      this.eventSource.onerror = () => {
        if (this.onStatusCallback) {
          this.onStatusCallback('disconnected');
        }
        if (this.eventSource) {
          this.eventSource.close();
          this.eventSource = null;
        }

        if (!this.isExplicitClose && !this.reconnectTimer) {
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.initSource();
          }, 3000);
        }
      };
    } catch {
      if (this.onStatusCallback) {
        this.onStatusCallback('disconnected');
      }
    }
  }

  disconnect() {
    this.isExplicitClose = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
    if (this.onStatusCallback) {
      this.onStatusCallback('disconnected');
    }
  }
}
