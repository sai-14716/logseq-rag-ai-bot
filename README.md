# ✦ Logseq AI Chat — Gemini 2.5 Pro + RAG

Chat with your Logseq graph using **Gemini 2.5 Pro**. Uses a proper **RAG pipeline** — only the most relevant blocks from your notes are sent per question, not the entire graph.

---

## How memory actually works (RAG, not context stuffing)

```
OLD approach (naive):   Your question + ALL 200 pages → Gemini   ❌ slow, expensive, hallucinates
NEW approach (RAG):     Your question → find top-10 blocks → Gemini   ✅ fast, cheap, accurate
```

### The pipeline per query:

```
1.  You type a question
          ↓
2.  Your question is embedded → [0.23, -0.87, 0.41 ...]    (text-embedding-004)
          ↓
3.  Compare against ALL block embeddings stored in IndexedDB
          ↓
4.  Top-K most similar blocks selected (default: 10 blocks)
          ↓
5.  Only those 10 blocks sent to Gemini 2.5 Pro as context
          ↓
6.  Gemini replies with [[Page Name]] links and ((block refs))
          ↓
7.  Last 6 conversation turns kept for follow-up questions
```

**Nothing gets re-read from your full graph after the first index.**

---

## What's indexed and when

| Event | What happens |
|---|---|
| First run | Full index: all pages embedded, stored in IndexedDB |
| Logseq restart | IndexedDB persists — no re-indexing needed |
| You edit a page | That page is re-embedded after 5s idle (delta update) |
| Manual "⟳ Re-index" | Clears IndexedDB and rebuilds from scratch |

---

## Setup

### 1. Get a Gemini API key
Go to [aistudio.google.com/app/apikey](https://aistudio.google.com/app/apikey) — it's free.

### 2. Install the plugin
- Open Logseq → Settings → Plugins → **Enable Developer Mode**
- Click **"Load unpacked plugin"** → select this folder

### 3. Configure
Plugin Settings → set your **Gemini API Key**

### 4. Use it
- Type `/chat` in any page, OR
- Click the **✦ button** in the toolbar, OR
- Click the **✦ FAB** at the bottom-right of the screen

On first launch, a **progress modal** will appear while your graph is indexed. This takes 30s–2min depending on graph size. It only happens once.

---

## Settings

| Setting | Default | Description |
|---|---|---|
| `apiKey` | — | Gemini API key (required) |
| `includeJournals` | true | Index journal pages |
| `topK` | 10 | Blocks retrieved per question |
| `autoReindex` | true | Re-embed pages you edit |

---

## File structure

```
logseq-ai-plugin/
├── index.js           ← Main entry: UI, chat handler, event binding
├── src/
│   ├── rag.js         ← RAG engine: IndexedDB, embeddings, cosine search
│   └── gemini.js      ← Gemini 2.5 Pro chat API wrapper
├── logseq-plugin.json ← Logseq manifest
├── package.json
└── README.md
```

### Key functions

| File | Function | Role |
|---|---|---|
| `rag.js` | `RAGEngine.buildIndex()` | Embeds all blocks, stores in IndexedDB |
| `rag.js` | `RAGEngine.retrieve(query, k)` | Embeds query, returns top-K blocks by cosine similarity |
| `rag.js` | `RAGEngine.reindexPage(name)` | Delta update for a single page |
| `gemini.js` | `chatWithGemini()` | Sends retrieved context + history to Gemini 2.5 Pro |
| `index.js` | `handleSend()` | Orchestrates retrieve → chat → render |
| `index.js` | `showIndexingModal()` | Progress UI during first index |

---

## Why this doesn't hallucinate (as much)

1. **Grounded context** — Gemini only sees blocks that are semantically similar to your question. No unrelated notes to confuse it.
2. **Low temperature** — set to `0.4` in `gemini.js`, keeps responses factual.
3. **Bounded history** — only last 6 turns (12 messages) kept. Old conversation doesn't pollute new answers.
4. **Explicit instruction** — system prompt tells Gemini: *"If the retrieved context doesn't contain enough information, say so clearly — do NOT hallucinate."*

---

## Extending

Ideas for further improvements:
- **Hybrid search**: combine BM25 keyword search with vector similarity
- **Re-ranking**: use a cross-encoder model to re-rank retrieved blocks
- **Graph traversal**: follow `[[links]]` from retrieved blocks to get linked pages too
- **Streaming**: use Gemini's SSE endpoint for word-by-word responses
- **Block-level chat**: right-click a block → "Ask AI about this"

---

## Privacy

- Your notes are sent to Google's Gemini API only for questions you actively ask
- Embeddings are computed via Google's `text-embedding-004` API and stored **locally** in your browser's IndexedDB
- No data is sent anywhere at startup — only when you type a question
- Conversation history is **in-memory only** and clears on reload

---

## License

MIT
