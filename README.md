# Wirecut

**A local-first, self-hosted personal intelligence feed powered by quantized ONNX embeddings and cross-encoder reranking.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Node 22+](https://img.shields.io/badge/Node.js-22%2B-339933)
![Local ONNX](https://img.shields.io/badge/Ranking-Local%20ONNX%20%2B%20SQLite-1f2937)

Wirecut ingests **RSS / Atom / JSON Feeds, Hacker News, Lobsters, Reddit, GitHub Releases, Bluesky, and ArXiv** into a single local SQLite database, deduplicates cross-posted stories into clusters, and cuts through the static with a transparent 3-stage local ML pipeline — with **zero cloud lock-in, zero tracking, and zero engagement-bait algorithms**.

![Wirecut Obsidian Dark Reader](docs/screenshot-dark.png)

---

## Why Wirecut?

- **Local-First 3-Stage Continuous Ranking Engine**
  - **Stage 1 (Bi-Encoder + BM25)**: Quantized local ONNX [`EmbeddingGemma 2`](https://huggingface.co/onnx-community/embeddinggemma-2-ONNX) (`q4`) + SQLite FTS5 lexical matching with domain-agnostic multi-facet topic compilation.
  - **Stage 2 (Cross-Encoder, Scale-Free Normalization, Novelty & Taste)**: Local `ms-marco-MiniLM-L-6-v2` pairwise reranking, per-channel normalized engagement (so HN's point scale doesn't drown out Lobsters, Reddit, Bluesky, or independent blogs), parameter-free per-topic freshness normalization (`-ln(1 + ageHours)`), local embedding novelty (penalizing repetitive derivative rehashes across any topic), 14-day recency-weighted spherical k-means taste centroids, and L2-regularized online logistic learning strictly from **explicit** votes & saves.
  - **Stage 3 (Channel & Topic Diversity, Exploration & Impression Fatigue)**: Calibrated MMR semantic deduplication with exponential recency-exposure (`2^(-k)`) topic, source, and connector-channel interleaving, UCB1 trial-source exploration, and viewport impression fatigue so unread scrolled-past stories gently yield to fresh signal.
- **Interactive AI Topic Profile Coach & Deep Web-Search Source Scouting (Optional LLM API)**: Build sharp, non-overlapping topic profiles interactively with an AI coach (clarifying domain angle, focus keywords, reader lens, and anti-interests with 1-click handoff to scouting), then run 1-pass or 2-pass live web search (OpenRouter `:online`, Gemini Google Search Grounding, Perplexity Sonar, OpenAI, Anthropic — with live provider model discovery and per-run model overrides) to find profound primary practitioners, research labs, skeptics, Bluesky handles, GitHub repos, and feeds with SSRF-safe local verification for liveness, posting cadence, Readability word depth, and ONNX semantic fit.
- **Transparent Signal Provenance & Per-Topic Lenses**: Keeps community velocity (HN/Lobsters/Reddit), builder adoption (GitHub), social shares (Bluesky), peer-reviewed metadata, and multi-source corroboration strictly separated with explicit selection-bias tooltips — plus switchable **Balanced**, **Deep / Primary**, and **Builder / Practical** lenses and optional Content Mix controls per topic.
- **Open-Web Link-Graph Discovery & Auto-Decay**: Automatically discovers and trials independent RSS/Atom/JSON feeds from outbound links in articles you upvote/save and top matching stories; upvoted feeds promote to `active`, while noisy feeds automatically decay.
- **1-Click OPML 2.0 Migration**: Import your subscriptions from Feedly, Inoreader, Feedbin, NetNewsWire, or Miniflux in seconds (with automatic background fetch) — and export anytime.
- **Clean Reader, Snippet Backfill & Inline Discussions**: Extracts distraction-free article text with Mozilla Readability + strict HTML sanitization, backfills blank link-post snippets before first-paint Cross-Encoder scoring, and pulls HN / Lobsters / Reddit discussions inline.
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
