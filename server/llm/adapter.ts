import { z } from 'zod'
import type {
  BriefingEdition,
  LlmConfig,
  LlmModelListResponse,
  LlmModelOption,
  LlmProviderType,
  StoryCluster,
  Topic,
} from '../../shared/types.ts'
import type { AppDatabase } from '../db/database.ts'

const LlmBriefingResponseSchema = z.object({
  overview: z.string(),
  selected: z.array(
    z.object({
      id: z.string(),
      scoreBoost: z.number().min(-30).max(30).optional(),
      takeaway: z.string(),
      whyItMatters: z.string(),
    })
  ),
})

export function isLlmConfigured(cfg: LlmConfig): boolean {
  if (!cfg || cfg.provider === 'none') return false
  if (cfg.provider === 'ollama') return true
  return Boolean(cfg.apiKey && cfg.apiKey.trim().length > 5)
}

export const CHEAPER_INFERENCE_BASE_URL = 'https://api.cheaperinference.com/v1'
export const PERPLEXITY_BASE_URL = 'https://api.perplexity.ai'

export const DEFAULT_SEARCH_MODELS: Record<LlmProviderType, string> = {
  none: '',
  openrouter: 'google/gemini-2.5-flash:online',
  perplexity: 'sonar-pro',
  gemini: 'gemini-flash-latest',
  openai: 'gpt-4o-mini',
  anthropic: 'claude-3-5-haiku-latest',
  cheaperinference: 'gemini-flash-latest',
  ollama: 'llama3.2',
}

export const CURATED_LLM_MODELS: Record<LlmProviderType, LlmModelOption[]> = {
  none: [],
  openrouter: [
    {
      id: 'google/gemini-2.5-flash:online',
      label: 'google/gemini-2.5-flash:online',
      description: 'Fast, low-cost live web search',
      supportsWebSearch: true,
      recommended: true,
    },
    {
      id: 'perplexity/sonar-pro',
      label: 'perplexity/sonar-pro',
      description: 'Native Perplexity deep search via OpenRouter',
      supportsWebSearch: true,
    },
    {
      id: 'perplexity/sonar-deep-research',
      label: 'perplexity/sonar-deep-research',
      description: 'Multi-query deep web research',
      supportsWebSearch: true,
    },
    {
      id: 'anthropic/claude-sonnet-4.5:online',
      label: 'anthropic/claude-sonnet-4.5:online',
      description: 'High-nuance source vetting with live search',
      supportsWebSearch: true,
    },
    {
      id: 'openai/gpt-4.1-mini:online',
      label: 'openai/gpt-4.1-mini:online',
      description: 'Balanced speed and accuracy',
      supportsWebSearch: true,
    },
  ],
  gemini: [
    {
      id: 'gemini-flash-latest',
      label: 'gemini-flash-latest',
      description: 'Fast, economical Gemini Flash with Google Search grounding',
      supportsWebSearch: true,
      recommended: true,
    },
    {
      id: 'gemini-helium',
      label: 'gemini-helium',
      description: 'High-efficiency Gemini Helium model',
      supportsWebSearch: true,
    },
    {
      id: 'gemini-pro-latest',
      label: 'gemini-pro-latest',
      description: 'Stronger reasoning for specialized research fields',
      supportsWebSearch: true,
    },
    {
      id: 'gemini-2.5-pro',
      label: 'gemini-2.5-pro',
      description: 'Deep synthesis & Google Search grounding',
      supportsWebSearch: true,
    },
    {
      id: 'gemini-2.5-flash-lite',
      label: 'gemini-2.5-flash-lite',
      description: 'Ultra-fast, lowest cost',
      supportsWebSearch: true,
    },
  ],
  perplexity: [
    {
      id: 'sonar-pro',
      label: 'sonar-pro',
      description: 'Deep citations & broad live web coverage',
      supportsWebSearch: true,
      recommended: true,
    },
    {
      id: 'sonar-deep-research',
      label: 'sonar-deep-research',
      description: 'Exhaustive multi-step web search',
      supportsWebSearch: true,
    },
    {
      id: 'sonar',
      label: 'sonar',
      description: 'Fastest & lowest-cost live web search',
      supportsWebSearch: true,
    },
    {
      id: 'sonar-reasoning-pro',
      label: 'sonar-reasoning-pro',
      description: 'Chain-of-thought web search',
      supportsWebSearch: true,
    },
  ],
  openai: [
    {
      id: 'gpt-4o-mini',
      label: 'gpt-4o-mini',
      description: 'Fast & economical Responses Web Search',
      supportsWebSearch: true,
      recommended: true,
    },
    {
      id: 'gpt-4.1-mini',
      label: 'gpt-4.1-mini',
      description: 'Balanced accuracy & web search',
      supportsWebSearch: true,
    },
    {
      id: 'gpt-4.1',
      label: 'gpt-4.1',
      description: 'Strongest general reasoning with web search',
      supportsWebSearch: true,
    },
    {
      id: 'gpt-4o',
      label: 'gpt-4o',
      description: 'High-capability Responses Web Search',
      supportsWebSearch: true,
    },
  ],
  anthropic: [
    {
      id: 'claude-3-5-haiku-latest',
      label: 'claude-3-5-haiku-latest',
      description: 'Fast & economical web search tool',
      supportsWebSearch: true,
      recommended: true,
    },
    {
      id: 'claude-sonnet-4-5',
      label: 'claude-sonnet-4-5',
      description: 'Strong epistemic critique & web search',
      supportsWebSearch: true,
    },
    {
      id: 'claude-opus-4-1',
      label: 'claude-opus-4-1',
      description: 'Maximum depth for niche domains',
      supportsWebSearch: true,
    },
  ],
  ollama: [
    {
      id: 'llama3.2',
      label: 'llama3.2',
      description: 'Local Ollama model',
      supportsWebSearch: false,
      recommended: true,
    },
    {
      id: 'qwen2.5:14b',
      label: 'qwen2.5:14b',
      description: 'Strong local structured JSON output',
      supportsWebSearch: false,
    },
    {
      id: 'gemma3',
      label: 'gemma3',
      description: 'Local Gemma 3 model',
      supportsWebSearch: false,
    },
  ],
  cheaperinference: [
    {
      id: 'gemini-flash-latest',
      label: 'gemini-flash-latest',
      description: 'Default custom OpenAI-compatible model',
      supportsWebSearch: false,
      recommended: true,
    },
    {
      id: 'gpt-4o-mini',
      label: 'gpt-4o-mini',
      description: 'OpenAI-compatible fast model',
      supportsWebSearch: false,
    },
  ],
}

export function providerSupportsWebSearch(provider: LlmProviderType): boolean {
  return (
    provider === 'openrouter' ||
    provider === 'perplexity' ||
    provider === 'gemini' ||
    provider === 'openai' ||
    provider === 'anthropic'
  )
}

const NON_CHAT_MODEL_RE =
  /(embed|embedding|imagen|-image\b|veo|whisper|tts|dall-e|moderation|sora|audio|realtime|transcribe|babbage|davinci|aqa|robotics|computer-use|lyria|nano-banana)/i

function mergeModelOptions(
  presets: LlmModelOption[],
  live: LlmModelOption[],
  maxTotal = 80
): LlmModelOption[] {
  const seen = new Set<string>()
  const merged: LlmModelOption[] = []
  for (const m of presets) {
    const id = m.id.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    merged.push(m)
  }
  for (const m of live) {
    const id = m.id.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    merged.push(m)
    if (merged.length >= maxTotal) break
  }
  return merged
}

export async function listAvailableLlmModels(
  cfg: LlmConfig,
  opts?: { timeoutMs?: number }
): Promise<LlmModelListResponse> {
  const provider = cfg.provider
  const presets = CURATED_LLM_MODELS[provider] ?? []
  if (provider === 'none') {
    return { provider, models: [], source: 'preset', warning: null }
  }

  // Perplexity does not expose a live /models discovery endpoint
  if (provider === 'perplexity') {
    return {
      provider,
      models: presets,
      source: 'preset',
      warning: null,
    }
  }

  const hasKey = Boolean(cfg.apiKey && cfg.apiKey.trim().length > 5)
  if (!hasKey && provider !== 'ollama' && provider !== 'openrouter') {
    return {
      provider,
      models: presets,
      source: 'preset',
      warning: 'Enter an API key to load live models from your account.',
    }
  }

  const timeout = AbortSignal.timeout(opts?.timeoutMs ?? 8000)

  try {
    if (provider === 'ollama') {
      const base = (cfg.baseUrl?.trim() || 'http://127.0.0.1:11434').replace(
        /\/+$/,
        ''
      )
      const res = await fetch(`${base}/api/tags`, { signal: timeout })
      if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`)
      const data = (await res.json()) as {
        models?: Array<{ name?: string; details?: { parameter_size?: string } }>
      }
      const live: LlmModelOption[] = (data.models ?? [])
        .map((m) => m.name?.trim() ?? '')
        .filter((id) => Boolean(id) && !NON_CHAT_MODEL_RE.test(id))
        .map((id) => ({
          id,
          label: id,
          description: 'Installed in local Ollama',
          supportsWebSearch: false,
        }))
      return {
        provider,
        models: live.length > 0 ? live : presets,
        source: live.length > 0 ? 'live' : 'preset',
        warning:
          live.length === 0
            ? 'No local Ollama models returned; showing defaults.'
            : null,
      }
    }

    if (provider === 'gemini') {
      const rawBase = (
        cfg.baseUrl?.trim() || 'https://generativelanguage.googleapis.com/v1beta'
      )
        .replace(/\/openai\/?$/i, '')
        .replace(/\/+$/, '')

      let live: LlmModelOption[] = []
      const nativeRes = await fetch(`${rawBase}/models?pageSize=100`, {
        headers: { 'x-goog-api-key': cfg.apiKey.trim() },
        signal: timeout,
      })

      if (nativeRes.ok) {
        const data = (await nativeRes.json()) as {
          models?: Array<{
            name?: string
            displayName?: string
            supportedGenerationMethods?: string[]
          }>
        }
        live = (data.models ?? [])
          .filter(
            (m) =>
              !m.supportedGenerationMethods ||
              m.supportedGenerationMethods.includes('generateContent')
          )
          .map((m) => {
            const id = (m.name ?? '').replace(/^models\//, '').trim()
            return {
              id,
              label: id,
              description: m.displayName?.trim() || undefined,
              supportsWebSearch: true,
            }
          })
          .filter(
            (m) =>
              Boolean(m.id) &&
              m.id.startsWith('gemini-') &&
              !NON_CHAT_MODEL_RE.test(m.id)
          )
      } else {
        // Fallback for OpenAI-compatible Gemini proxies using Authorization: Bearer
        const compatRes = await fetch(`${rawBase}/openai/models`, {
          headers: { Authorization: `Bearer ${cfg.apiKey.trim()}` },
          signal: timeout,
        })
        if (!compatRes.ok) {
          throw new Error(`Gemini models HTTP ${nativeRes.status}`)
        }
        const data = (await compatRes.json()) as {
          data?: Array<{ id?: string }>
        }
        live = (data.data ?? [])
          .map((m) => (m.id ?? '').replace(/^models\//, '').trim())
          .filter(
            (id) =>
              Boolean(id) &&
              id.startsWith('gemini-') &&
              !NON_CHAT_MODEL_RE.test(id)
          )
          .map((id) => ({
            id,
            label: id,
            supportsWebSearch: true,
          }))
      }

      live.sort((a, b) => a.id.localeCompare(b.id))
      return {
        provider,
        models: mergeModelOptions(presets, live),
        source: live.length > 0 ? 'live' : 'preset',
        warning: null,
      }
    }

    if (provider === 'anthropic') {
      const res = await fetch('https://api.anthropic.com/v1/models', {
        headers: {
          'x-api-key': cfg.apiKey.trim(),
          'anthropic-version': '2023-06-01',
        },
        signal: timeout,
      })
      if (!res.ok) throw new Error(`Anthropic models HTTP ${res.status}`)
      const data = (await res.json()) as {
        data?: Array<{ id?: string; display_name?: string }>
      }
      const live: LlmModelOption[] = (data.data ?? [])
        .map((m) => ({
          id: (m.id ?? '').trim(),
          label: (m.id ?? '').trim(),
          description: m.display_name?.trim() || undefined,
          supportsWebSearch: true,
        }))
        .filter((m) => Boolean(m.id) && !NON_CHAT_MODEL_RE.test(m.id))
      return {
        provider,
        models: mergeModelOptions(presets, live),
        source: live.length > 0 ? 'live' : 'preset',
        warning: null,
      }
    }

    // OpenRouter, OpenAI, or Custom OpenAI-Compatible endpoint
    const base =
      provider === 'openrouter'
        ? (cfg.baseUrl?.trim() || 'https://openrouter.ai/api/v1').replace(
            /\/+$/,
            ''
          )
        : provider === 'openai'
        ? (cfg.baseUrl?.trim() || 'https://api.openai.com/v1').replace(
            /\/+$/,
            ''
          )
        : (cfg.baseUrl?.trim() || CHEAPER_INFERENCE_BASE_URL).replace(
            /\/+$/,
            ''
          )

    const headers: Record<string, string> = {}
    if (hasKey) headers.Authorization = `Bearer ${cfg.apiKey.trim()}`

    const res = await fetch(`${base}/models`, { headers, signal: timeout })
    if (!res.ok) throw new Error(`${provider} models HTTP ${res.status}`)
    const data = (await res.json()) as {
      data?: Array<{ id?: string; name?: string }>
    }
    const rawIds = (data.data ?? [])
      .map((m) => ({
        id: (m.id ?? '').trim(),
        name: m.name?.trim(),
      }))
      .filter((m) => Boolean(m.id) && !NON_CHAT_MODEL_RE.test(m.id))

    const filtered =
      provider === 'openai'
        ? rawIds.filter((m) => /^(gpt-|o[134]|chatgpt-)/i.test(m.id))
        : rawIds

    const live: LlmModelOption[] = filtered
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((m) => ({
        id: m.id,
        label: m.id,
        description: m.name && m.name !== m.id ? m.name : undefined,
        supportsWebSearch: providerSupportsWebSearch(provider),
      }))

    return {
      provider,
      models: mergeModelOptions(presets, live, 100),
      source: live.length > 0 ? 'live' : 'preset',
      warning: null,
    }
  } catch (err) {
    return {
      provider,
      models: presets,
      source: 'preset',
      warning: `Showing preset models (${
        err instanceof Error ? err.message : 'live model list unavailable'
      }). You can still type any model ID directly.`,
    }
  }
}

export interface WebSearchCallResult {
  text: string
  usedWebSearch: boolean
  model: string
  citations: string[]
}

export interface BuiltWebSearchRequest {
  endpoint: string
  headers: Record<string, string>
  body: Record<string, unknown>
  model: string
  usedWebSearch: boolean
  parser: 'openai_chat' | 'gemini_native' | 'openai_responses' | 'anthropic'
}

export function buildWebSearchRequest(
  cfg: LlmConfig,
  systemPrompt: string,
  userPrompt: string,
  opts?: { maxTokens?: number }
): BuiltWebSearchRequest {
  // Generous output budget so reasoning/thinking models (e.g. Gemini 3 Flash) never truncate JSON
  const maxTokens = opts?.maxTokens ?? 16384
  const wantSearch =
    cfg.webSearchEnabled !== false && providerSupportsWebSearch(cfg.provider)

  if (cfg.provider === 'perplexity') {
    const base = (cfg.baseUrl?.trim() || PERPLEXITY_BASE_URL).replace(/\/+$/, '')
    const model = cfg.model?.trim() || DEFAULT_SEARCH_MODELS.perplexity
    return {
      endpoint: `${base}/chat/completions`,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: {
        model,
        temperature: 0.2,
        max_tokens: maxTokens,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      },
      model,
      usedWebSearch: wantSearch,
      parser: 'openai_chat',
    }
  }

  if (cfg.provider === 'openrouter') {
    const base = (
      cfg.baseUrl?.trim() || 'https://openrouter.ai/api/v1'
    ).replace(/\/+$/, '')
    let model = cfg.model?.trim() || DEFAULT_SEARCH_MODELS.openrouter
    if (
      wantSearch &&
      !model.endsWith(':online') &&
      !model.startsWith('perplexity/')
    ) {
      model = `${model}:online`
    }
    return {
      endpoint: `${base}/chat/completions`,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: {
        model,
        temperature: 0.2,
        max_tokens: maxTokens,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      },
      model,
      usedWebSearch: wantSearch,
      parser: 'openai_chat',
    }
  }

  if (cfg.provider === 'gemini' && wantSearch) {
    const model = (cfg.model?.trim() || DEFAULT_SEARCH_MODELS.gemini).replace(
      /^models\//,
      ''
    )
    const rawBase = (
      cfg.baseUrl?.trim() || 'https://generativelanguage.googleapis.com/v1beta'
    )
      .replace(/\/openai\/?$/i, '')
      .replace(/\/+$/, '')
    return {
      endpoint: `${rawBase}/models/${encodeURIComponent(model)}:generateContent`,
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': cfg.apiKey,
      },
      body: {
        systemInstruction: {
          parts: [{ text: systemPrompt }],
        },
        contents: [
          {
            role: 'user',
            parts: [{ text: userPrompt }],
          },
        ],
        tools: [{ google_search: {} }],
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: maxTokens,
        },
      },
      model,
      usedWebSearch: true,
      parser: 'gemini_native',
    }
  }

  if (cfg.provider === 'openai' && wantSearch) {
    const base = (cfg.baseUrl?.trim() || 'https://api.openai.com/v1').replace(
      /\/+$/,
      ''
    )
    const model = cfg.model?.trim() || DEFAULT_SEARCH_MODELS.openai
    return {
      endpoint: `${base}/responses`,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: {
        model,
        instructions: systemPrompt,
        input: userPrompt,
        tools: [{ type: 'web_search_preview' }],
        temperature: 0.2,
        max_output_tokens: maxTokens,
      },
      model,
      usedWebSearch: true,
      parser: 'openai_responses',
    }
  }

  if (cfg.provider === 'anthropic') {
    const model = cfg.model?.trim() || DEFAULT_SEARCH_MODELS.anthropic
    const body: Record<string, unknown> = {
      model,
      max_tokens: Math.min(maxTokens, 8192),
      temperature: 0.2,
      system: `${systemPrompt}\nRespond ONLY with valid JSON.`,
      messages: [{ role: 'user', content: userPrompt }],
    }
    if (wantSearch) {
      body.tools = [
        {
          type: 'web_search_20250305',
          name: 'web_search',
          max_uses: 5,
        },
      ]
    }
    return {
      endpoint: 'https://api.anthropic.com/v1/messages',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': cfg.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body,
      model,
      usedWebSearch: wantSearch,
      parser: 'anthropic',
    }
  }

  // Fallback OpenAI-compatible path (ollama, cheaperinference, or search explicitly disabled)
  let base = (cfg.baseUrl?.trim() || CHEAPER_INFERENCE_BASE_URL).replace(
    /\/+$/,
    ''
  )
  let model = cfg.model?.trim() || DEFAULT_SEARCH_MODELS.gemini
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  }
  const extraBody: Record<string, unknown> = {}
  if (cfg.provider === 'ollama') {
    base = `${(cfg.baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '')}/v1`
    model = cfg.model?.trim() || 'llama3.2'
  } else if (cfg.provider === 'gemini') {
    base = (
      cfg.baseUrl?.trim() ||
      'https://generativelanguage.googleapis.com/v1beta/openai'
    ).replace(/\/+$/, '')
    model = cfg.model?.trim() || DEFAULT_SEARCH_MODELS.gemini
    headers.Authorization = `Bearer ${cfg.apiKey}`
    extraBody.reasoning_effort = 'low'
  } else if (cfg.provider === 'openai') {
    base = (cfg.baseUrl?.trim() || 'https://api.openai.com/v1').replace(
      /\/+$/,
      ''
    )
    model = cfg.model?.trim() || 'gpt-4o-mini'
    headers.Authorization = `Bearer ${cfg.apiKey}`
  } else {
    headers.Authorization = `Bearer ${cfg.apiKey}`
  }

  return {
    endpoint: `${base}/chat/completions`,
    headers,
    body: {
      model,
      temperature: 0.2,
      max_tokens: maxTokens,
      response_format: { type: 'json_object' },
      ...extraBody,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    },
    model,
    usedWebSearch: false,
    parser: 'openai_chat',
  }
}

export async function callLlmWithWebSearch(
  cfg: LlmConfig,
  systemPrompt: string,
  userPrompt: string,
  opts?: { timeoutMs?: number; maxTokens?: number }
): Promise<WebSearchCallResult> {
  const req = buildWebSearchRequest(cfg, systemPrompt, userPrompt, opts)
  const timeout = AbortSignal.timeout(opts?.timeoutMs ?? 60000)
  const res = await fetch(req.endpoint, {
    method: 'POST',
    headers: req.headers,
    body: JSON.stringify(req.body),
    signal: timeout,
  })
  if (!res.ok) {
    const errSnippet = (await res.text().catch(() => '')).slice(0, 220)
    throw new Error(
      `${cfg.provider} HTTP ${res.status}${errSnippet ? `: ${errSnippet}` : ''}`
    )
  }

  const data = (await res.json()) as Record<string, unknown>
  const citations = new Set<string>()

  if (req.parser === 'gemini_native') {
    const candidates = Array.isArray(data.candidates)
      ? (data.candidates as Array<Record<string, unknown>>)
      : []
    const first = candidates[0] ?? {}
    const content = (first.content ?? {}) as {
      parts?: Array<{ text?: string }>
    }
    const text = (content.parts ?? [])
      .map((p) => p.text ?? '')
      .join('\n')
      .trim()
    const gm = (first.groundingMetadata ?? {}) as {
      groundingChunks?: Array<{ web?: { uri?: string } }>
    }
    for (const chunk of gm.groundingChunks ?? []) {
      if (chunk.web?.uri) citations.add(chunk.web.uri)
    }
    return {
      text: text || '{}',
      usedWebSearch: req.usedWebSearch,
      model: req.model,
      citations: Array.from(citations),
    }
  }

  if (req.parser === 'openai_responses') {
    let text = typeof data.output_text === 'string' ? data.output_text : ''
    const output = Array.isArray(data.output)
      ? (data.output as Array<Record<string, unknown>>)
      : []
    for (const block of output) {
      const content = Array.isArray(block.content)
        ? (block.content as Array<Record<string, unknown>>)
        : []
      for (const part of content) {
        if (!text && typeof part.text === 'string') {
          text += part.text
        }
        const anns = Array.isArray(part.annotations)
          ? (part.annotations as Array<{ url?: string }>)
          : []
        for (const a of anns) {
          if (a.url) citations.add(a.url)
        }
      }
    }
    return {
      text: text.trim() || '{}',
      usedWebSearch: req.usedWebSearch,
      model: req.model,
      citations: Array.from(citations),
    }
  }

  if (req.parser === 'anthropic') {
    const blocks = Array.isArray(data.content)
      ? (data.content as Array<Record<string, unknown>>)
      : []
    const textParts: string[] = []
    for (const b of blocks) {
      if (b.type === 'text' && typeof b.text === 'string') {
        textParts.push(b.text)
      }
      const cits = Array.isArray(b.citations)
        ? (b.citations as Array<{ url?: string }>)
        : []
      for (const c of cits) {
        if (c.url) citations.add(c.url)
      }
    }
    return {
      text: textParts.join('\n').trim() || '{}',
      usedWebSearch: req.usedWebSearch,
      model: req.model,
      citations: Array.from(citations),
    }
  }

  // OpenAI-compatible chat completions (OpenRouter :online, Perplexity, Ollama, etc.)
  const choices = Array.isArray(data.choices)
    ? (data.choices as Array<{
        finish_reason?: string
        message?: {
          content?: string
          annotations?: Array<{ url_citation?: { url?: string }; url?: string }>
        }
      }>)
    : []
  const choice = choices[0]
  const msg = choice?.message
  if (Array.isArray(data.citations)) {
    for (const u of data.citations) {
      if (typeof u === 'string') citations.add(u)
    }
  }
  for (const a of msg?.annotations ?? []) {
    const u = a.url_citation?.url ?? a.url
    if (u) citations.add(u)
  }

  const content = (msg?.content ?? '').trim()
  if (!content) {
    throw new Error(
      `${cfg.provider} (${req.model}) returned an empty response${
        choice?.finish_reason ? ` (finish_reason: ${choice.finish_reason})` : ''
      }. Try increasing token budget or selecting a different model.`
    )
  }

  return {
    text: content,
    usedWebSearch: req.usedWebSearch,
    model: req.model,
    citations: Array.from(citations),
  }
}

export async function callLlmJson(
  cfg: LlmConfig,
  systemPrompt: string,
  userPrompt: string
): Promise<string> {
  const timeout = AbortSignal.timeout(28000)

  if (cfg.provider === 'anthropic') {
    const model = cfg.model || 'claude-3-5-haiku-latest'
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': cfg.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 2500,
        temperature: 0.2,
        system: `${systemPrompt}\nRespond ONLY with valid JSON.`,
        messages: [{ role: 'user', content: userPrompt }],
      }),
      signal: timeout,
    })
    if (!res.ok) throw new Error(`Anthropic HTTP ${res.status}`)
    const data = (await res.json()) as {
      content?: Array<{ text?: string }>
    }
    return data.content?.[0]?.text ?? '{}'
  }

  // OpenAI, Gemini, OpenRouter, Perplexity, Ollama, or CheaperInference (OpenAI-compatible)
  let endpoint = `${CHEAPER_INFERENCE_BASE_URL}/chat/completions`
  let model = cfg.model || 'gemini-flash-latest'
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  }

  if (cfg.provider === 'openrouter') {
    const base = (cfg.baseUrl?.trim() || 'https://openrouter.ai/api/v1').replace(/\/+$/, '')
    endpoint = `${base}/chat/completions`
    model = cfg.model || 'google/gemini-2.5-flash'
    headers.Authorization = `Bearer ${cfg.apiKey}`
  } else if (cfg.provider === 'perplexity') {
    const base = (cfg.baseUrl?.trim() || PERPLEXITY_BASE_URL).replace(/\/+$/, '')
    endpoint = `${base}/chat/completions`
    model = cfg.model || 'sonar'
    headers.Authorization = `Bearer ${cfg.apiKey}`
  } else if (cfg.provider === 'openai') {
    const base = (cfg.baseUrl?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '')
    endpoint = `${base}/chat/completions`
    model = cfg.model || 'gpt-4o-mini'
    headers.Authorization = `Bearer ${cfg.apiKey}`
  } else if (cfg.provider === 'gemini') {
    const base = (
      cfg.baseUrl?.trim() || 'https://generativelanguage.googleapis.com/v1beta/openai'
    ).replace(/\/+$/, '')
    endpoint = `${base}/chat/completions`
    model = cfg.model || 'gemini-flash-latest'
    headers.Authorization = `Bearer ${cfg.apiKey}`
  } else if (cfg.provider === 'ollama') {
    const base = (cfg.baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '')
    endpoint = `${base}/v1/chat/completions`
    model = cfg.model || 'llama3.2'
  } else {
    const base = (cfg.baseUrl?.trim() || CHEAPER_INFERENCE_BASE_URL).replace(
      /\/+$/,
      ''
    )
    endpoint = `${base}/chat/completions`
    headers.Authorization = `Bearer ${cfg.apiKey}`
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    }),
    signal: timeout,
  })
  if (!res.ok) throw new Error(`${cfg.provider} HTTP ${res.status}`)
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>
  }
  return data.choices?.[0]?.message?.content ?? '{}'
}

function selectBalancedShortlist(
  candidates: StoryCluster[],
  topics: Topic[],
  targetCap: number
): StoryCluster[] {
  if (candidates.length <= targetCap) return candidates

  const byTopic = new Map<string, StoryCluster[]>()
  const untopiced: StoryCluster[] = []

  for (const c of candidates) {
    if (c.primaryTopicId) {
      const list = byTopic.get(c.primaryTopicId) ?? []
      list.push(c)
      byTopic.set(c.primaryTopicId, list)
    } else {
      untopiced.push(c)
    }
  }

  // Round-robin pick from active topics in descending weight order with per-source diversity caps
  const picked: StoryCluster[] = []
  const seen = new Set<string>()
  const perSourceCount = new Map<string, number>()
  const perConnectorCount = new Map<string, number>()

  const canAccept = (c: StoryCluster): boolean => {
    if (seen.has(c.id)) return false
    const primarySource = c.sources[0]
    if (!primarySource) return true
    if ((perSourceCount.get(primarySource.sourceId) ?? 0) >= 2) return false
    if (
      (primarySource.connectorType === 'github' ||
        primarySource.connectorType === 'arxiv') &&
      (perConnectorCount.get(primarySource.connectorType) ?? 0) >= 2
    ) {
      return false
    }
    return true
  }

  const recordAccepted = (c: StoryCluster) => {
    seen.add(c.id)
    picked.push(c)
    const primarySource = c.sources[0]
    if (primarySource) {
      perSourceCount.set(
        primarySource.sourceId,
        (perSourceCount.get(primarySource.sourceId) ?? 0) + 1
      )
      perConnectorCount.set(
        primarySource.connectorType,
        (perConnectorCount.get(primarySource.connectorType) ?? 0) + 1
      )
    }
  }

  const orderedTopics = [...topics]
    .filter((t) => t.enabled)
    .sort((a, b) => b.weight - a.weight)

  let progress = true
  while (picked.length < targetCap && progress) {
    progress = false
    for (const t of orderedTopics) {
      const bucket = byTopic.get(t.id)
      while (bucket && bucket.length > 0) {
        const next = bucket.shift()!
        if (canAccept(next)) {
          recordAccepted(next)
          progress = true
          break
        }
      }
      if (picked.length >= targetCap) break
    }
  }

  for (const c of [...candidates, ...untopiced]) {
    if (picked.length >= targetCap) break
    if (canAccept(c)) {
      recordAccepted(c)
    }
  }

  return picked
}

function buildDeterministicWhyItMatters(c: StoryCluster): string {
  const parts: string[] = []
  if (c.sourceCount > 1) {
    parts.push(`Cross-referenced across ${c.sourceCount} clean sources`)
  } else if (c.sources[0]) {
    parts.push(`From ${c.sources[0].sourceName}`)
  }
  if (c.discussionPoints >= 25) {
    parts.push(`${c.discussionPoints} community pts`)
  }
  if (c.primaryTopicName) {
    parts.push(`Matched to ${c.primaryTopicName}`)
  }
  return parts.join(' · ')
}

function buildDeterministicTakeaway(c: StoryCluster): string {
  if (c.summaryTakeaway) return c.summaryTakeaway
  if (c.snippet && c.snippet.length > 35) {
    return c.snippet
  }
  const host = safeDomain(c.canonicalUrl)
  const comments =
    c.commentCount > 0 ? ` with ${c.commentCount} discussion comments` : ''
  return `Published on ${host}${comments}. Open in the clean reader to inspect full article text and inline threads.`
}

function safeDomain(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return 'source'
  }
}

export async function generateBriefingEdition(
  appDb: AppDatabase
): Promise<BriefingEdition> {
  const profile = appDb.getProfile()
  const topics = appDb.listTopics().filter((t) => t.enabled)
  const maxItems = Math.max(
    5,
    Math.min(20, profile.briefingSchedule?.maxBriefingItems || 12)
  )

  const rawPool = appDb.queryClusters({
    hideDownvoted: true,
    limit: 60,
  })

  if (rawPool.length === 0) {
    return appDb.saveBriefing({
      title: formatEditionTitle(),
      usedLlm: false,
      overviewMarkdown:
        'No stories collected yet. Trigger a sync to populate your briefing from clean sources.',
      clusterIds: [],
    })
  }

  const shortlist = selectBalancedShortlist(rawPool, topics, Math.max(maxItems * 2, 20))

  // Try Tier-2 LLM synthesis when configured
  if (isLlmConfigured(profile.llmConfig)) {
    try {
      const systemPrompt = `You are a calm, high-signal personal briefing editor.
Select up to ${maxItems} genuinely substantive stories matching the reader's interests, strictly excluding their anti-interests and clickbait.
Return JSON matching:
{
  "overview": "2 concise sentences synthesizing key themes in this edition.",
  "selected": [
    {
      "id": "<cluster id>",
      "scoreBoost": <number -20 to 20>,
      "takeaway": "<1 crisp factual sentence summarizing the core technical/substantive insight>",
      "whyItMatters": "<short phrase explaining relevance to the reader's topics>"
    }
  ]
}`

      const userPrompt = JSON.stringify({
        interests: topics.map((t) => ({
          name: t.name,
          description: t.description,
          weight: t.weight,
        })),
        antiInterests: profile.antiInterestsText,
        candidates: shortlist.map((c) => ({
          id: c.id,
          title: c.representativeTitle,
          snippet: c.snippet.slice(0, 240),
          topic: c.primaryTopicName,
          sources: c.sources.map((s) => s.sourceName),
          points: c.discussionPoints,
        })),
      })

      const rawJsonText = await callLlmJson(
        profile.llmConfig,
        systemPrompt,
        userPrompt
      )
      const cleanedJson = rawJsonText
        .replace(/^```json\s*/i, '')
        .replace(/```\s*$/i, '')
        .trim()
      const parsed = LlmBriefingResponseSchema.parse(JSON.parse(cleanedJson))

      const validIds = new Set(shortlist.map((s) => s.id))
      const chosenIds: string[] = []

      appDb.transaction(() => {
        const updateStmt = appDb.db.prepare(
          `UPDATE clusters
           SET summary_takeaway = ?, why_it_matters = ?, final_score = MAX(0, tier1_score + ?)
           WHERE id = ?`
        )
        for (const item of parsed.selected) {
          if (!validIds.has(item.id)) continue
          chosenIds.push(item.id)
          updateStmt.run(
            item.takeaway,
            item.whyItMatters,
            item.scoreBoost ?? 6,
            item.id
          )
        }
      })

      if (chosenIds.length > 0) {
        return appDb.saveBriefing({
          title: formatEditionTitle(),
          usedLlm: true,
          overviewMarkdown: parsed.overview,
          clusterIds: chosenIds.slice(0, maxItems),
        })
      }
    } catch (err) {
      console.warn('[Wirecut] LLM synthesis unavailable, using deterministic Tier-1 briefing:', err)
    }
  }

  // Deterministic Tier-1 Briefing synthesis (instant, zero API key needed)
  const selected = selectBalancedShortlist(rawPool, topics, maxItems)
  const topicCounts = new Map<string, number>()

  appDb.transaction(() => {
    const stmt = appDb.db.prepare(
      `UPDATE clusters
       SET summary_takeaway = COALESCE(summary_takeaway, ?),
           why_it_matters = COALESCE(why_it_matters, ?)
       WHERE id = ?`
    )
    for (const c of selected) {
      stmt.run(
        buildDeterministicTakeaway(c),
        buildDeterministicWhyItMatters(c),
        c.id
      )
      if (c.primaryTopicName) {
        topicCounts.set(
          c.primaryTopicName,
          (topicCounts.get(c.primaryTopicName) ?? 0) + 1
        )
      }
    }
  })

  const topThemes = Array.from(topicCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([name, count]) => `${name} (${count})`)
    .join(', ')

  const multiSourceCount = selected.filter((c) => c.sourceCount > 1).length
  const overview = `Curated ${selected.length} high-signal stories${
    topThemes ? ` spanning ${topThemes}` : ''
  }${
    multiSourceCount > 0
      ? `, including ${multiSourceCount} cross-corroborated across multiple independent sources`
      : ''
  }. Ranked locally via FTS5 BM25, source trust weights, and your mute rules.`

  return appDb.saveBriefing({
    title: formatEditionTitle(),
    usedLlm: false,
    overviewMarkdown: overview,
    clusterIds: selected.map((c) => c.id),
  })
}

function formatEditionTitle(): string {
  const now = new Date()
  const hour = now.getHours()
  const period =
    hour < 12
      ? 'Morning Briefing'
      : hour < 17
      ? 'Afternoon Briefing'
      : 'Evening Briefing'
  const dateLabel = now.toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  })
  return `${period} · ${dateLabel}`
}
