import type { ConnectorType } from '../../shared/types.ts'

export interface CatalogSourceTemplate {
  name: string
  connectorType: ConnectorType
  urlOrQuery: string
  siteUrl: string
  tags: string[]
  recommendedStatus?: 'active' | 'trial'
}

export interface StarterTopicTemplate {
  name: string
  description: string
  keywords: string[]
  weight: number
  defaultEnabled: boolean
}

export const STARTER_TOPICS: StarterTopicTemplate[] = [
  {
    name: 'AI & LLM Engineering',
    description:
      'Practical LLM systems, inference optimization, agent architectures, evaluations, fine-tuning, and foundational ML research.',
    keywords: [
      'llm',
      'inference',
      'transformer',
      'agents',
      'embeddings',
      'rag',
      'fine-tuning',
      'benchmark',
      'vllm',
      'llama',
      'claude',
      'gemini',
      'openai',
    ],
    weight: 1.2,
    defaultEnabled: true,
  },
  {
    name: 'Systems, Databases & Infrastructure',
    description:
      'Distributed systems, storage engines, SQLite/Postgres internals, Linux performance, compilers, networking, and reliability postmortems.',
    keywords: [
      'distributed',
      'database',
      'sqlite',
      'postgres',
      'kernel',
      'linux',
      'performance',
      'latency',
      'compiler',
      'rust',
      'golang',
      'consensus',
      'postmortem',
    ],
    weight: 1.15,
    defaultEnabled: true,
  },
  {
    name: 'Software Craft & Deep-Dive Essays',
    description:
      'Thoughtful engineering essays, software architecture tradeoffs, debugging war stories, developer tools, and long-form technical writing.',
    keywords: [
      'architecture',
      'debugging',
      'engineering',
      'complexity',
      'design',
      'essay',
      'refactor',
      'tooling',
      'simplicity',
    ],
    weight: 1.05,
    defaultEnabled: true,
  },
  {
    name: 'Open Source & Developer Releases',
    description:
      'Notable open-source projects, CLI tools, runtimes, browser engines, and major framework or database releases.',
    keywords: [
      'open source',
      'release',
      'cli',
      'runtime',
      'typescript',
      'webassembly',
      'docker',
      'self-hosted',
    ],
    weight: 1.0,
    defaultEnabled: true,
  },
  {
    name: 'Science, Hardware & Semiconductors',
    description:
      'Semiconductor fabrication, GPU/CPU microarchitecture, physics, biotech breakthroughs, energy, and space engineering.',
    keywords: [
      'semiconductor',
      'gpu',
      'cpu',
      'hardware',
      'physics',
      'space',
      'energy',
      'biotech',
      'robotics',
    ],
    weight: 1.0,
    defaultEnabled: false,
  },
  {
    name: 'Markets, Strategy & Tech Policy',
    description:
      'Macroeconomics, business strategy essays, semiconductor/cloud economics, antitrust, and technology regulation.',
    keywords: [
      'macro',
      'strategy',
      'economics',
      'market',
      'policy',
      'antitrust',
      'cloud',
      'startup',
    ],
    weight: 0.95,
    defaultEnabled: false,
  },
]

export const DEFAULT_ANTI_INTERESTS =
  'No crypto or memecoin price speculation, celebrity gossip, partisan ragebait, SEO listicles, engagement-farming hot takes, or thin press releases.'

export const DEFAULT_MUTED_TERMS = [
  'memecoin',
  'airdrop',
  'price prediction',
  'you won’t believe',
  'sponsored post',
  'affiliate',
]

export const CLEAN_SOURCE_CATALOG: CatalogSourceTemplate[] = [
  // Core Developer & Tech Communities
  {
    name: 'Hacker News (Frontpage)',
    connectorType: 'hackernews',
    urlOrQuery: 'top',
    siteUrl: 'https://news.ycombinator.com',
    tags: ['engineering', 'software', 'systems', 'ai', 'startup', 'open source', 'essay'],
    recommendedStatus: 'active',
  },
  {
    name: 'Lobsters (Hottest)',
    connectorType: 'lobsters',
    urlOrQuery: 'hottest',
    siteUrl: 'https://lobste.rs',
    tags: ['systems', 'programming', 'rust', 'linux', 'compiler', 'database', 'engineering'],
    recommendedStatus: 'active',
  },
  // High-Signal Technical Blogs (Clean RSS / Atom)
  {
    name: 'Simon Willison’s Weblog',
    connectorType: 'rss',
    urlOrQuery: 'https://simonwillison.net/atom/everything/',
    siteUrl: 'https://simonwillison.net',
    tags: ['ai', 'llm', 'sqlite', 'python', 'agents', 'open source', 'tooling'],
    recommendedStatus: 'active',
  },
  {
    name: 'Lil’Log (Lilian Weng)',
    connectorType: 'rss',
    urlOrQuery: 'https://lilianweng.github.io/index.xml',
    siteUrl: 'https://lilianweng.github.io',
    tags: ['ai', 'llm', 'agents', 'machine learning', 'research', 'transformer'],
    recommendedStatus: 'active',
  },
  {
    name: 'Hugging Face Blog',
    connectorType: 'rss',
    urlOrQuery: 'https://huggingface.co/blog/feed.xml',
    siteUrl: 'https://huggingface.co/blog',
    tags: ['ai', 'llm', 'open source', 'inference', 'fine-tuning', 'embeddings'],
    recommendedStatus: 'trial',
  },
  {
    name: 'Sebastian Raschka — Ahead of AI',
    connectorType: 'rss',
    urlOrQuery: 'https://magazine.sebastianraschka.com/feed',
    siteUrl: 'https://magazine.sebastianraschka.com',
    tags: ['ai', 'llm', 'transformer', 'research', 'machine learning'],
    recommendedStatus: 'trial',
  },
  {
    name: 'Chip Huyen',
    connectorType: 'rss',
    urlOrQuery: 'https://huyenchip.com/feed.xml',
    siteUrl: 'https://huyenchip.com',
    tags: ['ai', 'llm', 'inference', 'systems', 'mlops'],
    recommendedStatus: 'trial',
  },
  {
    name: 'Dan Luu',
    connectorType: 'rss',
    urlOrQuery: 'https://danluu.com/atom.xml',
    siteUrl: 'https://danluu.com',
    tags: ['systems', 'hardware', 'performance', 'engineering', 'essay', 'complexity'],
    recommendedStatus: 'active',
  },
  {
    name: 'Julia Evans',
    connectorType: 'rss',
    urlOrQuery: 'https://jvns.ca/atom.xml',
    siteUrl: 'https://jvns.ca',
    tags: ['linux', 'networking', 'debugging', 'systems', 'git', 'tooling'],
    recommendedStatus: 'active',
  },
  {
    name: 'Eli Bendersky’s Website',
    connectorType: 'rss',
    urlOrQuery: 'https://eli.thegreenplace.net/feeds/all.atom.xml',
    siteUrl: 'https://eli.thegreenplace.net',
    tags: ['golang', 'compiler', 'systems', 'llm', 'programming', 'c++'],
    recommendedStatus: 'active',
  },
  {
    name: 'Mitchell Hashimoto',
    connectorType: 'rss',
    urlOrQuery: 'https://mitchellh.com/feed.xml',
    siteUrl: 'https://mitchellh.com',
    tags: ['systems', 'zig', 'terminal', 'engineering', 'architecture', 'tooling'],
    recommendedStatus: 'active',
  },
  {
    name: 'Cloudflare Engineering Blog',
    connectorType: 'rss',
    urlOrQuery: 'https://blog.cloudflare.com/rss/',
    siteUrl: 'https://blog.cloudflare.com',
    tags: ['networking', 'distributed', 'rust', 'linux', 'postmortem', 'security', 'infrastructure'],
    recommendedStatus: 'trial',
  },
  {
    name: 'Tailscale Blog',
    connectorType: 'rss',
    urlOrQuery: 'https://tailscale.com/blog/index.xml',
    siteUrl: 'https://tailscale.com/blog',
    tags: ['networking', 'systems', 'golang', 'infrastructure', 'engineering'],
    recommendedStatus: 'trial',
  },
  {
    name: 'Fly.io Engineering Blog',
    connectorType: 'rss',
    urlOrQuery: 'https://fly.io/blog/feed.xml',
    siteUrl: 'https://fly.io/blog',
    tags: ['distributed', 'sqlite', 'infrastructure', 'linux', 'systems'],
    recommendedStatus: 'trial',
  },
  {
    name: 'Rust Official Blog',
    connectorType: 'rss',
    urlOrQuery: 'https://blog.rust-lang.org/feed.xml',
    siteUrl: 'https://blog.rust-lang.org',
    tags: ['rust', 'release', 'compiler', 'open source', 'systems'],
    recommendedStatus: 'trial',
  },
  {
    name: 'The Go Blog',
    connectorType: 'rss',
    urlOrQuery: 'https://go.dev/blog/feed.atom',
    siteUrl: 'https://go.dev/blog',
    tags: ['golang', 'release', 'runtime', 'open source', 'systems'],
    recommendedStatus: 'trial',
  },
  {
    name: 'LWN.net Headlines',
    connectorType: 'rss',
    urlOrQuery: 'https://lwn.net/headlines/rss',
    siteUrl: 'https://lwn.net',
    tags: ['linux', 'kernel', 'open source', 'security', 'systems'],
    recommendedStatus: 'trial',
  },
  {
    name: 'Dynomight',
    connectorType: 'rss',
    urlOrQuery: 'https://dynomight.net/feed.xml',
    siteUrl: 'https://dynomight.net',
    tags: ['essay', 'science', 'ai', 'analysis', 'culture'],
    recommendedStatus: 'trial',
  },
  {
    name: 'Works in Progress',
    connectorType: 'rss',
    urlOrQuery: 'https://www.worksinprogress.news/feed',
    siteUrl: 'https://www.worksinprogress.news',
    tags: ['science', 'economics', 'history', 'energy', 'biotech', 'essay', 'policy'],
    recommendedStatus: 'trial',
  },
  {
    name: 'Ars Technica — Biz & IT / Science',
    connectorType: 'rss',
    urlOrQuery: 'https://feeds.arstechnica.com/arstechnica/technology-lab',
    siteUrl: 'https://arstechnica.com',
    tags: ['hardware', 'semiconductor', 'space', 'science', 'policy', 'open source'],
    recommendedStatus: 'trial',
  },
  // Clean Subreddits
  {
    name: 'r/LocalLLaMA',
    connectorType: 'reddit',
    urlOrQuery: 'r/LocalLLaMA',
    siteUrl: 'https://www.reddit.com/r/LocalLLaMA/',
    tags: ['llm', 'ai', 'inference', 'llama', 'open source', 'gpu'],
    recommendedStatus: 'trial',
  },
  {
    name: 'r/ExperiencedDevs',
    connectorType: 'reddit',
    urlOrQuery: 'r/ExperiencedDevs',
    siteUrl: 'https://www.reddit.com/r/ExperiencedDevs/',
    tags: ['engineering', 'architecture', 'software', 'essay', 'debugging'],
    recommendedStatus: 'trial',
  },
  {
    name: 'r/Database',
    connectorType: 'reddit',
    urlOrQuery: 'r/Database',
    siteUrl: 'https://www.reddit.com/r/Database/',
    tags: ['database', 'postgres', 'sqlite', 'storage', 'distributed'],
    recommendedStatus: 'trial',
  },
  // ArXiv Clean Research Feeds
  {
    name: 'ArXiv — AI & Computation/Language',
    connectorType: 'arxiv',
    urlOrQuery: 'cs.AI,cs.CL',
    siteUrl: 'https://arxiv.org/list/cs.AI/recent',
    tags: ['ai', 'llm', 'transformer', 'research', 'agents', 'benchmark'],
    recommendedStatus: 'trial',
  },
  {
    name: 'ArXiv — Distributed Systems & Databases',
    connectorType: 'arxiv',
    urlOrQuery: 'cs.DC,cs.DB',
    siteUrl: 'https://arxiv.org/list/cs.DC/recent',
    tags: ['distributed', 'database', 'consensus', 'systems', 'performance'],
    recommendedStatus: 'trial',
  },
  // GitHub Clean Search Feeds
  {
    name: 'GitHub — Trending Systems & AI Tools',
    connectorType: 'github',
    urlOrQuery: 'stars:>150 pushed:>7d (llm OR sqlite OR rust OR cli)',
    siteUrl: 'https://github.com/trending',
    tags: ['open source', 'release', 'cli', 'tooling', 'llm', 'rust', 'sqlite'],
    recommendedStatus: 'trial',
  },
  // Bluesky Clean Public Feed
  {
    name: 'Bluesky — Systems & AI Voices',
    connectorType: 'bluesky',
    urlOrQuery: 'actors:simonwillison.net,jvns.ca,mitchellh.com',
    siteUrl: 'https://bsky.app',
    tags: ['systems', 'sqlite', 'llm', 'compiler', 'engineering', 'ai'],
    recommendedStatus: 'trial',
  },
  // Deep AI Research, Alignment & Self-Improvement Feeds
  {
    name: 'Alignment Forum',
    connectorType: 'rss',
    urlOrQuery: 'https://www.alignmentforum.org/feed.xml?view=curated-rss',
    siteUrl: 'https://www.alignmentforum.org',
    tags: [
      'recursive self improvement',
      'ai alignment',
      'agi',
      'mechanistic interpretability',
      'superintelligence',
      'ai safety',
      'rlhf',
      'agents',
    ],
    recommendedStatus: 'trial',
  },
  {
    name: 'LessWrong Curated',
    connectorType: 'rss',
    urlOrQuery: 'https://www.lesswrong.com/feed.xml?view=curated-rss',
    siteUrl: 'https://www.lesswrong.com',
    tags: [
      'recursive self improvement',
      'ai',
      'agi',
      'rationality',
      'decision theory',
      'forecasting',
      'alignment',
      'essay',
    ],
    recommendedStatus: 'trial',
  },
  {
    name: 'Google DeepMind Blog',
    connectorType: 'rss',
    urlOrQuery: 'https://deepmind.google/blog/rss.xml',
    siteUrl: 'https://deepmind.google/blog',
    tags: [
      'ai',
      'deepmind',
      'reinforcement learning',
      'self-play',
      'alphaevolve',
      'alphafold',
      'gemini',
      'research',
    ],
    recommendedStatus: 'trial',
  },
  {
    name: 'OpenAI News',
    connectorType: 'rss',
    urlOrQuery: 'https://openai.com/news/rss.xml',
    siteUrl: 'https://openai.com/news',
    tags: ['ai', 'llm', 'reasoning', 'agents', 'safety', 'research', 'openai'],
    recommendedStatus: 'trial',
  },
  {
    name: 'Interconnects (Nathan Lambert)',
    connectorType: 'rss',
    urlOrQuery: 'https://www.interconnects.ai/feed',
    siteUrl: 'https://www.interconnects.ai',
    tags: [
      'ai',
      'llm',
      'rlhf',
      'post-training',
      'reinforcement learning',
      'open weights',
      'reasoning',
    ],
    recommendedStatus: 'trial',
  },
  {
    name: 'Transformer Circuits Thread',
    connectorType: 'rss',
    urlOrQuery: 'https://transformer-circuits.pub/feed.xml',
    siteUrl: 'https://transformer-circuits.pub',
    tags: [
      'mechanistic interpretability',
      'transformers',
      'anthropic',
      'ai',
      'neural networks',
      'research',
    ],
    recommendedStatus: 'trial',
  },
  {
    name: 'BAIR Blog (UC Berkeley AI)',
    connectorType: 'rss',
    urlOrQuery: 'https://bair.berkeley.edu/blog/feed.xml',
    siteUrl: 'https://bair.berkeley.edu/blog',
    tags: [
      'ai',
      'reinforcement learning',
      'robotics',
      'self-improvement',
      'agents',
      'machine learning',
    ],
    recommendedStatus: 'trial',
  },
]
