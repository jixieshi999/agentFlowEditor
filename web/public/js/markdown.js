import { escapeHtml } from './utils.js';

/**
 * Lightweight, zero-dependency, safe Markdown parser for task preview.
 * @param {string} md
 * @returns {string} HTML string
 */
export function renderMarkdown(md) {
  if (!md) return '<p class="text-muted">（无内容）</p>';

  const lines = md.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const out = [];
  let inCodeBlock = false;
  let codeBlockLang = '';
  let codeContent = [];
  let inList = false;
  let listType = 'ul';

  function closeList() {
    if (inList) {
      out.push(`</${listType}>`);
      inList = false;
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Fenced code block check
    const codeMatch = line.match(/^```(\w+)?/);
    if (codeMatch) {
      if (!inCodeBlock) {
        closeList();
        inCodeBlock = true;
        codeBlockLang = codeMatch[1] || '';
        codeContent = [];
      } else {
        inCodeBlock = false;
        const codeText = escapeHtml(codeContent.join('\n'));
        out.push(`<pre><code class="language-${codeBlockLang}">${codeText}</code></pre>`);
        codeContent = [];
      }
      continue;
    }

    if (inCodeBlock) {
      codeContent.push(line);
      continue;
    }

    // Blank line
    if (!line.trim()) {
      closeList();
      continue;
    }

    // Headers
    const hMatch = line.match(/^(#{1,6})\s+(.*)$/);
    if (hMatch) {
      closeList();
      const level = hMatch[1].length;
      const text = inlineFormat(hMatch[2]);
      out.push(`<h${level}>${text}</h${level}>`);
      continue;
    }

    // Blockquote
    if (line.startsWith('>')) {
      closeList();
      const text = inlineFormat(line.replace(/^>\s*/, ''));
      out.push(`<blockquote><p>${text}</p></blockquote>`);
      continue;
    }

    // Horizontal Rule
    if (/^[-*_]{3,}\s*$/.test(line)) {
      closeList();
      out.push('<hr>');
      continue;
    }

    // Task list items: - [ ] or - [x]
    const taskMatch = line.match(/^[-*]\s+\[([ xX])\]\s+(.*)$/);
    if (taskMatch) {
      if (!inList || listType !== 'ul') {
        closeList();
        out.push('<ul class="task-list">');
        inList = true;
        listType = 'ul';
      }
      const checked = taskMatch[1].toLowerCase() === 'x';
      const text = inlineFormat(taskMatch[2]);
      out.push(`<li class="task-item"><input type="checkbox" disabled ${checked ? 'checked' : ''}> ${text}</li>`);
      continue;
    }

    // Unordered list: - or *
    const ulMatch = line.match(/^[-*]\s+(.*)$/);
    if (ulMatch) {
      if (!inList || listType !== 'ul') {
        closeList();
        out.push('<ul>');
        inList = true;
        listType = 'ul';
      }
      out.push(`<li>${inlineFormat(ulMatch[1])}</li>`);
      continue;
    }

    // Ordered list: 1.
    const olMatch = line.match(/^\d+\.\s+(.*)$/);
    if (olMatch) {
      if (!inList || listType !== 'ol') {
        closeList();
        out.push('<ol>');
        inList = true;
        listType = 'ol';
      }
      out.push(`<li>${inlineFormat(olMatch[1])}</li>`);
      continue;
    }

    closeList();
    // Normal paragraph
    out.push(`<p>${inlineFormat(line)}</p>`);
  }

  closeList();
  if (inCodeBlock && codeContent.length > 0) {
    const codeText = escapeHtml(codeContent.join('\n'));
    out.push(`<pre><code>${codeText}</code></pre>`);
  }

  return out.join('\n');
}

function inlineFormat(text) {
  let s = escapeHtml(text);

  // Inline code
  s = s.replace(/`([^`]+)`/g, '<code>$1</code>');

  // Bold & Italic
  s = s.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');

  // Links [text](url)
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (match, p1, p2) => {
    // Basic URL safety: allow http, https, mailto, relative
    if (/^(https?:\/\/|\/|mailto:)/i.test(p2)) {
      return `<a href="${p2}" target="_blank" rel="noopener noreferrer">${p1}</a>`;
    }
    return match;
  });

  return s;
}
