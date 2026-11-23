const GENERIC_BLOCKED_REGEX = /^[A-Za-z0-9_\-]+-BLOCKED(\s*[:：]|\s+|$)/i;

/**
 * Interprets plain marker lines outside Markdown fenced code blocks.
 *
 * @param {string} content
 * @param {object} card
 * @returns {{
 *   progressLines: string[],
 *   previewLines: string[],
 *   terminalStatus: ('Completed'|'Blocked'|null),
 *   blockedReason: string|null,
 *   completedStages: number,
 *   lastProgress: string|null
 * }}
 */
export function parseFeedback(content, card) {
  const normalized = content
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  const lines = normalized.split('\n');

  const progressLines = [];
  let terminalStatus = null;
  let blockedReason = null;
  let fenceSymbol = null;
  let fenceLength = 0;

  for (const raw of lines) {
    // Indented code blocks: 4 spaces or tab
    if (raw.startsWith('    ') || raw.startsWith('\t')) {
      continue;
    }

    const line = raw.trim();
    const fenceInfo = tryFence(line);
    if (fenceInfo) {
      if (!fenceSymbol) {
        fenceSymbol = fenceInfo.symbol;
        fenceLength = fenceInfo.count;
      } else if (
        fenceSymbol === fenceInfo.symbol &&
        fenceInfo.count >= fenceLength &&
        !fenceInfo.remainder.trim()
      ) {
        fenceSymbol = null;
      }
      continue;
    }

    if (fenceSymbol) {
      continue;
    }

    if (line === card.doneMarker) {
      terminalStatus = 'Completed';
      blockedReason = null;
    } else if (isBlockedLine(line, card.blockedPrefix)) {
      terminalStatus = 'Blocked';
      blockedReason = extractBlockedReason(line, card.blockedPrefix);
    }

    if (line.startsWith(card.progressPrefix)) {
      progressLines.push(line);
      if (terminalStatus === 'Blocked') {
        terminalStatus = null;
        blockedReason = null;
      }
    }
  }

  const previewLines = [...lines];
  if (previewLines.length > 0 && previewLines[previewLines.length - 1] === '') {
    previewLines.pop();
  }

  const lastPreviewLines = previewLines.slice(-20);
  const completedStages = progressLines.length;
  const lastProgress = progressLines.length > 0 ? progressLines[progressLines.length - 1] : null;

  return {
    fenceContext: fenceSymbol ? { symbol: fenceSymbol, length: fenceLength } : null,
    progressLines,
    previewLines: lastPreviewLines,
    terminalStatus,
    blockedReason,
    completedStages,
    lastProgress
  };
}

function isBlockedLine(line, configuredPrefix) {
  if (configuredPrefix && line.startsWith(configuredPrefix)) {
    return true;
  }
  if (line.toLowerCase().startsWith('blocked:') || line.toLowerCase().startsWith('blocked：')) {
    return true;
  }
  return GENERIC_BLOCKED_REGEX.test(line);
}

function extractBlockedReason(line, configuredPrefix) {
  const colonIndex = Math.min(
    line.indexOf(':') === -1 ? Infinity : line.indexOf(':'),
    line.indexOf('：') === -1 ? Infinity : line.indexOf('：')
  );

  if (colonIndex !== Infinity) {
    return line.slice(colonIndex + 1).trim();
  }

  if (configuredPrefix && line.startsWith(configuredPrefix)) {
    return line.slice(configuredPrefix.length).trim();
  }

  const match = line.match(GENERIC_BLOCKED_REGEX);
  if (match) {
    return line.slice(match[0].length).trim();
  }

  return line.trim();
}

function tryFence(line) {
  if (!line) return null;
  const symbol = line[0];
  if (symbol !== '`' && symbol !== '~') return null;

  let count = 0;
  while (count < line.length && line[count] === symbol) {
    count++;
  }

  if (count < 3) return null;

  const remainder = line.slice(count);
  return { symbol, count, remainder };
}
