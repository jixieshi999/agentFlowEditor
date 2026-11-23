import { isDeepStrictEqual } from 'node:util';

const types = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const keywords = new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const',
  'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'description', 'title', '$schema']);

// Deliberately bounded JSON Schema subset. Unsupported rules fail closed.
export function assertParameterSchema(schema, depth = 0) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema) || depth > 20) throw new Error('参数 Schema 必须为对象且嵌套不超过 20 层');
  for (const key of Object.keys(schema)) if (!keywords.has(key)) throw new Error(`不支持的参数 Schema 规则：${key}`);
  if (schema.type !== undefined && !types.has(schema.type)) throw new Error('参数 Schema type 无效');
  if (schema.required !== undefined && (!Array.isArray(schema.required) || !schema.required.every(x => typeof x === 'string'))) throw new Error('参数 Schema required 必须为字符串数组');
  if (schema.properties !== undefined) {
    if (!schema.properties || typeof schema.properties !== 'object' || Array.isArray(schema.properties)) throw new Error('参数 Schema properties 必须为对象');
    for (const value of Object.values(schema.properties)) assertParameterSchema(value, depth + 1);
  }
  if (schema.items !== undefined) assertParameterSchema(schema.items, depth + 1);
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') assertParameterSchema(schema.additionalProperties, depth + 1);
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || !schema.enum.length)) throw new Error('参数 Schema enum 必须为非空数组');
  for (const key of ['minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems']) {
    if (schema[key] !== undefined && (!Number.isFinite(schema[key]) || (!['minimum', 'maximum'].includes(key) && (!Number.isInteger(schema[key]) || schema[key] < 0)))) throw new Error(`参数 Schema ${key} 无效`);
  }
}

export function validateParameters(value, schema, location = '$', errors = []) {
  if (!schema || errors.length >= 30) return errors;
  const object = value !== null && typeof value === 'object' && !Array.isArray(value);
  const matches = { object, array: Array.isArray(value), null: value === null, integer: Number.isInteger(value),
    number: typeof value === 'number' && Number.isFinite(value), string: typeof value === 'string', boolean: typeof value === 'boolean' };
  if (schema.type && !matches[schema.type]) { errors.push(`${location} 应为 ${schema.type}`); return errors; }
  if (schema.enum && !schema.enum.some(x => isDeepStrictEqual(x, value))) errors.push(`${location} 不在允许值中`);
  if (Object.hasOwn(schema, 'const') && !isDeepStrictEqual(schema.const, value)) errors.push(`${location} 与固定值不符`);
  if (object) {
    for (const key of schema.required || []) if (!Object.hasOwn(value, key)) errors.push(`${location}.${key} 为必填项`);
    for (const [key, child] of Object.entries(value)) {
      if (Object.hasOwn(schema.properties || {}, key)) validateParameters(child, schema.properties[key], `${location}.${key}`, errors);
      else if (schema.additionalProperties === false) errors.push(`${location}.${key} 不允许额外字段`);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') validateParameters(child, schema.additionalProperties, `${location}.${key}`, errors);
    }
  }
  if (Array.isArray(value)) {
    value.forEach((child, i) => validateParameters(child, schema.items, `${location}[${i}]`, errors));
    if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) errors.push(`${location} 数组长度不符`);
  }
  if (typeof value === 'string' && (value.length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? Infinity))) errors.push(`${location} 字符串长度不符`);
  if (typeof value === 'number' && (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity))) errors.push(`${location} 数值超出范围`);
  return errors.slice(0, 30);
}

export function checkOutputDocument(result, card) {
  if (!result?.readable) return [result?.error || '缺少参数文档'];
  const value = result.value;
  const wrapped = Object.hasOwn(value, 'parameters');
  const parameters = wrapped ? value.parameters : value;
  const errors = [];
  if (wrapped && (value.schema !== 1 || (value.taskId !== undefined && (typeof value.taskId !== 'string' || value.taskId.toLowerCase() !== card.id.toLowerCase())))) errors.push('参数文档 schema 或 taskId 不符');
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) errors.push('parameters 必须为 JSON 对象');
  if (card.parameterVersion && value.version !== card.parameterVersion) errors.push(`参数文档版本应为 ${card.parameterVersion}`);
  if (card.outputSchema) validateParameters(parameters, card.outputSchema, '$.parameters', errors);
  return errors;
}
