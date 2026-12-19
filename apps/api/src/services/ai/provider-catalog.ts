/**
 * The provider catalogue drives the "Add an AI model" UI for every user and for admins: one entry
 * per provider, with the stored kind, the fields to collect, a sensible default model, and a short
 * step-by-step setup guide. It is presentation + prefill only — the actual inference adapters live
 * in router.ts, and most entries reuse the universal OpenAI-compatible adapter.
 */
import type { TenantProviderKind } from './router';

export interface CatalogField {
  required: boolean;
  label: string;
  placeholder: string;
  prefill?: string;
}

export interface CatalogEntry {
  /** Catalogue id (shown in the picker). May differ from the stored kind. */
  id: string;
  kind: TenantProviderKind;
  label: string;
  group: 'local' | 'major' | 'gateway' | 'custom';
  /** Local inference — the router always tries these before any cloud key; no API key needed. */
  local?: boolean;
  needsKey: boolean;
  keyLabel?: string;
  keyUrl?: string;
  baseUrl?: CatalogField;
  modelPlaceholder: string;
  defaultModel?: string;
  vision?: boolean;
  blurb: string;
  steps: string[];
}

const OLLAMA_STEPS = [
  'Install Ollama from ollama.com and start it (`ollama serve`).',
  'Pull a model, e.g. `ollama pull llama3.1` (or qwen2.5, mistral, phi3…).',
  'Make the endpoint reachable from SanchalanOS. If the SanchalanOS server is not on this machine, expose Ollama with a Cloudflare Tunnel / reverse proxy, or use its LAN URL, and put that here.',
  'Set the Base URL to your Ollama endpoint ending in /v1 (default http://localhost:11434/v1) and the Model to the one you pulled.',
  'No API key is needed. Save — the router will use this before any cloud provider.',
];

export const PROVIDER_CATALOG: CatalogEntry[] = [
  // ───────────── local inference (tried first, no key) ─────────────
  {
    id: 'ollama', kind: 'ollama', label: 'Ollama (local)', group: 'local', local: true, needsKey: false,
    baseUrl: { required: false, label: 'Ollama URL', placeholder: 'http://localhost:11434/v1', prefill: 'http://localhost:11434/v1' },
    modelPlaceholder: 'llama3.1', defaultModel: 'llama3.1',
    blurb: 'Run open models on your own machine or server. Fastest, private, free.',
    steps: OLLAMA_STEPS,
  },
  {
    id: 'vllm', kind: 'openai_compatible', label: 'vLLM (local / self-hosted)', group: 'local', local: true, needsKey: false,
    baseUrl: { required: true, label: 'vLLM URL', placeholder: 'http://your-host:8000/v1' },
    modelPlaceholder: 'meta-llama/Llama-3.1-8B-Instruct',
    blurb: 'High-throughput self-hosted inference server with an OpenAI-compatible API.',
    steps: [
      'Run vLLM with the OpenAI server, e.g. `python -m vllm.entrypoints.openai.api_server --model <model>`.',
      'Make the host reachable from the SanchalanOS server (LAN URL or a tunnel).',
      'Set the Base URL to http://<host>:8000/v1 and the Model to the one you served.',
      'If you started vLLM with --api-key, paste that key; otherwise leave it blank.',
    ],
  },
  {
    id: 'localai', kind: 'openai_compatible', label: 'LocalAI (local)', group: 'local', local: true, needsKey: false,
    baseUrl: { required: true, label: 'LocalAI URL', placeholder: 'http://localhost:8080/v1' },
    modelPlaceholder: 'gpt-4', blurb: 'Drop-in local OpenAI replacement for GGUF / llama.cpp models.',
    steps: ['Install and run LocalAI (docker or binary).', 'Load a model into LocalAI.', 'Set the Base URL to http://<host>:8080/v1 and the Model name LocalAI exposes.', 'No key needed unless you configured one.'],
  },
  {
    id: 'lmstudio', kind: 'openai_compatible', label: 'LM Studio (local)', group: 'local', local: true, needsKey: false,
    baseUrl: { required: true, label: 'LM Studio URL', placeholder: 'http://localhost:1234/v1' },
    modelPlaceholder: 'local-model', blurb: 'Run models from a desktop app with a local OpenAI server.',
    steps: ['In LM Studio, download a model and open the "Local Server" tab.', 'Start the server (default port 1234).', 'Expose it to the SanchalanOS server if it runs elsewhere.', 'Set the Base URL to http://<host>:1234/v1.'],
  },

  // ───────────── major clouds ─────────────
  {
    id: 'openai', kind: 'openai', label: 'OpenAI', group: 'major', needsKey: true, keyUrl: 'https://platform.openai.com/api-keys',
    baseUrl: { required: false, label: 'Base URL (optional)', placeholder: 'https://api.openai.com/v1' },
    modelPlaceholder: 'gpt-4.1-mini', defaultModel: 'gpt-4.1-mini', vision: true,
    blurb: 'GPT-4.1 / o-series models.',
    steps: ['Sign in at platform.openai.com and open API keys.', 'Create a new secret key and copy it.', 'Choose a model (gpt-4.1-mini is a good default).', 'Paste the key below and Save.'],
  },
  {
    id: 'anthropic', kind: 'anthropic', label: 'Anthropic (Claude)', group: 'major', needsKey: true, keyUrl: 'https://console.anthropic.com/settings/keys',
    modelPlaceholder: 'claude-haiku-5-5', defaultModel: 'claude-haiku-5-5', vision: true,
    blurb: 'Claude models.',
    steps: ['Sign in at console.anthropic.com → Settings → API keys.', 'Create a key and copy it.', 'Pick a model (e.g. claude-haiku-5-5 for speed, a Sonnet/Opus for depth).', 'Paste the key and Save.'],
  },
  {
    id: 'google', kind: 'gemini', label: 'Google (Gemini / GCP)', group: 'major', needsKey: true, keyUrl: 'https://aistudio.google.com/apikey',
    modelPlaceholder: 'gemini-2.5-flash', defaultModel: 'gemini-2.5-flash', vision: true,
    blurb: 'Gemini models via Google AI Studio or Google Cloud.',
    steps: ['Get an API key at aistudio.google.com/apikey (or from a GCP project with the Generative Language API enabled).', 'Copy the key.', 'Pick a model (gemini-2.5-flash or -pro).', 'Paste the key and Save.'],
  },
  {
    id: 'azure', kind: 'azure', label: 'Azure OpenAI', group: 'major', needsKey: true, keyLabel: 'Azure API key',
    baseUrl: { required: true, label: 'Resource endpoint', placeholder: 'https://<resource>.openai.azure.com' },
    modelPlaceholder: 'your-deployment-name', vision: true,
    blurb: 'OpenAI models hosted in your Azure tenancy.',
    steps: ['In the Azure portal, open your Azure OpenAI resource → Keys and Endpoint.', 'Copy the endpoint (https://<resource>.openai.azure.com) into Resource endpoint.', 'Create a deployment and put its deployment name in the Model field.', 'Copy a key and Save.'],
  },
  {
    id: 'aws_bedrock', kind: 'openai_compatible', label: 'AWS Bedrock (via gateway)', group: 'major', needsKey: true, keyLabel: 'Gateway API key',
    baseUrl: { required: true, label: 'Gateway base URL', placeholder: 'https://<your-gateway>/v1' },
    modelPlaceholder: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
    blurb: 'Bedrock models through an OpenAI-compatible gateway (SigV4 is handled by the gateway).',
    steps: [
      'Bedrock uses AWS SigV4 signing, so put a small OpenAI-compatible gateway in front of it — e.g. LiteLLM proxy or the AWS "Bedrock Access Gateway".',
      'Deploy the gateway with your AWS credentials and the Bedrock region enabled.',
      'Set the Base URL to the gateway, ending in /v1, and the Model to a Bedrock model id.',
      'Paste the gateway key and Save.',
    ],
  },
  {
    id: 'cloudflare', kind: 'cloudflare', label: 'Cloudflare Workers AI', group: 'major', needsKey: true, keyLabel: 'API token',
    baseUrl: { required: true, label: 'Account ID', placeholder: '023e105f4ecef8ad9ca31a8372d0c353' },
    modelPlaceholder: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', defaultModel: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    blurb: 'Open models on Cloudflare’s edge, on your own account.',
    steps: ['In the Cloudflare dashboard, copy your Account ID (Workers & Pages → Overview) into the Account ID field.', 'Create an API token with the "Workers AI" permission.', 'Pick a model id (starts with @cf/…).', 'Paste the token and Save.'],
  },
  {
    id: 'huggingface', kind: 'huggingface', label: 'Hugging Face', group: 'major', needsKey: true, keyUrl: 'https://huggingface.co/settings/tokens',
    baseUrl: { required: false, label: 'Router URL (optional)', placeholder: 'https://router.huggingface.co/v1', prefill: 'https://router.huggingface.co/v1' },
    modelPlaceholder: 'meta-llama/Llama-3.1-8B-Instruct', defaultModel: 'meta-llama/Llama-3.1-8B-Instruct', vision: true,
    blurb: 'Thousands of open models through the Hugging Face inference router.',
    steps: ['Create a token at huggingface.co/settings/tokens (read access is enough).', 'Pick a model repo id, e.g. meta-llama/Llama-3.1-8B-Instruct.', 'Leave the router URL as the default.', 'Paste the token and Save.'],
  },

  // ───────────── gateways & other API-compatible clouds ─────────────
  {
    id: 'groq', kind: 'groq', label: 'Groq', group: 'gateway', needsKey: true, keyUrl: 'https://console.groq.com/keys',
    modelPlaceholder: 'llama-3.3-70b-versatile', defaultModel: 'llama-3.3-70b-versatile',
    blurb: 'Very fast inference of open models.',
    steps: ['Create a key at console.groq.com/keys.', 'Pick a model (llama-3.3-70b-versatile).', 'Paste the key and Save.'],
  },
  {
    id: 'openrouter', kind: 'openrouter', label: 'OpenRouter', group: 'gateway', needsKey: true, keyUrl: 'https://openrouter.ai/keys',
    modelPlaceholder: 'openrouter/auto', defaultModel: 'openrouter/auto',
    blurb: 'One key, hundreds of models across providers.',
    steps: ['Create a key at openrouter.ai/keys.', 'Choose a model slug (or openrouter/auto to let it pick).', 'Paste the key and Save.'],
  },
  {
    id: 'mistral', kind: 'openai_compatible', label: 'Mistral AI', group: 'gateway', needsKey: true, keyUrl: 'https://console.mistral.ai/api-keys',
    baseUrl: { required: false, label: 'Base URL', placeholder: 'https://api.mistral.ai/v1', prefill: 'https://api.mistral.ai/v1' },
    modelPlaceholder: 'mistral-large-latest',
    blurb: 'Mistral and Mixtral models.',
    steps: ['Create a key at console.mistral.ai.', 'Pick a model (mistral-large-latest).', 'Paste the key and Save.'],
  },
  {
    id: 'deepseek', kind: 'openai_compatible', label: 'DeepSeek', group: 'gateway', needsKey: true, keyUrl: 'https://platform.deepseek.com/api_keys',
    baseUrl: { required: false, label: 'Base URL', placeholder: 'https://api.deepseek.com/v1', prefill: 'https://api.deepseek.com/v1' },
    modelPlaceholder: 'deepseek-chat',
    blurb: 'DeepSeek-V3 / R1 reasoning models.',
    steps: ['Create a key at platform.deepseek.com.', 'Pick deepseek-chat or deepseek-reasoner.', 'Paste the key and Save.'],
  },
  {
    id: 'together', kind: 'openai_compatible', label: 'Together AI', group: 'gateway', needsKey: true, keyUrl: 'https://api.together.ai/settings/api-keys',
    baseUrl: { required: false, label: 'Base URL', placeholder: 'https://api.together.xyz/v1', prefill: 'https://api.together.xyz/v1' },
    modelPlaceholder: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    blurb: 'A large catalogue of open models.',
    steps: ['Create a key at api.together.ai.', 'Pick a model id.', 'Paste the key and Save.'],
  },
  {
    id: 'fireworks', kind: 'openai_compatible', label: 'Fireworks AI', group: 'gateway', needsKey: true, keyUrl: 'https://fireworks.ai/account/api-keys',
    baseUrl: { required: false, label: 'Base URL', placeholder: 'https://api.fireworks.ai/inference/v1', prefill: 'https://api.fireworks.ai/inference/v1' },
    modelPlaceholder: 'accounts/fireworks/models/llama-v3p3-70b-instruct',
    blurb: 'Fast open-model inference.',
    steps: ['Create a key at fireworks.ai.', 'Pick a model path (accounts/fireworks/models/…).', 'Paste the key and Save.'],
  },
  {
    id: 'perplexity', kind: 'openai_compatible', label: 'Perplexity', group: 'gateway', needsKey: true, keyUrl: 'https://www.perplexity.ai/settings/api',
    baseUrl: { required: false, label: 'Base URL', placeholder: 'https://api.perplexity.ai', prefill: 'https://api.perplexity.ai' },
    modelPlaceholder: 'sonar',
    blurb: 'Sonar models with built-in web grounding.',
    steps: ['Create a key in Perplexity API settings.', 'Pick a model (sonar / sonar-pro).', 'Paste the key and Save.'],
  },
  {
    id: 'xai', kind: 'openai_compatible', label: 'xAI (Grok)', group: 'gateway', needsKey: true, keyUrl: 'https://console.x.ai',
    baseUrl: { required: false, label: 'Base URL', placeholder: 'https://api.x.ai/v1', prefill: 'https://api.x.ai/v1' },
    modelPlaceholder: 'grok-2-latest',
    blurb: 'Grok models.',
    steps: ['Create a key at console.x.ai.', 'Pick a model (grok-2-latest).', 'Paste the key and Save.'],
  },
  {
    id: 'deepinfra', kind: 'openai_compatible', label: 'DeepInfra', group: 'gateway', needsKey: true, keyUrl: 'https://deepinfra.com/dash/api_keys',
    baseUrl: { required: false, label: 'Base URL', placeholder: 'https://api.deepinfra.com/v1/openai', prefill: 'https://api.deepinfra.com/v1/openai' },
    modelPlaceholder: 'meta-llama/Llama-3.3-70B-Instruct',
    blurb: 'Open models, pay per token.',
    steps: ['Create a key at deepinfra.com.', 'Pick a model id.', 'Paste the key and Save.'],
  },

  // ───────────── custom ─────────────
  {
    id: 'custom', kind: 'openai_compatible', label: 'Custom (OpenAI-compatible)', group: 'custom', needsKey: true,
    baseUrl: { required: true, label: 'Base URL', placeholder: 'https://your-endpoint/v1' },
    modelPlaceholder: 'model-name',
    blurb: 'Any server or gateway that speaks the OpenAI /v1/chat/completions API. Tick “Local model” if it runs on your own machine or network.',
    steps: ['Get the endpoint URL (ending in /v1) from your provider or self-hosted server.', 'Enter the exact model name it expects.', 'Tick “Local model” if the URL is a localhost / LAN address.', 'Paste the API key if the endpoint needs one, then Save.'],
  },
];

export function providerCatalog() {
  return PROVIDER_CATALOG;
}
