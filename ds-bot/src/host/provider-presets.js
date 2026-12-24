// Model and endpoint defaults adapted from DS-Bot v0.4.16-alpha.7.
const freezeCompatByApi = map => Object.freeze(
  Object.fromEntries(Object.entries(map).map(([api, switches]) => [api, Object.freeze({ ...switches })])),
)

const freezeModels = list => Object.freeze(list.map(model => Object.freeze({
  ...model,
  ...(Array.isArray(model.input) ? { input: Object.freeze([...model.input]) } : {}),
  ...(model.reasoningEfforts && typeof model.reasoningEfforts === 'object'
    ? { reasoningEfforts: Object.freeze({ ...model.reasoningEfforts }) }
    : {}),
  ...(model.compatByApi && typeof model.compatByApi === 'object'
    ? { compatByApi: freezeCompatByApi(model.compatByApi) }
    : {}),
})))

const EFFORTS_STANDARD = Object.freeze({ low: 'low', medium: 'medium', high: 'high' })
const EFFORTS_LOW_HIGH_MAX = Object.freeze({ low: 'low', high: 'high', max: 'max' })
const EFFORTS_GLM52 = Object.freeze({ off: 'none', high: 'high', max: 'max' })
const EFFORTS_TOGGLE = Object.freeze({ off: null, high: 'high' })
const EFFORTS_QWEN38 = Object.freeze({ low: 'low', medium: 'medium', xhigh: 'xhigh' })
const EFFORTS_MINIMAX_M31 = Object.freeze({ low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' })
const COMPAT_NO_EFFORT = freezeCompatByApi({ 'openai-completions': { supportsReasoningEffort: false } })
const COMPAT_ANTHROPIC_ADAPTIVE = freezeCompatByApi({ 'anthropic-messages': { forceAdaptiveThinking: true } })

const STEPFUN_MODELS = freezeModels([
  { id: 'step-5-preview', name: 'Step 5 Preview', contextWindow: 1000000, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
  { id: 'step-3.7-flash', name: 'Step 3.7 Flash', contextWindow: 262144, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
  { id: 'step-3.5-flash', name: 'Step 3.5 Flash', contextWindow: 262144, maxTokens: 65536, input: ['text'], reasoningEfforts: EFFORTS_STANDARD },
])

const MINIMAX_PLAN_MODELS = freezeModels([
  { id: 'MiniMax-M3.1-Flash', name: 'MiniMax M3.1 Flash', contextWindow: 1000000, maxTokens: 524288, input: ['text', 'image'], reasoningEfforts: EFFORTS_MINIMAX_M31, compatByApi: COMPAT_ANTHROPIC_ADAPTIVE },
  { id: 'MiniMax-M3', name: 'MiniMax M3', contextWindow: 1000000, maxTokens: 524288, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
  { id: 'MiniMax-M2.7', name: 'MiniMax M2.7', contextWindow: 204800, input: ['text'], reasoningEfforts: EFFORTS_STANDARD },
  { id: 'MiniMax-M2.7-highspeed', name: 'MiniMax M2.7 Highspeed', contextWindow: 204800, input: ['text'], reasoningEfforts: EFFORTS_STANDARD },
])

const ZAI_API_MODELS = freezeModels([
  { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000000, maxTokens: 131072, input: ['text'], reasoningEfforts: EFFORTS_LOW_HIGH_MAX },
  { id: 'glm-5.3-flash', name: 'GLM-5.3 Flash', contextWindow: 1000000, maxTokens: 131072, input: ['text', 'image'], reasoningEfforts: EFFORTS_LOW_HIGH_MAX },
  { id: 'glm-5.2', name: 'GLM-5.2', contextWindow: 1000000, maxTokens: 131072, input: ['text'], reasoningEfforts: EFFORTS_GLM52 },
  { id: 'glm-4.7', name: 'GLM-4.7', contextWindow: 204800, input: ['text'], reasoningEfforts: EFFORTS_TOGGLE, compatByApi: COMPAT_NO_EFFORT },
])

const KIMI_CODE_MODELS = freezeModels([
  { id: 'k3.1-pro', name: 'Kimi K3.1 Pro', contextWindow: 1048576, input: ['text', 'image'], reasoningEfforts: EFFORTS_LOW_HIGH_MAX },
  { id: 'k3.1-pro-highspeed', name: 'Kimi K3.1 Pro Highspeed', contextWindow: 1048576, input: ['text', 'image'], reasoningEfforts: EFFORTS_LOW_HIGH_MAX },
  { id: 'k3', name: 'Kimi K3', contextWindow: 1048576, input: ['text', 'image'], reasoningEfforts: EFFORTS_LOW_HIGH_MAX },
  { id: 'kimi-for-coding', name: 'Kimi For Coding', contextWindow: 1048576, maxTokens: 32768, input: ['text', 'image'], reasoningEfforts: EFFORTS_LOW_HIGH_MAX },
])

const QWEN_API_MODELS = freezeModels([
  { id: 'qwen4-max-preview', name: 'Qwen4 Max Preview', contextWindow: 1000000, maxTokens: 393216, input: ['text', 'image'], reasoningEfforts: EFFORTS_QWEN38 },
  { id: 'qwen3.8-max', name: 'Qwen3.8 Max', contextWindow: 1000000, maxTokens: 131072, input: ['text', 'image'], reasoningEfforts: EFFORTS_QWEN38 },
  { id: 'qwen3.8-flash', name: 'Qwen3.8 Flash', contextWindow: 1000000, maxTokens: 131072, input: ['text', 'image'], reasoningEfforts: EFFORTS_QWEN38 },
  { id: 'qwen3.7-plus', name: 'Qwen3.7 Plus', contextWindow: 1000000, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_TOGGLE, compatByApi: COMPAT_NO_EFFORT },
])

const VOLCENGINE_API_MODELS = freezeModels([
  { id: 'doubao-seed-2.1-pro', name: 'Doubao Seed 2.1 Pro', contextWindow: 262144, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
  { id: 'doubao-seed-2.1-lite', name: 'Doubao Seed 2.1 Lite', contextWindow: 262144, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
  { id: 'doubao-seed-2.0-code', name: 'Doubao Seed 2.0 Code', contextWindow: 262144, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
])

const VOLCENGINE_CODING_MODELS = freezeModels([
  { id: 'ark-code-latest', name: 'Ark Code Latest (Auto)', contextWindow: 262144, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
  { id: 'doubao-seed-2.0-code', name: 'Doubao Seed 2.0 Code', contextWindow: 262144, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
  { id: 'doubao-seed-2.1-pro', name: 'Doubao Seed 2.1 Pro', contextWindow: 262144, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
])

const BYTEPLUS_API_MODELS = freezeModels([
  { id: 'dola-seed-2.0-pro', name: 'Seed 2.0 Pro', contextWindow: 262144, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
  { id: 'doubao-seed-2.0-code', name: 'Seed 2.0 Code', contextWindow: 262144, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
])

const BYTEPLUS_CODING_MODELS = freezeModels([
  { id: 'ark-code-latest', name: 'Ark Code Latest (Auto)', contextWindow: 262144, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
  { id: 'dola-seed-2.0-pro', name: 'Seed 2.0 Pro', contextWindow: 262144, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
  { id: 'doubao-seed-2.0-code', name: 'Seed 2.0 Code', contextWindow: 262144, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
])

export const BUILTIN_PROVIDER_PRESETS = Object.freeze({
  modelgo: Object.freeze({
    id: 'modelgo',
    name: 'ModelGo',
    api: 'openai-completions',
    baseURL: 'https://api.modelgo.ai/v1',
    baseURLs: Object.freeze({
      'openai-completions': 'https://api.modelgo.ai/v1',
      'openai-responses': 'https://api.modelgo.ai/v1',
      'anthropic-messages': 'https://api.modelgo.ai',
    }),
  }),
  stepfun: Object.freeze({
    id: 'stepfun',
    name: 'StepFun',
    api: 'openai-completions',
    baseURL: 'https://api.stepfun.ai/v1',
    baseURLs: Object.freeze({
      'openai-completions': 'https://api.stepfun.ai/v1',
    }),
    models: STEPFUN_MODELS,
  }),
  'stepfun-cn': Object.freeze({
    id: 'stepfun-cn',
    name: 'StepFun CN',
    api: 'openai-completions',
    baseURL: 'https://api.stepfun.com/v1',
    baseURLs: Object.freeze({
      'openai-completions': 'https://api.stepfun.com/v1',
    }),
    models: STEPFUN_MODELS,
  }),
  'stepfun-plan': Object.freeze({
    id: 'stepfun-plan',
    name: 'StepFun Step Plan',
    api: 'openai-completions',
    baseURL: 'https://api.stepfun.ai/step_plan/v1',
    baseURLs: Object.freeze({
      'openai-completions': 'https://api.stepfun.ai/step_plan/v1',
      'anthropic-messages': 'https://api.stepfun.ai/step_plan',
    }),
    models: STEPFUN_MODELS,
  }),
  'stepfun-plan-cn': Object.freeze({
    id: 'stepfun-plan-cn',
    name: 'StepFun Step Plan CN',
    api: 'openai-completions',
    baseURL: 'https://api.stepfun.com/step_plan/v1',
    baseURLs: Object.freeze({
      'openai-completions': 'https://api.stepfun.com/step_plan/v1',
      'anthropic-messages': 'https://api.stepfun.com/step_plan',
    }),
    models: STEPFUN_MODELS,
  }),
  'minimax-token-plan': Object.freeze({
    id: 'minimax-token-plan',
    name: 'MiniMax Token Plan',
    api: 'anthropic-messages',
    baseURL: 'https://api.minimax.io/anthropic',
    baseURLs: Object.freeze({
      'anthropic-messages': 'https://api.minimax.io/anthropic',
      'openai-completions': 'https://api.minimax.io/v1',
    }),
    models: MINIMAX_PLAN_MODELS,
  }),
  'minimax-token-plan-cn': Object.freeze({
    id: 'minimax-token-plan-cn',
    name: 'MiniMax Token Plan CN',
    api: 'anthropic-messages',
    baseURL: 'https://api.minimaxi.com/anthropic',
    baseURLs: Object.freeze({
      'anthropic-messages': 'https://api.minimaxi.com/anthropic',
      'openai-completions': 'https://api.minimaxi.com/v1',
    }),
    models: MINIMAX_PLAN_MODELS,
  }),
  'zai-api': Object.freeze({
    id: 'zai-api',
    name: 'Z.AI',
    api: 'openai-completions',
    baseURL: 'https://api.z.ai/api/paas/v4',
    baseURLs: Object.freeze({
      'openai-completions': 'https://api.z.ai/api/paas/v4',
      'anthropic-messages': 'https://api.z.ai/api/anthropic',
    }),
    compat: Object.freeze({
      'openai-completions': Object.freeze({ thinkingFormat: 'zai', supportsReasoningEffort: true }),
    }),
    models: ZAI_API_MODELS,
  }),
  'zai-api-cn': Object.freeze({
    id: 'zai-api-cn',
    name: 'Zhipu (GLM) CN',
    api: 'openai-completions',
    baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    baseURLs: Object.freeze({
      'openai-completions': 'https://open.bigmodel.cn/api/paas/v4',
      'anthropic-messages': 'https://open.bigmodel.cn/api/anthropic',
    }),
    compat: Object.freeze({
      'openai-completions': Object.freeze({ thinkingFormat: 'zai', supportsReasoningEffort: true }),
    }),
    models: ZAI_API_MODELS,
  }),
  'kimi-coding-global': Object.freeze({
    id: 'kimi-coding-global',
    name: 'Kimi Code',
    api: 'openai-completions',
    baseURL: 'https://api.kimi.ai/coding/v1',
    baseURLs: Object.freeze({
      'openai-completions': 'https://api.kimi.ai/coding/v1',
      'anthropic-messages': 'https://api.kimi.ai/coding',
    }),
    compat: Object.freeze({
      'openai-completions': Object.freeze({ supportsReasoningEffort: true }),
    }),
    models: KIMI_CODE_MODELS,
  }),
  qwen: Object.freeze({
    id: 'qwen',
    name: 'Qwen (DashScope)',
    api: 'openai-completions',
    baseURL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    baseURLs: Object.freeze({
      'openai-completions': 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    }),
    compat: Object.freeze({
      'openai-completions': Object.freeze({ thinkingFormat: 'qwen', supportsReasoningEffort: true }),
    }),
    models: QWEN_API_MODELS,
  }),
  'qwen-cn': Object.freeze({
    id: 'qwen-cn',
    name: 'Qwen (DashScope) CN',
    api: 'openai-completions',
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    baseURLs: Object.freeze({
      'openai-completions': 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    }),
    compat: Object.freeze({
      'openai-completions': Object.freeze({ thinkingFormat: 'qwen', supportsReasoningEffort: true }),
    }),
    models: QWEN_API_MODELS,
  }),
  'volcengine-cn': Object.freeze({
    id: 'volcengine-cn',
    name: 'Volcengine Ark CN',
    api: 'openai-completions',
    baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
    baseURLs: Object.freeze({
      'openai-completions': 'https://ark.cn-beijing.volces.com/api/v3',
    }),
    models: VOLCENGINE_API_MODELS,
  }),
  'volcengine-coding-cn': Object.freeze({
    id: 'volcengine-coding-cn',
    name: 'Volcengine Ark Coding Plan CN',
    api: 'openai-completions',
    baseURL: 'https://ark.cn-beijing.volces.com/api/coding/v3',
    baseURLs: Object.freeze({
      'openai-completions': 'https://ark.cn-beijing.volces.com/api/coding/v3',
      'anthropic-messages': 'https://ark.cn-beijing.volces.com/api/coding',
    }),
    models: VOLCENGINE_CODING_MODELS,
  }),
  byteplus: Object.freeze({
    id: 'byteplus',
    name: 'BytePlus ModelArk',
    api: 'openai-completions',
    baseURL: 'https://ark.ap-southeast.bytepluses.com/api/v3',
    baseURLs: Object.freeze({
      'openai-completions': 'https://ark.ap-southeast.bytepluses.com/api/v3',
    }),
    models: BYTEPLUS_API_MODELS,
  }),
  'byteplus-coding': Object.freeze({
    id: 'byteplus-coding',
    name: 'BytePlus ModelArk Coding Plan',
    api: 'openai-completions',
    baseURL: 'https://ark.ap-southeast.bytepluses.com/api/coding/v3',
    baseURLs: Object.freeze({
      'openai-completions': 'https://ark.ap-southeast.bytepluses.com/api/coding/v3',
      'anthropic-messages': 'https://ark.ap-southeast.bytepluses.com/api/coding',
    }),
    models: BYTEPLUS_CODING_MODELS,
  }),
  siliconflow: Object.freeze({
    id: 'siliconflow',
    name: 'SiliconFlow',
    api: 'openai-completions',
    baseURL: 'https://api.siliconflow.com/v1',
    baseURLs: Object.freeze({
      'openai-completions': 'https://api.siliconflow.com/v1',
    }),
  }),
  'siliconflow-cn': Object.freeze({
    id: 'siliconflow-cn',
    name: 'SiliconFlow CN',
    api: 'openai-completions',
    baseURL: 'https://api.siliconflow.cn/v1',
    baseURLs: Object.freeze({
      'openai-completions': 'https://api.siliconflow.cn/v1',
    }),
  }),
})
