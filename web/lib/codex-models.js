import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Keep useful suggestions when the CLI has no local model catalog yet.
const SOL_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const FALLBACK_MODELS = [
  { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', supportedReasoningEfforts: SOL_EFFORTS },
  { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', supportedReasoningEfforts: SOL_EFFORTS },
  { id: 'o3', label: 'o3' },
  { id: 'o4-mini', label: 'o4-mini' }
];

export function readCodexModels(codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')) {
  const models = new Map();
  const catalogFiles = new Set();
  try {
    const config = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
    const configuredModel = config.match(/^[ \t]*model[ \t]*=[ \t]*["']([^"']+)["']/m)?.[1].trim();
    if (configuredModel) models.set(configuredModel, { id: configuredModel, label: configuredModel });
    const configuredCatalog = config.match(/^[ \t]*model_catalog_json[ \t]*=[ \t]*["']([^"']+)["']/m)?.[1].trim();
    if (configuredCatalog) catalogFiles.add(path.resolve(codexHome, configuredCatalog));
  } catch {}

  for (const filename of ['cc-switch-model-catalog.json', 'models_cache.json', 'models.json']) {
    catalogFiles.add(path.join(codexHome, filename));
  }
  for (const filename of catalogFiles) {
    try {
      const catalog = JSON.parse(fs.readFileSync(filename, 'utf8'));
      const entries = Array.isArray(catalog) ? catalog : catalog?.models;
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (!entry || entry.visibility === 'hidden') continue;
        const rawId = entry.slug || entry.id || entry.model || entry.name;
        if (typeof rawId !== 'string' || rawId.includes('auto-review')) continue;
        const id = rawId.trim();
        if (!id) continue;
        const label = entry.display_name || entry.name || entry.description;
        const model = models.get(id) || { id, label: typeof label === 'string' && label.trim() ? label.trim() : id };
        if (!model.supportedReasoningEfforts && Array.isArray(entry.supported_reasoning_levels)) {
          model.supportedReasoningEfforts = entry.supported_reasoning_levels
            .map(level => level?.effort)
            .filter(effort => typeof effort === 'string' && effort.length > 0);
        }
        models.set(id, model);
      }
    } catch {}
  }

  for (const fallback of FALLBACK_MODELS) {
    const model = models.get(fallback.id) || { id: fallback.id, label: fallback.label };
    if (!model.supportedReasoningEfforts && fallback.supportedReasoningEfforts) {
      model.supportedReasoningEfforts = [...fallback.supportedReasoningEfforts];
    }
    models.set(model.id, model);
  }
  return [...models.values()];
}

export function supportsCodexModelEffort(modelId, effort) {
  if (!modelId || !effort) return true;
  const supported = readCodexModels().find(model => model.id === modelId)?.supportedReasoningEfforts;
  return !supported || supported.includes(effort);
}
