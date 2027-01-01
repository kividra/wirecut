import { HN_TOPIC_MIN_POINTS, SOURCE_TRUST } from '../../shared/constants.ts'
import { normalizeContentMix } from '../../shared/metrics.ts'
import type {
  ConnectorType,
  ResolvedReaderLens,
  Topic,
  TopicContentMix,
} from '../../shared/types.ts'

const MAX_ARXIV_CATEGORIES = 3
const FACET_MIN_CHARS = 2
const FACET_MAX_CHARS = 64
const MAX_KEYWORD_FACETS = 5
const MAX_DESC_FACET_WORDS = 4
const MAX_TOTAL_FACETS = 6
const MAX_FACET_QUERY_TERMS = 2
const MAX_SYNTH_ARXIV_FACETS = 3
const MAX_SYNTH_HN_FACETS = 2

export type TopicDomainContext =
  | 'ai_ml'
  | 'systems'
  | 'security'
  | 'science'
  | 'finance'
  | 'general'

export type TopicIntent = 'research' | 'engineering' | 'analysis' | 'general'

export interface CompiledFacet {
  /** Original user-entered phrase (e.g. "RSI", "Generalization") */
  raw: string
  /** Primary canonical concept (e.g. "recursive self-improvement", "generalization") */
  canonical: string
  /** Expanded synonyms / phrases for retrieval and embedding */
  expandedTerms: string[]
  /** Contextualized natural-language query for bi-encoder and cross-encoder */
  queryText: string
}

export interface CompiledSourceSpec {
  connectorType: ConnectorType
  name: string
  urlOrQuery: string
  siteUrl: string
  status: 'active' | 'trial'
  trustScore: number
  discoveryReason: string
}

export interface CompiledTopicIntent {
  topicId: string
  domain: TopicDomainContext
  intent: TopicIntent
  /** Resolved reader lens governing which external metrics are prioritized vs discounted */
  effectiveLens: ResolvedReaderLens
  /** Normalized per-topic content-mix quota and enabled content types */
  contentMix: TopicContentMix
  /** True when the user supplied specific sub-topics / focus keywords beyond the broad domain title */
  hasNarrowFocus: boolean
  /** ArXiv categories matching this topic's domain (when research-oriented) */
  arxivCategories: string[]
  /** Distinct focus facets extracted from description/keywords with domain-contextual acronym expansion */
  facets: CompiledFacet[]
  /** Expanded topic text for bi-encoder embeddings (acronyms expanded in domain context) */
  expandedTopicText: string
  /** Targeted retrieval sources synthesized directly from the user's interest facets & reader lens */
  synthesizedSources: CompiledSourceSpec[]
}

const DOMAIN_ACRONYMS: Record<TopicDomainContext, Record<string, string[]>> = {
  ai_ml: {
    rsi: ['recursive self-improvement', 'self-improving AI'],
    rl: ['reinforcement learning'],
    rlhf: ['reinforcement learning from human feedback', 'RLHF'],
    rlvr: ['reinforcement learning with verifiable rewards'],
    ood: ['out-of-distribution generalization', 'out-of-distribution'],
    cot: ['chain-of-thought reasoning', 'chain of thought'],
    icl: ['in-context learning'],
    moe: ['mixture of experts'],
    rag: ['retrieval-augmented generation'],
    sft: ['supervised fine-tuning'],
    dpo: ['direct preference optimization'],
    grpo: ['group relative policy optimization'],
    ttt: ['test-time training'],
    ttc: ['test-time compute', 'inference-time scaling'],
    agi: ['artificial general intelligence', 'AGI'],
    asi: ['artificial superintelligence'],
    llm: ['large language models', 'LLM'],
    llms: ['large language models'],
    vlm: ['vision-language models'],
    mechinterp: ['mechanistic interpretability'],
    peft: ['parameter-efficient fine-tuning', 'LoRA'],
    kv: ['KV cache', 'attention caching'],
  },
  systems: {
    wasm: ['WebAssembly', 'WASI'],
    ebpf: ['eBPF', 'Linux kernel'],
    jit: ['JIT compiler', 'just-in-time compilation'],
    wal: ['write-ahead log', 'database storage'],
    lsm: ['LSM-tree', 'storage engine'],
    mvcc: ['multi-version concurrency control'],
    crdt: ['CRDT', 'conflict-free replicated data types'],
    rdma: ['RDMA', 'high-speed networking'],
    io_uring: ['io_uring', 'Linux async IO'],
    simd: ['SIMD', 'vectorization'],
  },
  security: {
    cve: ['CVE vulnerability', 'security advisory'],
    rce: ['remote code execution'],
    xss: ['cross-site scripting'],
    ssrf: ['server-side request forgery'],
    zk: ['zero-knowledge proofs', 'zk-SNARK'],
    zkp: ['zero-knowledge proofs'],
    tee: ['trusted execution environment', 'confidential computing'],
  },
  science: {
    crispr: ['CRISPR gene editing'],
    mrna: ['mRNA therapeutics'],
    qec: ['quantum error correction'],
    euv: ['EUV lithography', 'semiconductor fabrication'],
  },
  finance: {
    rsi: ['relative strength index'],
    cpi: ['consumer price index', 'inflation'],
    gdp: ['gross domestic product', 'macroeconomics'],
    etf: ['exchange-traded fund'],
  },
  general: {},
}

const GENERIC_FACET_WORDS = new Set([
  'ai',
  'llm',
  'llms',
  'ml',
  'research',
  'paper',
  'papers',
  'study',
  'studies',
  'news',
  'articles',
  'blogs',
  'engineering',
  'software',
  'systems',
  'technology',
  'tech',
  'general',
  'topics',
  'stuff',
  'things',
  'latest',
  'new',
  'practical',
  'deep',
  'dive',
  'focus',
  'about',
  'related',
  'and',
  'the',
  'for',
  'with',
])

const RESEARCH_SIGNAL_RE =
  /\b(research|paper|papers|arxiv|preprint|theory|theoretical|generalization|grokking|scaling\s+laws?|alignment|interpretability|self[- ]improvement|self[- ]improving|self[- ]play|rsi|reinforcement\s+learning|neural\s+networks?|foundation\s+models?|mechanistic|benchmarks?|evaluations?|formal\s+math|theorem|biotech|physics|quantum|neuroscience|genomics|academic|science|scientific)\b/i

const AI_ML_DOMAIN_RE =
  /\b(ai|artificial\s+intelligence|llm|llms|language\s+models?|machine\s+learning|deep\s+learning|ml|neural|transformer|transformers|agents?|rlhf|alignment|interpretability|diffusion|inference|fine[- ]tuning|embeddings?|rag|agi|self[- ]improvement|generalization|grokking|scaling\s+laws?)\b/i

const SYSTEMS_DOMAIN_RE =
  /\b(systems?|database|databases|sqlite|postgres|kernel|linux|compiler|compilers|rust|golang|zig|distributed|storage|consensus|networking|webassembly|wasm|runtime|operating\s+system|performance|latency|crdt)\b/i

const SECURITY_DOMAIN_RE =
  /\b(security|infosec|cryptography|vulnerability|exploit|malware|appsec|zero[- ]knowledge|reverse\s+engineering|sandbox|cve)\b/i

const SCIENCE_DOMAIN_RE =
  /\b(physics|biotech|biology|chemistry|neuroscience|genomics|semiconductor|semiconductors|hardware|quantum|space|aerospace|energy|fusion|materials|robotics)\b/i

const FINANCE_DOMAIN_RE =
  /\b(markets?|macroeconomics?|economics?|finance|investing|trading|antitrust|policy|regulation|stocks?|bonds?|strategy|valuation)\b/i

function detectDomain(fullText: string): TopicDomainContext {
  if (AI_ML_DOMAIN_RE.test(fullText)) return 'ai_ml'
  if (SYSTEMS_DOMAIN_RE.test(fullText)) return 'systems'
  if (SECURITY_DOMAIN_RE.test(fullText)) return 'security'
  if (SCIENCE_DOMAIN_RE.test(fullText)) return 'science'
  if (FINANCE_DOMAIN_RE.test(fullText)) return 'finance'
  return 'general'
}

const TITLE_RESEARCH_RE =
  /\b(research|paper|papers|arxiv|preprint|theory|theoretical|science|scientific|academic|alignment|interpretability|generalization|grokking|physics|biotech|quantum|neuroscience)\b/i

const TITLE_ENGINEERING_RE =
  /\b(engineering|infrastructure|architecture|software\s+craft|open\s+source|releases?|devops|tooling|programming|systems|databases?)\b/i

function detectIntent(topicName: string, fullText: string): TopicIntent {
  if (TITLE_RESEARCH_RE.test(topicName)) return 'research'
  if (TITLE_ENGINEERING_RE.test(topicName)) return 'engineering'
  if (RESEARCH_SIGNAL_RE.test(fullText)) return 'research'
  if (
    /\b(engineering|architecture|debugging|compiler|database|kernel|rust|golang|systems|infrastructure|tooling|open\s+source|cli|release|code|programming)\b/i.test(
      fullText
    )
  ) {
    return 'engineering'
  }
  if (/\b(essay|essays|policy|macro|strategy|economics|history|analysis)\b/i.test(fullText)) {
    return 'analysis'
  }
  return 'general'
}

function selectArxivCategories(
  domain: TopicDomainContext,
  fullText: string
): string[] {
  if (domain === 'ai_ml') {
    const specific: string[] = []
    if (/\b(vision|image|video|multimodal|vlm|diffusion)\b/i.test(fullText)) {
      specific.push('cs.CV')
    }
    if (/\b(robot|robotics|embodied)\b/i.test(fullText)) {
      specific.push('cs.RO')
    }
    return [...specific, 'cs.LG', 'cs.AI', 'cs.CL'].slice(
      0,
      MAX_ARXIV_CATEGORIES
    )
  }
  if (domain === 'systems') {
    if (/\b(compiler|language|type\s+system|wasm|jit)\b/i.test(fullText)) {
      return ['cs.PL', 'cs.DC', 'cs.OS']
    }
    if (/\b(database|sql|storage)\b/i.test(fullText)) {
      return ['cs.DB', 'cs.DC']
    }
    return ['cs.DC', 'cs.OS', 'cs.SE']
  }
  if (domain === 'security') return ['cs.CR']
  if (domain === 'science') {
    if (/\b(quantum)\b/i.test(fullText)) return ['quant-ph']
    if (/\b(bio|genomic|protein|neuro)\b/i.test(fullText)) return ['q-bio']
    return ['physics']
  }
  return []
}

function cleanFacetCandidate(raw: string): string {
  return raw
    .replace(/^[\s•\-*]+/, '')
    .replace(
      /^(?:(?:latest|recent|new|top|key|core|deep|frontier)\s+)?(?:(?:ai|ml|llm|llms|machine\s+learning|deep\s+learning)\s+)?(?:research\s+)?(?:papers?|articles?|studies|work|methods?|advances?|topics?)\s+(?:on|about|in|for|regarding|covering)\s+/i,
      ''
    )
    .replace(
      /\b(focus\s+on|interested\s+in|especially|specifically|such\s+as|including|about|topics?:?)\b/gi,
      ''
    )
    .replace(/[.!?]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Splits a user's topic keywords & description into clean, distinct focus facets.
 * Explicit user-entered keywords take priority so prose descriptions like
 * "AI research papers on generalization and RSI" never leak generic words
 * ("AI research papers") into OpenReview/ArXiv search queries.
 */
function extractRawFocusFacets(topic: Topic): string[] {
  const nameLower = topic.name.trim().toLowerCase()
  const titleWords = new Set(
    nameLower
      .replace(/[^a-z0-9\s-]/g, ' ')
      .split(/\s+/)
      .filter(Boolean)
  )
  const desc = topic.description.trim()
  const candidates: string[] = []

  // 1. Prioritize explicit non-generic user keywords first
  if (topic.keywords.length > 0) {
    for (const kw of topic.keywords) {
      const clean = cleanFacetCandidate(kw)
      const low = clean.toLowerCase()
      if (
        clean.length >= FACET_MIN_CHARS &&
        clean.length <= FACET_MAX_CHARS &&
        !GENERIC_FACET_WORDS.has(low) &&
        !titleWords.has(low) &&
        low !== nameLower
      ) {
        candidates.push(clean)
      }
      if (candidates.length >= MAX_KEYWORD_FACETS) break
    }
  }

  // 2. Fall back to structured comma/conjunction phrases from description when no explicit specific keywords exist
  if (candidates.length === 0 && desc && desc.toLowerCase() !== nameLower) {
    const chunks = desc
      .split(/[,;\n/|]+|\s+(?:and|&)\s+/i)
      .map(cleanFacetCandidate)
      .filter(
        (c) => c.length >= FACET_MIN_CHARS && c.length <= FACET_MAX_CHARS
      )

    for (const chunk of chunks) {
      const words = chunk.split(/\s+/)
      if (words.length <= MAX_DESC_FACET_WORDS) {
        candidates.push(chunk)
      }
    }
  }

  // Deduplicate case-insensitively and strip purely generic words that match the broad title
  const seen = new Set<string>()
  const unique: string[] = []
  for (const c of candidates) {
    const low = c.toLowerCase()
    if (GENERIC_FACET_WORDS.has(low) || low === nameLower) continue
    if (seen.has(low)) continue
    seen.add(low)
    unique.push(c)
  }

  return unique.slice(0, MAX_TOTAL_FACETS)
}

function expandFacet(
  raw: string,
  domain: TopicDomainContext,
  topicName: string
): CompiledFacet {
  const low = raw.trim().toLowerCase()
  const domainMap = DOMAIN_ACRONYMS[domain] ?? {}
  const directExpansion = domainMap[low]

  if (directExpansion && directExpansion.length > 0) {
    const canonical = directExpansion[0]
    const expandedTerms = Array.from(new Set(directExpansion))
    return {
      raw,
      canonical,
      expandedTerms,
      queryText: `${topicName}: ${expandedTerms.join(', ')}`,
    }
  }

  // Also check if a multi-word facet contains a known domain acronym token (e.g. "LLM OOD")
  const tokens = low.split(/\s+/)
  const expandedList = [raw.trim()]
  for (const tok of tokens) {
    const exp = domainMap[tok]
    if (exp && exp[0] && !low.includes(exp[0].toLowerCase())) {
      expandedList.push(exp[0])
    }
  }

  // Domain-specific high-value recall enrichments for core research terms
  if (domain === 'ai_ml') {
    if (low === 'generalization') {
      expandedList.push(
        'generalization language models',
        'out-of-distribution generalization',
        'grokking'
      )
    } else if (
      low === 'recursive self-improvement' ||
      low === 'recursive self improvement'
    ) {
      expandedList.push('self-improving', 'self-improving AI', 'self-play')
    }
  }

  const deduped = Array.from(
    new Set(expandedList.map((s) => s.trim()).filter(Boolean))
  )
  return {
    raw,
    canonical: deduped[0] ?? raw.trim(),
    expandedTerms: deduped,
    queryText: `${topicName}: ${deduped.slice(0, MAX_FACET_QUERY_TERMS).join(', ')}`,
  }
}

function escapeArxivTitleClause(term: string): string {
  const clean = term.replace(/["()]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  // Title-scoped (`ti:`) prevents matching papers that mention a keyword once in passing inside the abstract
  return clean.includes(' ') ? `ti:"${clean}"` : `ti:${clean}`
}

function buildArxivFacetQuery(
  facet: CompiledFacet,
  categories: string[]
): string {
  const termClauses = facet.expandedTerms
    .slice(0, MAX_FACET_QUERY_TERMS)
    .map(escapeArxivTitleClause)
    .filter(Boolean)
  if (termClauses.length === 0) return ''

  const termExpr =
    termClauses.length === 1 ? termClauses[0] : `(${termClauses.join(' OR ')})`
  if (categories.length === 0) return termExpr

  const catExpr =
    categories.length === 1
      ? `cat:${categories[0]}`
      : `(${categories.map((c) => `cat:${c}`).join(' OR ')})`
  return `${catExpr} AND ${termExpr}`
}

function buildHnTopicFacetQuery(facet: CompiledFacet): string {
  const clauses: string[] = []
  const seen = new Set<string>()
  const addClause = (term: string) => {
    const clean = term.replace(/["()|]/g, ' ').replace(/\s+/g, ' ').trim()
    if (!clean) return
    const key = clean.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    clauses.push(clean.includes(' ') ? `"${clean}"` : clean)
  }

  addClause(facet.canonical)
  for (const t of facet.expandedTerms) {
    if (clauses.length >= MAX_FACET_QUERY_TERMS) break
    const normalized =
      t.toLowerCase() === 'self-improving ai' ? 'self-improving' : t
    addClause(normalized)
  }
  return clauses.length > 0 ? `hn-topic:${clauses.join('||')}` : ''
}

function buildHnFacetQuery(
  facet: CompiledFacet,
  domain: TopicDomainContext,
  intent: TopicIntent
): string {
  const primary = facet.canonical.replace(/["()]/g, ' ').trim()
  if (!primary) return ''
  const domainAnchor =
    domain === 'ai_ml'
      ? intent === 'research'
        ? 'llm OR paper OR ai'
        : 'llm OR ai'
      : domain === 'systems'
      ? 'systems'
      : ''

  if (primary.includes(' ')) {
    return `search:"${primary}"`
  }
  return domainAnchor ? `search:${primary} ${domainAnchor}` : `search:${primary}`
}

export function resolveEffectiveLens(
  topic: Pick<Topic, 'lens'>,
  intent: TopicIntent
): ResolvedReaderLens {
  if (
    topic.lens === 'researcher' ||
    topic.lens === 'engineer' ||
    topic.lens === 'balanced'
  ) {
    return topic.lens
  }
  if (intent === 'research') return 'researcher'
  if (intent === 'engineering') return 'engineer'
  return 'balanced'
}

/**
 * Compiles a plain-English Topic into a domain-agnostic Interest Specification:
 * - Classifies domain context, intent, and resolved Signal Balance Lens
 * - Extracts distinct focus facets from keywords/description with domain-contextual acronym expansion
 * - Synthesizes clean, domain-agnostic discovery queries (high-signal HN topic discussions for any domain,
 *   and title-scoped ArXiv streams only when a topic explicitly seeks academic/scientific papers)
 */
export function compileTopicIntent(topic: Topic): CompiledTopicIntent {
  const combined = `${topic.name} ${topic.description} ${topic.keywords.join(' ')}`
  const domain = detectDomain(combined)
  const intent = detectIntent(topic.name, combined)
  const effectiveLens = resolveEffectiveLens(topic, intent)
  const contentMix = normalizeContentMix(topic.contentMix, effectiveLens)
  const arxivCategories = selectArxivCategories(domain, combined)

  const rawFacets = extractRawFocusFacets(topic)
  const facets = rawFacets.map((raw) => expandFacet(raw, domain, topic.name))
  const hasNarrowFocus = facets.length > 0

  // Build acronym-expanded embedding text so abbreviations resolve cleanly in domain context
  const expandedFacetSummary = facets
    .map((f) =>
      f.raw.toLowerCase() !== f.canonical.toLowerCase()
        ? `${f.canonical} (${f.expandedTerms.join(', ')})`
        : f.expandedTerms.join(', ')
    )
    .join('; ')

  const kwText =
    topic.keywords.length > 0 ? ` Keywords: ${topic.keywords.join(', ')}.` : ''
  const expandedTopicText = [
    `${topic.name}.`,
    expandedFacetSummary ? `Focus areas: ${expandedFacetSummary}.` : `${topic.description}.`,
    kwText,
  ]
    .filter(Boolean)
    .join(' ')
    .trim()

  const synthesizedSources: CompiledSourceSpec[] = []

  if (intent === 'research' || effectiveLens === 'researcher') {
    // 1. General title-scoped ArXiv stream across any academic/scientific discipline when papers are enabled
    if (contentMix.enabledKinds.includes('paper')) {
      if (facets.length > 0) {
        for (const facet of facets.slice(0, MAX_SYNTH_ARXIV_FACETS)) {
          const arxivQuery = buildArxivFacetQuery(facet, arxivCategories)
          if (!arxivQuery) continue
          const label =
            facet.raw.toLowerCase() !== facet.canonical.toLowerCase()
              ? `${facet.raw} (${facet.canonical})`
              : facet.canonical
          synthesizedSources.push({
            connectorType: 'arxiv',
            name: `ArXiv: ${label}`,
            urlOrQuery: `arxiv-vetted:${arxivQuery}`,
            siteUrl: `https://arxiv.org/search/?query=${encodeURIComponent(
              facet.canonical
            )}&searchtype=title`,
            status: 'active',
            trustScore: SOURCE_TRUST.active,
            discoveryReason: `Title-scoped ArXiv query for "${facet.canonical}"`,
          })
        }
      } else if (arxivCategories.length > 0) {
        synthesizedSources.push({
          connectorType: 'arxiv',
          name: `ArXiv (${arxivCategories.join(', ')})`,
          urlOrQuery: arxivCategories.join(','),
          siteUrl: `https://arxiv.org/list/${arxivCategories[0]}/recent`,
          status: 'active',
          trustScore: SOURCE_TRUST.active,
          discoveryReason: `Compiled ArXiv category stream for ${topic.name}`,
        })
      }
    }

    // 2. High-signal exact-title HN discussions per focus facet (works across any technical/scientific domain)
    for (const facet of facets.slice(0, MAX_SYNTH_HN_FACETS)) {
      const hnQuery = buildHnTopicFacetQuery(facet)
      if (!hnQuery) continue
      const label =
        facet.raw.toLowerCase() !== facet.canonical.toLowerCase()
          ? `${facet.raw} / ${facet.canonical}`
          : facet.canonical
      synthesizedSources.push({
        connectorType: 'hackernews',
        name: `HN Topic: ${label}`,
        urlOrQuery: hnQuery,
        siteUrl: `https://hn.algolia.com/?q=${encodeURIComponent(facet.canonical)}`,
        status: 'active',
        trustScore: SOURCE_TRUST.active,
        discoveryReason: `High-signal HN discussions (>=${HN_TOPIC_MIN_POINTS} pts) for "${facet.canonical}"`,
      })
    }
  } else if (facets.length > 0) {
    // Non-academic topic with specific focus facets -> synthesize targeted HN search streams
    for (const facet of facets.slice(0, MAX_SYNTH_HN_FACETS)) {
      const hnQuery = buildHnFacetQuery(facet, domain, intent)
      if (!hnQuery) continue
      synthesizedSources.push({
        connectorType: 'hackernews',
        name: `HN Search: ${facet.canonical}`,
        urlOrQuery: hnQuery,
        siteUrl: `https://hn.algolia.com/?q=${encodeURIComponent(facet.canonical)}`,
        status: 'trial',
        trustScore: SOURCE_TRUST.trial,
        discoveryReason: `Compiled topic search for "${facet.canonical}"`,
      })
    }
  }

  return {
    topicId: topic.id,
    domain,
    intent,
    effectiveLens,
    contentMix,
    hasNarrowFocus,
    arxivCategories,
    facets,
    expandedTopicText,
    synthesizedSources,
  }
}
