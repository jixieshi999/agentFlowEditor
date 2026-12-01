import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pickNativeDirectory } from '../public/js/desktop-bridge.js';

const unexpected = () => { assert.fail('unexpected transport'); };

test('desktop directory picker invokes Tauri and returns the selected path and name', async () => {
  const selection = { success: true, canceled: false, path: 'C:\\工作区\\任务', name: '任务' };
  const internals = {
    invoke(command) {
      assert.equal(this, internals);
      assert.equal(command, 'select_workdir');
      return Promise.resolve(selection);
    },
  };
  assert.deepEqual(await pickNativeDirectory({ __TAURI_INTERNALS__: internals }, unexpected), selection);
});

test('desktop directory picker forwards cancellation and errors to the caller', async () => {
  const canceled = { success: false, canceled: true, path: null, name: null };
  assert.deepEqual(await pickNativeDirectory({ __TAURI_INTERNALS__: { invoke: async () => canceled } }, unexpected), canceled);
  const error = new Error('native dialog failed');
  await assert.rejects(pickNativeDirectory({ __TAURI_INTERNALS__: { invoke: async () => { throw error; } } }, unexpected), error);
});

test('Web directory picker preserves the original HTTP POST and JSON result', async () => {
  const selection = { success: true, path: '/workspace', name: 'workspace' };
  const request = async (url, options) => {
    assert.equal(url, '/api/directories/browse');
    assert.deepEqual(options, { method: 'POST' });
    return { ok: true, json: async () => selection };
  };
  assert.deepEqual(await pickNativeDirectory({}, request), selection);
  assert.deepEqual(await pickNativeDirectory({ __TAURI_INTERNALS__: {} }, request), selection);
});

test('Web directory picker preserves the server error or the existing fallback', async () => {
  const failed = (error) => async () => ({ ok: false, json: async () => ({ error }) });
  await assert.rejects(pickNativeDirectory({}, failed('folder failed')), { message: 'folder failed' });
  await assert.rejects(pickNativeDirectory({}, failed(undefined)), { message: '调用文件夹选择器失败' });
});
