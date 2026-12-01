export async function pickNativeDirectory(browser = globalThis.window, request = (...args) => globalThis.fetch(...args)) {
  const tauri = browser?.__TAURI_INTERNALS__;
  if (typeof tauri?.invoke === 'function') return tauri.invoke('select_workdir');

  const res = await request('/api/directories/browse', { method: 'POST' });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || '调用文件夹选择器失败');
  return data;
}
