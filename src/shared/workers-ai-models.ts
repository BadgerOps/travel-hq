/**
 * Workers AI models observed accepting structured-output requests and eligible
 * for Travel HQ extraction. Cloudflare can still reject a particular complex
 * schema at runtime, so the provider has a validated JSON-object fallback.
 * The public catalog also contains deprecated, separately licensed, and
 * incompatible models, so catalog presence alone is not sufficient.
 */
export const SUPPORTED_WORKERS_AI_MODELS = [
  {
    name: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    description: "Default for travel extraction (works on free & paid plans).",
  },
  {
    name: "@cf/zai-org/glm-5.3",
    description: "GLM 5.3 — 1M context, flagship reasoning & structured extraction (paid plan).",
  },
  {
    name: "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
    description: "DeepSeek V4.1 Flash — 1M context MoE reasoning & JSON output (paid plan).",
  },
  {
    name: "@cf/qwen/qwen3.8-27b",
    description: "Qwen 3.8 27B — 256K context, strong structured extraction.",
  },
  {
    name: "@cf/zai-org/glm-4.7-flash",
    description: "GLM 4.7 Flash — 131K context, lowest Neuron cost.",
  },
  {
    name: "@cf/meta/llama-4-scout-17b-16e-instruct",
    description: "Llama 4 Scout 17B×16E MoE instruction model (131K context).",
  },
  {
    name: "@cf/mistralai/mistral-small-3.1-24b-instruct",
    description: "Mistral Small 3.1 24B Instruct — 128K context.",
  },
  {
    name: "@cf/openai/gpt-oss-120b",
    description: "OpenAI GPT-OSS 120B open-weight model.",
  },
  {
    name: "@cf/openai/gpt-oss-20b",
    description: "OpenAI GPT-OSS 20B open-weight model.",
  },
  {
    name: "@cf/ibm-granite/granite-4.0-h-micro",
    description: "IBM Granite 4.0 H Micro model.",
  },
] as const;

export type CatalogModel = { name: string; description: string };

export const DEFAULT_WORKERS_AI_MODEL = SUPPORTED_WORKERS_AI_MODELS[0].name;
export const DEFAULT_WORKERS_AI_MAX_TOKENS = 4_096;
export const MIN_WORKERS_AI_MAX_TOKENS = 256;
export const MAX_WORKERS_AI_MAX_TOKENS = 8_192;

const SUPPORTED_MODEL_NAMES = new Set<string>(
  SUPPORTED_WORKERS_AI_MODELS.map(({ name }) => name),
);

export function isSupportedWorkersAiModel(model: string): boolean {
  return SUPPORTED_MODEL_NAMES.has(model);
}
