import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('i18n Localization & Bilingual Support Tests', () => {
  const i18nPath = path.resolve(__dirname, '../public/js/i18n.js');
  const htmlPath = path.resolve(__dirname, '../public/index.html');
  const rootReadmePath = path.resolve(__dirname, '../../README.md');
  const rootReadmeEnPath = path.resolve(__dirname, '../../README_EN.md');
  const webReadmePath = path.resolve(__dirname, '../README.md');
  const webReadmeEnPath = path.resolve(__dirname, '../README_EN.md');

  test('i18n dictionary keys match symmetrically between zh and en', async () => {
    const { translations, t, setLanguage, getLanguage } = await import(`file://${i18nPath}`);

    assert.ok(translations.zh, 'Chinese dictionary must exist');
    assert.ok(translations.en, 'English dictionary must exist');

    const zhKeys = Object.keys(translations.zh);
    const enKeys = Object.keys(translations.en);

    // Verify key counts and symmetric presence
    for (const key of zhKeys) {
      assert.ok(key in translations.en, `Key "${key}" in zh dictionary should also exist in en dictionary`);
      assert.ok(translations.en[key] && typeof translations.en[key] === 'string', `Key "${key}" in en must be non-empty string`);
    }

    for (const key of enKeys) {
      assert.ok(key in translations.zh, `Key "${key}" in en dictionary should also exist in zh dictionary`);
      assert.ok(translations.zh[key] && typeof translations.zh[key] === 'string', `Key "${key}" in zh must be non-empty string`);
    }
  });

  test('t() helper interpolates variables and falls back safely', async () => {
    const { t, setLanguage } = await import(`file://${i18nPath}`);

    setLanguage('zh');
    const zhInterpolated = t('canvas.selectedCount', { n: 5 });
    assert.equal(zhInterpolated, '已选 5 项');

    setLanguage('en');
    const enInterpolated = t('canvas.selectedCount', { n: 5 });
    assert.equal(enInterpolated, '5 selected');

    // Unknown key falls back to key itself
    const missing = t('unknown.test.key');
    assert.equal(missing, 'unknown.test.key');
  });

  test('formatRelativeTime supports bilingual formatting', async () => {
    const { formatRelativeTime } = await import('../public/js/utils.js');

    const now = Date.now();
    const tenSecAgo = new Date(now - 15 * 1000);
    const fiveMinAgo = new Date(now - 5 * 60 * 1000);
    const twoHoursAgo = new Date(now - 2 * 3600 * 1000);
    const threeDaysAgo = new Date(now - 3 * 86400 * 1000);

    // Chinese
    assert.equal(formatRelativeTime(tenSecAgo, 'zh'), '15 秒前');
    assert.equal(formatRelativeTime(fiveMinAgo, 'zh'), '5 分钟前');
    assert.equal(formatRelativeTime(twoHoursAgo, 'zh'), '2 小时前');
    assert.equal(formatRelativeTime(threeDaysAgo, 'zh'), '3 天前');

    // English
    assert.equal(formatRelativeTime(tenSecAgo, 'en'), '15s ago');
    assert.equal(formatRelativeTime(fiveMinAgo, 'en'), '5m ago');
    assert.equal(formatRelativeTime(twoHoursAgo, 'en'), '2h ago');
    assert.equal(formatRelativeTime(threeDaysAgo, 'en'), '3d ago');
  });

  test('index.html contains language switcher button and data-i18n attributes', () => {
    const html = fs.readFileSync(htmlPath, 'utf8');

    assert.match(html, /id="btn-toggle-lang"/, 'btn-toggle-lang button must exist in index.html');
    assert.match(html, /data-i18n="btn\.toggleLang"/, 'btn-toggle-lang should have data-i18n attribute');
    assert.match(html, /data-i18n="stat\.all"/, 'stat cards should have data-i18n attribute');
    assert.match(html, /data-i18n="table\.title"/, 'table headers should have data-i18n attribute');
    assert.match(html, /data-i18n="sidebar\.title"/, 'sidebar header must have data-i18n="sidebar.title" attribute');
    assert.match(html, /data-i18n="filter\.allSources"/, 'filter-source must have data-i18n="filter.allSources" attribute');
    assert.match(html, /data-i18n="settings\.modalTitle"/, 'settings modal must have data-i18n="settings.modalTitle" attribute');
    assert.match(html, /data-i18n="settings\.tabGeneral"/, 'settings modal tabs must have data-i18n attributes');
    assert.match(html, /data-i18n="settings\.agentsTitle"/, 'settings agents section must have data-i18n attributes');
  });

  test('Root README and English README exist and cross-link each other', () => {
    assert.ok(fs.existsSync(rootReadmePath), 'Root README.md must exist');
    assert.ok(fs.existsSync(rootReadmeEnPath), 'Root README_EN.md must exist');

    const zhContent = fs.readFileSync(rootReadmePath, 'utf8');
    const enContent = fs.readFileSync(rootReadmeEnPath, 'utf8');

    assert.match(zhContent, /\[English\]\(README_EN\.md\)/, 'README.md should link to README_EN.md');
    assert.match(enContent, /\[简体中文\]\(README\.md\)/, 'README_EN.md should link to README.md');
    assert.match(enContent, /# AgentFlowEditor \(AFE\)/, 'README_EN.md should have main title');
    assert.match(enContent, /## Core Features/, 'README_EN.md should contain English sections');
  });

  test('Web README and Web English README exist and cross-link each other', () => {
    assert.ok(fs.existsSync(webReadmePath), 'web/README.md must exist');
    assert.ok(fs.existsSync(webReadmeEnPath), 'web/README_EN.md must exist');

    const zhContent = fs.readFileSync(webReadmePath, 'utf8');
    const enContent = fs.readFileSync(webReadmeEnPath, 'utf8');

    assert.match(zhContent, /\[English\]\(README_EN\.md\)/, 'web/README.md should link to README_EN.md');
    assert.match(enContent, /\[简体中文\]\(README\.md\)/, 'web/README_EN.md should link to README.md');
  });
});
