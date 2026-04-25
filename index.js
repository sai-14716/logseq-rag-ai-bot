// ╔══════════════════════════════════════════════════════════════════════════╗
// ║  Logseq AI Chat — Gemini 2.5 Pro + RAG                                  ║
// ║  Embeddings: text-embedding-004 → IndexedDB                             ║
// ║  Chat: gemini-2.5-pro — only receives TOP-K relevant blocks per query   ║
// ╚══════════════════════════════════════════════════════════════════════════╝

import '@logseq/libs';
import { RAGEngine }                      from './src/rag.js';
import { chatWithGemini, estimateTokens } from './src/gemini.js';

// ── Constants ──────────────────────────────────────────────────────────────
const CHAT_PAGE = '🤖 AI Chat';
const TOP_K     = 10;

// ── Settings schema ────────────────────────────────────────────────────────
const settingsSchema = [
  {
    key: 'apiKey', type: 'string',
    title: 'Google Gemini API Key',
    description: 'Get yours free at aistudio.google.com/app/apikey',
    default: '',
  },
  {
    key: 'includeJournals', type: 'boolean',
    title: 'Include Journal Pages in Index',
    default: true,
  },
  {
    key: 'topK', type: 'number',
    title: 'Context blocks per query (Top-K)',
    description: 'How many relevant blocks to retrieve per question (5–20 recommended)',
    default: 10,
  },
  {
    key: 'autoReindex', type: 'boolean',
    title: 'Auto re-index changed pages',
    description: 'Re-embed a page automatically after you edit it (5s debounce)',
    default: true,
  },
];

// ── Global state ───────────────────────────────────────────────────────────
const rag = new RAGEngine();

let panelOpen           = false;
let isThinking          = false;
let conversationHistory = [];   // { role, content }[]  — bounded to 12 msgs (6 turns)
let panelMessages       = [];   // { role, content, sources? }[]
let ragStats            = { blockCount: 0, lastIndexed: null };

const dirtyPages = new Set();
let reindexTimer = null;

// ── Boot ───────────────────────────────────────────────────────────────────
async function main() {
  console.log('[GeminiRAG] Starting…');
  logseq.useSettingsSchema(settingsSchema);

  injectStyles();
  mountRoot();

  // /chat slash command
  logseq.Editor.registerSlashCommand('chat', () => {
    panelOpen = true;
    rerender();
  });

  // Toolbar ✦ button
  logseq.App.registerUIItem('toolbar', {
    key: 'gemini-chat-btn',
    template: `<a class="button" data-on-click="openGeminiChat" title="Open Gemini AI Chat">✦</a>`,
  });
  logseq.provideModel({
    openGeminiChat: () => { panelOpen = true; rerender(); },
  });

  // Delta re-index on graph edits
  logseq.DB.onChanged(({ txData }) => {
    if (!logseq.settings?.autoReindex) return;
    if (txData?.length) dirtyPages.add('__dirty__');
    scheduleDeltaReindex();
  });

  // Initialise RAG after Logseq has settled
  setTimeout(initRAG, 1500);
}

// ── RAG init ───────────────────────────────────────────────────────────────
async function initRAG() {
  const apiKey = logseq.settings?.apiKey;
  if (!apiKey) {
    pushMsg({ role: 'system', content: '⚠️ Add your Gemini API key in Plugin Settings to get started.' });
    rerender();
    return;
  }

  try {
    await rag.init(apiKey);
    ragStats = await rag.getStats();

    if (!rag.indexed) {
      // First run — show progress modal, then index
      showIndexingModal();
      await rag.buildIndex({
        includeJournals: logseq.settings?.includeJournals !== false,
        onProgress: (p) => updateIndexingModal(p),
      });
      ragStats = await rag.getStats();
      hideIndexingModal();
      pushMsg({ role: 'system', content: `✅ Indexed ${ragStats.blockCount} blocks. Ask anything about your graph!` });
    } else {
      const ago = ragStats.lastIndexed ? timeAgo(ragStats.lastIndexed) : 'previously';
      pushMsg({ role: 'system', content: `✦ ${ragStats.blockCount} blocks ready (indexed ${ago}). Ask away!` });
    }

    rerender();
  } catch (err) {
    hideIndexingModal();
    pushMsg({ role: 'error', content: `Init failed: ${err.message}` });
    rerender();
    console.error('[GeminiRAG]', err);
  }
}

// ── Delta re-index (debounced 5 s) ────────────────────────────────────────
function scheduleDeltaReindex() {
  clearTimeout(reindexTimer);
  reindexTimer = setTimeout(async () => {
    if (!dirtyPages.size || !rag.indexed) return;
    dirtyPages.clear();
    const apiKey = logseq.settings?.apiKey;
    if (!apiKey) return;
    try {
      const page = await logseq.Editor.getCurrentPage();
      if (page?.name) {
        await rag.reindexPage(page.name);
        ragStats = await rag.getStats();
        rerender();
      }
    } catch (_) {}
  }, 5000);
}

// ── Chat handler ───────────────────────────────────────────────────────────
async function handleSend(text) {
  if (!text?.trim() || isThinking) return;

  const apiKey = logseq.settings?.apiKey;
  if (!apiKey) {
    pushMsg({ role: 'error', content: '⚠️ No API key configured — open Plugin Settings.' });
    rerender(); return;
  }
  if (!rag.indexed) {
    pushMsg({ role: 'error', content: '⚠️ Index not ready yet. Please wait.' });
    rerender(); return;
  }

  pushMsg({ role: 'user', content: text });
  isThinking = true;
  rerender();

  try {
    // 1 ── Retrieve relevant blocks (the RAG step)
    const topK      = Number(logseq.settings?.topK) || TOP_K;
    const retrieved = await rag.retrieve(text, topK);
    const context   = rag.formatContext(retrieved);
    const sources   = [...new Set(retrieved.map(b => b.pageName))];

    // 2 ── Chat (only retrieved context goes to Gemini, not the full graph)
    const reply = await chatWithGemini({
      userMessage: text,
      retrievedContext: context,
      conversationHistory,
      apiKey,
    });

    // 3 ── Update rolling conversation history (bounded to 6 turns = 12 msgs)
    conversationHistory.push({ role: 'user',      content: text  });
    conversationHistory.push({ role: 'assistant', content: reply });
    if (conversationHistory.length > 12) {
      conversationHistory = conversationHistory.slice(-12);
    }

    pushMsg({ role: 'assistant', content: reply, sources });

    // Persist to chat page (non-blocking)
    saveToChatPage(text, reply, sources).catch(() => {});

  } catch (err) {
    pushMsg({ role: 'error', content: `⚠️ ${err.message}` });
  } finally {
    isThinking = false;
    rerender();
  }
}

// ── Persist to Logseq chat page ────────────────────────────────────────────
async function saveToChatPage(question, answer, sources) {
  const exists = await logseq.Editor.getPage(CHAT_PAGE);
  if (!exists) await logseq.Editor.createPage(CHAT_PAGE, {}, { redirect: false });

  const ts = new Date().toLocaleString();
  await logseq.Editor.appendBlockInPage(CHAT_PAGE, `**You (${ts}):** ${question}`);
  await logseq.Editor.appendBlockInPage(CHAT_PAGE, `**Gemini:** ${answer}`);
  if (sources.length) {
    await logseq.Editor.appendBlockInPage(
      CHAT_PAGE,
      `*Sources: ${sources.map(s => `[[${s}]]`).join(' · ')}*`
    );
  }
}

// ── Indexing progress modal ────────────────────────────────────────────────
function showIndexingModal() {
  if (parent.document.getElementById('rag-modal')) return;
  const el = parent.document.createElement('div');
  el.id = 'rag-modal';
  el.innerHTML = `
    <div class="rag-backdrop">
      <div class="rag-box">
        <div class="rag-icon">✦</div>
        <h3>Indexing Your Graph</h3>
        <p id="rag-msg">Reading pages…</p>
        <div class="rag-track"><div class="rag-bar" id="rag-bar" style="width:0%"></div></div>
        <div class="rag-sub" id="rag-sub"></div>
      </div>
    </div>`;
  parent.document.body.appendChild(el);
}

function updateIndexingModal({ phase, done, total, message }) {
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  const msg = parent.document.getElementById('rag-msg');
  const bar = parent.document.getElementById('rag-bar');
  const sub = parent.document.getElementById('rag-sub');
  if (msg) msg.textContent = message || phase;
  if (bar) bar.style.width = `${pct}%`;
  if (sub) sub.textContent = total > 0 ? `${done} / ${total}` : '';
}

function hideIndexingModal() {
  const el = parent.document.getElementById('rag-modal');
  if (!el) return;
  el.style.opacity = '0';
  el.style.transition = 'opacity 0.4s';
  setTimeout(() => el.remove(), 420);
}

// ── UI ─────────────────────────────────────────────────────────────────────
function mountRoot() {
  logseq.provideUI({
    key: 'gemini-rag-ui',
    path: '#app-container',
    template: `<div id="g-root"></div>`,
  });
}

function getOrCreateRoot() {
  let root = parent.document.getElementById('g-root');
  if (!root) {
    root = parent.document.createElement('div');
    root.id = 'g-root';
    parent.document.body.appendChild(root);
  }
  return root;
}

function rerender() {
  const root = getOrCreateRoot();
  root.innerHTML = buildHTML();
  bindEvents(root);
}

// ── HTML builder ───────────────────────────────────────────────────────────
function buildHTML() {
  const indexed = rag.indexed;
  const topK    = logseq.settings?.topK || TOP_K;

  return `
  <button id="g-fab" class="g-fab" title="Gemini AI Chat">✦</button>

  ${panelOpen ? `
  <div class="g-panel">

    <div class="g-header">
      <div style="display:flex;align-items:center;gap:10px">
        <div class="g-logo">✦</div>
        <div>
          <div class="g-title">Gemini AI Chat</div>
          <div class="g-sub">2.5 Pro · RAG · Top-${topK}</div>
        </div>
      </div>
      <div style="display:flex;gap:4px">
        <button class="g-hbtn" id="g-reindex" title="Re-index graph">⟳</button>
        <button class="g-hbtn" id="g-close"   title="Close">✕</button>
      </div>
    </div>

    <div class="g-ctx">
      <span class="g-dot ${indexed ? 'on' : 'off'}"></span>
      ${indexed
        ? `${ragStats.blockCount} blocks indexed · only top-${topK} sent per query`
        : 'Indexing in progress…'
      }
    </div>

    <div class="g-msgs" id="g-msgs">
      ${panelMessages.length === 0
        ? `<div class="g-empty">Ask anything about your Logseq notes.<br>I'll retrieve only the relevant blocks.</div>`
        : panelMessages.map(m => renderMsg(m)).join('')
      }
      ${isThinking ? `
        <div class="g-thinking">
          <div class="g-dots"><span></span><span></span><span></span></div>
          <span class="g-thlabel">Searching graph…</span>
        </div>` : ''}
    </div>

    <div class="g-inputrow">
      <textarea id="g-inp" class="g-inp"
        placeholder="Ask anything…" rows="1"
        ${isThinking ? 'disabled' : ''}
      ></textarea>
      <button class="g-sendbtn" id="g-send" ${isThinking ? 'disabled' : ''}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none"
          stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
          <line x1="22" y1="2" x2="11" y2="13"/>
          <polygon points="22 2 15 22 11 13 2 9 22 2"/>
        </svg>
      </button>
    </div>

    <div class="g-actrow">
      <button class="g-abtn" id="g-clear">🗑 Clear</button>
      <button class="g-abtn" id="g-gopage">📄 Chat page</button>
      <button class="g-abtn" id="g-settings">⚙ Settings</button>
    </div>

  </div>
  ` : ''}
  `;
}

// ── Message renderer ───────────────────────────────────────────────────────
function renderMsg(m) {
  if (m.role === 'system') {
    return `<div class="g-msys">${esc(m.content)}</div>`;
  }
  if (m.role === 'error') {
    return `<div class="g-merr">${esc(m.content)}</div>`;
  }
  if (m.role === 'user') {
    return `<div class="g-m g-mu">${esc(m.content)}</div>`;
  }
  // assistant
  const body = fmtAI(m.content);
  const srcs = m.sources?.length
    ? `<div class="g-srcs">
        <span class="g-srcslbl">Sources</span>
        ${m.sources.map(s => `<button class="g-schip" data-page="${esc(s)}">[[${esc(s)}]]</button>`).join('')}
       </div>`
    : '';
  return `<div class="g-m g-mai">${body}${srcs}</div>`;
}

function fmtAI(text) {
  let h = esc(text);
  h = h.replace(/\[\[([^\]]+)\]\]/g, (_, p) =>
    `<button class="g-plink" data-page="${esc(p)}">[[${esc(p)}]]</button>`);
  h = h.replace(/\(\(([a-f0-9\-]{8,36})\)\)/g, (_, id) =>
    `<span class="g-bref">(( ${id.slice(0,8)}… ))</span>`);
  h = h
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g,     '<em>$1</em>')
    .replace(/`(.+?)`/g,       '<code>$1</code>')
    .replace(/\n/g,            '<br>');
  return h;
}

function esc(s) {
  return String(s)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;')
    .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// ── Event binding ──────────────────────────────────────────────────────────
function bindEvents(root) {
  root.querySelector('#g-fab')?.addEventListener('click', () => {
    panelOpen = !panelOpen; rerender();
  });

  if (!panelOpen) return;

  root.querySelector('#g-close')?.addEventListener('click',    () => { panelOpen = false; rerender(); });
  root.querySelector('#g-clear')?.addEventListener('click',    () => { conversationHistory = []; panelMessages = []; rerender(); });
  root.querySelector('#g-settings')?.addEventListener('click', () => logseq.showSettingsUI?.());

  root.querySelector('#g-gopage')?.addEventListener('click', async () => {
    panelOpen = false; rerender();
    const p = await logseq.Editor.getPage(CHAT_PAGE);
    if (!p) await logseq.Editor.createPage(CHAT_PAGE, {}, { redirect: true });
    else     await logseq.App.pushState('page', { name: CHAT_PAGE });
  });

  root.querySelector('#g-reindex')?.addEventListener('click', async () => {
    const apiKey = logseq.settings?.apiKey;
    if (!apiKey) return;
    await rag.clearIndex();
    showIndexingModal();
    await rag.buildIndex({
      includeJournals: logseq.settings?.includeJournals !== false,
      onProgress: p => updateIndexingModal(p),
    });
    ragStats = await rag.getStats();
    hideIndexingModal();
    pushMsg({ role: 'system', content: `✅ Re-indexed — ${ragStats.blockCount} blocks ready.` });
    rerender();
  });

  const inp  = root.querySelector('#g-inp');
  const send = root.querySelector('#g-send');

  const doSend = () => {
    const t = inp?.value?.trim();
    if (!t) return;
    inp.value = ''; inp.style.height = 'auto';
    handleSend(t);
  };

  send?.addEventListener('click', doSend);
  inp?.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); doSend(); }
  });
  inp?.addEventListener('input', () => {
    inp.style.height = 'auto';
    inp.style.height = Math.min(inp.scrollHeight, 120) + 'px';
  });

  // Page / source link navigation
  root.querySelectorAll('.g-plink, .g-schip').forEach(el => {
    el.addEventListener('click', async () => {
      const pg = el.dataset.page;
      if (!pg) return;
      panelOpen = false; rerender();
      await logseq.App.pushState('page', { name: pg });
    });
  });

  // Scroll to bottom
  const msgs = root.querySelector('#g-msgs');
  if (msgs) requestAnimationFrame(() => { msgs.scrollTop = msgs.scrollHeight; });

  // Auto-focus input
  setTimeout(() => inp?.focus(), 60);
}

// ── Styles ─────────────────────────────────────────────────────────────────
function injectStyles() {
  logseq.provideStyle(`
    #g-root {
      position: fixed; bottom: 24px; right: 24px; z-index: 9999;
      font-family: 'Inter', 'SF Pro Text', system-ui, sans-serif;
    }

    /* FAB */
    .g-fab {
      width: 50px; height: 50px; border-radius: 50%;
      background: linear-gradient(145deg,#1a73e8,#4285f4);
      border: none; cursor: pointer; color: white; font-size: 20px;
      display: flex; align-items: center; justify-content: center;
      box-shadow: 0 4px 18px rgba(66,133,244,.45);
      transition: all .2s cubic-bezier(.34,1.56,.64,1);
    }
    .g-fab:hover { transform: scale(1.1); box-shadow: 0 6px 24px rgba(66,133,244,.6); }

    /* Panel */
    .g-panel {
      position: absolute; bottom: 62px; right: 0; width: 420px;
      background: var(--ls-primary-background-color,#1c1c1e);
      border: 1px solid rgba(255,255,255,.08);
      border-radius: 18px; display: flex; flex-direction: column;
      box-shadow: 0 24px 64px rgba(0,0,0,.5), 0 0 0 1px rgba(255,255,255,.04);
      overflow: hidden;
      animation: g-in .3s cubic-bezier(.16,1,.3,1);
    }
    @keyframes g-in { from{opacity:0;transform:translateY(18px) scale(.96)} to{opacity:1;transform:none} }

    /* Header */
    .g-header {
      padding: 13px 15px;
      background: linear-gradient(135deg,#1a73e8,#4285f4);
      display: flex; align-items: center; justify-content: space-between;
    }
    .g-logo {
      width: 32px; height: 32px; border-radius: 8px;
      background: rgba(255,255,255,.15);
      display: flex; align-items: center; justify-content: center;
      font-size: 16px; color: white;
    }
    .g-title { font-size: 13px; font-weight: 600; color: white; }
    .g-sub   { font-size: 10px; color: rgba(255,255,255,.6); margin-top: 1px; }
    .g-hbtn  {
      width: 27px; height: 27px; border-radius: 7px; border: none;
      background: rgba(255,255,255,.12); color: white; cursor: pointer;
      font-size: 13px; display: flex; align-items: center; justify-content: center;
      transition: background .15s;
    }
    .g-hbtn:hover { background: rgba(255,255,255,.22); }

    /* Context bar */
    .g-ctx {
      padding: 6px 14px;
      background: rgba(66,133,244,.06);
      border-bottom: 1px solid rgba(255,255,255,.06);
      font-size: 11px; color: var(--ls-secondary-text-color,#8e8e93);
      display: flex; align-items: center; gap: 6px;
    }
    .g-dot { width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0; }
    .g-dot.on  { background: #34a853; animation: gpulse 2.5s infinite; }
    .g-dot.off { background: #fbbc04; animation: gpulse .8s infinite; }
    @keyframes gpulse { 0%,100%{opacity:1} 50%{opacity:.3} }

    /* Messages */
    .g-msgs {
      flex: 1; overflow-y: auto;
      padding: 13px 13px 5px;
      display: flex; flex-direction: column; gap: 9px;
      min-height: 220px; max-height: 360px;
      scroll-behavior: smooth;
    }
    .g-msgs::-webkit-scrollbar { width: 3px; }
    .g-msgs::-webkit-scrollbar-thumb { background: rgba(66,133,244,.25); border-radius: 2px; }

    .g-empty {
      text-align: center; color: var(--ls-secondary-text-color,#636366);
      font-size: 13px; line-height: 1.65; padding: 32px 16px;
    }

    .g-m {
      max-width: 88%; padding: 10px 13px; border-radius: 14px;
      font-size: 13px; line-height: 1.6;
      animation: gmin .2s ease; word-break: break-word;
    }
    @keyframes gmin { from{opacity:0;transform:translateY(4px)} to{opacity:1} }

    .g-mu  {
      align-self: flex-end;
      background: linear-gradient(135deg,#1a73e8,#4285f4);
      color: white; border-bottom-right-radius: 4px;
    }
    .g-mai {
      align-self: flex-start;
      background: var(--ls-secondary-background-color,#2c2c2e);
      color: var(--ls-primary-text-color,#e5e5ea);
      border-bottom-left-radius: 4px;
    }
    .g-msys {
      align-self: center; font-size: 11px;
      color: var(--ls-secondary-text-color,#636366);
      text-align: center; padding: 2px 0;
    }
    .g-merr {
      align-self: center;
      background: rgba(234,67,53,.12); border: 1px solid rgba(234,67,53,.25);
      color: #ea4335; font-size: 12px;
      border-radius: 10px; padding: 7px 12px;
    }

    /* Links */
    .g-plink {
      color: #4285f4; background: rgba(66,133,244,.1); border: none;
      cursor: pointer; padding: 1px 5px; border-radius: 4px;
      font-size: inherit; font-family: inherit; font-weight: 500;
      transition: background .15s;
    }
    .g-plink:hover { background: rgba(66,133,244,.2); }
    .g-bref {
      color: #34a853; background: rgba(52,168,83,.1);
      padding: 1px 5px; border-radius: 4px; font-size: 11px;
    }
    .g-mai code {
      background: rgba(255,255,255,.07); padding: 1px 5px;
      border-radius: 4px; font-size: 12px;
      font-family: 'JetBrains Mono','Fira Code',monospace;
    }

    /* Sources row */
    .g-srcs {
      margin-top: 8px; padding-top: 8px;
      border-top: 1px solid rgba(255,255,255,.07);
      display: flex; flex-wrap: wrap; gap: 5px; align-items: center;
    }
    .g-srcslbl { font-size: 10px; color: #636366; }
    .g-schip {
      font-size: 11px; background: rgba(66,133,244,.1); border: none;
      color: #4285f4; padding: 2px 7px; border-radius: 20px;
      cursor: pointer; font-family: inherit; transition: background .15s;
    }
    .g-schip:hover { background: rgba(66,133,244,.2); }

    /* Thinking */
    .g-thinking {
      align-self: flex-start;
      display: flex; align-items: center; gap: 8px;
      padding: 10px 13px;
      background: var(--ls-secondary-background-color,#2c2c2e);
      border-radius: 14px; border-bottom-left-radius: 4px;
    }
    .g-dots { display: flex; gap: 4px; }
    .g-dots span {
      width: 6px; height: 6px; border-radius: 50%;
      background: #4285f4; animation: gbounce 1.1s infinite;
    }
    .g-dots span:nth-child(2) { animation-delay: .18s; }
    .g-dots span:nth-child(3) { animation-delay: .36s; }
    @keyframes gbounce { 0%,80%,100%{transform:scale(.65);opacity:.4} 40%{transform:scale(1);opacity:1} }
    .g-thlabel { font-size: 11px; color: #636366; }

    /* Input */
    .g-inputrow {
      padding: 10px 12px;
      border-top: 1px solid rgba(255,255,255,.06);
      display: flex; gap: 8px; align-items: flex-end;
    }
    .g-inp {
      flex: 1;
      background: var(--ls-secondary-background-color,#2c2c2e);
      border: 1px solid rgba(255,255,255,.1); border-radius: 12px; outline: none;
      color: var(--ls-primary-text-color,#e5e5ea);
      padding: 9px 13px; font-size: 13px; font-family: inherit;
      resize: none; line-height: 1.5; transition: border-color .15s;
    }
    .g-inp:focus   { border-color: #4285f4; }
    .g-inp::placeholder { color: #48484a; }
    .g-inp:disabled { opacity: .5; }
    .g-sendbtn {
      width: 36px; height: 36px; flex-shrink: 0;
      border-radius: 10px; border: none;
      background: linear-gradient(135deg,#1a73e8,#4285f4);
      color: white; cursor: pointer;
      display: flex; align-items: center; justify-content: center;
      transition: transform .15s, opacity .15s;
    }
    .g-sendbtn:hover:not(:disabled) { transform: scale(1.08); }
    .g-sendbtn:disabled { opacity: .35; cursor: not-allowed; }

    /* Action bar */
    .g-actrow {
      padding: 6px 12px 11px; display: flex; gap: 5px;
    }
    .g-abtn {
      flex: 1; padding: 5px 6px; background: transparent;
      border: 1px solid rgba(255,255,255,.08); border-radius: 8px;
      cursor: pointer; color: var(--ls-secondary-text-color,#636366);
      font-size: 11px; font-family: inherit; transition: all .15s;
    }
    .g-abtn:hover { border-color: #4285f4; color: #4285f4; background: rgba(66,133,244,.06); }

    /* ── Indexing modal ── */
    #rag-modal { transition: opacity .4s; }
    .rag-backdrop {
      position: fixed; inset: 0; z-index: 99999;
      background: rgba(0,0,0,.65); backdrop-filter: blur(6px);
      display: flex; align-items: center; justify-content: center;
    }
    .rag-box {
      background: var(--ls-primary-background-color,#1c1c1e);
      border: 1px solid rgba(255,255,255,.1); border-radius: 20px;
      padding: 36px 42px; min-width: 340px; max-width: 420px;
      text-align: center;
      box-shadow: 0 32px 80px rgba(0,0,0,.6);
      animation: g-in .35s cubic-bezier(.16,1,.3,1);
    }
    .rag-icon {
      font-size: 36px; margin-bottom: 14px;
      background: linear-gradient(135deg,#1a73e8,#4285f4);
      -webkit-background-clip: text; -webkit-text-fill-color: transparent;
      display: block;
      animation: rhue 3s linear infinite;
    }
    @keyframes rhue { from{filter:hue-rotate(0deg)} to{filter:hue-rotate(360deg)} }
    .rag-box h3 {
      font-size: 17px; font-weight: 600; margin-bottom: 8px;
      color: var(--ls-primary-text-color,#e5e5ea);
    }
    .rag-box p {
      font-size: 13px; color: var(--ls-secondary-text-color,#8e8e93);
      margin-bottom: 20px; line-height: 1.5; min-height: 36px;
    }
    .rag-track {
      height: 4px; background: rgba(255,255,255,.08);
      border-radius: 2px; overflow: hidden; margin-bottom: 10px;
    }
    .rag-bar {
      height: 100%;
      background: linear-gradient(90deg,#1a73e8,#4285f4,#34a853);
      background-size: 200% 100%;
      border-radius: 2px; transition: width .4s ease;
      animation: rshim 2s linear infinite;
    }
    @keyframes rshim { 0%{background-position:200%} 100%{background-position:-200%} }
    .rag-sub { font-size: 11px; color: #48484a; }
  `);
}

// ── Utility ────────────────────────────────────────────────────────────────
function timeAgo(ts) {
  const d = Date.now() - ts, m = Math.floor(d / 60000);
  if (m < 1)  return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function pushMsg(msg) {
  panelMessages.push(msg);
}

// ── Start ──────────────────────────────────────────────────────────────────
logseq.ready(main).catch(console.error);
