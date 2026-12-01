export function tokenizeCommandLine(command) {
  if (typeof command !== 'string' || !command.trim()) return [];
  const result = [];
  let token = '', quote = null, started = false;
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (char === '\\' && quote !== "'") {
      let count = 1;
      while (command[i + count] === '\\') count++;
      if (command[i + count] === '"') {
        token += '\\'.repeat(Math.floor(count / 2));
        if (count % 2) token += '"';
        else quote = quote === '"' ? null : '"';
        i += count; started = true; continue;
      }
      token += '\\'.repeat(count); i += count - 1; started = true; continue;
    }
    if ((char === '"' || char === "'") && (!quote || char === quote)) {
      quote = quote ? null : char; started = true;
    } else if (/\s/.test(char) && !quote) {
      if (started) { result.push(token); token = ''; started = false; }
    } else { token += char; started = true; }
  }
  if (quote) throw new Error('执行命令包含未闭合的引号');
  if (started) result.push(token);
  return result;
}

// Only the board's known CLI shapes are eligible for automatic rewriting.
// Unknown options and extra positionals can carry their own values or behavior.
const PRESETS = {
  antigravity: {
    fields: ['--model', '--effort', '--mode'],
    switches: ['--dangerously-skip-permissions'],
    promptFlag: '--print'
  },
  codex: {
    subcommand: 'exec',
    fields: ['-m', '--model', '-s', '--sandbox', '-a', '--ask-for-approval', '--effort'],
    configFlags: ['-c', '--config'],
    switches: ['--skip-git-repo-check', '--full-auto', '--dangerously-bypass-approvals-and-sandbox']
  },
  gemini: {
    fields: ['-m', '--model', '--approval-mode'],
    switches: ['--skip-trust'],
    promptFlag: '-p'
  },
  claude: { fields: [], switches: [] },
  workbuddy: { fields: [], switches: [] },
  deepseek: { fields: [], switches: [] }
};

export function readPresetPrompt(agentId, args) {
  const preset = PRESETS[agentId];
  if (!preset || !Object.hasOwn(PRESETS, agentId) || (preset.subcommand && args[0] !== preset.subcommand)) {
    throw new Error('预置命令不是可同步的 Agent 调用格式');
  }
  for (let i = preset.subcommand ? 1 : 0; i < args.length; i++) {
    const token = args[i];
    if (preset.switches.includes(token)) continue;
    if (preset.configFlags?.includes(token)) {
      if (/^model_reasoning_effort=(?:"(?:low|medium|high|xhigh|max|ultra)"|(?:low|medium|high|xhigh|max|ultra))$/.test(args[++i] || '')) continue;
      break;
    }
    if (preset.fields.includes(token)) {
      const value = args[++i];
      if (value?.trim() && !value.startsWith('-')) continue;
      break;
    }
    if (token === (preset.promptFlag || '--')) {
      const prompt = args[i + 1];
      if (args.length === i + 2 && prompt?.trim()) return prompt;
      break;
    }
    if (!preset.promptFlag && !token.startsWith('-') && token.trim() && args.length === i + 1) return token;
    break;
  }
  throw new Error('无法安全识别预置命令中的唯一任务提示词，请核对 command.txt');
}
