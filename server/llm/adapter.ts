import { z } from 'zod'
import {
  API_KEY_MIN_LENGTH,
  BRIEFING_ITEMS,
  BRIEFING_SCORE_BOOST_MAX,
  CHEAPER_INFERENCE_BASE_URL,
  DEFAULT_LLM_MODELS,
  OLLAMA_DEFAULT_BASE_URL,
  OPENROUTER_BASE_URL,
  PERPLEXITY_BASE_URL,
  SNIPPET_MIN_CHARS,
} from '../../shared/constants.ts'
import { isLlmConfigured } from '../../shared/metrics.ts'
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

export { isLlmConfigured }

const OPENAI_BASE_URL = 'https://api.openai.com/v1'
const GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'
const GEMINI_OPENAI_BASE_URL = `${GEMINI_API_BASE_URL}/openai`
const ANTHROPIC_API_BASE_URL = 'https://api.anthropic.com/v1'
const ANTHROPIC_API_VERSION = '2023-06-01'

const LLM_TEMPERATURE = 0.2
const MODEL_LIST_MAX = 100
const MODEL_LIST_TIMEOUT_MS = 8000
const WEB_SEARCH_DEFAULT_MAX_TOKENS = 16384
const ANTHROPIC_SEARCH_MAX_TOKENS = 8192
const ANTHROPIC_WEB_SEARCH_MAX_USES = 5
const WEB_SEARCH_DEFAULT_TIMEOUT_MS = 60000
const ERROR_SNIPPET_MAX_CHARS = 220
const BRIEFING_JSON_TIMEOUT_MS = 28000
const ANTHROPIC_JSON_MAX_TOKENS = 2500
const SHORTLIST_MAX_PER_SOURCE = 2
const SHORTLIST_MAX_PER_AGGREGATOR = 2
const BRIEFING_POOL_LIMIT = 60
const BRIEFING_SHORTLIST_MIN = 20
const BRIEFING_SHORTLIST_MULTIPLIER = 2
const BRIEFING_SNIPPET_MAX_CHARS = 240
const BRIEFING_TOP_THEMES_MAX = 3
const MORNING_END_HOUR = 12
const AFTERNOON_END_HOUR = 17

const LlmBriefingResponseSchema = z.object({
  overview: z.string(),
  selected: z.array(
    z.object({
      id: z.string(),
      scoreBoost: z
        .number()
        .min(-BRIEFING_SCORE_BOOST_MAX)
        .max(BRIEFING_SCORE_BOOST_MAX)
        .optional(),
      takeaway: z.string(),
      whyItMatters: z.string(),
    })
  ),
})

// Perplexity does not expose a /models discovery API
const PERPLEXITY_MODELS = [
  'sonar-pro',
  'sonar-deep-research',
  'sonar',
  'sonar-reasoning-pro',
]

function providerSupportsWebSearch(provider: LlmProviderType): boolean {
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

function defaultOptionFor(provider: LlmProviderType): LlmModelOption[] {
  if (provider === 'perplexity') {
    return PERPLEXITY_MODELS.map((id) => ({
      id,
      label: id,
      supportsWebSearch: true,
    }))
  }
  const def = DEFAULT_LLM_MODELS[provider]
  if (!def) return []
  return [
    {
      id: def,
      label: def,
      supportsWebSearch: providerSupportsWebSearch(provider),
    },
  ]
}

function dedupeModelOptions(
  items: LlmModelOption[],
  maxTotal = MODEL_LIST_MAX
): LlmModelOption[] {
  const seen = new Set<string>()
  const out: LlmModelOption[] = []
  for (const m of items) {
    const id = m.id.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(m)
    if (out.length >= maxTotal) break
  }
  return out
}

export async function listAvailableLlmModels(
  cfg: LlmConfig,
  opts?: { timeoutMs?: number }
): Promise<LlmModelListResponse> {
  const provider = cfg.provider
  const fallback = defaultOptionFor(provider)
  if (provider === 'none') {
    return { provider, models: [], source: 'preset', warning: null }
  }

  if (provider === 'perplexity') {
    return {
      provider,
      models: fallback,
      source: 'preset',
      warning: null,
    }
  }

  const hasKey = Boolean(
    cfg.apiKey && cfg.apiKey.trim().length >= API_KEY_MIN_LENGTH
  )
  if (!hasKey && provider !== 'ollama' && provider !== 'openrouter') {
    return {
      provider,
      models: fallback,
      source: 'preset',
      warning: 'Enter an API key to fetch available models from your provider.',
    }
  }

  const timeout = AbortSignal.timeout(opts?.timeoutMs ?? MODEL_LIST_TIMEOUT_MS)

  try {
    if (provider === 'ollama') {
      const base = (cfg.baseUrl?.trim() || OLLAMA_DEFAULT_BASE_URL).replace(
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
        models: live.length > 0 ? dedupeModelOptions(live) : fallback,
        source: live.length > 0 ? 'live' : 'preset',
        warning:
          live.length === 0
            ? 'No local Ollama models returned; enter any model ID directly.'
            : null,
      }
    }

    if (provider === 'gemini') {
      const rawBase = (cfg.baseUrl?.trim() || GEMINI_API_BASE_URL)
        .replace(/\/openai\/?$/i, '')
        .replace(/\/+$/, '')

      let live: LlmModelOption[] = []
      const nativeRes = await fetch(`${rawBase}/models?pageSize=${MODEL_LIST_MAX}`, {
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
        models: live.length > 0 ? dedupeModelOptions(live) : fallback,
        source: live.length > 0 ? 'live' : 'preset',
        warning: null,
      }
    }

    if (provider === 'anthropic') {
      const res = await fetch(`${ANTHROPIC_API_BASE_URL}/models`, {
        headers: {
          'x-api-key': cfg.apiKey.trim(),
          'anthropic-version': ANTHROPIC_API_VERSION,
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
        models: live.length > 0 ? dedupeModelOptions(live) : fallback,
        source: live.length > 0 ? 'live' : 'preset',
        warning: null,
      }
    }

    // OpenRouter, OpenAI, or Custom OpenAI-Compatible endpoint
    const base =
      provider === 'openrouter'
        ? (cfg.baseUrl?.trim() || OPENROUTER_BASE_URL).replace(/\/+$/, '')
        : provider === 'openai'
        ? (cfg.baseUrl?.trim() || OPENAI_BASE_URL).replace(/\/+$/, '')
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
        ? rawIds.filter((m) => /^(gpt-|o\d+|chatgpt-)/i.test(m.id))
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
      models: live.length > 0 ? dedupeModelOptions(live, MODEL_LIST_MAX) : fallback,
      source: live.length > 0 ? 'live' : 'preset',
      warning: null,
    }
  } catch (err) {
    return {
      provider,
      models: fallback,
      source: 'preset',
      warning: `Could not fetch live models (${
        err instanceof Error ? err.message : 'unavailable'
      }). Enter any model ID directly.`,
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
  const maxTokens = opts?.maxTokens ?? WEB_SEARCH_DEFAULT_MAX_TOKENS
  const wantSearch =
    cfg.webSearchEnabled !== false && providerSupportsWebSearch(cfg.provider)

  if (cfg.provider === 'perplexity') {
    const base = (cfg.baseUrl?.trim() || PERPLEXITY_BASE_URL).replace(/\/+$/, '')
    const model = cfg.model?.trim() || DEFAULT_LLM_MODELS.perplexity
    return {
      endpoint: `${base}/chat/completions`,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: {
        model,
        temperature: LLM_TEMPERATURE,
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
    const base = (cfg.baseUrl?.trim() || OPENROUTER_BASE_URL).replace(
      /\/+$/,
      ''
    )
    let model = cfg.model?.trim() || DEFAULT_LLM_MODELS.openrouter
    if (
      wantSearch &&
      !model.endsWith(':online') &&
      !model.startsWith('perplexity/')
    ) {
      model = `${model}:online`
    } else if (!wantSearch && model.endsWith(':online')) {
      model = model.slice(0, -':online'.length)
    }
    return {
      endpoint: `${base}/chat/completions`,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: {
        model,
        temperature: LLM_TEMPERATURE,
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
    const model = (cfg.model?.trim() || DEFAULT_LLM_MODELS.gemini).replace(
      /^models\//,
      ''
    )
    const rawBase = (cfg.baseUrl?.trim() || GEMINI_API_BASE_URL)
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
          temperature: LLM_TEMPERATURE,
          maxOutputTokens: maxTokens,
        },
      },
      model,
      usedWebSearch: true,
      parser: 'gemini_native',
    }
  }

  if (cfg.provider === 'openai' && wantSearch) {
    const base = (cfg.baseUrl?.trim() || OPENAI_BASE_URL).replace(/\/+$/, '')
    const model = cfg.model?.trim() || DEFAULT_LLM_MODELS.openai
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
        temperature: LLM_TEMPERATURE,
        max_output_tokens: maxTokens,
      },
      model,
      usedWebSearch: true,
      parser: 'openai_responses',
    }
  }

  if (cfg.provider === 'anthropic') {
    const model = cfg.model?.trim() || DEFAULT_LLM_MODELS.anthropic
    const body: Record<string, unknown> = {
      model,
      max_tokens: Math.min(maxTokens, ANTHROPIC_SEARCH_MAX_TOKENS),
      temperature: LLM_TEMPERATURE,
      system: `${systemPrompt}\nRespond ONLY with valid JSON.`,
      messages: [{ role: 'user', content: userPrompt }],
    }
    if (wantSearch) {
      body.tools = [
        {
          type: 'web_search_20250305',
          name: 'web_search',
          max_uses: ANTHROPIC_WEB_SEARCH_MAX_USES,
        },
      ]
    }
    return {
      endpoint: `${ANTHROPIC_API_BASE_URL}/messages`,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': cfg.apiKey,
        'anthropic-version': ANTHROPIC_API_VERSION,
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
  let model = cfg.model?.trim() || DEFAULT_LLM_MODELS.cheaperinference
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  }
  const extraBody: Record<string, unknown> = {}
  if (cfg.provider === 'ollama') {
    const ollamaRoot = (cfg.baseUrl?.trim() || OLLAMA_DEFAULT_BASE_URL)
      .replace(/\/+$/, '')
      .replace(/\/v1$/i, '')
    base = `${ollamaRoot}/v1`
    model = cfg.model?.trim() || DEFAULT_LLM_MODELS.ollama
  } else if (cfg.provider === 'gemini') {
    const rawGemini = (cfg.baseUrl?.trim() || GEMINI_OPENAI_BASE_URL).replace(
      /\/+$/,
      ''
    )
    base = /\/v1beta$/i.test(rawGemini) ? `${rawGemini}/openai` : rawGemini
    model = cfg.model?.trim() || DEFAULT_LLM_MODELS.gemini
    headers.Authorization = `Bearer ${cfg.apiKey}`
    extraBody.reasoning_effort = 'low'
  } else if (cfg.provider === 'openai') {
    base = (cfg.baseUrl?.trim() || OPENAI_BASE_URL).replace(/\/+$/, '')
    model = cfg.model?.trim() || DEFAULT_LLM_MODELS.openai
    headers.Authorization = `Bearer ${cfg.apiKey}`
  } else {
    headers.Authorization = `Bearer ${cfg.apiKey}`
  }

  return {
    endpoint: `${base}/chat/completions`,
    headers,
    body: {
      model,
      temperature: LLM_TEMPERATURE,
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
  const timeout = AbortSignal.timeout(
    opts?.timeoutMs ?? WEB_SEARCH_DEFAULT_TIMEOUT_MS
  )
  const res = await fetch(req.endpoint, {
    method: 'POST',
    headers: req.headers,
    body: JSON.stringify(req.body),
    signal: timeout,
  })
  if (!res.ok) {
    const errSnippet = (await res.text().catch(() => '')).slice(
      0,
      ERROR_SNIPPET_MAX_CHARS
    )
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
    if (!text) {
      const finishReason =
        typeof first.finishReason === 'string' ? first.finishReason : ''
      throw new Error(
        `${cfg.provider} (${req.model}) returned an empty response${
          finishReason ? ` (finishReason: ${finishReason})` : ''
        }. Try increasing token budget or selecting a different model.`
      )
    }
    return {
      text,
      usedWebSearch: req.usedWebSearch,
      model: req.model,
      citations: Array.from(citations),
    }
  }

  if (req.parser === 'openai_responses') {
    let text = typeof data.output_text === 'string' ? data.output_text : ''
    const hasTopLevelText = text.length > 0
    const output = Array.isArray(data.output)
      ? (data.output as Array<Record<string, unknown>>)
      : []
    for (const block of output) {
      const content = Array.isArray(block.content)
        ? (block.content as Array<Record<string, unknown>>)
        : []
      for (const part of content) {
        if (!hasTopLevelText && typeof part.text === 'string') {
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
    const trimmedText = text.trim()
    if (!trimmedText) {
      throw new Error(
        `${cfg.provider} (${req.model}) returned an empty response. Try increasing token budget or selecting a different model.`
      )
    }
    return {
      text: trimmedText,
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
    const joinedText = textParts.join('\n').trim()
    if (!joinedText) {
      throw new Error(
        `${cfg.provider} (${req.model}) returned an empty response. Try increasing token budget or selecting a different model.`
      )
    }
    return {
      text: joinedText,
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

function extractFirstJsonObject(raw: string): string {
  const trimmed = raw
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim()
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start !== -1 && end > start) {
    return trimmed.slice(start, end + 1)
  }
  return trimmed
}

async function callLlmJson(
  cfg: LlmConfig,
  systemPrompt: string,
  userPrompt: string
): Promise<string> {
  const timeout = AbortSignal.timeout(BRIEFING_JSON_TIMEOUT_MS)

  if (cfg.provider === 'anthropic') {
    const model = cfg.model || DEFAULT_LLM_MODELS.anthropic
    const res = await fetch(`${ANTHROPIC_API_BASE_URL}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': cfg.apiKey,
        'anthropic-version': ANTHROPIC_API_VERSION,
      },
      body: JSON.stringify({
        model,
        max_tokens: ANTHROPIC_JSON_MAX_TOKENS,
        temperature: LLM_TEMPERATURE,
        system: `${systemPrompt}\nRespond ONLY with valid JSON.`,
        messages: [{ role: 'user', content: userPrompt }],
      }),
      signal: timeout,
    })
    if (!res.ok) throw new Error(`Anthropic HTTP ${res.status}`)
    const data = (await res.json()) as {
      content?: Array<{ type?: string; text?: string }>
    }
    const text = (data.content ?? [])
      .filter((b) => (!b.type || b.type === 'text') && typeof b.text === 'string')
      .map((b) => b.text as string)
      .join('\n')
      .trim()
    return text || '{}'
  }

  // OpenAI, Gemini, OpenRouter, Perplexity, Ollama, or CheaperInference (OpenAI-compatible)
  let endpoint = `${CHEAPER_INFERENCE_BASE_URL}/chat/completions`
  let model = cfg.model || DEFAULT_LLM_MODELS.cheaperinference
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  }

  if (cfg.provider === 'openrouter') {
    const base = (cfg.baseUrl?.trim() || OPENROUTER_BASE_URL).replace(
      /\/+$/,
      ''
    )
    endpoint = `${base}/chat/completions`
    model = (cfg.model || DEFAULT_LLM_MODELS.openrouter).replace(/:online$/i, '')
    headers.Authorization = `Bearer ${cfg.apiKey}`
  } else if (cfg.provider === 'perplexity') {
    const base = (cfg.baseUrl?.trim() || PERPLEXITY_BASE_URL).replace(/\/+$/, '')
    endpoint = `${base}/chat/completions`
    model = cfg.model || DEFAULT_LLM_MODELS.perplexity
    headers.Authorization = `Bearer ${cfg.apiKey}`
  } else if (cfg.provider === 'openai') {
    const base = (cfg.baseUrl?.trim() || OPENAI_BASE_URL).replace(/\/+$/, '')
    endpoint = `${base}/chat/completions`
    model = cfg.model || DEFAULT_LLM_MODELS.openai
    headers.Authorization = `Bearer ${cfg.apiKey}`
  } else if (cfg.provider === 'gemini') {
    const rawGemini = (cfg.baseUrl?.trim() || GEMINI_OPENAI_BASE_URL).replace(
      /\/+$/,
      ''
    )
    const base = /\/v1beta$/i.test(rawGemini) ? `${rawGemini}/openai` : rawGemini
    endpoint = `${base}/chat/completions`
    model = cfg.model || DEFAULT_LLM_MODELS.gemini
    headers.Authorization = `Bearer ${cfg.apiKey}`
  } else if (cfg.provider === 'ollama') {
    const base = (cfg.baseUrl?.trim() || OLLAMA_DEFAULT_BASE_URL)
      .replace(/\/+$/, '')
      .replace(/\/v1$/i, '')
    endpoint = `${base}/v1/chat/completions`
    model = cfg.model || DEFAULT_LLM_MODELS.ollama
  } else {
    const base = (cfg.baseUrl?.trim() || CHEAPER_INFERENCE_BASE_URL).replace(
      /\/+$/,
      ''
    )
    endpoint = `${base}/chat/completions`
    headers.Authorization = `Bearer ${cfg.apiKey}`
  }

  const body: Record<string, unknown> = {
    model,
    temperature: LLM_TEMPERATURE,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
  }
  if (cfg.provider !== 'perplexity') {
    body.response_format = { type: 'json_object' }
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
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
    if ((perSourceCount.get(primarySource.sourceId) ?? 0) >= SHORTLIST_MAX_PER_SOURCE) {
      return false
    }
    if (
      (primarySource.connectorType === 'github' ||
        primarySource.connectorType === 'arxiv') &&
      (perConnectorCount.get(primarySource.connectorType) ?? 0) >=
        SHORTLIST_MAX_PER_AGGREGATOR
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
  if (c.discussionPoints > 0) {
    parts.push(`${c.discussionPoints} community pts`)
  }
  if (c.primaryTopicName) {
    parts.push(`Matched to ${c.primaryTopicName}`)
  }
  return parts.join(' · ')
}

function buildDeterministicTakeaway(c: StoryCluster): string {
  if (c.summaryTakeaway) return c.summaryTakeaway
  if (c.snippet && c.snippet.length >= SNIPPET_MIN_CHARS) {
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
  appDb: AppDatabase,
  opts?: { includeStaged?: boolean }
): Promise<BriefingEdition> {
  const profile = appDb.getProfile()
  const topics = appDb.listTopics().filter((t) => t.enabled)
  const maxItems = Math.max(
    BRIEFING_ITEMS.min,
    Math.min(
      BRIEFING_ITEMS.max,
      profile.briefingSchedule?.maxBriefingItems || BRIEFING_ITEMS.default
    )
  )

  const rawPool = appDb.queryClusters({
    hideDownvoted: true,
    includeStaged: Boolean(opts?.includeStaged),
    limit: BRIEFING_POOL_LIMIT,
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

  const shortlist = selectBalancedShortlist(
    rawPool,
    topics,
    Math.max(maxItems * BRIEFING_SHORTLIST_MULTIPLIER, BRIEFING_SHORTLIST_MIN)
  )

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
      "scoreBoost": <number -${BRIEFING_SCORE_BOOST_MAX} to ${BRIEFING_SCORE_BOOST_MAX}>,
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
          snippet: c.snippet.slice(0, BRIEFING_SNIPPET_MAX_CHARS),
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
      const cleanedJson = extractFirstJsonObject(rawJsonText)
      const parsed = LlmBriefingResponseSchema.parse(JSON.parse(cleanedJson))

      const validIds = new Set(shortlist.map((s) => s.id))
      const seenChosen = new Set<string>()
      const chosenIds: string[] = []

      appDb.transaction(() => {
        const updateStmt = appDb.db.prepare(
          `UPDATE clusters
           SET summary_takeaway = ?,
               why_it_matters = ?,
               final_score = CASE WHEN feedback = -1 THEN 0 ELSE MAX(0, tier1_score + ?) END
           WHERE id = ?`
        )
        for (const item of parsed.selected) {
          if (!validIds.has(item.id) || seenChosen.has(item.id)) continue
          seenChosen.add(item.id)
          chosenIds.push(item.id)
          updateStmt.run(
            item.takeaway,
            item.whyItMatters,
            item.scoreBoost ?? 0,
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
    .slice(0, BRIEFING_TOP_THEMES_MAX)
    .map(([name, count]) => `${name} (${count})`)
    .join(', ')

  const multiSourceCount = selected.filter((c) => c.sourceCount > 1).length
  const overview = `Curated ${selected.length} high-signal stories${
    topThemes ? ` spanning ${topThemes}` : ''
  }${
    multiSourceCount > 0
      ? `, including ${multiSourceCount} cross-corroborated across multiple independent sources`
      : ''
  }. Ranked locally via semantic relevance, source trust, and your mute rules.`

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
    hour < MORNING_END_HOUR
      ? 'Morning Briefing'
      : hour < AFTERNOON_END_HOUR
      ? 'Afternoon Briefing'
      : 'Evening Briefing'
  const dateLabel = now.toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  })
  return `${period} · ${dateLabel}`
}
