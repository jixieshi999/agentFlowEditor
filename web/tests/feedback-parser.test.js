import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseFeedback } from '../lib/feedback-parser.js';

describe('FeedbackParser Tests', () => {
  const dummyCard = {
    id: 'test-card',
    doneMarker: 'DONE-test-card',
    blockedPrefix: 'CODEX-BLOCKED',
    progressPrefix: 'PROGRESS:'
  };

  test('Extracts progress and completion marker outside code blocks', () => {
    const md = `
# 任务进度汇报

PROGRESS: 阶段 1 完成
PROGRESS: 阶段 2 完成

\`\`\`markdown
PROGRESS: 这是代码块内部的伪进度，不应提取
DONE-test-card
\`\`\`

DONE-test-card
`;
    const snapshot = parseFeedback(md, dummyCard);
    assert.equal(snapshot.completedStages, 2);
    assert.equal(snapshot.terminalStatus, 'Completed');
    assert.equal(snapshot.blockedReason, null);
  });

  test('Extracts custom and generic blocked reason', () => {
    const md1 = `
PROGRESS: 第一阶段
CODEX-BLOCKED: 远程服务器拒绝连接
`;
    const snapshot1 = parseFeedback(md1, dummyCard);
    assert.equal(snapshot1.terminalStatus, 'Blocked');
    assert.equal(snapshot1.blockedReason, '远程服务器拒绝连接');

    const md2 = `
PROGRESS: 第一阶段
AGENT-BLOCKED：缺少权限无法写入
`;
    const snapshot2 = parseFeedback(md2, dummyCard);
    assert.equal(snapshot2.terminalStatus, 'Blocked');
    assert.equal(snapshot2.blockedReason, '缺少权限无法写入');

    const md3 = `
PROGRESS: 第一阶段
BLOCKED: 数据库迁移失败
`;
    const snapshot3 = parseFeedback(md3, dummyCard);
    assert.equal(snapshot3.terminalStatus, 'Blocked');
    assert.equal(snapshot3.blockedReason, '数据库迁移失败');
  });

  test('Ignores indented code blocks', () => {
    const md = `
    DONE-test-card
    CODEX-BLOCKED: 伪代码
`;
    const snapshot = parseFeedback(md, dummyCard);
    assert.equal(snapshot.terminalStatus, null);
    assert.equal(snapshot.blockedReason, null);
  });

  test('Resumes task when PROGRESS line appears after BLOCKED', () => {
    const md = `
PROGRESS: 阶段 1 完成
PROGRESS: 阶段 2 完成
BLOCKED: 阶段 3 发生异常，等待人工干预
PROGRESS: 0/4 [14:07:52] 看板已启动任务执行
## 阶段 3 续作
`;
    const snapshot = parseFeedback(md, dummyCard);
    assert.equal(snapshot.terminalStatus, null);
    assert.equal(snapshot.blockedReason, null);
    assert.equal(snapshot.completedStages, 3);
    assert.equal(snapshot.lastProgress, 'PROGRESS: 0/4 [14:07:52] 看板已启动任务执行');
  });

  test('Completes task when DONE marker appears after BLOCKED', () => {
    const md = `
BLOCKED: 临时阻塞
PROGRESS: 恢复执行
DONE-test-card
`;
    const snapshot = parseFeedback(md, dummyCard);
    assert.equal(snapshot.terminalStatus, 'Completed');
    assert.equal(snapshot.blockedReason, null);
  });
});
