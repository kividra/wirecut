import crypto from 'node:crypto'
import path from 'node:path'
import type { EmbeddingConfig, LlmConfig } from '../../shared/types.ts'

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
  batchSize: number
}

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

export const DEFAULT_LOCAL_EMBEDDING_MODEL =
  'onnx-community/embeddinggemma-2-ONNX'

export function resolveLocalModelProfile(modelName: string): LocalModelProfile {
  const lower = modelName.toLowerCase()
  if (lower.includes('embeddinggemma')) {
    return {
      dtype: lower.includes('300m') ? 'q8' : 'q4',
      pooling: 'mean',
      queryPrefix: 'task: search result | query: ',
      documentPrefix: 'title: none | text: ',
      batchSize: 8,
    }
  }
  if (lower.includes('qwen3-embedding')) {
    return {
      dtype: 'q4',
      pooling: 'last_token',
      queryPrefix:
        'Instruct: Given a topic interest description, retrieve relevant technical articles and research papers\nQuery: ',
      documentPrefix: '',
      batchSize: 8,
    }
  }
  if (lower.includes('mxbai-embed') || lower.includes('bge-') || lower.includes('arctic-embed')) {
    return {
      dtype: 'q8',
      pooling: 'cls',
      queryPrefix: 'Represent this sentence for searching relevant passages: ',
      documentPrefix: '',
      batchSize: 12,
    }
  }
  if (lower.includes('nomic-embed')) {
    return {
      dtype: 'q8',
      pooling: 'mean',
      queryPrefix: 'search_query: ',
      documentPrefix: 'search_document: ',
      batchSize: 12,
    }
  }
  return {
    dtype: 'q8',
    pooling: 'mean',
    queryPrefix: '',
    documentPrefix: '',
    batchSize: 16,
  }
}

export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1'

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
      ? 'nomic-embed-text'
      : 'openai/text-embedding-3-small'

  return {
    provider: isCloudApi ? 'openrouter' : provider,
    model: embeddingConfig?.model?.trim() || defaultModel,
    apiKey: fallbackKey,
    baseUrl:
      embeddingConfig?.baseUrl?.trim() ||
      (provider === 'ollama'
        ? llmConfig?.baseUrl?.trim() || 'http://127.0.0.1:11434'
        : process.env.EMBEDDING_API_BASE_URL?.trim() || OPENROUTER_BASE_URL),
    textStrategy: embeddingConfig?.textStrategy === 'rich' ? 'rich' : 'concise',
  }
}

export function getEmbeddingModelId(cfg: EmbeddingConfig): string {
  return `${cfg.provider}:${cfg.model}`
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
  const batchSize = Math.min(4, profile.batchSize)

  for (let i = 0; i < texts.length; i += batchSize) {
    const slice = texts
      .slice(i, i + batchSize)
      .map((t) => `${prefix}${t.slice(0, 900)}`)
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
    if (i + batchSize < texts.length) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10))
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
    { signal: AbortSignal.timeout(12000) }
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
  if (dims < 32) {
    throw new Error(`Model "${clean}" loaded but returned an invalid embedding dimension (${dims}).`)
  }

  return { model: clean, dims, dtype: profile.dtype }
}

async function embedWithApi(
  texts: string[],
  cfg: EmbeddingConfig
): Promise<Float32Array[]> {
  if (texts.length === 0) return []
  const timeout = AbortSignal.timeout(20000)

  if (
    cfg.provider === 'openrouter' ||
    cfg.provider === 'cheaperinference' ||
    cfg.provider === 'openai' ||
    cfg.provider === 'gemini' ||
    cfg.provider === 'ollama'
  ) {
    const isOllama = cfg.provider === 'ollama'
    const endpoint = isOllama
      ? `${(cfg.baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '')}/v1/embeddings`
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
    for (let i = 0; i < texts.length; i += 32) {
      const slice = texts.slice(i, i + 32).map((t) => t.slice(0, 2000))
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
  if (norm <= 1e-12) return vec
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

export function computeCentroid(vectors: Float32Array[]): Float32Array | null {
  if (vectors.length === 0) return null
  const dims = vectors[0].length
  const acc = new Float32Array(dims)
  let count = 0
  for (const v of vectors) {
    if (v.length !== dims) continue
    for (let i = 0; i < dims; i += 1) {
      acc[i] += v[i]
    }
    count += 1
  }
  if (count === 0) return null
  return l2Normalize(acc)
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
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16)
}
