import { z } from 'zod'
import {
  TOPIC_COACH_MAX_TOPICS,
  TOPIC_NAME_MIN_LENGTH,
  TOPIC_WEIGHT,
} from '../../shared/constants.ts'
import type {
  ReaderLens,
  TopicCoachDraft,
  TopicCoachRequest,
  TopicCoachResponse,
} from '../../shared/types.ts'
import type { AppDatabase } from '../db/database.ts'
import { callLlmWithWebSearch, isLlmConfigured } from '../llm/adapter.ts'

const COACH_LIMITS = {
  topicNameMax: 120,
  descriptionMin: 10,
  descriptionMax: 500,
  keywordMaxChars: 60,
  keywordsTargetMin: 3,
  keywordsTargetMax: 6,
  keywordsMaxCount: 8,
  rationaleMaxChars: 300,
  replyMaxChars: 1800,
  questionMaxChars: 260,
  questionsTargetMin: 2,
  questionsTargetMax: 3,
  questionsMaxCount: 4,
  antiInterestMaxChars: 120,
  antiInterestsTargetMin: 3,
  antiInterestsTargetMax: 6,
  antiInterestsMaxCount: 10,
  steeringHintMaxChars: 360,
  transcriptMaxMessages: 16,
} as const

const COACH_LLM_TIMEOUT_MS = 45000
const COACH_LLM_MAX_TOKENS = 8192

const RawDraftTopicSchema = z.object({
  name: z
    .string()
    .trim()
    .min(TOPIC_NAME_MIN_LENGTH)
    .max(COACH_LIMITS.topicNameMax),
  description: z
    .string()
    .trim()
    .min(COACH_LIMITS.descriptionMin)
    .max(COACH_LIMITS.descriptionMax),
  keywords: z
    .array(z.string().trim().min(1).max(COACH_LIMITS.keywordMaxChars))
    .min(1)
    .max(COACH_LIMITS.keywordsMaxCount)
    .default([]),
  lens: z.enum(['auto', 'researcher', 'engineer', 'balanced']).default('balanced'),
  weight: z
    .number()
    .min(TOPIC_WEIGHT.min)
    .max(TOPIC_WEIGHT.max)
    .default(TOPIC_WEIGHT.default),
  rationale: z.string().trim().max(COACH_LIMITS.rationaleMaxChars).optional(),
})

const RawCoachPayloadSchema = z.object({
  reply: z.string().trim().min(1).max(COACH_LIMITS.replyMaxChars),
  questions: z
    .array(z.string().trim().min(1).max(COACH_LIMITS.questionMaxChars))
    .max(COACH_LIMITS.questionsMaxCount)
    .default([]),
  readyToSave: z.boolean().default(false),
  draft: z
    .object({
      topics: z.array(RawDraftTopicSchema).max(TOPIC_COACH_MAX_TOPICS).default([]),
      suggestedAntiInterests: z
        .array(z.string().trim().min(1).max(COACH_LIMITS.antiInterestMaxChars))
        .max(COACH_LIMITS.antiInterestsMaxCount)
        .default([]),
      scoutSteeringHint: z
        .string()
        .trim()
        .max(COACH_LIMITS.steeringHintMaxChars)
        .optional(),
    })
    .nullable()
    .optional(),
})

function extractJsonObject(text: string): unknown {
  const trimmed = text.trim()
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1].trim() : trimmed
  const first = candidate.indexOf('{')
  const last = candidate.lastIndexOf('}')
  if (first === -1 || last <= first) {
    return null
  }
  try {
    return JSON.parse(candidate.slice(first, last + 1))
  } catch {
    return null
  }
}

function normalizeLens(raw: unknown): ReaderLens {
  if (raw === 'researcher' || raw === 'engineer' || raw === 'balanced' || raw === 'auto') {
    return raw
  }
  return 'balanced'
}

function parseCoachResponse(text: string): {
  reply: string
  questions: string[]
  draft: TopicCoachDraft | null
  readyToSave: boolean
} {
  const parsedObj = extractJsonObject(text)
  const strict = RawCoachPayloadSchema.safeParse(parsedObj)
  if (strict.success) {
    const draft =
      strict.data.draft && strict.data.draft.topics.length > 0
        ? {
            topics: strict.data.draft.topics,
            suggestedAntiInterests: strict.data.draft.suggestedAntiInterests,
            scoutSteeringHint: strict.data.draft.scoutSteeringHint || undefined,
          }
        : null
    return {
      reply: strict.data.reply,
      questions: strict.data.questions,
      draft,
      readyToSave: Boolean(draft && (strict.data.readyToSave || strict.data.questions.length === 0)),
    }
  }

  // Resilient salvage when one sub-field is slightly off-schema
  if (parsedObj && typeof parsedObj === 'object') {
    const rec = parsedObj as Record<string, unknown>
    const reply =
      typeof rec.reply === 'string' && rec.reply.trim()
        ? rec.reply.trim().slice(0, COACH_LIMITS.replyMaxChars)
        : 'Here is a refined draft topic profile based on your goals.'
    const questions = Array.isArray(rec.questions)
      ? rec.questions
          .filter((q): q is string => typeof q === 'string' && q.trim().length > 0)
          .map((q) => q.trim().slice(0, COACH_LIMITS.questionMaxChars))
          .slice(0, COACH_LIMITS.questionsMaxCount)
      : []

    let draft: TopicCoachDraft | null = null
    if (rec.draft && typeof rec.draft === 'object') {
      const d = rec.draft as Record<string, unknown>
      const rawTopics = Array.isArray(d.topics) ? d.topics : []
      const topics = rawTopics
        .map((item) => {
          if (!item || typeof item !== 'object') return null
          const t = item as Record<string, unknown>
          const name =
            typeof t.name === 'string'
              ? t.name.trim().slice(0, COACH_LIMITS.topicNameMax)
              : ''
          const description =
            typeof t.description === 'string'
              ? t.description.trim().slice(0, COACH_LIMITS.descriptionMax)
              : ''
          if (
            name.length < TOPIC_NAME_MIN_LENGTH ||
            description.length < COACH_LIMITS.descriptionMin
          ) {
            return null
          }
          const keywords = Array.isArray(t.keywords)
            ? t.keywords
                .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
                .map((k) => k.trim().slice(0, COACH_LIMITS.keywordMaxChars))
                .slice(0, COACH_LIMITS.keywordsMaxCount)
            : []
          const weightNum = typeof t.weight === 'number' && Number.isFinite(t.weight)
            ? Math.max(TOPIC_WEIGHT.min, Math.min(TOPIC_WEIGHT.max, t.weight))
            : TOPIC_WEIGHT.default
          return {
            name,
            description,
            keywords,
            lens: normalizeLens(t.lens),
            weight: weightNum,
            rationale:
              typeof t.rationale === 'string' && t.rationale.trim()
                ? t.rationale.trim().slice(0, COACH_LIMITS.rationaleMaxChars)
                : undefined,
          }
        })
        .filter((t): t is NonNullable<typeof t> => t !== null)
        .slice(0, TOPIC_COACH_MAX_TOPICS)

      if (topics.length > 0) {
        const suggestedAntiInterests = Array.isArray(d.suggestedAntiInterests)
          ? d.suggestedAntiInterests
              .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
              .map((s) => s.trim().slice(0, COACH_LIMITS.antiInterestMaxChars))
              .slice(0, COACH_LIMITS.antiInterestsMaxCount)
          : []
        const scoutSteeringHint =
          typeof d.scoutSteeringHint === 'string' && d.scoutSteeringHint.trim()
            ? d.scoutSteeringHint
                .trim()
                .slice(0, COACH_LIMITS.steeringHintMaxChars)
            : undefined
        draft = { topics, suggestedAntiInterests, scoutSteeringHint }
      }
    }

    return {
      reply,
      questions,
      draft,
      readyToSave: Boolean(draft && (rec.readyToSave === true || questions.length === 0)),
    }
  }

  // Plain-text fallback so the conversation never crashes on non-JSON replies
  return {
    reply:
      text.trim().slice(0, COACH_LIMITS.replyMaxChars) ||
      'Tell me what subjects or questions you want to follow.',
    questions: [],
    draft: null,
    readyToSave: false,
  }
}

function buildTopicCoachPrompts(
  appDb: AppDatabase,
  req: TopicCoachRequest
): { system: string; user: string } {
  const profile = appDb.getProfile()
  const existingTopics = appDb.listTopics().filter((t) => t.enabled)

  const system = `You are Wirecut's interactive Topic Profile Architect.
Your job is to collaborate briefly with the reader to turn a rough interest into a crisp, high-signal Wirecut Topic Profile that powers BOTH local semantic ranking (bi-encoder + Cross-Encoder) AND Wirecut's Web-Search Source Scout.

How Wirecut uses a Topic Profile:
1. "name": Clear, scoped subject name (neither overly broad like "Tech" nor a single narrow headline).
2. "description": 1-2 dense sentences naming the concrete sub-problems, methods, open questions, and intellectual angle the reader wants. Rich domain vocabulary dramatically improves semantic retrieval and Source Scout precision.
3. "keywords": ${COACH_LIMITS.keywordsTargetMin}-${COACH_LIMITS.keywordsTargetMax} precise technical anchor terms (avoid generic words or ambiguous acronyms without expansion, e.g., prefer "recursive self-improvement (RSI)" over bare "RSI").
4. "lens":
   - "researcher": prioritizes primary literature, formal venues, deep theory, and empirical critique.
   - "engineer": prioritizes first-hand practitioner writeups, systems trade-offs, postmortems, and open-source releases.
   - "balanced": blends deep essays, empirical reporting, and informed commentary.
5. "suggestedAntiInterests": ${COACH_LIMITS.antiInterestsTargetMin}-${COACH_LIMITS.antiInterestsTargetMax} concrete recurring noise/slop patterns in that field (e.g., vendor PR, hype listicles, clickbait).
6. "scoutSteeringHint": 1 concise sentence telling Source Scout what primary voices, skeptics, or blindspots to prioritize.

Conversation rules:
- Be concise, direct, and intellectually sharp — never sycophantic.
- If the user's request is broad or ambiguous (e.g., "AI" or "finance"), ask ${COACH_LIMITS.questionsTargetMin}-${COACH_LIMITS.questionsTargetMax} high-leverage clarifying questions (subfields/open questions, altitude/lens, what noise they hate) AND optionally include an initial editable draft only if enough signal exists; otherwise set "draft": null until they answer.
- If the user already gave concrete subtopics/angle OR answered your clarifying questions OR asked to draft now, return a strong complete "draft" (1 to ${TOPIC_COACH_MAX_TOPICS} topics if their interests clearly span distinct fields) and set "readyToSave": true.
- On follow-up turns, update the draft directly to incorporate their edits/refinements.
- Avoid duplicating existing topics unless the user asks to refine one.

Respond ONLY with valid JSON matching:
{
  "reply": "Short conversational response (2-4 sentences max)",
  "questions": ["Optional sharp clarifying question 1", "..."],
  "readyToSave": true,
  "draft": {
    "topics": [
      {
        "name": "Topic Name",
        "description": "Dense 1-2 sentence scope of sub-problems, methods, and open questions.",
        "keywords": ["anchor term 1", "anchor term 2", "anchor term 3"],
        "lens": "researcher" | "engineer" | "balanced",
        "weight": ${TOPIC_WEIGHT.default},
        "rationale": "1-sentence explanation of why this scope works well for Source Scout & ranking."
      }
    ],
    "suggestedAntiInterests": ["recurring noise pattern 1", "recurring noise pattern 2"],
    "scoutSteeringHint": "1-sentence steering hint to pass directly to Source Scout."
  }
}
Set "draft": null when you still need the user's answers before proposing topics.`

  const existingSummary =
    existingTopics.length > 0
      ? existingTopics
          .map(
            (t) =>
              `- ${t.name} [${t.lens}] (keywords: ${t.keywords.join(', ') || 'none'}): ${t.description}`
          )
          .join('\n')
      : '(none yet)'

  const transcript = req.messages
    .slice(-COACH_LIMITS.transcriptMaxMessages)
    .map((m) => `${m.role === 'user' ? 'READER' : 'ARCHITECT'}: ${m.content.trim()}`)
    .join('\n\n')

  const user = `EXISTING ENABLED TOPICS:
${existingSummary}

EXISTING ANTI-INTERESTS:
${profile.antiInterestsText.trim() || '(none yet)'}

CONVERSATION SO FAR:
${transcript}

Produce the next JSON response.`

  return { system, user }
}

export interface TopicCoachDeps {
  callLlm?: typeof callLlmWithWebSearch
}

export async function runTopicCoach(
  appDb: AppDatabase,
  req: TopicCoachRequest,
  deps?: TopicCoachDeps
): Promise<TopicCoachResponse> {
  const profile = appDb.getProfile()
  if (!isLlmConfigured(profile.llmConfig)) {
    throw new Error(
      'Configure an LLM API key (or local Ollama) in Settings before using the AI Topic Profile Helper.'
    )
  }

  const cleanMessages = req.messages
    .map((m) => ({
      role: m.role,
      content: m.content.trim(),
    }))
    .filter((m) => m.content.length > 0)

  if (cleanMessages.length === 0) {
    throw new Error('Describe what you want to follow to start building a topic profile.')
  }

  const overrideModel = req.model?.trim()
  const effectiveCfg = {
    ...profile.llmConfig,
    ...(overrideModel ? { model: overrideModel } : {}),
    webSearchEnabled: false,
  }

  const prompts = buildTopicCoachPrompts(appDb, {
    ...req,
    messages: cleanMessages,
  })
  const callLlm = deps?.callLlm ?? callLlmWithWebSearch
  const res = await callLlm(effectiveCfg, prompts.system, prompts.user, {
    timeoutMs: COACH_LLM_TIMEOUT_MS,
    maxTokens: COACH_LLM_MAX_TOKENS,
  })

  const parsed = parseCoachResponse(res.text)
  return {
    reply: parsed.reply,
    questions: parsed.questions,
    draft: parsed.draft,
    readyToSave: parsed.readyToSave,
    provider: effectiveCfg.provider,
    model: res.model,
  }
}
