import fs from 'node:fs';
import path from 'node:path';
import { assertParameterSchema } from './parameter-contract.js';
import { writeJsonAtomic } from './state-files.js';

export function normalizeContract(input = {}) {
  const result = {};
  for (const key of ['inputSchema', 'outputSchema']) if (Object.hasOwn(input, key)) {
    if (input[key] !== null) assertParameterSchema(input[key]);
    result[key] = input[key];
  }
  if (Object.hasOwn(input, 'parameterVersion')) {
    if (input.parameterVersion !== null && (typeof input.parameterVersion !== 'string' || input.parameterVersion.length > 64)) throw new Error('参数版本必须为不超过 64 字符的字符串');
    result.parameterVersion = input.parameterVersion?.trim() || null;
  }
  if (Object.hasOwn(input, 'inputVersions')) {
    if (!input.inputVersions || typeof input.inputVersions !== 'object' || Array.isArray(input.inputVersions)
      || !Object.values(input.inputVersions).every(v => typeof v === 'string' && v.trim() && v.length <= 64)) throw new Error('输入版本必须为前置任务 ID 到版本字符串的对象');
    result.inputVersions = input.inputVersions;
  }
  if (Object.hasOwn(input, 'requireInputParameters')) {
    if (typeof input.requireInputParameters !== 'boolean') throw new Error('是否需要参数必须为布尔值');
    result.requireInputParameters = input.requireInputParameters;
  }
  for (const [key, max] of [['maxRetries', 10], ['retryDelaySeconds', 3600]]) if (Object.hasOwn(input, key)) {
    if (!Number.isInteger(input[key]) || input[key] < 0 || input[key] > max) throw new Error(`${key} 必须为 0 到 ${max} 的整数`);
    result[key] = input[key];
  }
  return result;
}

export class TaskContractStore {
  file(workDirectory) { return path.join(workDirectory, '.state', 'task-contracts.json'); }
  load(workDirectory) {
    if (!fs.existsSync(this.file(workDirectory))) return {};
    let raw = fs.readFileSync(this.file(workDirectory), 'utf8');
    if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('任务参数配置格式无效');
    return data;
  }
  save(workDirectory, taskId, contract) {
    const all = this.load(workDirectory);
    Object.defineProperty(all, taskId.toLowerCase(), { value: normalizeContract(contract), enumerable: true, configurable: true, writable: true });
    writeJsonAtomic(this.file(workDirectory), all);
    return all[taskId.toLowerCase()];
  }
}
