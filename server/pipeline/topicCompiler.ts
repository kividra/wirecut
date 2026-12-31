import { normalizeContentMix } from '../../shared/metrics.ts'
import type {
  ConnectorType,
  ResolvedReaderLens,
  Topic,
  TopicContentMix,
} from '../../shared/types.ts'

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
    const cats = ['cs.LG', 'cs.AI', 'cs.CL']
    if (/\b(vision|image|video|multimodal|vlm|diffusion)\b/i.test(fullText)) {
      cats.push('cs.CV')
    }
    if (/\b(robot|robotics|embodied)\b/i.test(fullText)) {
      cats.push('cs.RO')
    }
    return cats.slice(0, 3)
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
        clean.length >= 2 &&
        clean.length <= 64 &&
        !GENERIC_FACET_WORDS.has(low) &&
        !titleWords.has(low) &&
        low !== nameLower
      ) {
        candidates.push(clean)
      }
      if (candidates.length >= 5) break
    }
  }

  // 2. Fall back to structured comma/conjunction phrases from description when no explicit specific keywords exist
  if (candidates.length === 0 && desc && desc.toLowerCase() !== nameLower) {
    const chunks = desc
      .split(/[,;\n/|]+|\s+(?:and|&)\s+/i)
      .map(cleanFacetCandidate)
      .filter((c) => c.length >= 2 && c.length <= 64)

    for (const chunk of chunks) {
      const words = chunk.split(/\s+/)
      if (words.length <= 4) {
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

  return unique.slice(0, 6)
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
    queryText: `${topicName}: ${deduped.slice(0, 2).join(', ')}`,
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
    .slice(0, 2)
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

function buildHfPaperFacetQuery(facet: CompiledFacet): string {
  const queries: string[] = []
  const seen = new Set<string>()
  const add = (term: string) => {
    const clean = term.replace(/["()|]/g, ' ').replace(/\s+/g, ' ').trim()
    if (!clean) return
    const key = clean.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    queries.push(clean)
  }

  // Prefer specific multi-word research phrases over broad single words in HF Papers Search
  const multiWord = facet.expandedTerms.filter((t) => t.includes(' '))
  const singleWord = facet.expandedTerms.filter((t) => !t.includes(' '))
  for (const t of [...multiWord, ...singleWord]) {
    add(t)
    if (queries.length >= 3) break
  }
  if (queries.length === 0) add(facet.canonical)
  return `hf:search:${queries.slice(0, 3).join('||')}`
}

function buildHnResearchFacetQuery(facet: CompiledFacet): string {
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
    if (clauses.length >= 2) break
    // Use concise high-precision secondary phrase (e.g. "self-improving" instead of "self-improving AI")
    const normalized =
      t.toLowerCase() === 'self-improving ai' ? 'self-improving' : t
    addClause(normalized)
  }
  return clauses.length > 0 ? `hn-research:${clauses.join('||')}` : ''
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

function buildOpenReviewFacetQuery(facet: CompiledFacet): string {
  const queries: string[] = []
  const seen = new Set<string>()
  const add = (term: string) => {
    const clean = term.replace(/["()|]/g, ' ').replace(/\s+/g, ' ').trim()
    if (!clean) return
    const key = clean.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    queries.push(clean)
  }

  add(facet.canonical)
  for (const t of facet.expandedTerms) {
    if (queries.length >= 2) break
    if (t.toLowerCase() === 'generalization language models') continue
    add(t)
  }
  return queries.length > 0 ? `openreview:${queries.join('||')}` : ''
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
 * Compiles a plain-English Topic into a structured Interest Specification:
 * - Classifies domain context, intent, and resolved Reader Lens (Researcher vs AI Engineer vs Balanced)
 * - Extracts distinct focus facets from description/keywords with domain-contextual acronym expansion
 * - Synthesizes lens-appropriate retrieval sources:
 *   - Researcher lens: OpenReview peer-reviewed papers + title-scoped venue-parsed ArXiv + HN research discussions
 *     (HF Papers kept as optional trial clearly labeled as Engineer Adoption, not dominating the feed)
 *   - AI Engineer lens: Hugging Face Papers Search + HF Daily Papers + HN discussions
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

  // Build acronym-expanded embedding text so e.g. "RSI" embeds as "recursive self-improvement"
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
    if (domain === 'ai_ml') {
      if (effectiveLens === 'researcher' || effectiveLens === 'balanced') {
        // 1. OpenReview peer-reviewed & conference-submitted papers per focus facet (ICLR/NeurIPS/ICML/TMLR)
        for (const facet of facets.slice(0, 3)) {
          const orQuery = buildOpenReviewFacetQuery(facet)
          if (!orQuery) continue
          const label =
            facet.raw.toLowerCase() !== facet.canonical.toLowerCase()
              ? `${facet.raw} (${facet.canonical})`
              : facet.canonical
          synthesizedSources.push({
            connectorType: 'arxiv',
            name: `OpenReview: ${label}`,
            urlOrQuery: orQuery,
            siteUrl: `https://openreview.net/search?term=${encodeURIComponent(
              facet.canonical
            )}`,
            status: 'active',
            trustScore: 0.8,
            discoveryReason: `Peer-reviewed OpenReview conference search for "${facet.canonical}"`,
          })
        }

        // 2. Title-scoped ArXiv with <arxiv:comment> venue extraction (prioritizes NeurIPS/ICLR/ICML/COLT accepted papers)
        for (const facet of facets.slice(0, 3)) {
          const arxivQuery = buildArxivFacetQuery(facet, arxivCategories)
          if (!arxivQuery) continue
          const label =
            facet.raw.toLowerCase() !== facet.canonical.toLowerCase()
              ? `${facet.raw} (${facet.canonical})`
              : facet.canonical
          synthesizedSources.push({
            connectorType: 'arxiv',
            name: `ArXiv Venues: ${label}`,
            urlOrQuery: `arxiv-vetted:${arxivQuery}`,
            siteUrl: `https://arxiv.org/search/?query=${encodeURIComponent(
              facet.canonical
            )}&searchtype=title`,
            status: 'active',
            trustScore: 0.74,
            discoveryReason: `Title-scoped ArXiv search prioritizing peer-reviewed venue acceptances for "${facet.canonical}"`,
          })
        }
      }

      // 3. Hugging Face Papers Search: primary active source for Engineer lens;
      //    secondary trial source for Researcher lens (transparently tagged as Engineer Adoption)
      for (const facet of facets.slice(0, 3)) {
        const hfQuery = buildHfPaperFacetQuery(facet)
        if (!hfQuery) continue
        const label =
          facet.raw.toLowerCase() !== facet.canonical.toLowerCase()
            ? `${facet.raw} (${facet.canonical})`
            : facet.canonical
        synthesizedSources.push({
          connectorType: 'arxiv',
          name: `HF Papers: ${label}`,
          urlOrQuery: hfQuery,
          siteUrl: `https://huggingface.co/papers?q=${encodeURIComponent(
            facet.canonical
          )}`,
          status: effectiveLens === 'researcher' ? 'trial' : 'active',
          trustScore: effectiveLens === 'researcher' ? 0.58 : 0.78,
          discoveryReason:
            effectiveLens === 'researcher'
              ? `Hugging Face practitioner-voted papers for "${facet.canonical}" (engineer adoption signal; discounted under Researcher lens)`
              : `Hugging Face practitioner-voted papers for "${facet.canonical}"`,
        })
      }

      // 4. Human-curated AI research publications (also automatically extract cited ArXiv papers & breakdowns)
      if (
        contentMix.enabledKinds.includes('paper') ||
        contentMix.enabledKinds.includes('essay')
      ) {
        synthesizedSources.push({
          connectorType: 'rss',
          name: 'DAIR.AI — Top AI Papers of the Week',
          urlOrQuery: 'https://nlp.elvissaravia.com/feed',
          siteUrl: 'https://nlp.elvissaravia.com',
          status: 'active',
          trustScore: 0.82,
          discoveryReason: `Human-curated weekly AI paper selections & breakdowns for ${topic.name}`,
        })
        synthesizedSources.push({
          connectorType: 'rss',
          name: 'The AI Timeline (bycloud)',
          urlOrQuery: 'https://mail.bycloud.ai/feed',
          siteUrl: 'https://mail.bycloud.ai',
          status: 'active',
          trustScore: 0.82,
          discoveryReason: `Weekly cutting-edge AI paper breakdowns & cited preprints for ${topic.name}`,
        })
        synthesizedSources.push({
          connectorType: 'rss',
          name: 'Turing Post',
          urlOrQuery: 'https://www.turingpost.com/feed',
          siteUrl: 'https://www.turingpost.com',
          status: 'active',
          trustScore: 0.8,
          discoveryReason: `First-principles AI 101 guides, deep dives & research maps for ${topic.name}`,
        })
      }

      // 4a. Hugging Face Daily Papers (active for Engineer/Balanced, trial for Researcher)
      if (effectiveLens !== 'researcher') {
        synthesizedSources.push({
          connectorType: 'arxiv',
          name: 'Hugging Face Daily Papers',
          urlOrQuery: 'hf:daily',
          siteUrl: 'https://huggingface.co/papers',
          status: 'active',
          trustScore: 0.74,
          discoveryReason: `Curated high-traction daily AI/ML papers for ${topic.name}`,
        })
      }

      // 4b. Research Opportunities (Active Tier-1 OpenReview CFPs/Workshops + ICLR/NeurIPS official announcements)
      if (contentMix.enabledKinds.includes('opportunity')) {
        synthesizedSources.push({
          connectorType: 'arxiv',
          name: 'OpenReview: Active AI CFPs & Workshops',
          urlOrQuery: 'openreview-venues:ai',
          siteUrl: 'https://openreview.net/venues',
          status: 'active',
          trustScore: 0.72,
          discoveryReason: `Active tier-1 ML/AI conferences, workshops, and challenge calls for ${topic.name}`,
        })
        synthesizedSources.push({
          connectorType: 'rss',
          name: 'ICLR Blog',
          urlOrQuery: 'https://blog.iclr.cc/feed/',
          siteUrl: 'https://blog.iclr.cc',
          status: 'active',
          trustScore: 0.74,
          discoveryReason: `Official ICLR submission policies, workshops, and outstanding paper announcements for ${topic.name}`,
        })
        synthesizedSources.push({
          connectorType: 'rss',
          name: 'NeurIPS Blog',
          urlOrQuery: 'https://blog.neurips.cc/feed/',
          siteUrl: 'https://blog.neurips.cc',
          status: 'active',
          trustScore: 0.74,
          discoveryReason: `Official NeurIPS tracks, awards, prizes, and calls for ${topic.name}`,
        })
      }

      // 4c. Open-Source Releases, Weights & Benchmarks (Hugging Face Blog)
      if (contentMix.enabledKinds.includes('release')) {
        synthesizedSources.push({
          connectorType: 'rss',
          name: 'Hugging Face Blog',
          urlOrQuery: 'https://huggingface.co/blog/feed.xml',
          siteUrl: 'https://huggingface.co/blog',
          status: effectiveLens === 'engineer' ? 'active' : 'trial',
          trustScore: effectiveLens === 'engineer' ? 0.74 : 0.62,
          discoveryReason: `Open-weight model, adapter, and evaluation releases for ${topic.name}`,
        })
      }

      // 4d. Frontier Lab Announcements, Compute & Policy Shifts (Epoch AI + Anthropic News)
      if (contentMix.enabledKinds.includes('industry_policy')) {
        synthesizedSources.push({
          connectorType: 'rss',
          name: 'Epoch AI',
          urlOrQuery: 'https://epoch.ai/atom.xml',
          siteUrl: 'https://epoch.ai',
          status: 'active',
          trustScore: 0.74,
          discoveryReason: `Empirical AI scaling, compute, and frontier capability analysis for ${topic.name}`,
        })
        synthesizedSources.push({
          connectorType: 'rss',
          name: 'Anthropic News',
          urlOrQuery:
            'https://raw.githubusercontent.com/Olshansk/rss-feeds/main/feeds/feed_anthropic_news.xml',
          siteUrl: 'https://www.anthropic.com/news',
          status: 'active',
          trustScore: 0.72,
          discoveryReason: `Frontier lab research, safety, and policy updates for ${topic.name}`,
        })
      }
    } else if (facets.length > 0) {
      // Non-AI research domains: title-scoped ArXiv API queries with venue-comment extraction
      for (const facet of facets.slice(0, 3)) {
        const arxivQuery = buildArxivFacetQuery(facet, arxivCategories)
        if (!arxivQuery) continue
        const label =
          facet.raw.toLowerCase() !== facet.canonical.toLowerCase()
            ? `${facet.raw} (${facet.canonical})`
            : facet.canonical
        synthesizedSources.push({
          connectorType: 'arxiv',
          name: `ArXiv Venues: ${label}`,
          urlOrQuery: `arxiv-vetted:${arxivQuery}`,
          siteUrl: `https://arxiv.org/search/?query=${encodeURIComponent(
            facet.canonical
          )}&searchtype=title`,
          status: 'active',
          trustScore: 0.74,
          discoveryReason: `Title-scoped ArXiv stream prioritizing venue-accepted papers for "${facet.canonical}"`,
        })
      }
    } else if (arxivCategories.length > 0) {
      synthesizedSources.push({
        connectorType: 'arxiv',
        name: `ArXiv (${arxivCategories.join(', ')})`,
        urlOrQuery: arxivCategories.join(','),
        siteUrl: `https://arxiv.org/list/${arxivCategories[0]}/recent`,
        status: 'active',
        trustScore: 0.68,
        discoveryReason: `Compiled ArXiv category stream for ${topic.name}`,
      })
    }

    // 5. High-signal HN Research Discussions per focus facet (exact title, >=25 pts, 180d, no tabloid noise)
    for (const facet of facets.slice(0, 2)) {
      const hnQuery = buildHnResearchFacetQuery(facet)
      if (!hnQuery) continue
      const label =
        facet.raw.toLowerCase() !== facet.canonical.toLowerCase()
          ? `${facet.raw} / ${facet.canonical}`
          : facet.canonical
      synthesizedSources.push({
        connectorType: 'hackernews',
        name: `HN Research: ${label}`,
        urlOrQuery: hnQuery,
        siteUrl: `https://hn.algolia.com/?q=${encodeURIComponent(facet.canonical)}`,
        status: 'active',
        trustScore: 0.68,
        discoveryReason: `High-signal HN research discussions (>=25 pts) for "${facet.canonical}"`,
      })
    }
  } else if (facets.length > 0) {
    // Non-research topic with specific focus facets -> synthesize targeted HN search streams
    for (const facet of facets.slice(0, 2)) {
      const hnQuery = buildHnFacetQuery(facet, domain, intent)
      if (!hnQuery) continue
      synthesizedSources.push({
        connectorType: 'hackernews',
        name: `HN Search: ${facet.canonical}`,
        urlOrQuery: hnQuery,
        siteUrl: `https://hn.algolia.com/?q=${encodeURIComponent(facet.canonical)}`,
        status: 'trial',
        trustScore: 0.58,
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
