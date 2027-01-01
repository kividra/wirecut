import crypto from 'node:crypto'
import path from 'node:path'
import {
  DEFAULT_EMBEDDING_MODELS,
  DEFAULT_LOCAL_EMBEDDING_MODEL,
  OLLAMA_DEFAULT_BASE_URL,
  OPENROUTER_BASE_URL,
} from '../../shared/constants.ts'
import type { EmbeddingConfig, LlmConfig } from '../../shared/types.ts'

export { DEFAULT_LOCAL_EMBEDDING_MODEL, OPENROUTER_BASE_URL }

type FeatureExtractionPipeline = (
  text: string | string[],
  options: { pooling: 'mean' | 'cls' | 'last_token'; normalize: boolean }
) => Promise<{ data: Float32Array; dims: number[] }>

export type EmbeddingRole = 'query' | 'document'

interface LocalModelProfile {
  dtype: 'q4' | 'q8'
  pooling: 'mean' | 'cls' | 'last_token'
  queryPrefix: string
  documentPrefix: string
}

const LOCAL_EMBED_BATCH_SIZE = 4
const LOCAL_TEXT_MAX_CHARS = 900
const LOCAL_EMBED_YIELD_MS = 10
export const HF_META_TIMEOUT_MS = 12000
const MIN_EMBEDDING_DIMS = 32
const REMOTE_EMBED_TIMEOUT_MS = 20000
const REMOTE_EMBED_BATCH_SIZE = 32
const REMOTE_TEXT_MAX_CHARS = 2000
const NORM_EPSILON = 1e-12
const CONTENT_HASH_HEX_LEN = 16

let localPipelinePromise: Promise<FeatureExtractionPipeline> | null = null
let localModelLoaded: string | null = null
let localModelReady = false

export function getLocalEmbeddingStatus(): {
  state: 'idle' | 'loading' | 'ready'
  model: string | null
} {
  if (localModelReady && localModelLoaded) {
    return { state: 'ready', model: localModelLoaded }
  }
  if (localPipelinePromise) {
    return { state: 'loading', model: localModelLoaded }
  }
  return { state: 'idle', model: null }
}

function resolveLocalModelProfile(modelName: string): LocalModelProfile {
  const lower = modelName.toLowerCase()
  if (lower.includes('embeddinggemma')) {
    return {
      dtype: lower.includes('300m') ? 'q8' : 'q4',
      pooling: 'mean',
      queryPrefix: 'task: search result | query: ',
      documentPrefix: 'title: none | text: ',
    }
  }
  if (lower.includes('qwen3-embedding')) {
    return {
      dtype: 'q4',
      pooling: 'last_token',
      queryPrefix:
        'Instruct: Given a topic interest description, retrieve relevant technical articles and research papers\nQuery: ',
      documentPrefix: '',
    }
  }
  if (lower.includes('mxbai-embed') || lower.includes('bge-') || lower.includes('arctic-embed')) {
    return {
      dtype: 'q8',
      pooling: 'cls',
      queryPrefix: 'Represent this sentence for searching relevant passages: ',
      documentPrefix: '',
    }
  }
  if (lower.includes('nomic-embed')) {
    return {
      dtype: 'q8',
      pooling: 'mean',
      queryPrefix: 'search_query: ',
      documentPrefix: 'search_document: ',
    }
  }
  return {
    dtype: 'q8',
    pooling: 'mean',
    queryPrefix: '',
    documentPrefix: '',
  }
}

export function resolveEffectiveEmbeddingConfig(
  embeddingConfig?: EmbeddingConfig,
  llmConfig?: LlmConfig
): EmbeddingConfig {
  const provider = embeddingConfig?.provider ?? 'local'
  if (provider === 'local') {
    return {
      provider: 'local',
      model: embeddingConfig?.model || DEFAULT_LOCAL_EMBEDDING_MODEL,
      textStrategy: embeddingConfig?.textStrategy === 'rich' ? 'rich' : 'concise',
    }
  }

  const isCloudApi =
    provider === 'openrouter' ||
    provider === 'openai' ||
    provider === 'gemini' ||
    provider === 'cheaperinference'

  const fallbackKey =
    embeddingConfig?.apiKey?.trim() ||
    (isCloudApi
      ? process.env.EMBEDDING_API_KEY ||
        process.env.OPENROUTER_API_KEY ||
        process.env.OPENAI_API_KEY ||
        process.env.CHEAPER_INFERENCE_API_KEY
      : '') ||
    ''

  const defaultModel =
    provider === 'ollama'
      ? DEFAULT_EMBEDDING_MODELS.ollama
      : DEFAULT_EMBEDDING_MODELS.openrouter

  const looksLikeOpenRouter =
    fallbackKey.startsWith('sk-or-') ||
    Boolean(embeddingConfig?.model?.includes('/'))

  const defaultBaseUrl =
    provider === 'ollama'
      ? llmConfig?.baseUrl?.trim() || OLLAMA_DEFAULT_BASE_URL
      : provider === 'openai'
      ? looksLikeOpenRouter
        ? OPENROUTER_BASE_URL
        : 'https://api.openai.com/v1'
      : provider === 'gemini'
      ? 'https://generativelanguage.googleapis.com/v1beta/openai'
      : provider === 'cheaperinference'
      ? 'https://api.cheaperinference.com/v1'
      : OPENROUTER_BASE_URL

  return {
    provider: isCloudApi ? 'openrouter' : provider,
    model: embeddingConfig?.model?.trim() || defaultModel,
    apiKey: fallbackKey,
    baseUrl:
      embeddingConfig?.baseUrl?.trim() ||
      (provider === 'ollama'
        ? defaultBaseUrl
        : process.env.EMBEDDING_API_BASE_URL?.trim() || defaultBaseUrl),
    textStrategy: embeddingConfig?.textStrategy === 'rich' ? 'rich' : 'concise',
  }
}

export function getEmbeddingModelId(cfg: EmbeddingConfig): string {
  return `${cfg.provider}:${cfg.model}`
}

export function getLocalFallbackEmbeddingModelId(): string {
  return `local:${DEFAULT_LOCAL_EMBEDDING_MODEL}`
}

async function loadLocalPipeline(modelName: string): Promise<FeatureExtractionPipeline> {
  const profile = resolveLocalModelProfile(modelName)
  const { pipeline, env } = await import('@huggingface/transformers')
  env.cacheDir =
    process.env.HF_HOME || path.resolve(process.cwd(), 'data', 'models')
  const ext = await pipeline('feature-extraction', modelName, {
    dtype: profile.dtype,
  })
  return ext as unknown as FeatureExtractionPipeline
}

async function getLocalPipeline(modelName: string): Promise<FeatureExtractionPipeline> {
  if (localPipelinePromise && localModelLoaded === modelName) {
    return localPipelinePromise
  }

  const prevPromise = localPipelinePromise
  const prevModel = localModelLoaded
  const prevReady = localModelReady
  localModelLoaded = modelName
  localModelReady = false
  const nextPromise = loadLocalPipeline(modelName)
    .then((ext) => {
      if (localPipelinePromise === nextPromise) {
        localModelReady = true
      }
      return ext
    })
    .catch((err) => {
      if (localPipelinePromise === nextPromise) {
        localPipelinePromise = prevPromise
        localModelLoaded = prevModel
        localModelReady = prevReady
      }
      throw err
    })
  localPipelinePromise = nextPromise
  return nextPromise
}

async function runLocalOnnxEmbedding(
  extractor: FeatureExtractionPipeline,
  texts: string[],
  model: string,
  role: EmbeddingRole = 'document'
): Promise<Float32Array[]> {
  if (texts.length === 0) return []
  const profile = resolveLocalModelProfile(model)
  const prefix = role === 'query' ? profile.queryPrefix : profile.documentPrefix
  const results: Float32Array[] = []

  for (let i = 0; i < texts.length; i += LOCAL_EMBED_BATCH_SIZE) {
    const slice = texts
      .slice(i, i + LOCAL_EMBED_BATCH_SIZE)
      .map((t) => `${prefix}${t.slice(0, LOCAL_TEXT_MAX_CHARS)}`)
    const out = await extractor(slice, {
      pooling: profile.pooling,
      normalize: true,
    })
    const dims = out.dims[out.dims.length - 1]
    for (let j = 0; j < slice.length; j += 1) {
      results.push(
        new Float32Array(out.data.slice(j * dims, (j + 1) * dims))
      )
    }
    if (i + LOCAL_EMBED_BATCH_SIZE < texts.length) {
      await new Promise<void>((resolve) =>
        setTimeout(resolve, LOCAL_EMBED_YIELD_MS)
      )
    }
  }
  return results
}

async function embedWithLocalOnnx(
  texts: string[],
  model: string,
  role: EmbeddingRole = 'document'
): Promise<Float32Array[]> {
  if (texts.length === 0) return []
  const extractor = await getLocalPipeline(model)
  return runLocalOnnxEmbedding(extractor, texts, model, role)
}

export async function verifyLocalEmbeddingModel(modelName: string): Promise<{
  model: string
  dims: number
  dtype: 'q4' | 'q8'
}> {
  const clean = modelName.trim()
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(clean)) {
    throw new Error('Use a valid Hugging Face model ID in "owner/model" format.')
  }

  // 1. Verify repository exists, is ungated, and contains ONNX weights
  const metaRes = await fetch(
    `https://huggingface.co/api/models/${encodeURIComponent(clean).replace('%2F', '/')}`,
    { signal: AbortSignal.timeout(HF_META_TIMEOUT_MS) }
  )
  if (!metaRes.ok) {
    throw new Error(`Model "${clean}" was not found or is private on Hugging Face (HTTP ${metaRes.status}).`)
  }
  const meta = (await metaRes.json()) as {
    gated?: boolean | string
    siblings?: Array<{ rfilename?: string }>
  }
  if (meta.gated) {
    throw new Error(`Model "${clean}" is gated on Hugging Face and cannot be downloaded anonymously.`)
  }
  const hasOnnx = (meta.siblings ?? []).some((s) =>
    String(s.rfilename ?? '').endsWith('.onnx')
  )
  if (!hasOnnx) {
    throw new Error(`Model "${clean}" does not contain ONNX weights required for local inference.`)
  }

  // 2. Smoke-test actual local ONNX inference (guarantees @huggingface/transformers compatibility)
  const profile = resolveLocalModelProfile(clean)
  const extractor =
    localPipelinePromise && localModelLoaded === clean
      ? await localPipelinePromise
      : await loadLocalPipeline(clean)
  const vecs = await runLocalOnnxEmbedding(
    extractor,
    ['Wirecut embedding model verification'],
    clean,
    'document'
  )
  const dims = vecs[0]?.length ?? 0
  if (dims < MIN_EMBEDDING_DIMS) {
    throw new Error(`Model "${clean}" loaded but returned an invalid embedding dimension (${dims}).`)
  }

  return { model: clean, dims, dtype: profile.dtype }
}

async function embedWithApi(
  texts: string[],
  cfg: EmbeddingConfig
): Promise<Float32Array[]> {
  if (texts.length === 0) return []
  const timeout = AbortSignal.timeout(REMOTE_EMBED_TIMEOUT_MS)

  if (
    cfg.provider === 'openrouter' ||
    cfg.provider === 'cheaperinference' ||
    cfg.provider === 'openai' ||
    cfg.provider === 'gemini' ||
    cfg.provider === 'ollama'
  ) {
    const isOllama = cfg.provider === 'ollama'
    const endpoint = isOllama
      ? `${(cfg.baseUrl || OLLAMA_DEFAULT_BASE_URL).replace(/\/+$/, '')}/v1/embeddings`
      : `${(cfg.baseUrl?.trim() || OPENROUTER_BASE_URL).replace(/\/+$/, '')}/embeddings`

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }
    if (!isOllama) {
      if (!cfg.apiKey) {
        throw new Error('Missing embedding API key')
      }
      headers.Authorization = `Bearer ${cfg.apiKey}`
    }

    const vectors: Float32Array[] = []
    for (let i = 0; i < texts.length; i += REMOTE_EMBED_BATCH_SIZE) {
      const slice = texts
        .slice(i, i + REMOTE_EMBED_BATCH_SIZE)
        .map((t) => t.slice(0, REMOTE_TEXT_MAX_CHARS))
      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: cfg.model,
          input: slice,
        }),
        signal: timeout,
      })
      if (!res.ok) throw new Error(`${cfg.provider} embeddings HTTP ${res.status}`)
      const json = (await res.json()) as {
        data?: Array<{ embedding: number[]; index: number }>
      }
      const sorted = [...(json.data ?? [])].sort((a, b) => a.index - b.index)
      for (const row of sorted) {
        vectors.push(l2Normalize(new Float32Array(row.embedding)))
      }
    }
    return vectors
  }

  throw new Error(`Unsupported API embedding provider: ${cfg.provider}`)
}

export async function embedTexts(
  texts: string[],
  rawConfig?: EmbeddingConfig,
  llmConfig?: LlmConfig,
  role: EmbeddingRole = 'document'
): Promise<{ modelId: string; vectors: Float32Array[] }> {
  const cfg = resolveEffectiveEmbeddingConfig(rawConfig, llmConfig)
  if (texts.length === 0) {
    return { modelId: getEmbeddingModelId(cfg), vectors: [] }
  }

  if (cfg.provider !== 'local') {
    try {
      const vectors = await embedWithApi(texts, cfg)
      if (vectors.length === texts.length) {
        return { modelId: getEmbeddingModelId(cfg), vectors }
      }
    } catch (err) {
      console.warn(
        `[Wirecut] API embedding (${cfg.provider}) failed, falling back to local ONNX:`,
        err instanceof Error ? err.message : err
      )
    }
  }

  const localModel =
    cfg.provider === 'local' ? cfg.model : DEFAULT_LOCAL_EMBEDDING_MODEL
  const vectors = await embedWithLocalOnnx(texts, localModel, role)
  return {
    modelId: `local:${localModel}`,
    vectors,
  }
}

export function l2Normalize(vec: Float32Array): Float32Array {
  let sumSq = 0
  for (let i = 0; i < vec.length; i += 1) {
    sumSq += vec[i] * vec[i]
  }
  const norm = Math.sqrt(sumSq)
  if (norm <= NORM_EPSILON) return vec
  const out = new Float32Array(vec.length)
  for (let i = 0; i < vec.length; i += 1) {
    out[i] = vec[i] / norm
  }
  return out
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0
  let dot = 0
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i]
  }
  return dot
}

export function serializeVector(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength)
}

export function deserializeVector(blob: Uint8Array): Float32Array {
  const copy = new Uint8Array(blob.byteLength)
  copy.set(blob)
  return new Float32Array(copy.buffer)
}

export function hashContent(text: string): string {
  return crypto
    .createHash('sha256')
    .update(text)
    .digest('hex')
    .slice(0, CONTENT_HASH_HEX_LEN)
}
