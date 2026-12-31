# Wirecut

**A local-first, self-hosted personal intelligence feed powered by quantized ONNX embeddings and cross-encoder reranking.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Node 22+](https://img.shields.io/badge/Node.js-22%2B-339933)
![Local ONNX](https://img.shields.io/badge/Ranking-Local%20ONNX%20%2B%20SQLite-1f2937)

Wirecut ingests **RSS / Atom / JSON Feeds, OpenReview, ArXiv, Hugging Face Papers, Hacker News, Lobsters, Reddit, GitHub Releases, and Bluesky** into a single local SQLite database, deduplicates cross-posted stories into clusters, and cuts through the static with a transparent 3-stage local ML pipeline — with **zero cloud lock-in, zero tracking, and zero engagement-bait algorithms**.

![Wirecut Obsidian Dark Reader](docs/screenshot-dark.png)

---

## Why Wirecut?

- **Local-First 3-Stage Ranking Engine**
  - **Stage 1 (Bi-Encoder + BM25)**: Quantized local ONNX [`EmbeddingGemma 2`](https://huggingface.co/onnx-community/embeddinggemma-2-ONNX) (`q4`) + SQLite FTS5 lexical matching with multi-facet topic compilation.
  - **Stage 2 (Cross-Encoder Reranker + Multi-Interest Taste)**: Local `ms-marco-MiniLM-L-6-v2` pairwise reranking, 14-day recency-weighted spherical k-means taste centroids, and L2-regularized online logistic learning strictly from **explicit** votes & saves (clicks never pollute your taste).
  - **Stage 3 (Diversity, Exploration & Impression Fatigue)**: Calibrated MMR topic/source diversity, UCB1 trial-source exploration, and viewport impression fatigue so unread scrolled-past stories gently yield to fresh signal.
- **Transparent Signal Provenance & Per-Topic Reader Lenses**: Separates peer-reviewed venues (OpenReview / ArXiv), official calls & workshops (`venue_call`), human research curator citations & specialist endorsement (DAIR.AI, Turing Post, The AI Timeline, Interconnects, Ahead of AI, Alignment Forum / LessWrong), practitioner adoption (Hugging Face upvotes / GitHub stars), and generalist discussion (HN) — with explicit selection-bias tooltips on every story card and switchable **Researcher**, **AI Engineer**, and **Balanced** lenses per topic.
- **Curator Citation Extraction & Structured Paper Reader**: Automatically extracts cited ArXiv papers and editorial breakdowns from curated AI research digests so human curation becomes a first-class discovery signal, and renders ArXiv/OpenReview papers with curator notes, full abstracts, and direct PDF/HTML links alongside inline discussions.
- **Configurable Content Mix & One-Click Filtering**: Balance primary research papers (~65% default for Researcher topics) against reserved slots for live OpenReview CFPs/workshops, lab blogs & essays, open-source releases, community debates, and frontier lab/policy shifts — adjust the ratio or toggle off any content type per topic, or slice the stream by type in one click.
- **1-Click OPML 2.0 Migration**: Import your subscriptions from Feedly, Inoreader, Feedbin, NetNewsWire, or Miniflux in seconds (with automatic background fetch) — and export anytime.
- **Clean Reader & Inline Discussions**: Extracts distraction-free article text with Mozilla Readability + strict HTML sanitization, alongside HN / Lobsters / Reddit discussions.
- **Autonomous Source Trial & Auto-Decay**: New discovered feeds start in `trial`; upvoted/saved feeds promote to `active`, while noisy feeds automatically decay.
- **Optional Cloud Embeddings**: Works 100% offline with local ONNX models, or optionally connect **OpenRouter** or any **OpenAI-compatible** `/v1/embeddings` API (OpenAI, LiteLLM, vLLM, Ollama) in Settings.
- **Hardened for Self-Hosting**: Built-in SSRF protection (with redirect & DNS IP validation), strict XSS HTML sanitization, security headers, rate-limited optional `WIRECUT_PASSWORD` session lock, non-root Docker image, and `/healthz`.

---

## Architecture

![Wirecut 3-Stage Local ONNX Architecture](docs/architecture.png)

---

## Quick Start

### Option 1: Docker Compose (Recommended)

```bash
git clone https://github.com/kividra/wirecut.git
cd wirecut
docker compose up -d
```

Open `http://localhost:3456`. Your SQLite database persists in `wirecut_data` and downloaded ONNX weights persist in `wirecut_models` (`/app/cache`) across container restarts.

### Option 2: Local Node.js (Node 22+)

```bash
npm install
npm run dev
```

- Web UI (Vite dev): `http://localhost:5173`
- API Server (Hono): `http://localhost:3456`

For production:

```bash
npm run build
npm start
```

### Option 3: Windows Desktop App (NSIS Installer)

Build an installable Windows x64 desktop app (bundles the local Hono API, React UI, SQLite database in `%APPDATA%\Wirecut`, and Windows ONNX Runtime):

```bash
npm run dist:win
```

The installer is written to `release/Wirecut-Setup-1.0.0-x64.exe`.

---

## Configuration

Copy `.env.example` to `.env` (or pass environment variables in `compose.yaml`):

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3456` | HTTP server port |
| `WIRECUT_DB` | `./data/wirecut.db` | Path to the SQLite database |
| `HF_HOME` | `./.cache/huggingface` | Persistent cache directory for local ONNX models |
| `WIRECUT_PASSWORD` | *(unset)* | Optional passphrase to lock the UI, `/api/*`, and `/feed.xml` on public VPS deployments |
| `EMBEDDING_API_KEY` | *(unset)* | Optional API key for OpenRouter or any OpenAI-compatible `/v1/embeddings` provider |
| `EMBEDDING_API_BASE_URL` | `https://openrouter.ai/api/v1` | Optional custom OpenAI-compatible embeddings base URL |
| `WIRECUT_CORS_ORIGIN` | *(unset)* | Optional explicit CORS origin if hosting the frontend on a separate domain (same-origin by default in production) |

When `WIRECUT_PASSWORD` is unset, Wirecut opens directly with zero login friction. When set, all `/api/*` routes require login via an `HttpOnly; SameSite=Lax` HMAC-signed cookie (rate-limited after 5 failed attempts), and `/feed.xml` requires either a valid session cookie or `?token=<feedToken>`. An unauthenticated `GET /healthz` endpoint is always exposed for Docker / reverse-proxy health checks.

---

## Development & Tests

```bash
npm run build      # Type-checks server & Electron main, builds Vite frontend
npm run lint       # Runs Oxlint across server, shared, Electron, tests, and web
npm test           # Runs Vitest unit & integration suite
npm run dist:win   # Builds Windows x64 NSIS installer into release/
```

---

## Hosted / Early Access

Prefer not to self-host Docker? I'm gauging interest in a hosted version + scheduled Email/Slack/Telegram digests — [leave your email here](https://tally.so/r/5X1XrE) if you'd want that.

---

## License

Released under the [MIT License](LICENSE). Free for personal, self-hosted, and commercial use.
