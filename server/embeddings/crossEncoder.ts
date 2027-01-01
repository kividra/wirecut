import path from 'node:path'
import { DEFAULT_CROSS_ENCODER_MODEL } from '../../shared/constants.ts'
import { HF_META_TIMEOUT_MS } from './provider.ts'

export { DEFAULT_CROSS_ENCODER_MODEL }
export const CROSS_ENCODER_ACCEPT_PROB = 0.5

const CE_BATCH_SIZE = 2
const CE_QUERY_MAX_CHARS = 320
const CE_DOC_MAX_CHARS = 640
const CE_MAX_TOKENS = 256
const CE_YIELD_MS = 15

interface CrossEncoderBundle {
  tokenizer: (
    queries: string[],
    options: {
      text_pair: string[]
      padding: boolean
      truncation: boolean
      max_length: number
    }
  ) => Promise<Record<string, unknown>>
  model: (inputs: Record<string, unknown>) => Promise<{
    logits: { data: Float32Array | number[] }
  }>
}

let bundlePromise: Promise<CrossEncoderBundle> | null = null
let loadedModelName: string | null = null

async function loadCrossEncoderBundle(modelName: string): Promise<CrossEncoderBundle> {
  const { AutoTokenizer, AutoModelForSequenceClassification, env } =
    await import('@huggingface/transformers')
  env.cacheDir =
    process.env.HF_HOME || path.resolve(process.cwd(), 'data', 'models')
  const [tokenizer, model] = await Promise.all([
    AutoTokenizer.from_pretrained(modelName),
    AutoModelForSequenceClassification.from_pretrained(modelName, {
      dtype: 'q8',
    }),
  ])
  return {
    tokenizer: tokenizer as unknown as CrossEncoderBundle['tokenizer'],
    model: model as unknown as CrossEncoderBundle['model'],
  }
}

async function getCrossEncoder(modelName: string): Promise<CrossEncoderBundle> {
  if (bundlePromise && loadedModelName === modelName) {
    return bundlePromise
  }
  const prevPromise = bundlePromise
  const prevModel = loadedModelName
  loadedModelName = modelName
  const nextPromise = loadCrossEncoderBundle(modelName).catch((err) => {
    if (bundlePromise === nextPromise) {
      bundlePromise = prevPromise
      loadedModelName = prevModel
    }
    throw err
  })
  bundlePromise = nextPromise
  return nextPromise
}

/**
 * Converts a raw Cross-Encoder relevance logit into a standard [0, 1] logistic probability
 * (logit = 0 maps to 0.50) without model-specific temperature/bias hacks.
 */
export function calibrateCrossEncoderLogit(logit: number): number {
  if (logit >= 0) {
    const e = Math.exp(-logit)
    return 1 / (1 + e)
  }
  const e = Math.exp(logit)
  return e / (1 + e)
}

async function runCrossEncoderScoring(
  bundle: CrossEncoderBundle,
  pairs: Array<{ query: string; document: string }>
): Promise<number[]> {
  if (pairs.length === 0) return []
  const { tokenizer, model } = bundle
  const probs: number[] = []

  for (let i = 0; i < pairs.length; i += CE_BATCH_SIZE) {
    const slice = pairs.slice(i, i + CE_BATCH_SIZE)
    const queries = slice.map((p) => p.query.slice(0, CE_QUERY_MAX_CHARS))
    const docs = slice.map((p) => p.document.slice(0, CE_DOC_MAX_CHARS))
    const inputs = await tokenizer(queries, {
      text_pair: docs,
      padding: true,
      truncation: true,
      max_length: CE_MAX_TOKENS,
    })
    const out = await model(inputs)
    const logits = out.logits.data
    for (let j = 0; j < slice.length; j += 1) {
      probs.push(calibrateCrossEncoderLogit(Number(logits[j] ?? 0)))
    }
    // Yield to event loop between micro-batches so live API requests stay snappy
    if (i + CE_BATCH_SIZE < pairs.length) {
      await new Promise<void>((resolve) => setTimeout(resolve, CE_YIELD_MS))
    }
  }

  return probs
}

export async function scorePairsWithCrossEncoder(
  pairs: Array<{ query: string; document: string }>,
  modelName = DEFAULT_CROSS_ENCODER_MODEL
): Promise<number[]> {
  if (pairs.length === 0) return []
  const bundle = await getCrossEncoder(modelName)
  return runCrossEncoderScoring(bundle, pairs)
}

export async function verifyCrossEncoderModel(modelName: string): Promise<{
  model: string
  dtype: 'q8'
}> {
  const clean = modelName.trim()
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(clean)) {
    throw new Error('Use a valid Hugging Face model ID in "owner/model" format.')
  }

  const metaRes = await fetch(
    `https://huggingface.co/api/models/${encodeURIComponent(clean).replace('%2F', '/')}`,
    { signal: AbortSignal.timeout(HF_META_TIMEOUT_MS) }
  )
  if (!metaRes.ok) {
    throw new Error(
      `Model "${clean}" was not found or is private on Hugging Face (HTTP ${metaRes.status}).`
    )
  }
  const meta = (await metaRes.json()) as {
    gated?: boolean | string
    siblings?: Array<{ rfilename?: string }>
  }
  if (meta.gated) {
    throw new Error(
      `Model "${clean}" is gated on Hugging Face and cannot be downloaded anonymously.`
    )
  }
  const hasOnnx = (meta.siblings ?? []).some((s) =>
    String(s.rfilename ?? '').endsWith('.onnx')
  )
  if (!hasOnnx) {
    throw new Error(
      `Model "${clean}" does not contain ONNX weights required for local reranking.`
    )
  }

  const bundle =
    bundlePromise && loadedModelName === clean
      ? await bundlePromise
      : await loadCrossEncoderBundle(clean)

  const probs = await runCrossEncoderScoring(bundle, [
    {
      query: 'Machine learning systems',
      document: 'Distributed training and inference optimization for neural networks.',
    },
  ])
  if (!Number.isFinite(probs[0])) {
    throw new Error(`Model "${clean}" did not return a valid reranker score.`)
  }

  return { model: clean, dtype: 'q8' }
}
