import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { pickDirectoryDialog } from '../lib/folder-picker.js';

describe('FolderPicker Module Tests', () => {
  test('Folder picker function is exported and callable', () => {
    assert.equal(typeof pickDirectoryDialog, 'function');
  });
});
