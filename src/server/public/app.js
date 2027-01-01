const isElectron = Boolean(window.agentHubDesktop?.isElectron);
if (!isElectron) {
  document.body.classList.add('browser-mode');
}

const CSRF_TOKEN = document.querySelector('meta[name="agenthub-csrf"]')?.getAttribute('content') || '';
const LS_PREFIX = 'agenthub_v2_';

const state = {
  view: 'chat', // 'chat' | 'spend' | 'sessions' | 'ecology' | 'ops'
  opsTab: 'inbox',
  ecoTab: 'agents', // 'agents' | 'skills' | 'extensions'
  drawerTab: 'workspace', // 'workspace' | 'preview' | 'dag'
  ecoFilter: 'all',
  ecoSearch: '',
  themePref: localStorage.getItem(`${LS_PREFIX}theme`) || 'light', // 'light' | 'dark' | 'system'
  fontPreset: localStorage.getItem(`${LS_PREFIX}font_preset`) || 'kaiti',
  customFontFamily: localStorage.getItem(`${LS_PREFIX}custom_font`) || '',
  proseFontSize: Number(localStorage.getItem(`${LS_PREFIX}prose_size`)) || 15,
  systemFonts: [],
  systemFontsLoaded: false,
  projects: [],
  collapsedProjects: new Set(),
  newDmProjectId: null,
  activeCharterProjectId: null,
  activeCharterTab: 'charter',
  charterRolesDraft: [],
  activeMilestones: [],
  rooms: [],
  roomFilter: '',
  currentRoomId: localStorage.getItem(`${LS_PREFIX}last_room`) || null,
  room: null,
  messages: [],
  totalMessages: 0,
  hasMoreMessages: false,
  pendingInline: { patches: [], approvals: [], input_tasks: [] },
  activeRounds: [],
  liveTurns: new Map(),
  truncating: false,
  discovery: null,
  extensions: {},
  unifiedSkills: null,
  cliUpdates: null,
  cliChecking: false,
  cliUpdatingId: null,
  spendLedger: null,
  accountBalances: null,
  appSettings: null,
  desktopInfo: null,
  appUpdateReport: null,
  checkingAppUpdate: false,
  applyingAppUpdate: false,
  unifiedSessions: null,
  sessionsFilter: 'all',
  sessionsQuery: '',
  previewSessionId: null,
  workspaceStatus: null,
  workspaceFilesCache: { roomId: null, at: 0, files: [] },
  attachments: [], // staged for next message
  compareModes: new Map(), // roundId -> 'split' | 'tabs' | 'stack'
  compareActiveTab: new Map(), // roundId -> room_msg_id
  chatLayout: localStorage.getItem(`${LS_PREFIX}chat_layout`) === 'split3' ? 'split3' : 'stream', // 'stream' | 'split3'
  chatFocusAgent: 'all', // 'all' | 'claude' | 'codex' | 'agy'
  chatAutoFollow: true,
  split3AutoFollow: new Map(), // agentId -> boolean
  expandedLiveTraces: new Set(), // task_id -> expanded live activity drawer
  collapsedMsgs: new Set(),
  lastEventId: 0,
  events: [],
  lastRenderSig: '',
  pendingDeferredRender: false,
  drawerPreview: { title: '', meta: '', content: '', absPath: '', artifact: null, dataUrl: null },
  drawerDiffPath: '',
  browser: {
    state: null,
    localServers: [],
    drawerWidth: Number(localStorage.getItem(`${LS_PREFIX}drawer_w`)) || 420,
    wide: false,
  },
  modalArtifact: null,
  modalContent: '',
  ac: { open: false, kind: null, startIdx: 0, items: [], selectedIdx: 0 },
  cmdPalette: { open: false, items: [], selectedIdx: 0 },
  confirmAction: null,
};

const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toast(message, kind = 'ok') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  $('toast-root').appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

async function api(urlPath, opts = {}) {
  const headers = {
    'Content-Type': 'application/json',
    ...(CSRF_TOKEN ? { 'X-AgentHub-Token': CSRF_TOKEN } : {}),
    ...(opts.headers || {}),
  };
  const res = await fetch(urlPath, { ...opts, headers });
  const raw = await res.text();
  let data = null;
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    data = null;
  }
  if (!res.ok) {
    throw new Error(data?.message || data?.error || (raw ? raw.slice(0, 140) : `HTTP ${res.status}`));
  }
  if (data === null) {
    throw new Error(`服务返回非 JSON 响应 (HTTP ${res.status})`);
  }
  return data;
}

function modelKey(id) {
  const s = String(id || '').toLowerCase();
  if (s.includes('claude') || s.includes('master')) return 'claude';
  if (s.includes('codex') || s.includes('planner')) return 'codex';
  if (s.includes('copilot')) return 'copilot';
  if (s.includes('dsh') || s.includes('harness')) return 'dsh';
  if (s.includes('agy') || s.includes('antigravity') || s.includes('reviewer')) return 'agy';
  return 'user';
}

const UI_ICO = {
  file: '<svg class="ui-ico" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
  folder: '<svg class="ui-ico" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
  image: '<svg class="ui-ico" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>',
  clip: '<svg class="ui-ico" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>',
  diff: '<svg class="ui-ico" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="15"/><line x1="7" y1="10" x2="17" y2="10"/><line x1="7" y1="19" x2="17" y2="19"/></svg>',
  reload: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>',
  stopX: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
  appMark: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3L20 7.5V16.5L12 21L4 16.5V7.5L12 3Z"/><path d="M12 12L20 7.5"/><path d="M12 12V21"/><path d="M12 12L4 7.5"/></svg>',
};

function avatarGlyph(key) {
  if (key === 'claude') {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 2.5v5.2M12 16.3v5.2M2.5 12h5.2M16.3 12h5.2M5.3 5.3l3.7 3.7M15 15l3.7 3.7M18.7 5.3L15 9M9 15l-3.7 3.7"/></svg>';
  }
  if (key === 'codex') {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2.5 20.2 7.25 20.2 16.75 12 21.5 3.8 16.75 3.8 7.25"/><polyline points="12 2.5 12 12 20.2 7.25"/><polyline points="3.8 16.75 12 12 12 21.5"/><circle cx="12" cy="12" r="2.1" fill="currentColor" stroke="none"/></svg>';
  }
  if (key === 'agy') {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.2L4.6 19.6h3.9l1.6-3.7h3.8l1.6 3.7h3.9L12 3.2z"/><path d="M10.7 12.6h2.6"/></svg>';
  }
  if (key === 'copilot') {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="7.5" width="18" height="9.5" rx="4.75"/><circle cx="9" cy="12.2" r="1.5" fill="currentColor" stroke="none"/><circle cx="15" cy="12.2" r="1.5" fill="currentColor" stroke="none"/><path d="M9 7.5V5.5a3 3 0 0 1 6 0v2"/></svg>';
  }
  if (key === 'dsh') {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.95" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 14.5c2.2-4.8 6-7.5 10.5-7.5 2.4 0 4.5.9 6.5 2.6-1.8 4.4-5.4 7.4-10.2 7.4-2.8 0-5-.8-6.8-2.5z"/><circle cx="14.5" cy="10.8" r="1.25" fill="currentColor" stroke="none"/></svg>';
  }
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.95" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8.5" r="3.4"/><path d="M5.5 19.5c1.3-3.1 4-4.7 6.5-4.7s5.2 1.6 6.5 4.7"/></svg>';
}

function formatBytes(n) {
  const v = Number(n || 0);
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / (1024 * 1024)).toFixed(1)} MB`;
}

/* ---------------- Theme Management (Light / Dark / System + Windows TitleBarOverlay Sync) ---------------- */
async function applyTheme(pref, persist = true, { notifyDesktop = true } = {}) {
  state.themePref = ['light', 'dark', 'system'].includes(pref) ? pref : 'light';
  if (persist) localStorage.setItem(`${LS_PREFIX}theme`, state.themePref);

  let effective = state.themePref;
  if (effective === 'system') {
    if (isElectron && window.agentHubDesktop?.getSystemTheme) {
      const sys = await window.agentHubDesktop.getSystemTheme();
      effective = sys?.dark ? 'dark' : 'light';
    } else {
      effective = window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ? 'dark' : 'light';
    }
  }
  document.documentElement.dataset.theme = effective;

  const svg = $('theme-icon-svg');
  if (svg) {
    svg.innerHTML = effective === 'dark'
      ? '<circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/>'
      : '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>';
  }
  const btn = $('btn-theme-toggle');
  if (btn) {
    const label = state.themePref === 'system' ? '跟随系统' : state.themePref === 'dark' ? '深色' : '浅色';
    btn.title = `当前外观：${label}（点击切换 浅色 / 深色 / 跟随系统）`;
  }
  if (notifyDesktop && isElectron && window.agentHubDesktop?.setTheme) {
    window.agentHubDesktop.setTheme(state.themePref).catch(() => {});
  }
}

/* ---------------- Full Markdown + Lightweight Syntax Highlighter (Bounded Store) ---------------- */
let codeBlockSeq = 0;
const codeBlockStore = new Map();
const codeTextToId = new Map();
const MAX_CODE_STORE = 400;

function storeCodeBlock(code) {
  const key = String(code ?? '');
  const existing = codeTextToId.get(key);
  if (existing && codeBlockStore.has(existing)) {
    // Touch entry in insertion order so live-stream re-renders reuse the same ID and never evict older blocks
    codeBlockStore.delete(existing);
    codeBlockStore.set(existing, key);
    return existing;
  }
  const cid = `cb_${++codeBlockSeq}`;
  codeBlockStore.set(cid, key);
  codeTextToId.set(key, cid);
  if (codeBlockStore.size > MAX_CODE_STORE) {
    const oldest = codeBlockStore.keys().next().value;
    const oldText = codeBlockStore.get(oldest);
    codeBlockStore.delete(oldest);
    if (oldText !== undefined && codeTextToId.get(oldText) === oldest) {
      codeTextToId.delete(oldText);
    }
  }
  return cid;
}

const KW_RE = /\b(async|await|break|case|catch|class|const|continue|default|def|delete|do|else|export|extends|false|finally|for|from|function|if|import|in|interface|let|new|None|null|return|SELECT|FROM|WHERE|INSERT|UPDATE|DELETE|CREATE|TABLE|INDEX|JOIN|GROUP|ORDER|BY|LIMIT|static|super|switch|this|throw|true|True|False|try|type|typeof|undefined|var|void|while|yield|param|foreach|if|else)\b/g;

function highlightCode(code, lang) {
  const l = String(lang || '').toLowerCase();
  if (l === 'diff' || l === 'patch') {
    return code
      .split(/\r?\n/)
      .map((line) => {
        const e = esc(line);
        if (line.startsWith('+') && !line.startsWith('+++')) return `<span class="diff-add">${e}</span>`;
        if (line.startsWith('-') && !line.startsWith('---')) return `<span class="diff-del">${e}</span>`;
        if (line.startsWith('@@')) return `<span class="diff-hunk">${e}</span>`;
        return e;
      })
      .join('\n');
  }

  const tokens = [];
  const stash = (cls, raw) => {
    const idx = tokens.length;
    tokens.push(`<span class="${cls}">${esc(raw)}</span>`);
    return `\u0001T${idx}\u0002`;
  };

  let s = String(code ?? '');
  // Comments & strings first so keywords inside them stay intact
  if (['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'java', 'c', 'cpp', 'cs', 'go', 'rust', 'css'].includes(l)) {
    s = s.replace(/\/\*[\s\S]*?\*\//g, (m) => stash('syn-com', m));
    s = s.replace(/\/\/[^\n]*/g, (m) => stash('syn-com', m));
  } else if (['py', 'python', 'sh', 'bash', 'ps1', 'powershell', 'yaml', 'yml', 'toml'].includes(l)) {
    s = s.replace(/#[^\n]*/g, (m) => stash('syn-com', m));
  } else if (l === 'sql') {
    s = s.replace(/--[^\n]*/g, (m) => stash('syn-com', m));
  }
  s = s.replace(/(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)/g, (m) => stash('syn-str', m));

  let out = esc(s);
  out = out.replace(KW_RE, '<span class="syn-kw">$1</span>');
  out = out.replace(/\b(\d+(?:\.\d+)?)\b/g, '<span class="syn-num">$1</span>');
  out = out.replace(/\b([a-zA-Z_]\w*)(?=\s*\()/g, '<span class="syn-fn">$1</span>');
  out = out.replace(/\u0001T(\d+)\u0002/g, (_m, idx) => tokens[Number(idx)] || '');
  return out;
}

function isLikelyRelFilePath(text) {
  return /^(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]{1,8}$/.test(text);
}

function renderInlineMd(raw) {
  // Stash inline code first so links/emphasis don't corrupt code spans
  const codeSpans = [];
  let working = String(raw ?? '').replace(/`([^`\n]+)`/g, (_m, inner) => {
    const idx = codeSpans.length;
    if (isLikelyRelFilePath(inner)) {
      codeSpans.push(`<code class="path-ref" data-preview-path="${esc(inner)}" title="点击在右侧工作台预览 ${esc(inner)}">${esc(inner)}</code>`);
    } else {
      codeSpans.push(`<code>${esc(inner)}</code>`);
    }
    return `\u0001C${idx}\u0002`;
  });

  // Stash safe Markdown links [label](https://...)
  const links = [];
  working = working.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, href) => {
    const idx = links.length;
    links.push(`<a class="md-link" href="${esc(href)}" data-ext-url="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`);
    return `\u0001L${idx}\u0002`;
  });

  let safe = esc(working);
  safe = safe.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  safe = safe.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  safe = safe.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
  safe = safe.replace(/\u0001L(\d+)\u0002/g, (_m, idx) => links[Number(idx)] || '');
  safe = safe.replace(/\u0001C(\d+)\u0002/g, (_m, idx) => codeSpans[Number(idx)] || '');
  return safe;
}

function renderMarkdownBlock(text) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const html = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) { i += 1; continue; }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      html.push('<hr/>');
      i += 1;
      continue;
    }

    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      const level = hMatch[1].length;
      html.push(`<h${level}>${renderInlineMd(hMatch[2])}</h${level}>`);
      i += 1;
      continue;
    }

    if (
      trimmed.startsWith('|') &&
      i + 1 < lines.length &&
      /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1].trim())
    ) {
      const parseRow = (rowStr) =>
        rowStr.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
      const headers = parseRow(line);
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        bodyRows.push(parseRow(lines[i]));
        i += 1;
      }
      const thHtml = headers.map((h) => `<th>${renderInlineMd(h)}</th>`).join('');
      const tbHtml = bodyRows
        .map((r) => `<tr>${headers.map((_, idx) => `<td>${renderInlineMd(r[idx] ?? '')}</td>`).join('')}</tr>`)
        .join('');
      html.push(`<div class="md-table-wrap"><table class="md-table"><thead><tr>${thHtml}</tr></thead><tbody>${tbHtml}</tbody></table></div>`);
      continue;
    }

    if (trimmed.startsWith('>')) {
      const qLines = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      html.push(`<blockquote>${qLines.map(renderInlineMd).join('<br/>')}</blockquote>`);
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const indent = lines[i].match(/^(\s*)/)[1].length;
        const body = lines[i].trim().replace(/^[-*+]\s+/, '');
        const taskMatch = body.match(/^\[( |x|X)\]\s+(.*)$/);
        if (taskMatch) {
          const checked = taskMatch[1].toLowerCase() === 'x';
          items.push(`<li class="task-li" style="padding-left:${Math.min(36, indent * 8)}px;"><input type="checkbox" disabled ${checked ? 'checked' : ''}/><span>${renderInlineMd(taskMatch[2])}</span></li>`);
        } else {
          items.push(`<li style="margin-left:${Math.min(36, indent * 8)}px;">${renderInlineMd(body)}</li>`);
        }
        i += 1;
      }
      html.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const indent = lines[i].match(/^(\s*)/)[1].length;
        const body = lines[i].trim().replace(/^\d+\.\s+/, '');
        items.push(`<li style="margin-left:${Math.min(36, indent * 8)}px;">${renderInlineMd(body)}</li>`);
        i += 1;
      }
      html.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    const pLines = [];
    while (i < lines.length) {
      const cur = lines[i].trim();
      if (!cur) break;
      if (
        /^#{1,4}\s+/.test(cur) ||
        /^[-*+]\s+/.test(cur) ||
        /^\d+\.\s+/.test(cur) ||
        cur.startsWith('>') ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(cur) ||
        (cur.startsWith('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1].trim()))
      ) {
        break;
      }
      pLines.push(renderInlineMd(lines[i]));
      i += 1;
    }
    if (pLines.length > 0) {
      html.push(`<p>${pLines.join('<br/>')}</p>`);
    }
  }
  return html.join('');
}

function renderRichText(rawText) {
  const parts = String(rawText ?? '').split(/(```[\s\S]*?```)/g);
  return parts
    .map((part) => {
      if (part.startsWith('```') && part.endsWith('```')) {
        const inner = part.slice(3, -3);
        const firstNl = inner.indexOf('\n');
        const lang = firstNl >= 0 ? inner.slice(0, firstNl).trim().toLowerCase() : 'text';
        const code = firstNl >= 0 ? inner.slice(firstNl + 1) : inner;
        const cid = storeCodeBlock(code);
        const bodyHtml = highlightCode(code, lang);
        return `<div class="code-wrap"><div class="code-bar"><span>${esc(lang || 'code')}</span><button type="button" class="btn-ghost-xs" data-copy-code="${esc(cid)}">复制</button></div><pre><code>${bodyHtml}</code></pre></div>`;
      }
      return renderMarkdownBlock(part);
    })
    .join('');
}

/* ---------------- Confirmation Modal ---------------- */
function askConfirm({ title, desc, okLabel = '确认', onConfirm }) {
  $('confirm-title').textContent = title;
  $('confirm-desc').textContent = desc;
  $('confirm-ok').textContent = okLabel;
  state.confirmAction = onConfirm;
  $('confirm-modal').classList.remove('hidden');
}
function closeConfirm() {
  state.confirmAction = null;
  $('confirm-modal').classList.add('hidden');
}

const FONT_PRESETS = {
  kaiti: {
    label: '楷书',
    stack: '"STKaiti", "KaiTi", "楷体", "LXGW WenKai", "Kaiti SC", "Segoe UI Variable Text", "Microsoft YaHei UI", serif',
  },
  'kaiti-win': {
    label: '系统楷体',
    stack: '"KaiTi", "楷体", "STKaiti", "Microsoft YaHei UI", serif',
  },
  xingkai: {
    label: '华文行楷',
    stack: '"STXingkai", "STKaiti", "KaiTi", serif',
  },
  fangsong: {
    label: '仿宋',
    stack: '"FangSong", "STFangsong", "仿宋", "Microsoft YaHei UI", serif',
  },
  songti: {
    label: '思源宋体',
    stack: '"Noto Serif SC", "Source Han Serif SC", "STSong", "SimSun", serif',
  },
  system: {
    label: '系统默认',
    stack: '"Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif',
  },
};

function resolveFontStack(preset, customFamily) {
  if (preset === 'custom' && customFamily) {
    const clean = String(customFamily).replace(/[;{}<>"]/g, '').trim();
    if (clean) return `"${clean}", "STKaiti", "KaiTi", "Microsoft YaHei UI", sans-serif`;
  }
  return (FONT_PRESETS[preset] || FONT_PRESETS.kaiti).stack;
}

function applyFontPreference({ preset = state.fontPreset, customFamily = state.customFontFamily, proseSize = state.proseFontSize, persist = false } = {}) {
  const nextPreset = preset && (FONT_PRESETS[preset] || preset === 'custom') ? preset : 'kaiti';
  const nextCustom = String(customFamily || '').replace(/[;{}<>"]/g, '').trim().slice(0, 120);
  const nextSize = Number.isFinite(Number(proseSize)) && Number(proseSize) >= 12 && Number(proseSize) <= 20 ? Math.round(Number(proseSize)) : 15;
  state.fontPreset = nextPreset;
  state.customFontFamily = nextCustom;
  state.proseFontSize = nextSize;
  localStorage.setItem(`${LS_PREFIX}font_preset`, nextPreset);
  localStorage.setItem(`${LS_PREFIX}custom_font`, nextCustom);
  localStorage.setItem(`${LS_PREFIX}prose_size`, String(nextSize));
  document.documentElement.style.setProperty('--ui-font', resolveFontStack(nextPreset, nextCustom));
  document.documentElement.style.setProperty('--prose-size', `${nextSize}px`);
  if (persist) {
    api('/api/app/settings', {
      method: 'PUT',
      body: JSON.stringify({
        ui_font: nextPreset,
        custom_font_family: nextCustom,
        prose_font_size: nextSize,
      }),
    }).then((res) => {
      if (res?.settings) state.appSettings = res.settings;
    }).catch(() => {});
  }
}

async function loadSystemFonts() {
  if (state.systemFontsLoaded) return;
  try {
    const res = await api('/api/system/fonts');
    const raw = Array.isArray(res.fonts) ? res.fonts : [];
    const cnPriority = /Kai|楷|Fang|仿宋|Song|宋|Hei|黑|YaHei|雅黑|WenKai|霞鹜|Source Han|思源|Noto|PingFang|Harmony|MiSans/i;
    const preferred = raw.filter((f) => cnPriority.test(f));
    const others = raw.filter((f) => !cnPriority.test(f));
    state.systemFonts = [...preferred, ...others];
    state.systemFontsLoaded = true;
    if (state.view === 'settings') renderSettingsView();
  } catch { /* ignore */ }
}

/* ---------------- View & Drawer Switching ---------------- */
const VIEW_LABELS = { chat: '对话', spend: '开销账本', sessions: '历史会话', ecology: '本机生态', ops: '运行台', settings: '设置与团队' };

function switchView(viewName) {
  state.view = viewName;
  $('titlebar-view-label').textContent = VIEW_LABELS[viewName] || '对话';
  document.querySelectorAll('.sb-nav-item[data-view]').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === viewName);
  });
  document.querySelectorAll('.app-view').forEach((v) => {
    v.classList.toggle('active', v.id === `view-${viewName}`);
  });
  if (viewName === 'ecology') {
    renderEcologyView();
    loadUnifiedSkills().catch(() => {});
    loadAccountBalances(false, true).catch(() => {});
  }
  if (viewName === 'spend') {
    loadOpsData().catch(() => {});
    loadAccountBalances(false, false).catch(() => {});
    loadSpendLedger(false).catch(() => {});
  }
  if (viewName === 'sessions') {
    loadUnifiedSessions().catch(() => {});
  }
  if (viewName === 'ops') loadOpsData().catch(() => {});
  if (viewName === 'settings') {
    loadAppSettings().catch(() => {});
    loadSystemFonts().catch(() => {});
  }
  scheduleBrowserBoundsSync();
}

function switchEcoTab(tabName) {
  state.ecoTab = tabName;
  document.querySelectorAll('#eco-tabs .seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.ecotab === tabName);
  });
  document.querySelectorAll('.eco-pane').forEach((p) => {
    p.classList.toggle('active', p.id === `eco-pane-${tabName}`);
  });
  if (tabName === 'skills' && !state.unifiedSkills) loadUnifiedSkills().catch(() => {});
}

function switchOpsTab(tabName) {
  state.opsTab = tabName;
  document.querySelectorAll('#ops-tabs .seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.opstab === tabName);
  });
  document.querySelectorAll('.ops-pane').forEach((p) => {
    p.classList.toggle('active', p.id === `ops-${tabName}`);
  });
  if (tabName === 'system') loadSystemDiagnostics().catch(() => {});
}

function switchDrawerTab(tabName) {
  state.drawerTab = tabName;
  document.querySelectorAll('#drawer-tabs .drawer-tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.dtab === tabName);
  });
  document.querySelectorAll('.drawer-pane').forEach((p) => {
    p.classList.toggle('active', p.id === `drawer-pane-${tabName}`);
  });
  $('drawer-body')?.classList.toggle('is-browser-active', tabName === 'browser');
  if (tabName === 'workspace') loadWorkspaceStatus().catch(() => {});
  if (tabName === 'dag' || tabName === 'preview') loadOpsData().catch(() => {});
  if (tabName === 'browser') {
    initBuiltInBrowser().catch(() => {});
    probeBrowserLocalServers(true).catch(() => {});
  }
  scheduleBrowserBoundsSync();
}

function applyDrawerWidth(px, persist = true) {
  const drawer = $('chat-drawer');
  if (!drawer) return;
  const wsWidth = $('view-chat')?.clientWidth || window.innerWidth;
  // At compact window widths (< 960px chat workspace), allow narrower drawer so nothing clips horizontally
  const minW = wsWidth < 740 ? 280 : 320;
  const maxW = Math.max(minW, Math.min(Math.round(wsWidth * 0.72), Math.max(minW, wsWidth - 330)));
  const clamped = Math.max(minW, Math.min(maxW, Math.round(Number(px) || 420)));
  drawer.style.width = `${clamped}px`;
  state.browser.drawerWidth = clamped;
  if (persist) localStorage.setItem(`${LS_PREFIX}drawer_w`, String(clamped));
  $('btn-browser-wide')?.classList.toggle('active', clamped >= Math.round(wsWidth * 0.48));
  scheduleBrowserBoundsSync();
}

function openRightDrawer(tab = null) {
  const drawer = $('chat-drawer');
  drawer.classList.remove('hidden');
  applyDrawerWidth(state.browser.drawerWidth, false);
  $('btn-toggle-drawer')?.classList.add('active');
  if (tab) switchDrawerTab(tab);
  else switchDrawerTab(state.drawerTab);
}

function toggleRightDrawer(forceClose = false) {
  const drawer = $('chat-drawer');
  const btn = $('btn-toggle-drawer');
  const hidden = forceClose ? (drawer.classList.add('hidden'), true) : drawer.classList.toggle('hidden');
  btn?.classList.toggle('active', !hidden);
  if (!hidden) {
    applyDrawerWidth(state.browser.drawerWidth, false);
    switchDrawerTab(state.drawerTab);
  }
  scheduleBrowserBoundsSync();
}

/* ---------------- Built-In Chromium Browser Controller (Local Preview + Public Web + MCP) ---------------- */
let browserInited = false;
let browserBoundsRaf = null;

function isOverlayBlockingBrowser() {
  if (state.view !== 'chat') return true;
  if ($('chat-drawer')?.classList.contains('hidden')) return true;
  if (state.drawerTab !== 'browser') return true;
  if (document.querySelector('.modal:not(.hidden)')) return true;
  const pops = ['attach-popover', 'skill-popover', 'perm-popover', 'model-popover', 'inline-ac-popover'];
  if (pops.some((id) => $(id) && !$(id).classList.contains('hidden'))) return true;
  return false;
}

function syncEmbeddedBrowserBounds() {
  browserBoundsRaf = null;
  if (!isElectron || !window.agentHubDesktop?.browser?.setBounds) return;
  const host = $('browser-viewport-host');
  const activeTab = state.browser.state?.active_tab;
  const hasRealPage = Boolean(activeTab && activeTab.url && activeTab.url !== 'about:blank');
  const blocked = isOverlayBlockingBrowser();
  $('browser-empty-home')?.classList.toggle('hidden', hasRealPage);

  if (blocked || !hasRealPage || !host) {
    window.agentHubDesktop.browser.setBounds({ x: 0, y: 0, width: 0, height: 0, visible: false }).catch(() => {});
    return;
  }
  const rect = host.getBoundingClientRect();
  window.agentHubDesktop.browser.setBounds({
    x: rect.left,
    y: rect.top,
    width: rect.width,
    height: rect.height,
    visible: rect.width >= 40 && rect.height >= 40,
  }).catch(() => {});
}

function scheduleBrowserBoundsSync() {
  if (browserBoundsRaf) return;
  browserBoundsRaf = requestAnimationFrame(syncEmbeddedBrowserBounds);
}

function renderBuiltInBrowserChrome() {
  const st = state.browser.state;
  const errBadge = $('drawer-browser-err-cnt');
  if (errBadge) {
    const totalErr = Number(st?.total_errors || 0);
    errBadge.textContent = String(totalErr);
    errBadge.classList.toggle('hidden', totalErr <= 0);
  }

  const strip = $('browser-tabs-strip');
  if (strip) {
    const tabs = st?.tabs || [];
    if (tabs.length === 0) {
      strip.innerHTML = '<div class="muted" style="font-size:11px;padding:3px 4px;">无打开标签页</div>';
    } else {
      strip.innerHTML = tabs.map((t) => `
        <div class="btab-item ${t.tab_id === st.active_tab_id ? 'active' : ''}" data-btab-switch="${esc(t.tab_id)}" title="${esc(`${t.title}\n${t.url}`)}">
          ${t.loading ? '<span class="spinner" style="width:9px;height:9px;border-width:1.5px;"></span>' : ''}
          ${t.error_count > 0 ? `<span class="btab-err-dot" title="${t.error_count} 个控制台错误"></span>` : ''}
          <span class="btab-title">${esc(t.title || '新标签页')}</span>
          <button type="button" class="btab-close" data-btab-close="${esc(t.tab_id)}" title="关闭标签页">×</button>
        </div>
      `).join('');
    }
  }

  const active = st?.active_tab || null;
  if ($('btn-browser-back')) $('btn-browser-back').disabled = !active?.can_go_back;
  if ($('btn-browser-fwd')) $('btn-browser-fwd').disabled = !active?.can_go_forward;
  if ($('btn-browser-reload')) $('btn-browser-reload').innerHTML = active?.loading ? UI_ICO.stopX : UI_ICO.reload;

  const urlInp = $('browser-url-input');
  if (urlInp && document.activeElement !== urlInp) {
    urlInp.value = active && active.url !== 'about:blank' ? active.url : '';
  }

  const errBtn = $('btn-browser-errors');
  if (errBtn) {
    const cnt = Number(active?.error_count || 0);
    errBtn.textContent = `报错 ${cnt}`;
    errBtn.classList.toggle('has-err', cnt > 0);
  }

  const agPill = $('browser-agent-pill');
  if (agPill) {
    if (st?.agent_banner) {
      agPill.textContent = `@${st.agent_banner.agent_id} ${st.agent_banner.detail || '操控中'}`;
      agPill.classList.remove('hidden');
    } else {
      agPill.classList.add('hidden');
    }
  }

  scheduleBrowserBoundsSync();
}

function renderBrowserLocalPills() {
  const servers = state.browser.localServers || [];
  const pillsEl = $('browser-local-pills');
  if (pillsEl) {
    pillsEl.innerHTML = servers.slice(0, 4).map((s) => `
      <button type="button" class="browser-chip local-srv" data-browser-go="${esc(s.url)}" title="${esc(s.title || s.url)}">:${s.port}</button>
    `).join('');
  }
  const homeList = $('browser-home-local-list');
  if (homeList) {
    homeList.innerHTML = servers.length > 0
      ? `<div class="muted" style="width:100%;font-size:11px;margin-top:4px;">已探测到运行中的本机服务：</div>` + servers.map((s) => `
          <button type="button" class="browser-chip local-srv" data-browser-go="${esc(s.url)}">${esc(s.title || s.url)} (:${s.port})</button>
        `).join('')
      : '';
  }
}

async function probeBrowserLocalServers(quiet = false) {
  try {
    let servers = [];
    if (isElectron && window.agentHubDesktop?.browser?.probeLocal) {
      servers = await window.agentHubDesktop.browser.probeLocal();
    } else {
      const res = await api('/api/browser/local-servers');
      servers = res.servers || [];
    }
    state.browser.localServers = Array.isArray(servers) ? servers : [];
    renderBrowserLocalPills();
    if (!quiet) {
      toast(state.browser.localServers.length > 0
        ? `探测到 ${state.browser.localServers.length} 个本机运行中的开发服务`
        : '暂未探测到本机常见开发端口（3000/4173/5173/8000/8080）');
    }
  } catch (err) {
    if (!quiet) toast(`探测失败: ${err.message}`, 'err');
  }
}

async function initBuiltInBrowser() {
  if (!isElectron || !window.agentHubDesktop?.browser) {
    const homeDesc = document.querySelector('#browser-empty-home .browser-home-desc');
    if (homeDesc) homeDesc.textContent = '内置 Chromium 浏览器需通过 Windows 桌面版 AgentHub.exe 运行；当前为普通网页模式。';
    return;
  }
  if (!browserInited) {
    browserInited = true;
    window.agentHubDesktop.browser.onState((nextState) => {
      state.browser.state = nextState;
      renderBuiltInBrowserChrome();
    });
    window.agentHubDesktop.browser.onEvent((ev) => {
      if (ev?.type === 'agent-open') {
        if (state.view !== 'chat') switchView('chat');
        if (state.browser.drawerWidth < 540) {
          applyDrawerWidth(Math.min(Math.round(window.innerWidth * 0.48), 680), false);
        }
        openRightDrawer('browser');
      }
    });
    const host = $('browser-viewport-host');
    if (host && typeof ResizeObserver === 'function') {
      new ResizeObserver(() => scheduleBrowserBoundsSync()).observe(host);
    }
    window.addEventListener('resize', () => {
      if (!$('chat-drawer')?.classList.contains('hidden')) {
        applyDrawerWidth(state.browser.drawerWidth, false);
      } else {
        scheduleBrowserBoundsSync();
      }
    });
    const browserOverlayObserver = new MutationObserver(() => scheduleBrowserBoundsSync());
    const observedNodes = new Set([
      $('chat-drawer'),
      $('view-chat'),
      $('attach-popover'),
      $('skill-popover'),
      $('perm-popover'),
      $('model-popover'),
      $('inline-ac-popover'),
      ...document.querySelectorAll('.modal'),
    ]);
    for (const node of observedNodes) {
      if (node) {
        browserOverlayObserver.observe(node, { attributes: true, attributeFilter: ['class'] });
      }
    }
  }
  state.browser.state = await window.agentHubDesktop.browser.getState();
  renderBuiltInBrowserChrome();
}

async function openBuiltInBrowser(url = null, { newTab = false } = {}) {
  if (!isElectron || !window.agentHubDesktop?.browser) {
    if (url) window.open(url, '_blank', 'noopener,noreferrer');
    else toast('内置浏览器请在桌面版 AgentHub.exe 中使用');
    return;
  }
  await initBuiltInBrowser();
  if (state.view !== 'chat') switchView('chat');
  if (state.browser.drawerWidth < 540) {
    applyDrawerWidth(Math.min(Math.round(window.innerWidth * 0.48), 680), false);
  }
  openRightDrawer('browser');
  if (url) {
    try {
      await window.agentHubDesktop.browser.navigate({ url, newTab });
      state.browser.state = await window.agentHubDesktop.browser.getState();
      renderBuiltInBrowserChrome();
    } catch (err) {
      toast(`打开页面失败: ${err.message}`, 'err');
    }
  }
}

async function attachPngDataUrlToChat(dataUrl, filename, width = null, height = null, sourceLabel = '截屏') {
  if (!state.currentRoomId) {
    toast('请先进入一个会话再附加截图', 'err');
    return false;
  }
  const res = await api(`/api/rooms/${state.currentRoomId}/attachments`, {
    method: 'POST',
    body: JSON.stringify({
      filename: filename || `screenshot-${Date.now()}.png`,
      mime_type: 'image/png',
      data_base64: dataUrl,
    }),
  });
  const att = res.attachment;
  att.previewUrl = dataUrl;
  state.attachments.push(att);
  renderComposerAttachments();
  $('chat-input')?.focus();
  const dims = width && height ? ` (${width}×${height})` : '';
  toast(`已附加${sourceLabel}${dims}到对话框`);
  return true;
}

async function captureScreenRegionToChat({ hideMainWindow = false } = {}) {
  if (!state.currentRoomId) {
    toast('请先进入一个会话再截屏', 'err');
    return;
  }
  if (!isElectron || !window.agentHubDesktop?.captureScreenRegion) {
    toast('当前为网页访问模式，请使用系统快捷键 Win+Shift+S 截图后直接按 Ctrl+V 粘贴');
    return;
  }
  try {
    const cap = await window.agentHubDesktop.captureScreenRegion({ hideMainWindow });
    if (!cap || cap.canceled) return;
    if (!cap.ok || !cap.png_base64) {
      throw new Error(cap.error || '未能获取截屏图像');
    }
    await attachPngDataUrlToChat(
      cap.png_base64,
      `snip-${Date.now()}.png`,
      cap.width,
      cap.height,
      hideMainWindow ? '屏幕区域截屏' : '区域截屏'
    );
  } catch (err) {
    toast(`截屏失败: ${err.message}`, 'err');
  }
}

async function pasteClipboardImageToChat() {
  if (!state.currentRoomId) {
    toast('请先进入一个会话再粘贴截图', 'err');
    return;
  }
  if (isElectron && window.agentHubDesktop?.readClipboardImage) {
    try {
      const res = await window.agentHubDesktop.readClipboardImage();
      if (!res?.ok || !res.png_base64) {
        toast(res?.error || '剪贴板中当前没有图片（可先用 Win+Shift+S 截图）', 'err');
        return;
      }
      await attachPngDataUrlToChat(res.png_base64, `clipboard-${Date.now()}.png`, res.width, res.height, '剪贴板图片');
      return;
    } catch (err) {
      toast(`读取剪贴板失败: ${err.message}`, 'err');
      return;
    }
  }
  toast('请直接在输入框内按 Ctrl+V 粘贴剪贴板图片');
}

async function captureBuiltInBrowserToChat() {
  if (!isElectron || !window.agentHubDesktop?.browser || !state.currentRoomId) {
    toast('请先打开桌面版内置浏览器并进入一个会话', 'err');
    return;
  }
  if (!state.browser.state?.active_tab || state.browser.state.active_tab.url === 'about:blank') {
    toast('请先在内置浏览器中打开一个页面再截图', 'err');
    return;
  }
  try {
    const cap = await window.agentHubDesktop.browser.screenshot({});
    if (!cap?.png_base64) throw new Error('未能获取页面图像');
    const safeHost = (() => {
      try { return new URL(cap.url).hostname.replace(/[^a-zA-Z0-9.-]/g, '_'); } catch { return 'page'; }
    })();
    await attachPngDataUrlToChat(
      cap.png_base64,
      `browser-${safeHost}-${Date.now()}.png`,
      cap.width,
      cap.height,
      '内置浏览器画面'
    );
  } catch (err) {
    toast(`截图失败: ${err.message}`, 'err');
  }
}

async function pasteBrowserErrorsToChat() {
  if (!isElectron || !window.agentHubDesktop?.browser) return;
  try {
    const res = await window.agentHubDesktop.browser.getConsole({ level: 'error', limit: 20 });
    const errs = res?.entries || [];
    if (errs.length === 0) {
      toast('当前标签页暂未捕获到 Console 报错');
      return;
    }
    const lines = errs.map((e) => `[${(e.ts || '').slice(11, 19)}] ${e.text}${e.source ? ` (${e.source}:${e.line})` : ''}`);
    const block = `我在内置浏览器预览 \`${res.url || ''}\` 时捕获到 ${errs.length} 条控制台报错，请帮我定位并修复：\n\`\`\`text\n${lines.join('\n')}\n\`\`\`\n`;
    const inp = $('chat-input');
    if (inp) {
      inp.value = inp.value.trim() ? `${inp.value.trim()}\n\n${block}` : block;
      saveCurrentDraft();
      syncMentionToolbar();
      autoResizeInput();
      inp.focus();
    }
    toast(`已将 ${errs.length} 条控制台报错填入输入框`);
  } catch (err) {
    toast(`读取报错失败: ${err.message}`, 'err');
  }
}

/* ---------------- Health, Discovery & Live Workspace Intelligence ---------------- */
async function loadHealthAndDiscovery(includeDiscovery = false) {
  const h = await api('/api/health');
  if (includeDiscovery || !state.discovery) {
    const discRes = await api('/api/discovery');
    state.discovery = discRes.discovery || null;
    state.extensions = state.discovery?.extensions || {};
  }

  $('status-metrics').textContent = h.tasks_working ? `执行中 ${h.tasks_working}` : '';
  $('rail-inbox-dot').classList.toggle('hidden', !(h.approvals_pending > 0));

  const sum = h.discovery?.summary || state.discovery?.summary;
  if (sum) {
    $('status-discovery-btn').textContent = `${sum.agents_available}/${sum.agents_total} Agent · ${sum.total_skills} Skills · ${sum.total_plugins} 插件`;
    const ecoPill = $('sb-eco-pill');
    if (ecoPill) ecoPill.textContent = `${sum.agents_available}/${sum.agents_total}`;
  }
  if (state.view === 'ecology') renderEcologyView();
}

async function loadWorkspaceStatus() {
  if (!state.currentRoomId) return;
  try {
    const st = await api(`/api/workspace/status?room_id=${encodeURIComponent(state.currentRoomId)}`);
    state.workspaceStatus = st;
    const badge = $('hdr-git-badge');
    if (badge) {
      if (st.is_git && st.branch) {
        badge.textContent = st.dirty_count > 0 ? `${st.branch} · ${st.dirty_count}` : st.branch;
        badge.classList.remove('hidden');
      } else {
        badge.classList.add('hidden');
      }
    }
    const dirtyCnt = $('drawer-dirty-cnt');
    if (dirtyCnt) {
      dirtyCnt.textContent = String(st.dirty_count || 0);
      dirtyCnt.classList.toggle('hidden', !(st.dirty_count > 0));
    }
    renderWorkspaceDrawer();
  } catch {
    // Graceful fallback if workspace is inaccessible
  }
}

function renderWorkspaceDrawer() {
  const st = state.workspaceStatus;
  const sumEl = $('drawer-ws-summary');
  const filesEl = $('drawer-ws-files');
  if (!sumEl || !filesEl) return;
  if (!st) {
    sumEl.innerHTML = '<div class="muted">加载工作区状态中...</div>';
    return;
  }
  sumEl.innerHTML = `
    <div class="row-between">
      <strong style="font-size:12.5px;">${st.is_git ? `Git · ${esc(st.branch || 'HEAD')}` : '本地目录'}</strong>
      <button type="button" class="link-btn" id="btn-open-ws-explorer">在资源管理器打开</button>
    </div>
    <div class="mono-ellipsis muted" title="${esc(st.workspace_dir)}">${esc(st.workspace_dir)}</div>
    <div class="muted" style="font-size:11px;">${st.is_git ? (st.dirty_count > 0 ? `${st.dirty_count} 个未提交变更文件（点击查看 Diff）` : '工作区干净，无未提交改动') : '当前目录未初始化 Git 仓库'}</div>
  `;
  $('btn-open-ws-explorer')?.addEventListener('click', () => openWorkspaceFolderInExplorer());

  if (!st.is_git || st.files.length === 0) {
    filesEl.innerHTML = '<div class="muted" style="padding:6px 2px;">暂无变更文件</div>';
    return;
  }
  filesEl.innerHTML = st.files
    .map((f) => {
      const cls = f.untracked ? 'untracked' : f.status.includes('D') ? 'deleted' : '';
      return `
        <button type="button" class="ws-file-row" data-diff-file="${esc(f.path)}">
          <span class="git-stat-tag ${cls}">${esc(f.status)}</span>
          <span class="mono-ellipsis" title="${esc(f.path)}">${esc(f.path)}</span>
        </button>
      `;
    })
    .join('');
}

async function openWorkspaceDiff(relPath) {
  if (!state.currentRoomId || !relPath) return;
  openRightDrawer('workspace');
  try {
    const res = await api(`/api/workspace/diff?room_id=${encodeURIComponent(state.currentRoomId)}&path=${encodeURIComponent(relPath)}`);
    state.drawerDiffPath = res.abs_path || '';
    $('drawer-diff-title').textContent = res.path || relPath;
    $('drawer-diff-body').innerHTML = highlightCode(res.diff || '', 'diff');
    $('drawer-ws-diff-box').classList.remove('hidden');
  } catch (err) {
    toast(`读取 Diff 失败: ${err.message}`, 'err');
  }
}

async function openWorkspaceFilePreview(relPath) {
  if (!state.currentRoomId || !relPath) return;
  openRightDrawer('preview');
  try {
    const res = await api(`/api/workspace/file?room_id=${encodeURIComponent(state.currentRoomId)}&path=${encodeURIComponent(relPath)}`);
    const ext = (res.ext || '').replace(/^\./, '').toLowerCase();
    state.drawerPreview = {
      title: res.path,
      meta: `${formatBytes(res.byte_size)}${res.truncated ? ' · 仅预览前 120KB' : ''}`,
      content: res.content,
      absPath: res.abs_path,
      artifact: null,
    };
    renderDrawerRichPreview(ext === 'md' ? 'markdown' : ext);
  } catch (err) {
    toast(`预览失败: ${err.message}`, 'err');
  }
}

function renderDrawerRichPreview(lang = 'text') {
  const p = state.drawerPreview;
  $('drawer-prev-title').textContent = p.title || '预览';
  $('drawer-prev-meta').textContent = p.meta || '';
  $('btn-prev-reveal').classList.toggle('hidden', !p.absPath);
  const isPatch = Boolean(p.artifact && (p.artifact.kind === 'code_patch' || p.title.endsWith('.diff') || p.title.endsWith('.patch')));
  $('btn-prev-patch').classList.toggle('hidden', !isPatch);

  const box = $('drawer-prev-content');
  if (p.dataUrl) {
    box.innerHTML = `<img class="preview-img" src="${esc(p.dataUrl)}" alt="${esc(p.title)}"/>`;
  } else if (lang === 'markdown' || p.title.endsWith('.md')) {
    box.innerHTML = `<div class="agent-prose" style="font-size:13px;">${renderRichText(p.content)}</div>`;
  } else {
    const hl = highlightCode(p.content, isPatch ? 'diff' : lang);
    box.innerHTML = `<pre class="drawer-code-pre" style="max-height:none;border-radius:6px;"><code>${hl}</code></pre>`;
  }
  $('drawer-rich-preview').classList.remove('hidden');
}

async function triggerLocalRescan() {
  toast('正在重新检索本机 Agent、模型与插件...');
  try {
    const res = await api('/api/discovery/rescan', {
      method: 'POST',
      body: JSON.stringify({ workspace_dir: state.room?.workspace_dir || null }),
    });
    state.discovery = res.discovery;
    state.extensions = res.discovery?.extensions || {};
    await loadHealthAndDiscovery();
    await loadRooms();
    toast(`本机检索完成 (${res.discovery.duration_ms}ms)`);
  } catch (err) {
    toast(`检索失败: ${err.message}`, 'err');
  }
}

/* ---------------- Rooms, Drafts & Inline Rename ---------------- */
function saveCurrentDraft() {
  if (!state.currentRoomId) return;
  const input = $('chat-input');
  if (!input) return;
  const val = input.value;
  if (val.trim()) localStorage.setItem(`${LS_PREFIX}draft_${state.currentRoomId}`, val);
  else localStorage.removeItem(`${LS_PREFIX}draft_${state.currentRoomId}`);
}

function restoreCurrentDraft() {
  const input = $('chat-input');
  if (!input || !state.currentRoomId) return;
  input.value = localStorage.getItem(`${LS_PREFIX}draft_${state.currentRoomId}`) || '';
  syncMentionToolbar();
  autoResizeInput();
}

async function loadRooms() {
  const [roomsData, projData] = await Promise.all([
    api('/api/rooms'),
    api('/api/projects').catch(() => ({ projects: [] })),
  ]);
  state.rooms = roomsData.rooms || [];
  state.projects = projData.projects || [];
  if (!state.currentRoomId || !state.rooms.some((r) => r.room_id === state.currentRoomId)) {
    state.currentRoomId = state.rooms[0]?.room_id || null;
  }
  if (state.currentRoomId) localStorage.setItem(`${LS_PREFIX}last_room`, state.currentRoomId);
  renderRoomsList();
  if (state.currentRoomId) {
    await loadCurrentRoom({ forceRender: true });
    restoreCurrentDraft();
    loadWorkspaceStatus().catch(() => {});
  }
}

function renderConvItemHtml(r, compact = false) {
  const members = r.participants.filter((p) => p.enabled).map((p) => `@${p.agent_id}`).join(' · ');
  const dmId = r.direct_agent_id || null;
  const dmMk = dmId ? modelKey(dmId) : '';
  const dmBadge = dmId
    ? `<span class="conv-dm-badge dm-${dmMk}" title="1对1 专属私聊（支持后台跨端呼叫与传话）">私聊</span>`
    : '';
  const subTxt = dmId
    ? `私聊 @${dmId} · ${r.message_count || 0} 条`
    : (compact ? `${r.message_count || 0} 条消息` : `${members || '无启用成员'}${r.message_count ? ` · ${r.message_count} 条` : ''}`);
  return `
    <div class="conv-item ${r.room_id === state.currentRoomId ? 'active' : ''}" data-select-room="${esc(r.room_id)}">
      <div class="conv-body">
        <div class="conv-title-row">
          <div style="display:flex;align-items:center;gap:5px;min-width:0;flex:1;">
            ${dmBadge}
            <span class="conv-title" title="${esc(r.title)}">${esc(r.title)}</span>
          </div>
          <div class="conv-actions">
            <button type="button" class="conv-act-btn" title="重命名会话" data-rename-room="${esc(r.room_id)}">✎</button>
            ${r.room_id !== 'room_default' ? `<button type="button" class="conv-act-btn del" title="删除会话" data-delete-room="${esc(r.room_id)}">×</button>` : ''}
          </div>
        </div>
        <div class="conv-sub">${esc(subTxt)}</div>
      </div>
    </div>
  `;
}

function renderRoomsList() {
  const q = state.roomFilter.toLowerCase();
  const projects = state.projects || [];
  const filteredRooms = state.rooms.filter((r) => !q || r.title.toLowerCase().includes(q) || (r.project_name || '').toLowerCase().includes(q));

  const roomsByProj = new Map();
  const standalone = [];
  for (const r of filteredRooms) {
    if (r.project_id && projects.some((p) => p.project_id === r.project_id)) {
      let arr = roomsByProj.get(r.project_id);
      if (!arr) { arr = []; roomsByProj.set(r.project_id, arr); }
      arr.push(r);
    } else {
      standalone.push(r);
    }
  }

  const blocks = [];
  for (const p of projects) {
    const childRooms = roomsByProj.get(p.project_id) || [];
    if (q && !p.name.toLowerCase().includes(q) && childRooms.length === 0) continue;
    const isCollapsed = !q && state.collapsedProjects.has(p.project_id);
    blocks.push(`
      <div class="proj-group">
        <div class="proj-head" data-toggle-project="${esc(p.project_id)}" title="${esc(p.charter?.goal || p.workspace_dir)}">
          <div class="proj-head-left">
            <span class="proj-chev">${isCollapsed ? '▸' : '▾'}</span>
            <span class="proj-name-txt">${esc(p.name)}</span>
          </div>
          <div class="proj-head-acts">
            <button type="button" class="proj-act-pill" data-open-charter="${esc(p.project_id)}" title="查看/编辑项目章程与固定分工">章程</button>
            <button type="button" class="proj-act-pill dm" data-new-proj-dm="${esc(p.project_id)}" title="在此项目下新建 1对1 私聊（共享章程与分工，支持后台呼叫其他成员传话）">私聊</button>
            <button type="button" class="proj-act-pill" data-new-proj-thread="${esc(p.project_id)}" title="在此项目下新建干净群聊（继承章程与分工）">+</button>
          </div>
        </div>
        <div class="proj-threads ${isCollapsed ? 'collapsed' : ''}">
          ${childRooms.map((r) => renderConvItemHtml(r, true)).join('') || '<div class="muted" style="padding:4px 6px;font-size:11px;">点 + 新建项目对话</div>'}
        </div>
      </div>
    `);
  }

  if (standalone.length > 0) {
    if (projects.length > 0) blocks.push('<div class="sb-standalone-label">独立对话</div>');
    blocks.push(...standalone.map((r) => renderConvItemHtml(r, false)));
  }

  $('rooms-list').innerHTML = blocks.join('') || '<div class="muted" style="padding:12px;text-align:center;">无匹配项目或对话</div>';
}

async function selectRoom(roomId) {
  saveCurrentDraft();
  state.currentRoomId = roomId;
  state.chatFocusAgent = 'all';
  state.chatAutoFollow = true;
  state.split3AutoFollow.clear();
  state.lastRenderSig = '';
  state.attachments = [];
  renderComposerAttachments();
  localStorage.setItem(`${LS_PREFIX}last_room`, roomId);
  renderRoomsList();
  await loadCurrentRoom({ forceRender: true });
  restoreCurrentDraft();
  loadWorkspaceStatus().catch(() => {});
}

let pendingRenameRoomId = null;

function promptRenameRoom(roomId) {
  const target = state.rooms.find((r) => r.room_id === roomId) || state.room;
  if (!target) return;
  pendingRenameRoomId = roomId;
  const inp = $('rename-room-input');
  if (inp) {
    inp.value = target.title || '';
  }
  $('rename-room-modal')?.classList.remove('hidden');
  setTimeout(() => { inp?.focus(); inp?.select(); }, 20);
}

let pendingCliPathAgentId = null;

function openCliPathModal(agentId) {
  const disc = state.discovery;
  const a = disc?.agents?.[agentId];
  const overridePath = disc?.cli_overrides?.[agentId] || '';
  const activePath = overridePath || a?.resolved_entry_path || a?.resolved_command || a?.resolved_executable || '';
  pendingCliPathAgentId = agentId;
  $('cli-path-title').textContent = `自定义 @${agentId} 本机 CLI 路径`;
  $('cli-path-sub').textContent = overridePath
    ? '当前已启用自定义路径覆盖，保存后立即重新验证版本与可用性'
    : '当前使用自动检索路径；仅在非标准安装目录或多版本共存时需要手动指定';
  $('cli-path-current').textContent = activePath || '未检测到可执行文件';
  $('cli-path-current').title = activePath || '';
  const inp = $('cli-path-input');
  if (inp) inp.value = overridePath || activePath || '';
  $('cli-path-modal')?.classList.remove('hidden');
  setTimeout(() => { inp?.focus(); inp?.select(); }, 20);
}

async function submitCliPathOverride(agentId, nextPath) {
  if (!agentId) return;
  const trimmed = String(nextPath || '').trim();
  try {
    const res = await api('/api/discovery/cli-overrides', {
      method: 'PUT',
      body: JSON.stringify({ overrides: { [agentId]: trimmed } }),
    });
    state.discovery = res.discovery;
    state.extensions = res.discovery?.extensions || {};
    $('cli-path-modal')?.classList.add('hidden');
    await loadHealthAndDiscovery(false);
    await loadRooms();
    renderEcologyView();
    const probe = res.discovery?.agents?.[agentId];
    if (trimmed) {
      toast(
        probe?.available
          ? `已绑定 @${agentId} 自定义路径并验证可用${probe.detected_version ? ` (v${probe.detected_version})` : ''}`
          : `已保存路径，但探测未通过：${probe?.probe_detail || '请检查该路径是否可执行'}`,
        probe?.available ? 'ok' : 'err'
      );
    } else {
      toast(`已恢复 @${agentId} 自动检索`);
    }
  } catch (err) {
    toast(`更新路径失败: ${err.message}`, 'err');
  }
}

function hasActiveTextSelectionInChat() {
  const sel = window.getSelection?.();
  if (!sel || sel.isCollapsed || !sel.toString().trim()) return false;
  const anchor = sel.anchorNode;
  return Boolean(anchor && $('chat-history')?.contains(anchor));
}

let loadRoomSeq = 0;

async function loadCurrentRoom({ forceRender = false, prependBefore = null } = {}) {
  if (!state.currentRoomId) return;
  const roomIdAtStart = state.currentRoomId;
  const mySeq = ++loadRoomSeq;
  const qs = prependBefore ? `?limit=120&before=${encodeURIComponent(prependBefore)}` : '?limit=150';
  const data = await api(`/api/rooms/${roomIdAtStart}${qs}`);
  // Discard stale response if user switched rooms while request was in flight
  if (mySeq !== loadRoomSeq || state.currentRoomId !== roomIdAtStart) return;
  state.room = data.room;

  if (prependBefore) {
    const existingIds = new Set(state.messages.map((m) => m.room_msg_id));
    const older = (data.messages || []).filter((m) => !existingIds.has(m.room_msg_id));
    state.messages = [...older, ...state.messages];
    state.hasMoreMessages = Boolean(data.has_more);
  } else {
    state.messages = data.messages || [];
    state.totalMessages = Number(data.total_messages || state.messages.length);
    state.hasMoreMessages = Boolean(data.has_more);
  }

  state.pendingInline = data.pending_inline || { patches: [], approvals: [], input_tasks: [] };
  state.activeRounds = data.active_rounds || [];

  const serverLive = data.live_turns || [];
  const nextLive = new Map();
  for (const t of serverLive) {
    const prev = state.liveTurns.get(t.task_id);
    const mergedPartial =
      prev && (prev.partial_text || '').length > (t.partial_text || '').length
        ? prev.partial_text
        : (t.partial_text || '');
    nextLive.set(t.task_id, {
      ...t,
      partial_text: mergedPartial,
      started_ms: prev?.started_ms || Date.parse(t.started_at || '') || Date.now(),
    });
  }
  state.liveTurns = nextLive;

  // Update header & sidebar chrome
  $('room-title').textContent = state.room.title;
  const projPill = $('btn-open-project-charter');
  const msPill = $('btn-open-project-milestones');
  const relayBtn = $('btn-relay-thread');
  if (state.room.project_id) {
    const pObj = state.projects.find((p) => p.project_id === state.room.project_id);
    $('hdr-proj-name').textContent = pObj?.name || state.room.project_name || '项目';
    const tagEl = $('hdr-proj-tag');
    if (tagEl && pObj) {
      const ch = pObj.charter || {};
      const hasAll = Boolean(ch.goal && ch.stack && ch.rules) &&
        (pObj.roles || []).filter((r) => r.enabled).every((r) => r.role_title && !/待协商/.test(r.role_title));
      tagEl.textContent = hasAll ? '章程 ✓' : '章程 · 待补齐';
    }
    if (msPill) {
      const ms = pObj?.milestone_summary || { total: 0, done: 0, in_review: 0 };
      const msLbl = $('hdr-ms-label');
      if (msLbl) {
        msLbl.textContent = ms.in_review > 0
          ? `里程碑 ${ms.done}/${ms.total} · ${ms.in_review}待验`
          : `里程碑 ${ms.done}/${ms.total}`;
      }
      msPill.classList.toggle('has-review', ms.in_review > 0);
      msPill.classList.remove('hidden');
    }
    projPill?.classList.remove('hidden');
    relayBtn?.classList.remove('hidden');
  } else {
    projPill?.classList.add('hidden');
    msPill?.classList.add('hidden');
    relayBtn?.classList.add('hidden');
  }
  $('room-mode-tag').textContent = state.room.default_mode === 'collab' ? '互调' : '直问';
  $('btn-dock-mode').textContent = state.room.default_mode === 'collab' ? '自由互调' : '单点直问';
  const wsStr = state.room.workspace_dir || '';
  const segs = wsStr.replace(/\\/g, '/').split('/').filter(Boolean);
  const wsLeaf = segs.length > 0 ? segs[segs.length - 1] : wsStr;
  $('hdr-ws-label').textContent = wsLeaf;
  $('status-ws-btn').textContent = wsLeaf;
  $('status-ws-btn').title = `绑定工作区：${wsStr}（点击打开右侧工作区台）`;

  const leadAgent = state.room.participants.find((p) => p.enabled);
  const defBtn = $('btn-mention-default');
  if (defBtn) defBtn.textContent = leadAgent ? `默认 (#1 @${leadAgent.agent_id})` : '默认';

  $('header-members').innerHTML = state.room.participants
    .filter((p) => p.enabled)
    .map((p) => {
      const mk = modelKey(p.agent_id);
      const roleShort = shortRoleBadge(p.role_hint, p.priority_rank);
      return `<div class="stack-av av-${mk}" title="点击切换 @${esc(p.agent_id)} · ${esc(roleShort)}" data-toggle-mention="${esc(p.agent_id)}">${avatarGlyph(mk)}</div>`;
    })
    .join('');

  // Update Settings view team roster if currently open (team roster moved into Settings)
  if (state.view === 'settings') renderSettingsView();

  $('load-more-wrap')?.classList.toggle('hidden', !state.hasMoreMessages);
  syncMentionToolbar();
  syncComposerDirectMode();
  syncRuntimeControlPills();
  syncRunningControls();
  renderInlineApprovals();

  const lastMsg = state.messages[state.messages.length - 1];
  const renderSig = `${state.currentRoomId}|${state.chatLayout}|${state.chatFocusAgent}|${state.messages.length}|${lastMsg?.room_msg_id || ''}|${lastMsg?.content?.length || 0}`;
  if (forceRender || renderSig !== state.lastRenderSig) {
    if (!forceRender && hasActiveTextSelectionInChat()) {
      state.pendingDeferredRender = true;
    } else {
      state.lastRenderSig = renderSig;
      state.pendingDeferredRender = false;
      renderMessages();
    }
  }
  renderLiveTurns();

  const drawerOpen = !$('chat-drawer').classList.contains('hidden');
  if (state.view === 'ops' || (drawerOpen && state.drawerTab !== 'workspace')) {
    await loadOpsData();
  }
  if (drawerOpen && state.drawerTab === 'workspace') {
    loadWorkspaceStatus().catch(() => {});
  }
}

/* ---------------- Runtime Controls (Permissions + Human-Readable Model Pill) ---------------- */
const PERM_LABELS = { review: '请求审查', auto: '自动', turbo: '极速' };
const EFFORT_SHORT = { '': '', none: '关', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最大' };
const AGENT_DISPLAY = { claude: 'Claude', codex: 'Codex', agy: 'Agy', copilot: 'Copilot', dsh: 'DSH' };

function formatModelLabel(agentId, modelOverride, effortLevel) {
  const who = AGENT_DISPLAY[agentId] || agentId;
  if (!modelOverride && !effortLevel) return '';
  if (!modelOverride && effortLevel) {
    return `${who}·${EFFORT_SHORT[effortLevel] || effortLevel}`;
  }
  let niceModel = modelOverride
    .replace(/^gemini-4-([a-z]+)-(none|low|medium|high|xhigh|max)$/i, (_m, fam, tier) => {
      const f = fam.charAt(0).toUpperCase() + fam.slice(1);
      return `${f}·${EFFORT_SHORT[tier.toLowerCase()] || tier}`;
    })
    .replace(/^claude-/, '')
    .replace(/^gpt-/, 'GPT-');
  const ef = effortLevel ? `·${EFFORT_SHORT[effortLevel] || effortLevel}` : '';
  return `${who}:${niceModel}${ef}`;
}

function syncRuntimeControlPills() {
  if (!state.room) return;
  const perm = state.room.permission_mode || 'auto';
  const permBtn = $('btn-perm-picker');
  if (permBtn) {
    permBtn.classList.toggle('perm-review', perm === 'review');
    permBtn.classList.toggle('perm-turbo', perm === 'turbo');
  }
  const permLbl = $('perm-pill-label');
  if (permLbl) permLbl.textContent = PERM_LABELS[perm] || '自动';
  document.querySelectorAll('#perm-popover [data-perm-mode]').forEach((b) => {
    b.classList.toggle('active', b.dataset.permMode === perm);
  });

  const parts = state.room.participants || [];
  const customSummaries = parts
    .filter((p) => p.enabled && (p.model_override || p.effort_level))
    .map((p) => formatModelLabel(p.agent_id, p.model_override, p.effort_level));

  const modelLbl = $('model-pill-label');
  if (modelLbl) {
    modelLbl.textContent = customSummaries.length > 0
      ? customSummaries.join(' / ')
      : '模型 · 本机默认';
  }
}

function renderModelPopover() {
  const body = $('model-popover-body');
  if (!body || !state.room) return;
  const catalog = state.discovery?.model_catalog || {};
  body.innerHTML = (state.room.participants || [])
    .map((p) => {
      const mk = modelKey(p.agent_id);
      const cat = catalog[p.agent_id] || {
        models: [{ id: '', label: '跟随本机默认' }],
        efforts: [
          { id: '', label: '默认' },
          { id: 'low', label: '低' },
          { id: 'medium', label: '中' },
          { id: 'high', label: '高' },
        ],
      };
      const curModel = p.model_override || '';
      const curEffort = p.effort_level || '';
      const modelOptions = [...cat.models];
      if (curModel && !modelOptions.some((m) => m.id === curModel)) {
        modelOptions.push({ id: curModel, label: curModel });
      }
      const defHint = cat.effort_in_model
        ? '先选模型，再按思考强度反选变体'
        : ([
            cat.default_model ? `默认: ${cat.default_model}` : '',
            cat.default_effort ? `强度: ${cat.default_effort}` : '',
          ].filter(Boolean).join(' · ') || '使用本机 CLI 默认配置');

      let modelSelectHtml = '';
      let effortRowHtml = '';
      if (cat.effort_in_model && Array.isArray(cat.families) && cat.families.length > 0) {
        const curEntry = modelOptions.find((m) => m.id === curModel);
        const curFamilyId = curModel ? (curEntry?.family || curModel) : '';
        const families = [...cat.families];
        if (curFamilyId && !families.some((f) => f.family_id === curFamilyId)) {
          families.push({ family_id: curFamilyId, label: curFamilyId, default_variant_id: curModel, variants: {} });
        }
        const curFam = families.find((f) => f.family_id === curFamilyId);
        const tierOrder = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
        const availTiers = curFam ? tierOrder.filter((t) => Boolean(curFam.variants?.[t])) : [];

        modelSelectHtml = `
          <select data-family-agent="${esc(p.agent_id)}">
            ${families.map((f) => `<option value="${esc(f.family_id)}" ${f.family_id === curFamilyId ? 'selected' : ''}>${esc(f.label)}</option>`).join('')}
          </select>
        `;
        effortRowHtml = availTiers.length > 0
          ? `<div class="model-select-row"><span class="muted" style="width:36px;flex-shrink:0;">思考</span><div class="effort-seg">${
              availTiers.map((t) => {
                const vid = curFam.variants[t];
                return `<button type="button" class="effort-btn ${vid === curModel ? 'active' : ''}" data-rt-agent="${esc(p.agent_id)}" data-rt-model="${esc(vid)}" data-rt-effort="">${esc(EFFORT_SHORT[t] || t)}</button>`;
              }).join('')
            }</div></div>`
          : `<div class="model-select-row"><span class="muted" style="width:36px;flex-shrink:0;">思考</span><span class="muted" style="font-size:11px;">${curFamilyId ? '该模型已内置固定思考策略' : '选具体模型后可调思考强度'}</span></div>`;
      } else {
        modelSelectHtml = `
          <select data-model-agent="${esc(p.agent_id)}">
            ${modelOptions.map((m) => `<option value="${esc(m.id)}" ${m.id === curModel ? 'selected' : ''}>${esc(m.label)}</option>`).join('')}
          </select>
        `;
        effortRowHtml = Array.isArray(cat.efforts) && cat.efforts.length > 0
          ? `
          <div class="model-select-row">
            <span class="muted" style="width:36px;flex-shrink:0;">思考</span>
            <div class="effort-seg">
              ${cat.efforts.map((ef) => `<button type="button" class="effort-btn ${ef.id === curEffort ? 'active' : ''}" data-rt-agent="${esc(p.agent_id)}" data-rt-effort="${esc(ef.id)}">${esc(ef.label)}</button>`).join('')}
            </div>
          </div>
        `
          : '';
      }

      const prov = state.discovery?.providers?.[p.agent_id];
      const provBadge = prov
        ? `<span class="prov-badge" title="${esc(prov.base_url || '')}"><span class="prov-dot" style="background:${esc(prov.color || '#2563eb')};"></span>${esc(prov.provider_name)}${prov.actual_model ? ` · ${esc(prov.actual_model)}` : ''}</span>`
        : '';
      const tierBadge = prov?.time_tier
        ? `<span class="foot-tier ${prov.time_tier.tier === 'off_peak' ? 'off-peak' : 'peak'}" title="${esc(prov.time_tier.schedule)}">${esc(prov.time_tier.label)}</span>`
        : '';
      const unitHint = prov?.pricing
        ? `¥${prov.pricing.effective_input_per_m_cny ?? prov.pricing.input_per_m_cny}/¥${prov.pricing.effective_output_per_m_cny ?? prov.pricing.output_per_m_cny} /M`
        : defHint;

      const mutedTag = p.enabled ? '' : '<span class="flat-tag" style="font-size:10px;padding:1px 5px;opacity:.75;">已静音</span>';

      return `
        <div class="model-agent-box" style="${p.enabled ? '' : 'opacity:0.65;'}">
          <div class="model-agent-head">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <div class="mini-avatar av-${mk}">${avatarGlyph(mk)}</div>
              <strong style="font-size:12.5px;">@${esc(p.agent_id)}</strong>
              ${mutedTag}${provBadge}${tierBadge}
            </div>
            <span class="muted" style="font-size:10.5px;">${esc(unitHint)}</span>
          </div>
          <div class="model-select-row">
            <span class="muted" style="width:36px;flex-shrink:0;">模型</span>
            ${modelSelectHtml}
          </div>
          ${effortRowHtml}
        </div>
      `;
    })
    .join('');
}

async function setAgentFamily(agentId, familyId) {
  const cat = state.discovery?.model_catalog?.[agentId];
  const fam = cat?.families?.find((f) => f.family_id === familyId);
  if (!familyId || !fam) return setAgentRuntime(agentId, '', '');
  const curModel = state.room?.participants?.find((x) => x.agent_id === agentId)?.model_override || '';
  const curTier = curModel.match(/-(none|low|medium|high|xhigh|max)$/i)?.[1]?.toLowerCase() || '';
  const targetId = (curTier && fam.variants?.[curTier]) ? fam.variants[curTier] : (fam.default_variant_id || familyId);
  return setAgentRuntime(agentId, targetId, '');
}

async function setAgentRuntime(agentId, modelOverride, effortLevel) {
  if (!state.currentRoomId || !state.room) return;
  const payload = { agent_id: agentId };
  if (modelOverride !== undefined) payload.model_override = modelOverride;
  if (effortLevel !== undefined) payload.effort_level = effortLevel;
  try {
    const res = await api(`/api/rooms/${state.currentRoomId}/runtime-config`, {
      method: 'PUT',
      body: JSON.stringify({ participants: [payload] }),
    });
    state.room = res.room;
    syncRuntimeControlPills();
    renderModelPopover();
    toast(`已更新 @${agentId} 的模型/思考配置`);
  } catch (err) {
    toast(`更新失败: ${err.message}`, 'err');
  }
}

async function setRoomPermissionMode(mode) {
  if (!state.currentRoomId) return;
  try {
    const res = await api(`/api/rooms/${state.currentRoomId}/runtime-config`, {
      method: 'PUT',
      body: JSON.stringify({ permission_mode: mode }),
    });
    state.room = res.room;
    syncRuntimeControlPills();
    $('perm-popover').classList.add('hidden');
    toast(`本群本地权限已切换为「${PERM_LABELS[mode] || mode}」`);
  } catch (err) {
    toast(`切换失败: ${err.message}`, 'err');
  }
}

function closeAllComposerPopovers() {
  $('attach-popover')?.classList.add('hidden');
  $('skill-popover')?.classList.add('hidden');
  $('perm-popover')?.classList.add('hidden');
  $('model-popover')?.classList.add('hidden');
  closeInlineAc();
}

function shortRoleBadge(roleHint, rank) {
  const r = String(roleHint || '').trim();
  const clean = r.split(/[·\-—（(]/)[0].replace(/#\d+/g, '').trim();
  if (clean && clean.length <= 12) return `#${rank} ${clean}`;
  return `#${rank}`;
}

/* ---------------- Running State & Morphing Send/Stop Button ---------------- */
let liveTickTimer = null;

function isRoomGenerating() {
  if (state.activeRounds.length > 0) return true;
  for (const t of state.liveTurns.values()) {
    if (t.room_id === state.currentRoomId) return true;
  }
  return false;
}

function syncRunningControls() {
  const running = isRoomGenerating();
  const truncBtn = $('btn-truncate');
  const sendBtn = $('btn-send');
  if (truncBtn && sendBtn) {
    // Clean morphing button: Stop only appears when generating; Send shows cleanly when idle!
    truncBtn.classList.toggle('hidden', !running);
    truncBtn.disabled = state.truncating;
    sendBtn.classList.toggle('hidden', running);
  }

  if (running) {
    $('active-round-bar').classList.remove('hidden');
    const activeAgents = [...state.liveTurns.values()]
      .filter((t) => t.room_id === state.currentRoomId)
      .map((t) => `@${t.agent_id}`);
    $('active-round-text').textContent = activeAgents.length > 0
      ? `${activeAgents.join(' ')} 回复中...`
      : 'Agent 协作中...';
    if (!liveTickTimer) liveTickTimer = setInterval(updateLiveElapsedLabels, 1000);
  } else {
    $('active-round-bar').classList.add('hidden');
    if (liveTickTimer) { clearInterval(liveTickTimer); liveTickTimer = null; }
  }
}

function formatElapsed(startedMs) {
  return `${Math.max(0, Math.floor((Date.now() - (startedMs || Date.now())) / 1000))}s`;
}

function updateLiveElapsedLabels() {
  if (!isRoomGenerating()) { syncRunningControls(); return; }
  for (const t of state.liveTurns.values()) {
    if (t.room_id !== state.currentRoomId) continue;
    const el = document.querySelector(`[data-live-status="${CSS.escape(t.task_id)}"]`);
    if (el) el.textContent = formatLiveStatusLine(t);
  }
}

function roleTagHtml(mk, kind, agentId = null) {
  if (kind === 'synthesis') return '<span class="role-tag synth">汇总</span>';
  const p = agentId && state.room?.participants?.find((x) => x.agent_id === agentId);
  if (p) return `<span class="role-tag">${esc(shortRoleBadge(p.role_hint, p.priority_rank))}</span>`;
  const rankMap = { claude: '#1', codex: '#2', agy: '#3', copilot: '#4', dsh: '#5' };
  return rankMap[mk] ? `<span class="role-tag">${rankMap[mk]}</span>` : '';
}

/* ---------------- Persistent Collapsible Execution Trace + Inline Approvals + Parallel Compare View ---------------- */
const msgStore = new Map();

function renderActivityRowsHtml(activities) {
  return activities.map((a) => {
    const st = a.status || 'done';
    const ico = st === 'running'
      ? '<span class="spinner" style="width:10px;height:10px;border-width:1.6px;"></span>'
      : st === 'error'
        ? '<span class="act-status-ico error">✕</span>'
        : '<span class="act-status-ico done">✓</span>';
    const atSec = Number.isFinite(a.at_ms) ? `+${(a.at_ms / 1000).toFixed(1)}s` : '';
    const durSec = Number.isFinite(a.done_ms) && Number.isFinite(a.at_ms)
      ? ` (${Math.max(0.1, (a.done_ms - a.at_ms) / 1000).toFixed(1)}s)`
      : (st === 'running' ? ' · 执行中' : '');
    return `
      <div class="act-row st-${esc(st)}">
        <div class="act-row-head">
          <div class="act-row-title">${ico}<span>${esc(a.title || '工具调用')}</span></div>
          <span class="act-row-time">${esc(`${atSec}${durSec}`)}</span>
        </div>
        ${a.detail ? `<pre class="act-detail">${esc(a.detail)}</pre>` : ''}
        ${a.output ? `<pre class="act-output">${esc(a.output)}</pre>` : ''}
      </div>
    `;
  }).join('');
}

function renderExecutionTraceHtml(m) {
  const tm = m.trace_meta;
  const activities = Array.isArray(tm?.activities) ? tm.activities : [];
  const steps = Array.isArray(tm?.steps) ? tm.steps : [];
  const touched = Array.isArray(tm?.touched_files) ? tm.touched_files : [];
  const dur = m.duration_ms ? `${(m.duration_ms / 1000).toFixed(1)}s` : '';
  const stepCnt = activities.length > 0 ? activities.length : steps.length;
  if (stepCnt === 0 && touched.length === 0 && !tm?.model_override && !tm?.truncated) return '';

  const summaryBits = [
    tm?.truncated ? '已截断' : '已完成',
    stepCnt > 0 ? `${stepCnt} 个工具/命令步骤` : '',
    touched.length > 0 ? `涉及 ${touched.length} 个文件` : '',
    dur,
  ].filter(Boolean);

  const stepsHtml = activities.length > 0
    ? renderActivityRowsHtml(activities)
    : steps.map((s) => {
        const txt = typeof s === 'string' ? s : s.text;
        const sec = typeof s === 'object' && Number.isFinite(s.at_ms) ? `${(s.at_ms / 1000).toFixed(1)}s` : '';
        return `<div class="trace-step-row"><span><span class="trace-ok-dot">✓</span> ${esc(txt)}</span>${sec ? `<span class="trace-step-time">${esc(sec)}</span>` : ''}</div>`;
      }).join('');

  const metaPills = [
    tm?.provider_name ? `API: ${tm.provider_name}` : '',
    tm?.actual_model ? `实际模型: ${tm.actual_model}` : (tm?.model_override ? `模型: ${tm.model_override}` : ''),
    tm?.effort_level ? `思考: ${EFFORT_SHORT[tm.effort_level] || tm.effort_level}` : '',
    tm?.permission_mode ? `权限: ${PERM_LABELS[tm.permission_mode] || tm.permission_mode}` : '',
    tm?.tok_per_sec ? `速率: ${tm.tok_per_sec} tok/s` : '',
    tm?.ttft_ms ? `首字: ${(tm.ttft_ms / 1000).toFixed(2)}s` : '',
    tm?.pricing_source ? `定价源: ${tm.pricing_source}` : '',
  ].filter(Boolean);

  return `
    <details class="trace-details">
      <summary>
        <span class="trace-chev">▸</span>
        <span class="trace-ok-dot">${tm?.truncated ? '■' : '✓'}</span>
        <span>${esc(summaryBits.join(' · '))}</span>
      </summary>
      <div class="trace-body">
        ${stepsHtml || '<div class="muted">直接响应，无外部工具调用</div>'}
        ${metaPills.length > 0 ? `<div class="trace-meta-pills">${metaPills.map((p) => `<span class="trace-pill">${esc(p)}</span>`).join('')}</div>` : ''}
      </div>
    </details>
  `;
}

function renderMessageArtifactsHtml(m) {
  const realArts = (m.artifact_refs || []).filter((a) => a.role !== 'reply_markdown');
  if (realArts.length === 0) return '';
  return `<div class="art-row">${realArts.map((a) => {
    if (a.role === 'workspace_file' && a.path) {
      return `<button type="button" class="art-btn file-chip" title="${esc(a.path)}" data-open-file="${esc(a.path)}">${UI_ICO.file}<span>${esc(a.name)}</span></button>`;
    }
    const isPatch = a.role === 'code_patch' || String(a.name || '').endsWith('.diff');
    return `<button type="button" class="art-btn ${isPatch ? 'patch-chip' : ''}" data-open-artifact="${esc(a.artifact_id)}">${isPatch ? UI_ICO.diff : UI_ICO.clip}<span>${esc(a.name || a.artifact_id)}</span></button>`;
  }).join('')}</div>`;
}

function getPeerReviewTarget(senderId) {
  const peers = (state.room?.participants || []).filter((p) => p.enabled && p.agent_id !== senderId);
  const codex = peers.find((p) => p.agent_id === 'codex');
  return (codex || peers[0])?.agent_id || null;
}

function formatTokNum(n) {
  const v = Number(n || 0);
  if (v >= 1000000) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(v);
}

function inferDeepSeekTierClient(isoStr) {
  const ts = Date.parse(isoStr || '') || Date.now();
  const bj = new Date(ts + 8 * 3600 * 1000);
  const dow = bj.getUTCDay();
  const hh = bj.getUTCHours();
  const isPeak = dow >= 1 && dow <= 5 && ((hh >= 9 && hh < 12) || (hh >= 14 && hh < 18));
  return isPeak
    ? { tier: 'peak', mult: 1.0, label: '高峰原价' }
    : { tier: 'off_peak', mult: 0.5, label: '非高峰半价' };
}

function renderTurnFooterHtml(m) {
  const u = m.usage || null;
  const prov = state.discovery?.providers?.[m.sender_id] || null;
  const ov = state.discovery?.pricing?.overrides || {};
  const fx = ov.usd_to_cny || u?.usd_to_cny || 7.2;
  const prefCur = ov.display_currency || 'CNY';

  const parts = [];
  if (m.duration_ms) parts.push(`<span>${(m.duration_ms / 1000).toFixed(1)}s</span>`);

  // Speed (tok/s) & TTFT
  const outTok = Number(u?.output_tokens || 0) + Number(u?.thinking_tokens || 0);
  const tps = u?.tok_per_sec
    || (m.duration_ms > 200 && outTok > 0 ? Number((outTok / (m.duration_ms / 1000)).toFixed(1)) : null);
  if (tps) parts.push(`<span class="foot-speed">${tps} tok/s</span>`);
  if (u?.ttft_ms) parts.push(`<span>首字 ${(u.ttft_ms / 1000).toFixed(2)}s</span>`);

  // Tokens + Cache read + Cache hit rate
  if (u && (u.input_tokens || u.output_tokens || u.cache_read_tokens)) {
    const freshIn = Number(u.input_tokens || 0);
    const cacheRead = Number(u.cache_read_tokens ?? u.cached_input_tokens ?? 0);
    const cacheWrite = Number(u.cache_creation_tokens || 0);
    const totalIn = freshIn + cacheRead + cacheWrite;
    let cachePart = '';
    let tokenTip = '';
    if (cacheRead > 0 && totalIn > 0) {
      const hitPct = (cacheRead / totalIn) * 100;
      const hitStr = hitPct >= 99.95 ? '100%' : `${hitPct.toFixed(1)}%`;
      const hitCls = hitPct >= 70 ? 'hi' : (hitPct >= 30 ? 'mid' : 'lo');
      cachePart = ` (缓存 ${formatTokNum(cacheRead)} · <span class="foot-cache-hit ${hitCls}">命中 ${hitStr}</span>)`;
      tokenTip = `总输入 ${formatTokNum(totalIn)} = 新输入 ${formatTokNum(freshIn)} + 缓存读取 ${formatTokNum(cacheRead)}${cacheWrite > 0 ? ` + 缓存写入 ${formatTokNum(cacheWrite)}` : ''} · 缓存命中率 ${hitStr}`;
    } else if (freshIn > 0) {
      cachePart = ' <span class="foot-cache-hit lo">(缓存 0%)</span>';
      tokenTip = `总输入 ${formatTokNum(totalIn)}（本轮未命中缓存）`;
    }
    parts.push(`<span${tokenTip ? ` title="${esc(tokenTip)}"` : ''}>${formatTokNum(freshIn)} in${cachePart} / ${formatTokNum(outTok)} out</span>`);
  }

  // Real model cost + DeepSeek Peak/Off-Peak tier awareness
  let tierCode = u?.pricing_tier || null;
  let tierLabel = u?.tier_label || null;
  let realUsd = typeof u?.cost_usd === 'number' && u?.provider_name ? u.cost_usd : null;
  let realCny = typeof u?.cost_cny === 'number' ? u.cost_cny : null;
  let approxPrefix = '';

  if (realUsd === null && u && prov?.pricing) {
    const inp = Number(u.input_tokens || 0);
    const cr = Number(u.cache_read_tokens || u.cached_input_tokens || 0);
    const isDs = /deepseek/i.test(prov.provider_name || '') || /deepseek/i.test(prov.actual_model || '');
    const inferredTier = (isDs && ov.deepseek_time_pricing !== false) ? inferDeepSeekTierClient(m.created_at) : null;
    if (inferredTier) { tierCode = inferredTier.tier; tierLabel = inferredTier.label; }
    const tMult = inferredTier ? inferredTier.mult : 1.0;
    const estUsd = (((inp / 1e6) * prov.pricing.input_per_m_usd)
      + ((cr / 1e6) * prov.pricing.cache_read_per_m_usd)
      + ((outTok / 1e6) * prov.pricing.output_per_m_usd)) * tMult;
    if (estUsd > 0) {
      realUsd = Number((estUsd * (prov.cost_multiplier || 1)).toFixed(6));
      realCny = Number((realUsd * fx).toFixed(5));
      approxPrefix = '≈';
    }
  } else if (realUsd === null && typeof u?.cost_usd === 'number') {
    realUsd = u.cost_usd;
    realCny = Number((realUsd * fx).toFixed(5));
  }

  if (realUsd !== null && realUsd > 0) {
    const usdStr = `$${realUsd < 0.01 ? realUsd.toFixed(5) : realUsd.toFixed(4)}`;
    const cnyStr = `¥${realCny < 0.01 ? realCny.toFixed(4) : realCny.toFixed(3)}`;
    const costLabel = prefCur === 'USD' ? `${approxPrefix}${usdStr} (${cnyStr})` : `${approxPrefix}${cnyStr} (${usdStr})`;
    const titleTip = u?.cli_reported_cost_usd && u?.is_third_party
      ? `按真实供应商 ${u.provider_name} (${u.actual_model}${tierLabel ? ` · ${tierLabel}` : ''}) 计费；CLI 原生误报为 $${Number(u.cli_reported_cost_usd).toFixed(4)}`
      : `按实际模型单价计算${tierLabel ? `（${tierLabel}）` : ''}`;
    parts.push(`<span title="${esc(titleTip)}">${esc(costLabel)}</span>`);
  }

  const provName = u?.provider_name || prov?.provider_name || '';
  const actualModel = u?.actual_model || prov?.actual_model || '';
  if (provName) {
    parts.push(`<span class="foot-prov">${esc(provName)}${actualModel ? ` · ${esc(actualModel)}` : ''}</span>`);
  }
  if (tierCode && tierLabel) {
    parts.push(`<span class="foot-tier ${tierCode === 'off_peak' ? 'off-peak' : 'peak'}" title="DeepSeek 北京时间工作日 09:00-12:00 / 14:00-18:00 为高峰原价，其余及周末/节假日半价">${esc(tierLabel)}</span>`);
  }
  return parts.length > 0 ? `<div class="turn-foot">${parts.join('<span>·</span>')}</div>` : '';
}

function renderAgentMessageBody(m, { compactCompare = false, isRoleWork = false } = {}) {
  const mk = modelKey(m.sender_id);
  const time = (m.created_at || '').slice(11, 19);
  const footHtml = renderTurnFooterHtml(m);
  const isLong = (m.content || '').length > 1600;
  const isCollapsed = isLong && state.collapsedMsgs.has(m.room_msg_id);
  const peer = getPeerReviewTarget(m.sender_id);

  const actionsHtml = `
    <div class="turn-actions">
      <button type="button" class="turn-act-btn" data-copy-msg="${esc(m.room_msg_id)}">复制</button>
      <button type="button" class="turn-act-btn" data-retry-msg="${esc(m.room_msg_id)}">重试</button>
      ${peer ? `<button type="button" class="turn-act-btn" data-review-msg="${esc(m.room_msg_id)}" data-review-peer="${esc(peer)}">请 @${esc(peer)} 复核</button>` : ''}
      ${isLong ? `<button type="button" class="turn-act-btn" data-collapse-msg="${esc(m.room_msg_id)}">${isCollapsed ? '展开' : '折叠'}</button>` : ''}
    </div>
  `;

  if (compactCompare) {
    return `
      <div class="compare-card" data-msg-id="${esc(m.room_msg_id)}">
        <div class="turn-head" style="position:static;padding:0;">
          <div class="turn-head-left">
            <div class="mini-avatar av-${mk}">${avatarGlyph(mk)}</div>
            <span class="turn-nick who-${mk}">@${esc(m.sender_id)}</span>
            ${roleTagHtml(mk, m.kind, m.sender_id)}
            <span>${esc(time)}</span>
          </div>
          ${actionsHtml}
        </div>
        ${renderExecutionTraceHtml(m)}
        <div class="agent-prose">${renderRichText(m.content)}</div>
        ${renderMessageArtifactsHtml(m)}
        <div class="compare-card-foot">
          ${footHtml || '<span></span>'}
          ${isRoleWork
            ? `<button type="button" class="hdr-pill-btn" data-followup-msg="${esc(m.room_msg_id)}">继续跟进 @${esc(m.sender_id)}</button>`
            : `<button type="button" class="hdr-pill-btn" data-adopt-msg="${esc(m.room_msg_id)}">采纳此方案继续</button>`}
        </div>
      </div>
    `;
  }

  return `
    <article class="turn-agent" data-msg-id="${esc(m.room_msg_id)}">
      <div class="turn-avatar av-${mk}">${avatarGlyph(mk)}</div>
      <div class="turn-body-col">
        <div class="turn-head">
          <div class="turn-head-left">
            <span class="turn-nick who-${mk}">@${esc(m.sender_id)}</span>
            ${roleTagHtml(mk, m.kind, m.sender_id)}
            <span>${esc(time)}</span>
          </div>
          ${actionsHtml}
        </div>
        ${renderExecutionTraceHtml(m)}
        <div class="agent-prose ${m.kind === 'synthesis' ? 'turn-synthesis' : ''} ${isCollapsed ? 'collapsed-prose' : ''}">${renderRichText(m.content)}</div>
        ${isCollapsed ? `<button type="button" class="hdr-pill-btn" style="align-self:flex-start;" data-collapse-msg="${esc(m.room_msg_id)}">展开全部内容</button>` : ''}
        ${renderMessageArtifactsHtml(m)}
        ${footHtml}
      </div>
    </article>
  `;
}

function renderInlineApprovals() {
  const box = $('chat-inline-approvals');
  if (!box) return;
  const { patches = [], approvals = [], input_tasks = [] } = state.pendingInline || {};
  const cards = [];

  for (const p of patches) {
    const files = (p.target_files || []).map((f) => f.rel_path).join(', ');
    cards.push(`
      <div class="inline-approval-card patch">
        <div class="inline-approval-head">
          <strong style="font-size:12.5px;">待审批补丁写入 · ${esc(files || p.patch_app_id)}</strong>
          <span class="pill waiting-approval">L2 写盘审批</span>
        </div>
        <div class="muted">将写入工作区并自动保留原子回滚备份。</div>
        <div class="inline-approval-actions">
          <button type="button" class="btn-ok" data-decide-patch="${esc(p.patch_app_id)}" data-decision="approved">批准写入</button>
          <button type="button" class="btn-err" data-decide-patch="${esc(p.patch_app_id)}" data-decision="rejected">拒绝</button>
          ${p.artifact_id ? `<button type="button" class="btn-secondary" data-open-artifact="${esc(p.artifact_id)}">查看 Diff</button>` : ''}
        </div>
      </div>
    `);
  }

  for (const ap of approvals) {
    cards.push(`
      <div class="inline-approval-card">
        <div class="inline-approval-head">
          <strong style="font-size:12.5px;">需要确认高危操作</strong>
          <span class="pill waiting-approval">${esc(ap.danger_level)}</span>
        </div>
        <div style="font-size:12.5px;">${esc(ap.action_summary)}</div>
        <div class="inline-approval-actions">
          <button type="button" class="btn-ok" data-decide-approval="${esc(ap.approval_id)}" data-decision="approved">批准执行</button>
          <button type="button" class="btn-err" data-decide-approval="${esc(ap.approval_id)}" data-decision="rejected">拒绝</button>
        </div>
      </div>
    `);
  }

  for (const t of input_tasks) {
    cards.push(`
      <div class="inline-approval-card">
        <div class="inline-approval-head">
          <strong style="font-size:12.5px;">@${esc(t.assigned_agent_id)} 需要补充信息</strong>
          <span class="pill input-required">等待补参</span>
        </div>
        <div style="font-size:12.5px;">${esc(t.checkpoint_json?.question || '请提供补充说明以继续执行')}</div>
        <div class="input-row">
          <input id="inline-inp-${esc(t.task_id)}" type="text" placeholder="输入补充说明..." />
          <button type="button" class="btn-primary-flat" data-supply-inline="${esc(t.task_id)}">继续执行</button>
        </div>
      </div>
    `);
  }

  box.innerHTML = cards.join('');
}

function getOrderedChatAgents() {
  const parts = state.room?.participants || [];
  if (parts.length > 0) {
    const spokeIds = new Set(state.messages.filter((m) => m.sender_type === 'agent').map((m) => m.sender_id));
    const active = parts.filter((p) => p.enabled || spokeIds.has(p.agent_id));
    return active.length > 0 ? active : parts;
  }
  return [
    { agent_id: 'claude', priority_rank: 1, enabled: true, health_status: 'healthy', role_hint: '主控' },
    { agent_id: 'codex', priority_rank: 2, enabled: true, health_status: 'healthy', role_hint: '协作' },
    { agent_id: 'agy', priority_rank: 3, enabled: true, health_status: 'healthy', role_hint: '协作' },
  ];
}

function getAgentProjectRole(agentId) {
  const proj = state.room?.project_id
    ? (state.projects || []).find((p) => p.project_id === state.room.project_id)
    : null;
  const pr = proj?.roles?.find((r) => r.agent_id === agentId) || null;
  const part = state.room?.participants?.find((p) => p.agent_id === agentId) || null;
  return {
    rank: pr?.priority_rank ?? part?.priority_rank ?? 50,
    title: pr?.role_title || shortRoleBadge(part?.role_hint, part?.priority_rank),
    ownership: pr?.ownership_paths || '',
    responsibilities: pr?.responsibilities || '',
    health: part?.health_status || 'healthy',
    enabled: part ? Boolean(part.enabled) : true,
  };
}

function setChatLayout(layout) {
  state.chatLayout = layout === 'split3' ? 'split3' : 'stream';
  if (state.chatLayout === 'split3') {
    state.chatFocusAgent = 'all';
  }
  localStorage.setItem(`${LS_PREFIX}chat_layout`, state.chatLayout);
  state.lastRenderSig = '';
  syncComposerDirectMode();
  renderMessages();
  renderLiveTurns();
}

function setChatFocusAgent(agentId) {
  const next = !agentId || agentId === 'all' ? 'all' : agentId;
  state.chatFocusAgent = next;
  if (next !== 'all') {
    state.chatLayout = 'stream';
    localStorage.setItem(`${LS_PREFIX}chat_layout`, 'stream');
  }
  state.lastRenderSig = '';
  syncComposerDirectMode();
  renderMessages();
  renderLiveTurns();
}

const DEFAULT_CHAT_PLACEHOLDER = '输入问题、粘贴截图 (Ctrl+V)、拖入文件夹/文件、输入 @ 引用成员/文件夹/文件或 / 调用技能…';

function getEffectiveDirectTarget() {
  if (state.chatLayout === 'stream' && state.chatFocusAgent && state.chatFocusAgent !== 'all') {
    return state.chatFocusAgent;
  }
  return state.room?.direct_agent_id || null;
}

function syncComposerDirectMode() {
  const roomDm = state.room?.direct_agent_id || null;
  const hdrPill = $('hdr-direct-pill');
  if (hdrPill) {
    if (roomDm) {
      const mk = modelKey(roomDm);
      hdrPill.className = `hdr-direct-pill dm-${mk}`;
      hdrPill.textContent = `私聊 @${roomDm} · 可跨端传话`;
    } else {
      hdrPill.className = 'hdr-direct-pill hidden';
    }
  }

  const target = getEffectiveDirectTarget();
  const isDedicatedDm = Boolean(roomDm && target === roomDm && (state.chatFocusAgent === 'all' || state.chatFocusAgent === roomDm));
  const input = $('chat-input');
  const { tokens } = parseLeadingInputMentions(input?.value || '');
  const banner = $('direct-target-banner');
  const bannerText = $('direct-banner-text');
  const spawnBtn = $('btn-direct-spawn-thread');
  const exitBtn = $('btn-direct-exit');

  if (banner && bannerText) {
    if (target) {
      const mk = modelKey(target);
      if (tokens.length > 0) {
        banner.className = 'direct-target-banner is-override';
        bannerText.textContent = `本次将优先发给 ${tokens.map((x) => `@${x}`).join(' ')}（清空开头 @ 即恢复直达私聊 @${target}）`;
      } else if (isDedicatedDm) {
        banner.className = `direct-target-banner dm-${mk}`;
        bannerText.textContent = `专属私聊 → @${target}（无需手打 @ · 需要时 TA 仍会自动呼叫其他成员并传话）`;
      } else {
        banner.className = `direct-target-banner dm-${mk}`;
        bannerText.textContent = `单人视图默认私聊 → @${target}（无需手打 @ · TA 仍可调用其他成员并传话）`;
      }
      if (spawnBtn) {
        const showSpawn = !isDedicatedDm;
        spawnBtn.classList.toggle('hidden', !showSpawn);
        if (showSpawn) spawnBtn.textContent = `开 @${target} 独立私聊`;
      }
      if (exitBtn) {
        exitBtn.textContent = isDedicatedDm ? '转为群聊' : '切回群聊';
        exitBtn.title = isDedicatedDm ? '将当前私聊会话转换为多 Agent 协作群聊' : '切回全部群聊视图与默认发送';
      }
    } else {
      banner.className = 'direct-target-banner hidden';
    }
  }

  const defBtn = $('btn-mention-default');
  if (defBtn) {
    if (target) {
      defBtn.textContent = `私聊 @${target}`;
      defBtn.title = `当前默认直达私聊 @${target}（无需手打 @；TA 仍可呼叫其他成员并传话）`;
    } else {
      const leadAgent = state.room?.participants?.find((p) => p.enabled);
      defBtn.textContent = leadAgent ? `默认 (#1 @${leadAgent.agent_id})` : '默认';
      defBtn.title = '不指定 @，默认由本群 #1 负责人响应';
    }
  }

  if (input) {
    input.placeholder = target
      ? `私聊 @${target}（直接发送即可，无需手打 @；TA 需要时会自动呼叫其他成员并传话，输入 @其他人 可临时覆盖）…`
      : DEFAULT_CHAT_PLACEHOLDER;
  }
}

function renderChatViewBar() {
  const bar = $('chat-view-bar');
  if (!bar) return;
  $('btn-view-stream')?.classList.toggle('active', state.chatLayout === 'stream');
  $('btn-view-split3')?.classList.toggle('active', state.chatLayout === 'split3');

  const agents = getOrderedChatAgents();
  const counts = new Map();
  let totalAgentReplies = 0;
  for (const m of state.messages) {
    if (m.sender_type === 'agent' && (m.kind === 'chat' || m.kind === 'synthesis' || m.kind === 'error')) {
      counts.set(m.sender_id, (counts.get(m.sender_id) || 0) + 1);
      totalAgentReplies += 1;
    }
  }

  const pillsEl = $('agent-filter-pills');
  if (pillsEl) {
    const allActive = state.chatFocusAgent === 'all' && state.chatLayout === 'stream';
    const agentPills = agents.map((p) => {
      const aid = p.agent_id;
      const mk = modelKey(aid);
      const info = getAgentProjectRole(aid);
      const cnt = counts.get(aid) || 0;
      const active = state.chatLayout === 'stream' && state.chatFocusAgent === aid;
      const roleBit = info.title && !/^#\d+\s*(主控优先|主力协作|协作)$/.test(info.title)
        ? `<span class="af-role">${esc(info.title)}</span>`
        : '';
      const tip = `只看 @${aid} 的回复与交付物 · ${info.title}${info.ownership ? ` · 目录: ${info.ownership}` : ''}`;
      return `
        <button type="button" class="agent-filter-pill af-${mk} ${active ? 'active' : ''}" data-focus-agent="${esc(aid)}" title="${esc(tip)}">
          <span class="af-dot ${mk}"></span>
          <span>@${esc(aid)}</span>
          ${roleBit}
          <span class="af-cnt">${cnt}</span>
        </button>
      `;
    }).join('');
    pillsEl.innerHTML = `
      <button type="button" class="agent-filter-pill ${allActive ? 'active' : ''}" data-focus-agent="all" title="显示全部成员对话">
        <span>全部</span>
        <span class="af-cnt">${totalAgentReplies}</span>
      </button>
      ${agentPills}
    `;
  }

  const sumEl = $('chat-view-summary');
  if (sumEl) {
    if (state.chatLayout === 'split3') {
      sumEl.textContent = '多栏并排对比中 · 点击任意栏「只看TA」可进入单人私聊与成果校验';
    } else if (state.chatFocusAgent !== 'all') {
      const cnt = counts.get(state.chatFocusAgent) || 0;
      sumEl.textContent = `私聊 & 成果视图：@${state.chatFocusAgent}（${cnt} 条回复 · 默认直发给 TA）`;
    } else if (state.room?.direct_agent_id) {
      sumEl.textContent = `专属 1对1 私聊：@${state.room.direct_agent_id}（支持跨端呼叫与传话）`;
    } else {
      sumEl.textContent = totalAgentReplies > 0 ? `共 ${totalAgentReplies} 条成员回复` : '';
    }
  }
}

function buildLiveTraceSummary(t) {
  const acts = Array.isArray(t.activities) ? t.activities : [];
  const steps = Array.isArray(t.steps) ? t.steps : [];
  const running = acts.filter((a) => a.status === 'running');
  const doneCnt = acts.filter((a) => a.status === 'done' || a.status === 'error').length;
  const latest = running[running.length - 1] || acts[acts.length - 1];
  const headline = latest
    ? latest.title
    : (steps.length > 0 ? steps[steps.length - 1] : (t.thinking_preview ? '正在思考中…' : (t.status_text || '等待工具或输出…')));
  const badges = [];
  if (running.length > 0) badges.push(`<span class="live-trace-running-pill">进行中 ${running.length}</span>`);
  if (doneCnt > 0) badges.push(`<span>已完成 ${doneCnt}</span>`);
  else if (steps.length > 0 && acts.length === 0) badges.push(`<span>${steps.length} 步</span>`);
  const isOpen = state.expandedLiveTraces.has(t.task_id);
  badges.push(`<span>${isOpen ? '收起' : '点击展开'}</span>`);
  return { headline, badgesHtml: badges.join(''), hasRunning: running.length > 0 };
}

function buildLiveTraceBodyHtml(t) {
  const acts = Array.isArray(t.activities) ? t.activities : [];
  const steps = Array.isArray(t.steps) ? t.steps : [];
  const blocks = [];
  if (acts.length > 0) {
    blocks.push(renderActivityRowsHtml(acts));
  } else if (steps.length > 0) {
    blocks.push(steps.map((s) => `<div class="trace-step-row"><span><span class="trace-ok-dot">✓</span> ${esc(s)}</span></div>`).join(''));
  }
  if (t.thinking_preview) {
    blocks.push(`
      <div class="act-thinking">
        <div class="act-thinking-head">思考过程</div>
        <div class="act-thinking-text">${esc(t.thinking_preview)}</div>
      </div>
    `);
  }
  if (blocks.length === 0) {
    blocks.push(`<div class="muted" style="font-size:11.5px;">已连接 @${esc(t.agent_id)}（${esc(t.status_text || '正在思考...')}），模型调用命令、读写文件或输出思考过程后会实时展示在这里。</div>`);
  }
  return blocks.join('');
}

function renderSingleLiveTurnCard(t) {
  const mk = modelKey(t.agent_id);
  const hasText = Boolean(t.partial_text && t.partial_text.length > 0);
  const isOpen = state.expandedLiveTraces.has(t.task_id);
  const traceSum = buildLiveTraceSummary(t);
  const traceHtml = `
    <div class="live-trace-box ${isOpen ? 'open' : ''}" data-live-trace-box="${esc(t.task_id)}">
      <button type="button" class="live-trace-toggle" data-toggle-live-trace="${esc(t.task_id)}" title="点击展开/收起实时调用的命令、工具参数与思考过程">
        <span class="live-trace-toggle-left">
          <span class="live-trace-chev">▸</span>
          <span class="live-trace-headline" data-live-trace-headline="${esc(t.task_id)}">${esc(traceSum.headline)}</span>
        </span>
        <span class="live-trace-badges" data-live-trace-badges="${esc(t.task_id)}">${traceSum.badgesHtml}</span>
      </button>
      <div class="live-trace-body" data-live-trace-body="${esc(t.task_id)}">${buildLiveTraceBodyHtml(t)}</div>
    </div>
  `;
  const inner = hasText
    ? `<div class="stream-text" data-live-text="${esc(t.task_id)}">${renderRichText(t.partial_text)}<span class="stream-cursor"></span></div>`
    : `<div class="stream-text" data-live-text="${esc(t.task_id)}"><div class="typing-dots"><span></span><span></span><span></span></div></div>`;
  return `
    <article class="turn-agent" data-live-row="${esc(t.task_id)}">
      <div class="turn-avatar av-${mk}">${avatarGlyph(mk)}</div>
      <div class="turn-body-col">
        <div class="turn-head">
          <div class="turn-head-left">
            <span class="turn-nick who-${mk}">@${esc(t.agent_id)}</span>
            ${roleTagHtml(mk, t.is_synthesis ? 'synthesis' : 'chat', t.agent_id)}
          </div>
        </div>
        <div class="agent-prose turn-streaming">
          <div class="stream-bar">
            <span class="stream-bar-left">
              <span class="spinner"></span>
              <span data-live-status="${esc(t.task_id)}">${esc(formatLiveStatusLine(t))}</span>
            </span>
            <button type="button" class="btn-cut-inline" data-stop-room="true">■ 停止</button>
          </div>
          ${traceHtml}
          ${inner}
        </div>
      </div>
    </article>
  `;
}

function renderSplit3Messages(el, timeline, container) {
  timeline?.classList.add('is-split3');
  container?.classList.remove('wide-compare');
  container?.classList.add('split3-mode');

  const agents = getOrderedChatAgents();
  const roundUserMap = new Map();
  for (const m of state.messages) {
    if (m.sender_type === 'user' && m.round_id) {
      roundUserMap.set(m.round_id, m);
    }
  }

  const colsHtml = agents.map((p) => {
    const aid = p.agent_id;
    const mk = modelKey(aid);
    const info = getAgentProjectRole(aid);
    const myMsgs = state.messages.filter((m) =>
      (m.sender_type === 'agent' && m.sender_id === aid) ||
      (m.kind === 'handoff' && (m.sender_id === aid || m.target_agent_id === aid))
    );
    const replyCount = myMsgs.filter((m) => m.sender_type === 'agent' && m.kind !== 'handoff').length;

    let lastRoundId = null;
    const itemsHtml = myMsgs.map((m) => {
      let promptRef = '';
      if (m.round_id && m.round_id !== lastRoundId) {
        lastRoundId = m.round_id;
        const uMsg = roundUserMap.get(m.round_id);
        if (uMsg) {
          const snip = String(uMsg.content || '').replace(/\s+/g, ' ').trim();
          const uTime = (uMsg.created_at || '').slice(11, 19);
          promptRef = `
            <div class="split3-prompt-ref" title="${esc(snip)}">
              <span class="split3-prompt-ref-text">问：${esc(snip)}</span>
              <span>${esc(uTime)}</span>
            </div>
          `;
        }
      }
      if (m.kind === 'handoff') {
        return `${promptRef}<div class="handoff-block" data-msg-id="${esc(m.room_msg_id)}"><div class="handoff-label">⇄ @${esc(m.sender_id)} → @${esc(m.target_agent_id)}</div><div class="handoff-text">${esc(m.content)}</div></div>`;
      }
      if (m.kind === 'error' || m.kind === 'failover') {
        return `${promptRef}<div class="system-notice ${esc(m.kind)}" data-msg-id="${esc(m.room_msg_id)}">${esc(m.content)}</div>`;
      }
      return `${promptRef}${renderAgentMessageBody(m, { compactCompare: true })}`;
    }).join('');

    const hasLive = [...state.liveTurns.values()].some((t) => t.room_id === state.currentRoomId && t.agent_id === aid);
    const emptyHtml = myMsgs.length === 0 && !hasLive
      ? `
        <div class="split3-empty" data-split3-empty="${esc(aid)}">
          <div>暂无 <strong>@${esc(aid)}</strong> 的回复</div>
          <button type="button" class="btn-secondary" style="height:26px;font-size:11.5px;" data-quick-ask-agent="${esc(aid)}">向 @${esc(aid)} 提问</button>
        </div>
      `
      : '';

    const subText = [
      `#${info.rank} ${info.title}`,
      info.ownership ? `目录: ${info.ownership}` : '',
    ].filter(Boolean).join(' · ');

    return `
      <section class="split3-col col-${mk}" data-split3-col="${esc(aid)}">
        <header class="split3-col-head">
          <div class="split3-col-id">
            <div class="mini-avatar av-${mk}">${avatarGlyph(mk)}</div>
            <div class="split3-col-titles">
              <div class="split3-col-name">
                <span class="who-${mk}">@${esc(aid)}</span>
                <span class="dot ${esc(info.health)}"></span>
                <span class="af-cnt">${replyCount}</span>
              </div>
              <div class="split3-col-sub" title="${esc(subText)}">${esc(subText)}</div>
            </div>
          </div>
          <div class="split3-col-head-right">
            <button type="button" class="split3-focus-btn" data-focus-agent="${esc(aid)}" title="展开单独查看 @${esc(aid)} 的全部成果">只看TA</button>
          </div>
        </header>
        <div class="split3-col-body" data-split3-scroll="${esc(aid)}">
          ${itemsHtml}
          ${emptyHtml}
          <div class="split3-col-live" data-split3-live="${esc(aid)}"></div>
        </div>
      </section>
    `;
  }).join('');

  const prevColScrollTops = new Map();
  el.querySelectorAll('.split3-col-body[data-split3-scroll]').forEach((colBody) => {
    prevColScrollTops.set(colBody.dataset.split3Scroll, colBody.scrollTop);
  });

  const gridColsCls = agents.length >= 5 ? 'cols-5' : (agents.length === 4 ? 'cols-4' : '');
  el.innerHTML = `<div class="split3-grid ${gridColsCls}">${colsHtml}</div>`;
  el.querySelectorAll('.split3-col-body').forEach((colBody) => {
    const aid = colBody.dataset.split3Scroll;
    const follow = state.split3AutoFollow.get(aid) !== false;
    if (follow) {
      colBody.scrollTop = colBody.scrollHeight;
    } else if (prevColScrollTops.has(aid)) {
      colBody.scrollTop = prevColScrollTops.get(aid);
    }
  });
  updateScrollBottomBtn();
}

function renderFocusedAgentMessages(el, timeline, container, nearBottom) {
  timeline?.classList.remove('is-split3');
  container?.classList.remove('split3-mode', 'wide-compare');

  const aid = state.chatFocusAgent;
  const mk = modelKey(aid);
  const info = getAgentProjectRole(aid);

  // Collect rounds where this agent replied, was directly targeted, is live-generating, or called teammates to relay answers
  const activeRoundsForAgent = new Set();
  const relayedPeerRounds = new Set();
  const touchedFilesSet = new Set();
  let replyCount = 0;
  for (const m of state.messages) {
    if (m.sender_type === 'user' && m.target_agent_id === aid && m.round_id) {
      activeRoundsForAgent.add(m.round_id);
    } else if (m.sender_type === 'agent' && m.sender_id === aid) {
      if (m.round_id) activeRoundsForAgent.add(m.round_id);
      if (m.kind === 'chat' || m.kind === 'synthesis' || m.kind === 'error') replyCount += 1;
      for (const f of (m.trace_meta?.touched_files || [])) {
        if (f) touchedFilesSet.add(f);
      }
    } else if (m.kind === 'handoff' && (m.sender_id === aid || m.target_agent_id === aid) && m.round_id) {
      activeRoundsForAgent.add(m.round_id);
      if (m.sender_id === aid) relayedPeerRounds.add(m.round_id);
    } else if (m.sender_type === 'agent' && m.sender_id !== aid && (m.target_agent_id === aid || m.trace_meta?.caller_id === aid) && m.round_id) {
      activeRoundsForAgent.add(m.round_id);
      relayedPeerRounds.add(m.round_id);
    }
  }
  for (const lt of state.liveTurns.values()) {
    if (lt.room_id === state.currentRoomId && (lt.agent_id === aid || lt.caller_id === aid) && lt.round_id) {
      activeRoundsForAgent.add(lt.round_id);
    }
  }

  const touchedList = [...touchedFilesSet];
  const filesHtml = touchedList.length > 0
    ? `<div class="focus-agent-files">${touchedList.slice(0, 10).map((f) => `<span class="trace-file-chip" data-open-file="${esc(f)}" title="点击打开文件：${esc(f)}">✎ ${esc(f.split(/[\\/]/).slice(-2).join('/'))}</span>`).join('')}</div>`
    : '';
  const alreadyDedicatedDm = state.room?.direct_agent_id === aid;

  const bannerHtml = `
    <div class="focus-agent-banner">
      <div class="focus-agent-left">
        <div class="turn-avatar av-${mk}" style="width:32px;height:32px;">${avatarGlyph(mk)}</div>
        <div class="focus-agent-meta">
          <div class="focus-agent-title">
            <span>私聊 & 成果校验：</span>
            <span class="who-${mk}">@${esc(aid)}</span>
            <span class="role-badge">#${info.rank} ${esc(info.title)}</span>
            ${info.ownership ? `<span class="sb-pill" title="项目章程负责目录">目录: ${esc(info.ownership)}</span>` : ''}
          </div>
          <div class="focus-agent-sub">
            共 ${replyCount} 条回复 · 触达 ${touchedList.length} 个文件 · 下方直接发送将自动私聊 @${esc(aid)}（TA 仍可后台呼叫其他成员并传话）${info.responsibilities ? ` · 职责：${esc(info.responsibilities)}` : ''}
          </div>
          ${filesHtml}
        </div>
      </div>
      <div class="focus-agent-actions">
        ${alreadyDedicatedDm ? '' : `<button type="button" class="btn-primary-flat" style="height:28px;font-size:11.5px;" data-spawn-dm-agent="${esc(aid)}" title="新开一个独立的 1对1 私聊线程，与群聊并行共存">新建 @${esc(aid)} 独立私聊</button>`}
        <button type="button" class="btn-secondary" style="height:28px;font-size:11.5px;" data-chat-layout="split3">多栏对比</button>
        <button type="button" class="btn-secondary" style="height:28px;font-size:11.5px;" data-focus-agent="all">返回全部</button>
      </div>
    </div>
  `;

  const blocks = [bannerHtml];
  const mentionRe = new RegExp(`(?:@${aid}\\b|@all\\b)`, 'i');
  let shownAny = false;
  for (const m of state.messages) {
    const time = (m.created_at || '').slice(11, 19);
    if (m.sender_type === 'user') {
      if (!activeRoundsForAgent.has(m.round_id) && m.target_agent_id !== aid && !mentionRe.test(m.content || '')) continue;
      shownAny = true;
      const atts = m.trace_meta?.attachments || [];
      const attsHtml = atts.length > 0
        ? `<div class="user-attach-row">${atts.map((a) => `<span class="user-attach-chip" data-open-file="${esc(a.path)}" title="${esc(a.path)}">${a.kind === 'folder' ? UI_ICO.folder : a.kind === 'image' ? UI_ICO.image : UI_ICO.file}<span>${esc(a.name)}</span></span>`).join('')}</div>`
        : '';
      blocks.push(`
        <div class="turn-user-wrap" data-msg-id="${esc(m.room_msg_id)}">
          <div class="turn-user">
            <div class="user-pill-card">${renderRichText(m.content)}${attsHtml}</div>
          </div>
          <div class="user-meta-line">
            <div class="turn-actions">
              <button type="button" class="turn-act-btn" data-copy-msg="${esc(m.room_msg_id)}">复制</button>
              <button type="button" class="turn-act-btn" data-edit-msg="${esc(m.room_msg_id)}">编辑重发</button>
            </div>
            <span>${esc(time)}</span>
          </div>
        </div>
      `);
    } else if (m.kind === 'handoff' && (m.sender_id === aid || m.target_agent_id === aid)) {
      shownAny = true;
      blocks.push(`
        <div class="handoff-block" data-msg-id="${esc(m.room_msg_id)}">
          <div class="handoff-label">⇄ @${esc(m.sender_id)} 呼叫了 @${esc(m.target_agent_id)} 协助 · ${esc(time)}</div>
          <div class="handoff-text">${esc(m.content)}</div>
        </div>
      `);
    } else if (m.sender_type === 'agent' && m.sender_id === aid) {
      shownAny = true;
      if (m.kind === 'failover' || m.kind === 'error') {
        blocks.push(`<div class="system-notice ${esc(m.kind)}" data-msg-id="${esc(m.room_msg_id)}">${esc(m.content)}</div>`);
      } else {
        blocks.push(renderAgentMessageBody(m));
      }
    } else if (
      m.sender_type === 'agent' &&
      m.sender_id !== aid &&
      m.round_id &&
      relayedPeerRounds.has(m.round_id) &&
      (m.target_agent_id === aid || m.trace_meta?.caller_id === aid)
    ) {
      shownAny = true;
      blocks.push(`
        <div class="relayed-peer-wrap">
          <div class="relayed-peer-tag">↳ 被 @${esc(aid)} 后台呼叫协答（结论已同步回传）</div>
          ${renderAgentMessageBody(m)}
        </div>
      `);
    }
  }

  const hasLive = [...state.liveTurns.values()].some((t) => t.room_id === state.currentRoomId && (t.agent_id === aid || t.caller_id === aid));
  if (!shownAny && !hasLive) {
    blocks.push(`
      <div class="split3-empty" style="padding:48px 16px;">
        <div>当前对话里还没有 <strong>@${esc(aid)}</strong> 的回复记录（下方直接发消息即可私聊 TA）</div>
        <div style="display:flex;gap:8px;margin-top:4px;">
          ${alreadyDedicatedDm ? '' : `<button type="button" class="btn-primary-flat" data-spawn-dm-agent="${esc(aid)}">新建 @${esc(aid)} 独立私聊</button>`}
          <button type="button" class="btn-secondary" data-focus-agent="all">返回全部对话</button>
        </div>
      </div>
    `);
  }

  const savedScrollTop = timeline ? timeline.scrollTop : 0;
  el.innerHTML = blocks.join('');
  if (state.chatAutoFollow) scrollTimelineToBottom(false);
  else {
    if (timeline) timeline.scrollTop = savedScrollTop;
    updateScrollBottomBtn();
  }
}

function hasAssignedRolesInCurrentRoom() {
  const genericRoleRe = /^(?:#\d+\s*)?(?:待协商|待定|默认|主控|主控优先|主力协作|可选协作|协作|群成员|成员|orchestrator|worker|assistant)$/i;
  const isConcrete = (t) => {
    const clean = String(t || '').split(/[·\-—（(]/)[0].replace(/#\d+/g, '').trim();
    return clean.length >= 2 && !genericRoleRe.test(clean);
  };
  if (state.room?.project_id) {
    const proj = (state.projects || []).find((p) => p.project_id === state.room.project_id);
    const roles = (proj?.roles || []).filter((r) => r.enabled);
    if (roles.some((r) => String(r.ownership_paths || '').trim().length > 0)) return true;
    if (roles.filter((r) => isConcrete(r.role_title)).length >= 2) return true;
  }
  const parts = (state.room?.participants || []).filter((p) => p.enabled);
  return parts.filter((p) => isConcrete(p.role_hint)).length >= 2;
}

function isRoleWorkParallelGroup(group) {
  if (group.some((g) => g.trace_meta?.parallel_kind === 'role_work')) return true;
  if (group.some((g) => g.trace_meta?.parallel_kind === 'pitch')) return false;
  // Historical fallback for rounds created before parallel_kind was stored:
  // If this room/project already has assigned roles and the prompt isn't asking to compare competing plans, treat as role_work!
  if (!hasAssignedRolesInCurrentRoom()) return false;
  const roundId = group[0]?.round_id;
  const userMsg = roundId ? state.messages.find((x) => x.round_id === roundId && x.sender_type === 'user') : null;
  const txt = String(userMsg?.content || '');
  if (/(?:对比方案|方案对比|各自给.{0,8}方案|分别给.{0,8}方案|先给出大致方案|选型对比|哪个方案好|\bpk\b)/i.test(txt)) {
    return false;
  }
  return true;
}

function renderMessages() {
  const el = $('chat-history');
  const timeline = $('chat-timeline');
  const container = timeline?.querySelector('.thread-container');

  codeBlockStore.clear();
  codeTextToId.clear();
  msgStore.clear();
  for (const m of state.messages) msgStore.set(m.room_msg_id, m);

  renderChatViewBar();

  if (state.chatLayout === 'split3') {
    renderSplit3Messages(el, timeline, container);
    return;
  }

  if (state.chatFocusAgent !== 'all') {
    renderFocusedAgentMessages(el, timeline, container, state.chatAutoFollow);
    return;
  }

  timeline?.classList.remove('is-split3');
  container?.classList.remove('split3-mode');

  if (state.messages.length === 0 && state.liveTurns.size === 0) {
    container?.classList.remove('wide-compare');
    el.innerHTML = `
      <div class="empty-hero">
        <div class="hero-icon">${UI_ICO.appMark}</div>
        <h2>今天想一起做什么？</h2>
        <p>本机 Claude、Codex、Agy 及原生 Skills 与插件已就绪。支持区域截屏、<code>@文件</code>、多 Agent 并行方案对比、工作区 Git Diff 与内置浏览器协同。</p>
        <div class="hero-cards">
          <div class="hero-card" data-hero-prompt="@claude @codex @agy 我想做一个轻量桌面客户端，请各位先给出大致方案和核心架构思路。">
            <div class="hero-card-title">并行方案对比</div>
            <div class="hero-card-desc">同时 @ 三位 Agent 并排对比思路，一键采纳或分配角色。</div>
          </div>
          <div class="hero-card" data-hero-prompt="帮我审查当前工作区的核心代码，找真实 bug 并给出最小修复方案。">
            <div class="hero-card-title">代码审查与修复</div>
            <div class="hero-card-desc">主控分析并按需拉起 @codex 做边界审查与安全补丁。</div>
          </div>
          <div class="hero-card" data-hero-view="ecology">
            <div class="hero-card-title">本机生态与工具</div>
            <div class="hero-card-desc">查看已自动检索的全部本机原生技能、插件、MCP 与定价。</div>
          </div>
        </div>
      </div>
    `;
    updateScrollBottomBtn();
    return;
  }

  // Group contiguous parallel multi-Agent replies from the same round into a Comparison Group!
  const blocks = [];
  let hasActiveSplit = false;
  let i = 0;
  while (i < state.messages.length) {
    const m = state.messages[i];
    if (m.sender_type === 'agent' && m.kind === 'chat' && m.round_id) {
      const group = [m];
      let j = i + 1;
      while (
        j < state.messages.length &&
        state.messages[j].sender_type === 'agent' &&
        state.messages[j].kind === 'chat' &&
        state.messages[j].round_id === m.round_id
      ) {
        group.push(state.messages[j]);
        j += 1;
      }
      const uniqueAgents = new Set(group.map((g) => g.sender_id));
      if (uniqueAgents.size >= 2) {
        const isRoleWork = isRoleWorkParallelGroup(group);
        const defaultMode = isRoleWork ? 'stack' : 'split';
        const mode = state.compareModes.get(m.round_id) || defaultMode;
        if (mode === 'split') hasActiveSplit = true;
        const activeTabId = state.compareActiveTab.get(m.round_id) || group[0].room_msg_id;
        const colsCls = mode === 'split' ? (group.length >= 3 ? 'mode-split-3' : 'mode-split-2') : `mode-${mode}`;
        const visibleCards = mode === 'tabs' ? group.filter((g) => g.room_msg_id === activeTabId) : group;

        if (isRoleWork && mode === 'stack') {
          const membersSummary = group.map((g) => {
            const info = getAgentProjectRole(g.sender_id);
            const cleanTitle = String(info.title || '').replace(/^#\d+\s*/, '').trim();
            return cleanTitle ? `@${g.sender_id}(${cleanTitle})` : `@${g.sender_id}`;
          }).join(' · ');
          blocks.push(`
            <div class="role-work-round-bar" data-compare-round="${esc(m.round_id)}">
              <div class="role-work-round-left">
                <span class="role-work-badge">并行分工推进</span>
                <span class="muted">${esc(membersSummary)}</span>
              </div>
              <div class="compare-bar-right">
                <button type="button" class="hdr-pill-btn" data-cmp-mode="split" data-cmp-round="${esc(m.round_id)}" title="按需临时切换并排视图">并排看</button>
                <button type="button" class="hdr-pill-btn" data-trigger-synth="true">汇总进度</button>
              </div>
            </div>
          `);
          for (const g of group) {
            blocks.push(renderAgentMessageBody(g));
          }
        } else {
          blocks.push(`
            <section class="compare-group" data-compare-round="${esc(m.round_id)}">
              <div class="compare-bar">
                <div class="compare-bar-left">
                  <span>${isRoleWork ? '并行分工推进' : '并行方案对比'}</span>
                  <span class="muted">${group.map((g) => `@${esc(g.sender_id)}`).join(' · ')}</span>
                </div>
                <div class="compare-bar-right">
                  <div class="seg-control">
                    <button type="button" class="seg-btn ${mode === 'split' ? 'active' : ''}" data-cmp-mode="split" data-cmp-round="${esc(m.round_id)}">并排</button>
                    <button type="button" class="seg-btn ${mode === 'tabs' ? 'active' : ''}" data-cmp-mode="tabs" data-cmp-round="${esc(m.round_id)}">标签</button>
                    <button type="button" class="seg-btn ${mode === 'stack' ? 'active' : ''}" data-cmp-mode="stack" data-cmp-round="${esc(m.round_id)}">列表</button>
                  </div>
                  <button type="button" class="hdr-pill-btn" data-trigger-synth="true">${isRoleWork ? '汇总进度' : '汇总本轮'}</button>
                </div>
              </div>
              ${mode === 'tabs' ? `<div class="compare-tabs-row">${group.map((g) => `<button type="button" class="compare-tab-btn ${g.room_msg_id === activeTabId ? 'active' : ''}" data-cmp-tab="${esc(g.room_msg_id)}" data-cmp-round="${esc(m.round_id)}">@${esc(g.sender_id)}</button>`).join('')}</div>` : ''}
              <div class="compare-grid ${colsCls}">
                ${visibleCards.map((g) => renderAgentMessageBody(g, { compactCompare: true, isRoleWork })).join('')}
              </div>
            </section>
          `);
        }
        i = j;
        continue;
      }
    }

    const time = (m.created_at || '').slice(11, 19);
    if (m.kind === 'handoff') {
      blocks.push(`
        <div class="handoff-block" data-msg-id="${esc(m.room_msg_id)}">
          <div class="handoff-label">⇄ @${esc(m.sender_id)} 呼叫了 @${esc(m.target_agent_id)} 协助 · ${esc(time)}</div>
          <div class="handoff-text">${esc(m.content)}</div>
        </div>
      `);
    } else if (m.kind === 'failover' || m.kind === 'error') {
      blocks.push(`<div class="system-notice ${esc(m.kind)}" data-msg-id="${esc(m.room_msg_id)}">${esc(m.content)}</div>`);
    } else if (m.sender_type === 'user') {
      const atts = m.trace_meta?.attachments || [];
      const attsHtml = atts.length > 0
        ? `<div class="user-attach-row">${atts.map((a) => `<span class="user-attach-chip" data-open-file="${esc(a.path)}" title="${esc(a.path)}">${a.kind === 'folder' ? UI_ICO.folder : a.kind === 'image' ? UI_ICO.image : UI_ICO.file}<span>${esc(a.name)}</span></span>`).join('')}</div>`
        : '';
      blocks.push(`
        <div class="turn-user-wrap" data-msg-id="${esc(m.room_msg_id)}">
          <div class="turn-user">
            <div class="user-pill-card">${renderRichText(m.content)}${attsHtml}</div>
          </div>
          <div class="user-meta-line">
            <div class="turn-actions">
              <button type="button" class="turn-act-btn" data-copy-msg="${esc(m.room_msg_id)}">复制</button>
              <button type="button" class="turn-act-btn" data-edit-msg="${esc(m.room_msg_id)}">编辑重发</button>
            </div>
            <span>${esc(time)}</span>
          </div>
        </div>
      `);
    } else {
      blocks.push(renderAgentMessageBody(m));
    }
    i += 1;
  }

  const savedScrollTop = timeline ? timeline.scrollTop : 0;
  container?.classList.toggle('wide-compare', hasActiveSplit);
  el.innerHTML = blocks.join('');
  if (state.chatAutoFollow) scrollTimelineToBottom(false);
  else {
    if (timeline) timeline.scrollTop = savedScrollTop;
    updateScrollBottomBtn();
  }
}

/* ---------------- Intentional Sticky-Follow Scroll & rAF-Throttled Live Streaming ---------------- */
const pendingStreamUpdates = new Map();
let streamRafId = null;
let lastTimelineScrollTop = 0;
let timelineSmoothUntil = 0;
let timelineIgnoreNextScroll = false;

function scrollTimelineToBottom(smooth = false) {
  const tl = $('chat-timeline');
  if (!tl) return;
  state.chatAutoFollow = true;
  if (smooth) {
    timelineSmoothUntil = performance.now() + 450;
    tl.scrollTo({ top: tl.scrollHeight, behavior: 'smooth' });
  } else {
    timelineIgnoreNextScroll = true;
    tl.scrollTop = tl.scrollHeight;
    queueMicrotask(() => { timelineIgnoreNextScroll = false; });
  }
  lastTimelineScrollTop = tl.scrollTop;
  $('btn-scroll-bottom')?.classList.add('hidden');
}

function detachTimelineAutoFollow() {
  if (state.chatAutoFollow) {
    state.chatAutoFollow = false;
  }
  updateScrollBottomBtn();
}

function formatLiveStatusLine(turn) {
  const bits = [
    turn.status_text || '正在思考...',
    formatElapsed(turn.started_ms),
    turn.live_tok_per_sec ? `${turn.live_tok_per_sec} tok/s` : '',
    turn.ttft_ms ? `首字 ${(turn.ttft_ms / 1000).toFixed(1)}s` : '',
    turn.provider_name ? `${turn.provider_name}${turn.actual_model ? ` · ${turn.actual_model}` : ''}` : '',
  ].filter(Boolean);
  return bits.join(' · ');
}

function flushStreamUpdates() {
  streamRafId = null;
  const timeline = $('chat-timeline');
  const shouldFollow = state.chatLayout !== 'split3' && state.chatAutoFollow;

  for (const turn of pendingStreamUpdates.values()) {
    const tidEsc = CSS.escape(turn.task_id);
    const textEl = document.querySelector(`[data-live-text="${tidEsc}"]`);
    const statusEl = document.querySelector(`[data-live-status="${tidEsc}"]`);
    const hlEl = document.querySelector(`[data-live-trace-headline="${tidEsc}"]`);
    const badgesEl = document.querySelector(`[data-live-trace-badges="${tidEsc}"]`);
    const traceBodyEl = document.querySelector(`[data-live-trace-body="${tidEsc}"]`);
    if (!textEl) {
      renderLiveTurns();
      pendingStreamUpdates.clear();
      return;
    }
    if (statusEl) statusEl.textContent = formatLiveStatusLine(turn);
    if (hlEl || badgesEl) {
      const traceSum = buildLiveTraceSummary(turn);
      if (hlEl) hlEl.textContent = traceSum.headline;
      if (badgesEl) badgesEl.innerHTML = traceSum.badgesHtml;
    }
    if (traceBodyEl && state.expandedLiveTraces.has(turn.task_id)) {
      const nearTraceEnd = traceBodyEl.scrollHeight - traceBodyEl.scrollTop - traceBodyEl.clientHeight < 36;
      const prevTop = traceBodyEl.scrollTop;
      traceBodyEl.innerHTML = buildLiveTraceBodyHtml(turn);
      traceBodyEl.scrollTop = nearTraceEnd ? traceBodyEl.scrollHeight : prevTop;
    }
    if (turn.partial_text && turn.partial_text.length > 0) {
      textEl.innerHTML = `${renderRichText(turn.partial_text)}<span class="stream-cursor"></span>`;
    }
    if (state.chatLayout === 'split3') {
      const colBody = document.querySelector(`[data-split3-scroll="${CSS.escape(turn.agent_id)}"]`);
      const colFollow = state.split3AutoFollow.get(turn.agent_id) !== false;
      if (colBody && colFollow) {
        colBody.scrollTop = colBody.scrollHeight;
      }
    }
  }
  pendingStreamUpdates.clear();
  if (shouldFollow && timeline) {
    scrollTimelineToBottom(false);
  } else {
    updateScrollBottomBtn();
  }
}

function scheduleStreamBubbleUpdate(turn) {
  pendingStreamUpdates.set(turn.task_id, turn);
  if (!streamRafId) {
    streamRafId = requestAnimationFrame(flushStreamUpdates);
  }
}

function renderLiveTurns() {
  const container = $('chat-live');
  const timeline = $('chat-timeline');
  if (!container || !timeline) return;

  const allTurns = [...state.liveTurns.values()].filter((t) => t.room_id === state.currentRoomId);

  if (state.chatLayout === 'split3') {
    container.innerHTML = '';
    const slots = document.querySelectorAll('[data-split3-live]');
    slots.forEach((slot) => {
      const aid = slot.dataset.split3Live;
      const mine = allTurns.filter((t) => t.agent_id === aid);
      slot.innerHTML = mine.map(renderSingleLiveTurnCard).join('');
      const emptyEl = document.querySelector(`[data-split3-empty="${CSS.escape(aid)}"]`);
      if (emptyEl) emptyEl.classList.toggle('hidden', mine.length > 0);
      if (mine.length > 0 && state.split3AutoFollow.get(aid) !== false) {
        const colBody = document.querySelector(`[data-split3-scroll="${CSS.escape(aid)}"]`);
        if (colBody) colBody.scrollTop = colBody.scrollHeight;
      }
    });
    syncRunningControls();
    return;
  }

  const turns = state.chatFocusAgent === 'all'
    ? allTurns
    : allTurns.filter((t) => t.agent_id === state.chatFocusAgent || t.caller_id === state.chatFocusAgent);

  if (turns.length === 0) {
    container.innerHTML = '';
    syncRunningControls();
    updateScrollBottomBtn();
    return;
  }

  const empty = $('chat-history')?.querySelector('.empty-hero');
  if (empty) empty.remove();

  container.innerHTML = turns.map(renderSingleLiveTurnCard).join('');

  syncRunningControls();
  if (state.chatAutoFollow) scrollTimelineToBottom(false);
  else updateScrollBottomBtn();
}

/* ---------------- Context Attachments (Paste Screenshot, Drag-Drop, File Picker, @file) ---------------- */
function renderComposerAttachments() {
  const strip = $('composer-attachments');
  if (!strip) return;
  if (state.attachments.length === 0) {
    strip.classList.add('hidden');
    strip.innerHTML = '';
    return;
  }
  strip.classList.remove('hidden');
  strip.innerHTML = state.attachments
    .map((a, idx) => `
      <div class="att-chip" title="${esc(a.path)}">
        ${a.previewUrl ? `<img src="${esc(a.previewUrl)}" alt=""/>` : (a.kind === 'folder' ? UI_ICO.folder : a.kind === 'image' ? UI_ICO.image : UI_ICO.file)}
        <span>${esc(a.name)}${a.kind === 'folder' ? '/' : ''}</span>
        <button type="button" class="att-del" data-remove-att="${idx}" title="移除引用">×</button>
      </div>
    `)
    .join('');
}

async function uploadBrowserFile(file) {
  if (!state.currentRoomId || !file) return;
  if (file.size > 10 * 1024 * 1024) {
    toast(`${file.name} 超过 10MB 限制`, 'err');
    return;
  }
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
  const res = await api(`/api/rooms/${state.currentRoomId}/attachments`, {
    method: 'POST',
    body: JSON.stringify({
      filename: file.name || `screenshot-${Date.now()}.png`,
      mime_type: file.type || 'application/octet-stream',
      data_base64: dataUrl,
    }),
  });
  const att = res.attachment;
  if (att.kind === 'image') att.previewUrl = dataUrl;
  state.attachments.push(att);
  renderComposerAttachments();
}

function addLocalFileRef(fp, name = null, size = 0, kindHint = null) {
  const cleanName = name || fp.split(/[\\/]/).filter(Boolean).pop() || fp;
  if (state.attachments.some((a) => a.path === fp)) return;
  const isFolder = kindHint === 'folder';
  const isImg = !isFolder && (kindHint === 'image' || /\.(png|jpe?g|webp|gif|bmp)$/i.test(cleanName));
  state.attachments.push({
    attachment_id: null,
    name: cleanName,
    path: fp,
    kind: isFolder ? 'folder' : (isImg ? 'image' : 'file'),
    mime_type: isFolder ? 'inode/directory' : (isImg ? 'image/png' : 'text/plain'),
    byte_size: isFolder ? 0 : size,
  });
  renderComposerAttachments();
}

/* ---------------- Inline @member / @file and /skill Keyboard Autocomplete ---------------- */
function closeInlineAc() {
  state.ac.open = false;
  state.ac.items = [];
  $('inline-ac-popover')?.classList.add('hidden');
}

async function fetchWorkspaceFilesForAc(q) {
  if (!state.currentRoomId) return [];
  try {
    const res = await api(`/api/workspace/files?room_id=${encodeURIComponent(state.currentRoomId)}&q=${encodeURIComponent(q)}&limit=12`);
    return res.files || [];
  } catch {
    return [];
  }
}

let acTimer = null;
function handleComposerInlineAc() {
  const input = $('chat-input');
  if (!input) return;
  const pos = input.selectionStart ?? input.value.length;
  const before = input.value.slice(0, pos);
  const match = before.match(/(?:^|\s)([@/])([^\s@\/]*)$/);
  if (!match) {
    closeInlineAc();
    return;
  }

  const trigger = match[1];
  const q = match[2].toLowerCase();
  const startIdx = pos - match[2].length - 1;

  if (trigger === '/') {
    const items = [];
    for (const [agentId, info] of Object.entries(state.extensions || {})) {
      for (const s of (info.skills || [])) {
        if (!q || s.slug.toLowerCase().includes(q) || (s.description || '').toLowerCase().includes(q)) {
          items.push({ kind: 'skill', label: `/${s.slug}`, sub: `@${agentId} · ${s.description || s.source}`, insert: `/${s.slug} `, agentId });
        }
      }
    }
    if (items.length === 0) { closeInlineAc(); return; }
    state.ac = { open: true, kind: 'skill', startIdx, items: items.slice(0, 12), selectedIdx: 0 };
    renderInlineAc('原生 Skills（↑↓ 选择，Enter/Tab 插入）');
    return;
  }

  // trigger === '@' -> Agents (by id, alias, or role) + Workspace Folders/Files!
  const agentItems = (state.room?.participants || [])
    .filter((p) => {
      if (!p.enabled) return false;
      if (!q) return true;
      const aliasHit = Array.isArray(p.aliases) && p.aliases.some((al) => String(al || '').toLowerCase().includes(q));
      return p.agent_id.toLowerCase().includes(q) || (p.role_hint || '').toLowerCase().includes(q) || aliasHit;
    })
    .map((p) => ({ kind: 'agent', label: `@${p.agent_id}`, sub: shortRoleBadge(p.role_hint, p.priority_rank), insert: `@${p.agent_id} ` }));
  if (!q || 'all'.includes(q)) {
    agentItems.push({ kind: 'agent', label: '@all', sub: hasAssignedRolesInCurrentRoom() ? '全员按分工并行推进' : '全员并行对比方案', insert: '@all ' });
  }

  state.ac = { open: true, kind: 'at', startIdx, items: agentItems, selectedIdx: 0 };
  if (agentItems.length > 0) renderInlineAc('提及成员或工作区文件夹/文件（↑↓ 选择，Enter/Tab 插入）');

  if (acTimer) clearTimeout(acTimer);
  acTimer = setTimeout(async () => {
    const files = await fetchWorkspaceFilesForAc(q);
    if (!state.ac.open || state.ac.kind !== 'at') return;
    const fileItems = files.slice(0, 10).map((f) => {
      const isDir = f.kind === 'folder';
      return {
        kind: isDir ? 'folder' : 'file',
        label: isDir ? `${f.name}/` : f.name,
        sub: f.path,
        insert: `\`${f.path}\` `,
        absPath: f.abs_path,
        fileName: f.name,
      };
    });
    const combined = [...agentItems, ...fileItems];
    if (combined.length === 0) { closeInlineAc(); return; }
    state.ac.items = combined;
    state.ac.selectedIdx = Math.min(state.ac.selectedIdx, combined.length - 1);
    renderInlineAc('提及成员或工作区文件夹/文件（↑↓ 选择，Enter/Tab 插入）');
  }, 120);
}

function renderInlineAc(headLabel) {
  const pop = $('inline-ac-popover');
  const list = $('inline-ac-list');
  if (!pop || !list) return;
  $('inline-ac-head').textContent = headLabel;
  list.innerHTML = state.ac.items
    .map((it, idx) => `
      <button type="button" class="ac-item ${idx === state.ac.selectedIdx ? 'selected' : ''}" data-ac-idx="${idx}">
        <span style="font-weight:600;flex-shrink:0;">${esc(it.label)}</span>
        <span class="ac-item-sub">${esc(it.sub || '')}</span>
      </button>
    `)
    .join('');
  pop.classList.remove('hidden');
}

function acceptInlineAc(idx) {
  const item = state.ac.items[idx];
  const input = $('chat-input');
  if (!item || !input) return;
  const pos = input.selectionStart ?? input.value.length;
  const before = input.value.slice(0, state.ac.startIdx);
  const after = input.value.slice(pos);
  input.value = `${before}${item.insert}${after}`;
  const nextPos = before.length + item.insert.length;
  input.setSelectionRange(nextPos, nextPos);
  if ((item.kind === 'file' || item.kind === 'folder') && item.absPath) {
    addLocalFileRef(item.absPath, item.fileName, 0, item.kind);
  }
  closeInlineAc();
  syncMentionToolbar();
  autoResizeInput();
  input.focus();
}

/* ---------------- Ctrl+K Command Palette ---------------- */
function buildCommandPaletteItems(query) {
  const q = String(query || '').trim().toLowerCase();
  const items = [
    { id: 'new_proj', label: '新建协作项目（含章程与固定分工）', hint: '项目', run: () => openNewProjectModal() },
    ...(state.room?.project_id ? [
      { id: 'open_charter', label: '查看/编辑当前项目章程与目录分工', hint: '章程', run: () => openProjectCharterModal(state.room.project_id) },
      { id: 'relay_thread', label: '在当前项目开新对话接力（清空上下文，保留章程）', hint: '接力', run: () => createRelayThreadNow(state.room.project_id, state.currentRoomId) },
    ] : []),
    { id: 'new_room', label: '新建独立快捷对话', hint: 'Ctrl+N', run: () => openNewRoomModal() },
    { id: 'assign_roles', label: '分配成员角色与顺位', hint: '团队分工', run: () => openRolesModal() },
    { id: 'toggle_drawer', label: '切换右侧工作区与工件台', hint: 'Ctrl+\\', run: () => toggleRightDrawer(false) },
    { id: 'open_browser', label: '打开内置浏览器（公网浏览 / 本地预览 / MCP 验收）', hint: '浏览器', run: () => openBuiltInBrowser() },
    { id: 'open_diff', label: '查看工作区 Git 变更 Diff', hint: '工作区', run: () => openRightDrawer('workspace') },
    { id: 'theme_light', label: '切换外观：浅色模式', hint: '主题', run: () => applyTheme('light') },
    { id: 'theme_dark', label: '切换外观：深色模式', hint: '主题', run: () => applyTheme('dark') },
    { id: 'theme_sys', label: '切换外观：跟随 Windows 系统', hint: '主题', run: () => applyTheme('system') },
    { id: 'perm_review', label: '本地权限：请求审查（沙箱）', hint: '权限', run: () => setRoomPermissionMode('review') },
    { id: 'perm_auto', label: '本地权限：自动', hint: '权限', run: () => setRoomPermissionMode('auto') },
    { id: 'perm_turbo', label: '本地权限：极速（无限制）', hint: '权限', run: () => setRoomPermissionMode('turbo') },
    { id: 'view_chat', label: '前往：对话工作区', hint: '导航', run: () => switchView('chat') },
    { id: 'view_spend', label: '前往：本机实时开销账本（今日/7日/30日）', hint: '开销', run: () => switchView('spend') },
    { id: 'view_sessions', label: '前往：Claude / Codex / Agy 历史会话库', hint: '会话', run: () => switchView('sessions') },
    { id: 'view_eco', label: '前往：本机生态与 Agent 计费', hint: '生态', run: () => { switchView('ecology'); switchEcoTab('agents'); } },
    { id: 'view_skills', label: '前往：统一 Skill 同步矩阵', hint: 'Skill', run: () => { switchView('ecology'); switchEcoTab('skills'); } },
    { id: 'check_cli', label: '检查本机 CLI 版本更新', hint: '更新', run: () => { switchView('ecology'); switchEcoTab('agents'); checkCliUpdatesNow(); } },
    { id: 'new_skill', label: '新建跨 Agent 统一 Skill', hint: 'Skill', run: () => { switchView('ecology'); switchEcoTab('skills'); openNewSkillModal(); } },
    { id: 'view_ops', label: '前往：运行台与系统诊断', hint: '导航', run: () => switchView('ops') },
    { id: 'view_settings', label: '打开：应用设置与检查更新', hint: 'Ctrl+,', run: () => switchView('settings') },
    { id: 'check_app_upd', label: '检查 AgentHub 应用更新 (GitHub Releases)', hint: '更新', run: () => { switchView('settings'); checkAppUpdateNow(); } },
    { id: 'backup', label: '执行 SQLite 本地热备份', hint: '维护', run: () => runHotBackup() },
    { id: 'rescan', label: '重新检索本机 CLI 与插件', hint: '检索', run: () => triggerLocalRescan() },
    ...state.rooms.map((r) => ({
      id: `room_${r.room_id}`,
      label: `切换会话：${r.title}`,
      hint: `${r.message_count || 0} 条`,
      run: () => { switchView('chat'); selectRoom(r.room_id); },
    })),
  ];
  return q ? items.filter((it) => it.label.toLowerCase().includes(q) || it.hint.toLowerCase().includes(q)) : items;
}

function openCommandPalette() {
  state.cmdPalette.open = true;
  state.cmdPalette.selectedIdx = 0;
  $('cmd-palette-input').value = '';
  renderCommandPalette();
  $('cmd-palette-modal').classList.remove('hidden');
  $('cmd-palette-input').focus();
}

function closeCommandPalette() {
  state.cmdPalette.open = false;
  $('cmd-palette-modal').classList.add('hidden');
}

function renderCommandPalette() {
  state.cmdPalette.items = buildCommandPaletteItems($('cmd-palette-input').value);
  state.cmdPalette.selectedIdx = Math.min(state.cmdPalette.selectedIdx, Math.max(0, state.cmdPalette.items.length - 1));
  $('cmd-palette-list').innerHTML = state.cmdPalette.items
    .map((it, idx) => `
      <button type="button" class="cmd-item ${idx === state.cmdPalette.selectedIdx ? 'selected' : ''}" data-cmd-idx="${idx}">
        <span>${esc(it.label)}</span>
        <span class="cmd-item-hint">${esc(it.hint)}</span>
      </button>
    `)
    .join('') || '<div class="muted" style="padding:12px;text-align:center;">无匹配命令</div>';
}

/* ---------------- Actions ---------------- */
async function openLocalFileSafe(fp) {
  if (!fp) return;
  // If path is inside bound workspace, preview safely inside Right Workbench first!
  const ws = state.room?.workspace_dir || '';
  if (ws && fp.toLowerCase().startsWith(`${ws.toLowerCase()}\\`)) {
    const rel = fp.slice(ws.length + 1).replace(/\\/g, '/');
    return openWorkspaceFilePreview(rel);
  }
  if (isElectron && window.agentHubDesktop?.openPath) {
    const res = await window.agentHubDesktop.openPath(fp);
    if (res?.action === 'revealed') toast('出于安全考虑，脚本/可执行文件已在资源管理器中定位');
    else if (!res?.ok) toast(`无法打开文件: ${fp}`, 'err');
  } else {
    navigator.clipboard?.writeText(fp);
    toast(`已复制文件路径: ${fp}`);
  }
}

async function openWorkspaceFolderInExplorer() {
  const ws = state.room?.workspace_dir;
  if (isElectron && ws && window.agentHubDesktop?.openPath) {
    await window.agentHubDesktop.openPath(ws);
  } else if (ws) {
    navigator.clipboard?.writeText(ws);
    toast(`已复制工作区路径: ${ws}`);
  }
}

async function truncateCurrentRoom() {
  if (!state.currentRoomId || state.truncating) return;
  state.truncating = true;
  syncRunningControls();
  try {
    await api(`/api/rooms/${state.currentRoomId}/stop`, {
      method: 'POST',
      body: JSON.stringify({ reason: '用户在客户端点击了停止' }),
    });
    for (const [k, v] of state.liveTurns.entries()) {
      if (v.room_id === state.currentRoomId) state.liveTurns.delete(k);
    }
    state.activeRounds = [];
    renderLiveTurns();
    toast('已停止当前回复');
    await loadCurrentRoom({ forceRender: true });
  } catch (err) {
    toast(`停止失败: ${err.message}`, 'err');
  } finally {
    state.truncating = false;
    syncRunningControls();
  }
}

async function openArtifact(artifactId) {
  try {
    const data = await api(`/api/artifacts/${artifactId}`);
    state.drawerPreview = {
      title: data.metadata.name,
      meta: `@${data.metadata.producer_agent_id} · SHA-256 ${data.metadata.sha256.slice(0, 16)}... · ${formatBytes(data.metadata.byte_size)}`,
      content: data.content || '',
      dataUrl: data.data_url || null,
      absPath: '',
      artifact: data.metadata,
    };
    if (state.view === 'chat') {
      openRightDrawer('preview');
      renderDrawerRichPreview(data.metadata.name.endsWith('.diff') ? 'diff' : 'markdown');
    } else {
      state.modalArtifact = data.metadata;
      state.modalContent = data.content || '';
      $('modal-title').textContent = data.metadata.name;
      $('modal-meta').textContent = state.drawerPreview.meta;
      const isPatch = data.metadata.kind === 'code_patch' || data.metadata.name.endsWith('.diff');
      $('modal-body').innerHTML = data.data_url
        ? `<img class="preview-img" src="${esc(data.data_url)}" alt="${esc(data.metadata.name)}"/>`
        : isPatch
          ? `<pre class="drawer-code-pre" style="max-height:none;"><code>${highlightCode(data.content, 'diff')}</code></pre>`
          : `<div class="agent-prose">${renderRichText(data.content)}</div>`;
      $('modal-apply-patch').classList.toggle('hidden', !isPatch);
      $('artifact-modal').classList.remove('hidden');
    }
  } catch (err) {
    toast(`读取工件失败: ${err.message}`, 'err');
  }
}

async function requestPatchApply(artifact) {
  if (!artifact) return;
  try {
    const res = await api('/api/patches/request', {
      method: 'POST',
      body: JSON.stringify({
        artifact_id: artifact.artifact_id,
        workspace_dir: state.room?.workspace_dir || null,
        room_id: state.currentRoomId,
      }),
    });
    $('artifact-modal').classList.add('hidden');
    toast(`补丁干跑通过，已在对话流生成 L2 审批卡 ${res.patch.patch_app_id.slice(-8)}`);
    await loadCurrentRoom({ forceRender: true });
  } catch (err) {
    toast(`干跑失败: ${err.message}`, 'err');
  }
}

async function runHotBackup() {
  try {
    const res = await api('/api/backup', { method: 'POST', body: '{}' });
    toast(`SQLite 热备份完成 (${formatBytes(res.byte_size)})`);
  } catch (err) {
    toast(`备份失败: ${err.message}`, 'err');
  }
}

async function sendPromptNow(text, attachments = []) {
  if (!state.currentRoomId) return;
  const { tokens } = parseLeadingInputMentions(text);
  const directTarget = tokens.length === 0 ? getEffectiveDirectTarget() : null;
  const res = await api(`/api/rooms/${state.currentRoomId}/messages`, {
    method: 'POST',
    body: JSON.stringify({
      text,
      attachments,
      ...(directTarget ? { target_agent_id: directTarget } : {}),
    }),
  });
  if (res.user_message) {
    state.messages.push(res.user_message);
    state.lastRenderSig = '';
    renderMessages();
  }
  const returnedLive = res.live_turns || [];
  if (returnedLive.length > 0) {
    for (const lt of returnedLive) {
      state.liveTurns.set(lt.task_id, { ...lt, started_ms: Date.parse(lt.started_at || '') || Date.now() });
    }
  } else if (Array.isArray(res.route?.targets)) {
    for (const agentId of res.route.targets) {
      const optKey = `opt_${res.round_id}_${agentId}`;
      state.liveTurns.set(optKey, {
        task_id: optKey, room_id: state.currentRoomId, round_id: res.round_id,
        agent_id: agentId, caller_id: 'user', is_synthesis: false,
        status_text: '正在思考...', partial_text: '', started_ms: Date.now(), optimistic: true,
      });
    }
  }
  if (!state.activeRounds.some((r) => r.round_id === res.round_id)) {
    state.activeRounds.push({ round_id: res.round_id, hops_used: 1, max_hops: state.room?.max_hops_per_round || 5 });
  }
  state.chatAutoFollow = true;
  renderLiveTurns();
  scrollTimelineToBottom(false);
  // Refresh sidebar title if auto-title triggered
  setTimeout(() => loadRoomsQuietly(), 350);
}

async function loadRoomsQuietly() {
  try {
    const [data, pData] = await Promise.all([
      api('/api/rooms'),
      api('/api/projects').catch(() => ({ projects: state.projects })),
    ]);
    state.rooms = data.rooms || [];
    state.projects = pData.projects || [];
    renderRoomsList();
    const cur = state.rooms.find((r) => r.room_id === state.currentRoomId);
    if (cur) $('room-title').textContent = cur.title;
  } catch { /* ignore */ }
}

/* ---------------- Project Workspaces, Charter Editor & Relay Threads ---------------- */
let newProjDirMode = 'auto';
let newProjFolderTouched = false;

function sanitizeProjFolderName(raw) {
  return String(raw || '')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/^[.\s-]+|[.\s-]+$/g, '')
    .slice(0, 80);
}

function normalizeWinPathKey(p) {
  return String(p || '').trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

function findWorkspaceConflict(targetPath) {
  const key = normalizeWinPathKey(targetPath);
  if (!key) return null;
  for (const p of (state.projects || [])) {
    const pk = normalizeWinPathKey(p.workspace_dir);
    if (!pk) continue;
    if (pk === key) return { kind: 'exact', project: p };
    if (key.startsWith(`${pk}\\`) || pk.startsWith(`${key}\\`)) return { kind: 'nested', project: p };
  }
  return null;
}

function setNewProjectDirMode(mode) {
  newProjDirMode = mode === 'existing' ? 'existing' : 'auto';
  $('new-proj-mode-auto')?.classList.toggle('active', newProjDirMode === 'auto');
  $('new-proj-mode-existing')?.classList.toggle('active', newProjDirMode === 'existing');
  $('new-proj-auto-block')?.classList.toggle('hidden', newProjDirMode !== 'auto');
  $('new-proj-existing-block')?.classList.toggle('hidden', newProjDirMode !== 'existing');
  updateNewProjectDirPreview();
}

function updateNewProjectDirPreview() {
  const preview = $('new-proj-path-preview');
  const warn = $('new-proj-conflict-warn');
  let targetPath = '';

  if (newProjDirMode === 'auto') {
    const root = ($('new-proj-root')?.value || '').trim().replace(/[\\/]+$/, '');
    const rawName = newProjFolderTouched
      ? ($('new-proj-folder')?.value || '').trim()
      : ($('new-proj-name')?.value || '').trim();
    const safeFolder = sanitizeProjFolderName(rawName);
    if (!newProjFolderTouched && $('new-proj-folder')) {
      $('new-proj-folder').value = safeFolder;
    }
    if (root && safeFolder) {
      targetPath = `${root}\\${safeFolder}`;
      if (preview) preview.textContent = `将自动创建独立项目目录：${targetPath}`;
    } else if (root) {
      if (preview) preview.textContent = `输入项目名称后，将自动创建：${root}\\<项目文件夹>`;
    } else {
      if (preview) preview.textContent = '请先指定一个项目总根目录（例如 D:\\Projects）';
    }
  } else {
    targetPath = ($('new-proj-ws')?.value || '').trim();
  }

  if (warn) {
    const conflict = findWorkspaceConflict(targetPath);
    if (conflict) {
      warn.textContent = conflict.kind === 'exact'
        ? `提醒：该目录已被已有项目「${conflict.project.name}」使用，共用同一文件夹会导致不同项目代码文件互串，建议更换项目名或独立目录。`
        : `提醒：该目录与已有项目「${conflict.project.name}」（${conflict.project.workspace_dir}）存在父子嵌套关系，建议平级独立存放。`;
      warn.classList.remove('hidden');
    } else {
      warn.classList.add('hidden');
      warn.textContent = '';
    }
  }
}

async function openNewProjectModal() {
  if (!state.appSettings) {
    await loadAppSettings().catch(() => {});
  }
  newProjFolderTouched = false;
  $('new-proj-name').value = '';
  $('new-proj-first-room').value = '立项与方案对齐';
  $('new-proj-root').value = state.appSettings?.projects_root || '';
  $('new-proj-folder').value = '';
  $('new-proj-ws').value = '';
  $('new-proj-preset').value = 'blank';
  $('new-proj-goal').value = '';
  $('new-proj-stack').value = '';
  setNewProjectDirMode('auto');
  $('new-project-modal').classList.remove('hidden');
  $('new-proj-name').focus();
}

function renderCharterRolesEditor() {
  const list = $('charter-roles-list');
  if (!list) return;
  list.innerHTML = state.charterRolesDraft.map((r, idx) => {
    const mk = modelKey(r.agent_id);
    return `
      <div class="role-row-card">
        <div class="role-row-top">
          <div class="role-row-left">
            <span class="role-rank-badge">#${idx + 1}${idx === 0 ? ' 负责人' : ''}</span>
            <div class="mini-avatar av-${mk}">${avatarGlyph(mk)}</div>
            <strong>@${esc(r.agent_id)}</strong>
            <label class="check-row" style="font-size:11.5px;color:var(--muted);margin-left:6px;">
              <input type="checkbox" ${r.enabled ? 'checked' : ''} data-ch-role-en="${idx}" />
              <span>启用</span>
            </label>
          </div>
          <div class="role-move-btns">
            <button type="button" class="role-move-btn" ${idx === 0 ? 'disabled' : ''} data-ch-role-move="${idx}" data-dir="-1">↑</button>
            <button type="button" class="role-move-btn" ${idx === state.charterRolesDraft.length - 1 ? 'disabled' : ''} data-ch-role-move="${idx}" data-dir="1">↓</button>
          </div>
        </div>
        <div class="grid-2">
          <div class="role-input-row">
            <span class="muted" style="white-space:nowrap;">岗位</span>
            <input type="text" value="${esc(r.role_title || '')}" placeholder="如：架构师 / 主力程序员" data-ch-role-title="${idx}" />
          </div>
          <div class="role-input-row">
            <span class="muted" style="white-space:nowrap;">负责目录</span>
            <input type="text" value="${esc(r.ownership_paths || '')}" placeholder="如：src/core, src/server" style="font-family:var(--mono);font-size:11.5px;" data-ch-role-own="${idx}" />
          </div>
        </div>
        <div class="role-input-row">
          <span class="muted" style="white-space:nowrap;">职责边界</span>
          <input type="text" value="${esc(r.responsibilities || '')}" placeholder="说明负责内容与验收标准" data-ch-role-resp="${idx}" />
        </div>
      </div>
    `;
  }).join('');
}

function switchCharterModalTab(tab) {
  state.activeCharterTab = tab === 'milestones' ? 'milestones' : 'charter';
  $('tab-charter-main')?.classList.toggle('active', state.activeCharterTab === 'charter');
  $('tab-charter-ms')?.classList.toggle('active', state.activeCharterTab === 'milestones');
  $('charter-pane-main')?.classList.toggle('hidden', state.activeCharterTab !== 'charter');
  $('charter-pane-milestones')?.classList.toggle('hidden', state.activeCharterTab !== 'milestones');
}

function renderMilestonesBoard() {
  const list = state.activeMilestones || [];
  const doneCnt = list.filter((m) => m.status === 'done').length;
  const reviewCnt = list.filter((m) => m.status === 'in_review').length;
  const pct = list.length > 0 ? Math.round((doneCnt / list.length) * 100) : 0;

  const tabCnt = $('tab-ms-count');
  if (tabCnt) tabCnt.textContent = `${doneCnt}/${list.length}`;
  const progTxt = $('ms-progress-text');
  if (progTxt) {
    progTxt.textContent = `已完成 ${doneCnt} / ${list.length} 项（${pct}%）${reviewCnt > 0 ? ` · ${reviewCnt} 项待你实机验收` : ''}`;
  }
  const fill = $('ms-progress-fill');
  if (fill) fill.style.width = `${pct}%`;

  const box = $('milestones-board-list');
  if (!box) return;
  if (list.length === 0) {
    box.innerHTML = `
      <div class="split3-empty" style="padding:28px 14px;">
        <div>还没有拆解项目里程碑任务板</div>
        <div class="muted">可点右上角「AI 自动拆解里程碑」，或在上方表单手动添加第一项阶段任务。</div>
      </div>
    `;
    return;
  }

  box.innerHTML = list.map((m) => {
    const owner = m.owner_agent_id ? `@${m.owner_agent_id}` : '待认领';
    const mk = m.owner_agent_id ? modelKey(m.owner_agent_id) : '';
    return `
      <div class="ms-card st-${esc(m.status)}">
        <div class="ms-card-top">
          <div class="ms-card-left">
            <span class="ms-phase-tag">${esc(m.phase || `#${m.seq_no}`)}</span>
            <span class="ms-card-title">${esc(m.title)}</span>
            <span class="role-badge ${mk ? `who-${mk}` : ''}">${esc(owner)}</span>
          </div>
          <div class="ms-card-acts">
            <select class="ms-status-select" data-ms-status="${esc(m.milestone_id)}" title="切换任务状态">
              <option value="todo" ${m.status === 'todo' ? 'selected' : ''}>待做</option>
              <option value="in_progress" ${m.status === 'in_progress' ? 'selected' : ''}>进行中</option>
              <option value="in_review" ${m.status === 'in_review' ? 'selected' : ''}>待验收</option>
              <option value="done" ${m.status === 'done' ? 'selected' : ''}>已完成</option>
              <option value="blocked" ${m.status === 'blocked' ? 'selected' : ''}>阻塞</option>
            </select>
            ${m.status !== 'done' ? `<button type="button" class="btn-ok" style="height:24px;padding:0 8px;font-size:11px;" data-ms-approve="${esc(m.milestone_id)}" title="确认实机验收通过并打勾">验收通过 ✓</button>` : ''}
            ${m.status !== 'done' ? `<button type="button" class="btn-secondary" style="height:24px;padding:0 8px;font-size:11px;" data-ms-dispatch="${esc(m.milestone_id)}" title="在对话框里直接派给负责人执行">派工</button>` : ''}
            <button type="button" class="conv-act-btn del" data-ms-delete="${esc(m.milestone_id)}" title="删除里程碑">×</button>
          </div>
        </div>
        ${m.acceptance_criteria ? `<div class="ms-card-detail"><strong>验收标准：</strong>${esc(m.acceptance_criteria)}</div>` : ''}
        ${m.evidence ? `<div class="ms-card-evidence">验证证据：${esc(m.evidence)}</div>` : ''}
      </div>
    `;
  }).join('');
}

async function openProjectCharterModal(projectId, initialTab = 'charter') {
  if (!projectId) return;
  try {
    const res = await api(`/api/projects/${projectId}`);
    const p = res.project;
    state.activeCharterProjectId = p.project_id;
    $('charter-modal-title').textContent = `项目章程与里程碑 · ${p.name}`;
    $('ch-name').value = p.name || '';
    $('ch-stage').value = p.charter?.stage || '';
    $('ch-ws').value = p.workspace_dir || '';
    $('ch-goal').value = p.charter?.goal || '';
    $('ch-stack').value = p.charter?.stack || '';
    $('ch-rules').value = p.charter?.rules || '';
    $('ch-decisions').value = p.charter?.decisions || '';
    state.charterRolesDraft = (p.roles || []).map((r) => ({ ...r }));
    state.activeMilestones = (p.milestones || []).map((m) => ({ ...m }));
    renderCharterRolesEditor();
    renderMilestonesBoard();
    switchCharterModalTab(initialTab);
    $('project-charter-modal').classList.remove('hidden');
  } catch (err) {
    toast(`加载项目章程失败: ${err.message}`, 'err');
  }
}

async function createRelayThreadNow(projectId, sourceRoomId = null, directAgentId = null, customTitle = '') {
  if (!projectId) return;
  try {
    const res = await api(`/api/projects/${projectId}/rooms`, {
      method: 'POST',
      body: JSON.stringify({
        source_room_id: directAgentId ? null : sourceRoomId,
        ...(directAgentId ? { direct_agent_id: directAgentId } : {}),
        ...(customTitle ? { title: customTitle } : {}),
      }),
    });
    state.collapsedProjects.delete(projectId);
    toast(directAgentId
      ? `已开启项目私聊「${res.room.title}」（共享章程与分工，支持跨端呼叫传话）`
      : `已开启干净新对话「${res.room.title}」，自动继承项目章程与分工`);
    switchView('chat');
    await loadRooms();
    await selectRoom(res.room.room_id);
  } catch (err) {
    toast(`新建项目对话失败: ${err.message}`, 'err');
  }
}

async function createDirectThreadNow(agentId, projectId = null, customTitle = '') {
  if (!agentId) return;
  if (projectId) {
    return createRelayThreadNow(projectId, null, agentId, customTitle);
  }
  try {
    const res = await api('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({
        title: customTitle || `私聊 @${agentId}`,
        workspace_dir: state.room?.workspace_dir || null,
        default_mode: 'collab',
        direct_agent_id: agentId,
      }),
    });
    toast(`已开启 1对1 私聊「${res.room.title}」（支持后台呼叫其他成员传话）`);
    switchView('chat');
    await loadRooms();
    await selectRoom(res.room.room_id);
  } catch (err) {
    toast(`创建私聊失败: ${err.message}`, 'err');
  }
}

function openNewDmModal(projectId = null) {
  state.newDmProjectId = projectId || null;
  const proj = projectId ? (state.projects || []).find((p) => p.project_id === projectId) : null;
  $('new-dm-title').textContent = proj ? `在「${proj.name}」发起 1对1 私聊` : '发起 1对1 专属私聊';
  $('new-dm-subtitle').textContent = proj
    ? '与项目群聊并行共存，自动继承项目章程、目录所有权与里程碑；私聊中 TA 仍可后台呼叫其他成员并传话'
    : '消息默认直达所选成员，同群其他成员保持待命，TA 需要时可随时后台呼叫对方并传话';
  $('new-dm-custom-title').value = '';

  const rolesMap = new Map((proj?.roles || []).map((r) => [r.agent_id, r]));
  const baseAgents = state.room?.participants?.length
    ? state.room.participants
    : [
        { agent_id: 'claude', priority_rank: 1, enabled: true, role_hint: '主控' },
        { agent_id: 'codex', priority_rank: 2, enabled: true, role_hint: '主力程序员' },
        { agent_id: 'agy', priority_rank: 3, enabled: true, role_hint: '协作' },
        { agent_id: 'copilot', priority_rank: 4, enabled: false, role_hint: '可选协作' },
        { agent_id: 'dsh', priority_rank: 5, enabled: false, role_hint: '可选协作' },
      ];

  $('new-dm-agent-list').innerHTML = baseAgents.map((p) => {
    const aid = p.agent_id;
    const mk = modelKey(aid);
    const pr = rolesMap.get(aid);
    const rank = pr?.priority_rank ?? p.priority_rank ?? 50;
    const roleTitle = pr?.role_title || shortRoleBadge(p.role_hint, rank);
    const own = pr?.ownership_paths ? ` · 目录: ${pr.ownership_paths}` : '';
    const sub = `${roleTitle}${own}${pr?.responsibilities ? ` · ${pr.responsibilities}` : ''}`;
    return `
      <button type="button" class="dm-agent-card" data-pick-dm-agent="${esc(aid)}">
        <div class="dm-agent-card-left">
          <div class="mini-avatar av-${mk}">${avatarGlyph(mk)}</div>
          <div class="dm-agent-meta">
            <div class="dm-agent-title">
              <span class="who-${mk}">@${esc(aid)}</span>
              <span class="role-badge">#${rank} ${esc(roleTitle)}</span>
            </div>
            <div class="dm-agent-sub" title="${esc(sub)}">${esc(sub)}</div>
          </div>
        </div>
        <span class="muted" style="font-size:11.5px;flex-shrink:0;">发起私聊 →</span>
      </button>
    `;
  }).join('');

  $('new-dm-modal').classList.remove('hidden');
}

async function triggerManualSynthesisNow() {
  if (!state.currentRoomId) return;
  if (isRoomGenerating()) {
    toast('当前有成员正在回复中，请稍候或先停止');
    return;
  }
  const input = $('chat-input');
  const note = input.value.trim();
  if (note) {
    input.value = '';
    saveCurrentDraft();
    syncMentionToolbar();
    autoResizeInput();
  }
  try {
    const res = await api(`/api/rooms/${state.currentRoomId}/synthesize`, {
      method: 'POST',
      body: JSON.stringify({ note }),
    });
    if (res.user_message) {
      state.messages.push(res.user_message);
      state.lastRenderSig = '';
      renderMessages();
    }
    for (const lt of (res.live_turns || [])) {
      state.liveTurns.set(lt.task_id, { ...lt, started_ms: Date.parse(lt.started_at || '') || Date.now() });
    }
    state.activeRounds.push({ round_id: res.round_id, hops_used: 1, max_hops: 1 });
    state.chatAutoFollow = true;
    renderLiveTurns();
    scrollTimelineToBottom(false);
  } catch (err) {
    toast(`汇总失败: ${err.message}`, 'err');
  }
}

/* ---------------- VIEW 2: Local Ecology, Standalone Pricing, CLI Updater & Unified Skill Matrix ---------------- */
async function loadUnifiedSkills() {
  try {
    state.unifiedSkills = await api('/api/skills/unified');
    if (state.view === 'ecology') renderUnifiedSkillHub();
  } catch { /* ignore */ }
}

async function checkCliUpdatesNow() {
  if (state.cliChecking) return;
  state.cliChecking = true;
  const btn = $('btn-eco-check-updates');
  if (btn) { btn.disabled = true; btn.textContent = '检查更新中...'; }
  try {
    state.cliUpdates = await api('/api/cli/check-updates', { method: 'POST', body: '{}' });
    renderEcologyView();
    const ups = Object.values(state.cliUpdates?.agents || {}).filter((a) => a.has_update);
    toast(ups.length > 0 ? `发现 ${ups.length} 个 CLI 有新版本可更新` : '本机已检 CLI 均为最新或已就绪');
  } catch (err) {
    toast(`检查更新失败: ${err.message}`, 'err');
  } finally {
    state.cliChecking = false;
    if (btn) { btn.disabled = false; btn.textContent = '检查 CLI 更新'; }
  }
}

async function runCliUpdate(agentId) {
  if (state.cliUpdatingId) return;
  state.cliUpdatingId = agentId;
  renderEcologyView();
  toast(`正在更新 @${agentId}，可能需要 10~60 秒，请稍候...`);
  try {
    const res = await api('/api/cli/update', {
      method: 'POST',
      body: JSON.stringify({ agent_id: agentId }),
    });
    if (res.discovery) {
      state.discovery = res.discovery;
      state.extensions = res.discovery.extensions || {};
    }
    const verSuffix = res.detected_version ? ` (v${res.detected_version})` : '';
    if (res.already_latest) {
      toast(`@${agentId} 已是最新版本${verSuffix}`);
    } else {
      toast(`@${agentId} 更新完成${verSuffix} (${(res.duration_ms / 1000).toFixed(1)}s)`);
    }
    await loadHealthAndDiscovery(false);
    await checkCliUpdatesNow();
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    state.cliUpdatingId = null;
    renderEcologyView();
  }
}

function openNewSkillModal() {
  $('new-skill-slug').value = '';
  $('new-skill-name').value = '';
  $('new-skill-desc').value = '';
  $('new-skill-body').value = '';
  for (const id of ['claude', 'codex', 'agy', 'copilot', 'dsh']) {
    const el = $(`new-skill-tgt-${id}`);
    if (el) el.checked = true;
  }
  $('new-skill-modal').classList.remove('hidden');
  $('new-skill-slug').focus();
}

function renderUnifiedSkillHub() {
  const box = $('eco-skill-hub');
  if (!box) return;
  const data = state.unifiedSkills;
  if (!data) {
    box.innerHTML = '';
    return;
  }
  const skillAgents = Array.isArray(data.agents) && data.agents.length > 0
    ? data.agents
    : ['claude', 'codex', 'agy', 'copilot', 'dsh'];
  const skills = data.skills || [];
  const rowsHtml = skills.map((s) => {
    const allSynced = skillAgents.every((a) => Boolean(s.installed?.[a]));
    const renderCell = (aid) => {
      const on = Boolean(s.installed?.[aid]);
      return `
        <td>
          <button type="button" class="skill-toggle-btn ${on ? 'on' : ''}"
            data-toggle-skill-slug="${esc(s.slug)}"
            data-toggle-skill-agent="${esc(aid)}"
            data-toggle-skill-next="${on ? 'false' : 'true'}"
            title="${on ? `点击从 @${aid} 移除此 Skill` : `点击同步此 Skill 到 @${aid}`}">
            ${on ? '✓ 已装' : '+ 同步'}
          </button>
        </td>
      `;
    };
    return `
      <tr>
        <td>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <strong style="font-family:var(--mono);font-size:12px;">/${esc(s.slug)}</strong>
          </div>
          <div class="muted" style="font-size:11px;margin-top:2px;">${esc(s.description || s.name || '')}</div>
        </td>
        ${skillAgents.map((aid) => renderCell(aid)).join('')}
        <td style="white-space:nowrap;">
          ${allSynced
            ? '<span class="muted">已 5 端对齐</span>'
            : `<button type="button" class="btn-secondary" style="height:24px;padding:0 9px;font-size:11px;" data-sync-all-skill="${esc(s.slug)}">一键同步 5 端</button>`}
        </td>
      </tr>
    `;
  }).join('') || `<tr><td colspan="${skillAgents.length + 2}" class="muted" style="text-align:center;padding:14px;">尚未发现本机 Skill，点击右上角即可新建并同步到 5 大 CLI</td></tr>`;

  box.innerHTML = `
    <div class="skill-matrix-wrap">
      <div class="skill-matrix-head">
        <div>
          <div style="font-weight:600;font-size:13.5px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <span>统一 Skill 管理与跨 Agent 同步</span>
            <span class="pill">${skills.length} 项跨端 Skill</span>
          </div>
          <div class="muted" style="margin-top:2px;">直接管理本机 ~/.claude/skills · ~/.codex/skills · ~/.gemini/config/skills · ~/.copilot/skills · ~/.dsh/skills，一键 5 端对齐</div>
        </div>
        <button type="button" class="btn-primary-flat" style="height:28px;" data-open-new-skill="true">+ 新建跨 Agent Skill</button>
      </div>
      <table class="skill-matrix-table">
        <thead>
          <tr>
            <th>Skill 标识与说明</th>
            ${skillAgents.map((aid) => `<th style="width:82px;">@${esc(aid)}</th>`).join('')}
            <th style="width:112px;">跨端同步</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  `;
}

function openCustomPricingModal() {
  const ov = state.discovery?.pricing?.overrides || { agent_multipliers: {}, custom_models: {} };
  for (const id of ['claude', 'codex', 'agy', 'copilot', 'dsh']) {
    const el = $(`cp-mult-${id}`);
    if (el) el.value = ov.agent_multipliers?.[id] ?? 1;
  }
  $('cp-model-id').value = '';
  renderCustomPricingList();
  $('custom-pricing-modal').classList.remove('hidden');
}

function renderCustomPricingList() {
  const listEl = $('custom-pricing-list');
  if (!listEl) return;
  const custom = state.discovery?.pricing?.overrides?.custom_models || {};
  const entries = Object.entries(custom);
  if (entries.length === 0) {
    const cnt = state.discovery?.pricing?.builtin_models_count || 62;
    listEl.innerHTML = `<div class="muted" style="padding:8px 2px;">暂无自定义覆盖（当前已内置 ${cnt} 项主流模型单价，有特殊模型或私渠再按需添加）</div>`;
    return;
  }
  listEl.innerHTML = entries.map(([mid, v]) => `
    <div class="role-row-card" style="padding:8px 11px;">
      <div class="row-between">
        <strong style="font-family:var(--mono);font-size:12px;">${esc(mid)}</strong>
        <button type="button" class="btn-ghost-xs" style="color:var(--err);" data-del-custom-model="${esc(mid)}">删除</button>
      </div>
      <div class="muted" style="font-family:var(--mono);font-size:11px;">
        入 $${v.input}/M · 出 $${v.output}/M · 缓存读 $${v.cache_read}/M · 缓存写 $${v.cache_write}/M
      </div>
    </div>
  `).join('');
}

function renderEcologyView() {
  const disc = state.discovery;
  if (!disc) return;
  const scannedTime = (disc.scanned_at || '').slice(11, 19);
  const builtinCount = disc.pricing?.builtin_models_count || 52;
  const customCount = disc.pricing?.custom_models_count || 0;
  const dsNow = disc.pricing?.deepseek_tier_now;
  const ov = disc.pricing?.overrides || { usd_to_cny: 7.2, display_currency: 'CNY', deepseek_time_pricing: true };
  $('eco-subtitle').textContent = `本机 (${disc.machine_host || 'Windows'}) 启动自动检索完成于 ${scannedTime}（${disc.duration_ms}ms）· 100% 独立运行，零外部依赖，换电脑即用`;

  const bannerHtml = `
    <div class="eco-pricing-banner">
      <div>
        <div style="font-weight:600;font-size:13px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <span>AgentHub 独立供应商与分时计费引擎</span>
          <span class="pill healthy">独立内置 ${builtinCount} 项主流模型${customCount > 0 ? ` + ${customCount} 项自定义` : ''}</span>
          ${dsNow ? `<span class="foot-tier ${dsNow.tier === 'off_peak' ? 'off-peak' : 'peak'}" title="${esc(dsNow.schedule)}">DeepSeek 当前: ${esc(dsNow.label)} (${esc(dsNow.bj_time)} CST)</span>` : ''}
        </div>
        <div class="muted" style="margin-top:3px;">完全独立直读各 CLI 原生配置（~/.claude/settings.json、~/.codex/config.toml）与本地定价库；DeepSeek 工作日 09:00-12:00 / 14:00-18:00 (CST) 原价，其余时段与周末/节假日 5 折半价。</div>
      </div>
      <div class="pricing-inline-form">
        <label class="check-row" style="font-size:11.5px;">
          <input id="eco-ds-tier-chk" type="checkbox" ${ov.deepseek_time_pricing !== false ? 'checked' : ''} />
          <span>DeepSeek 分时半价</span>
        </label>
        <label>币种
          <select id="eco-cur-select">
            <option value="CNY" ${ov.display_currency === 'CNY' ? 'selected' : ''}>¥ 人民币优先</option>
            <option value="USD" ${ov.display_currency === 'USD' ? 'selected' : ''}>$ 美元优先</option>
          </select>
        </label>
        <label>汇率 1$=¥
          <input id="eco-fx-input" type="number" step="0.05" min="1" max="20" value="${esc(ov.usd_to_cny)}" style="width:62px;" />
        </label>
        <button type="button" class="btn-secondary" style="height:26px;padding:0 10px;" data-open-custom-pricing="true">自定义单价</button>
        <button type="button" class="btn-secondary" style="height:26px;padding:0 10px;" data-save-pricing="true">保存计费</button>
      </div>
    </div>
  `;

  const order = ['claude', 'codex', 'agy', 'copilot', 'dsh'];
  const titles = {
    claude: 'Claude Code · #1 主控',
    codex: 'Codex CLI · #2 主力',
    agy: 'Antigravity · #3 协作',
    copilot: 'GitHub Copilot · 可选 #4',
    dsh: 'DeepSeek Harness · 可选 #5',
  };
  $('eco-agents-grid').innerHTML = bannerHtml + order
    .map((id) => {
      const a = disc.agents?.[id];
      const prov = a?.provider || disc.providers?.[id];
      const ext = disc.extensions?.[id] || { skills: [], plugins: [], mcp_servers: [] };
      const upd = state.cliUpdates?.agents?.[id] || null;
      const isUpdating = state.cliUpdatingId === id;
      const mk = modelKey(id);
      const ok = Boolean(a?.available);
      const runtimeCmdLabel = a?.resolved_command
        ? `${a.resolved_command}${a.resolved_args?.length ? ` ${a.resolved_args.join(' ')}` : ''}`
        : (a?.probe_detail || '未在本机 PATH / 包管理器 / 默认目录检测到该 CLI');
      const binLabel = a?.resolved_entry_path || runtimeCmdLabel;
      const binTooltip = a?.resolved_entry_path
        ? `CLI 入口: ${a.resolved_entry_path}\n直连运行（免 cmd.exe 转义）: ${runtimeCmdLabel}`
        : runtimeCmdLabel;
      const pr = prov?.pricing;
      const tier = prov?.time_tier;
      const priceSrcTag = pr?.source === 'agenthub-builtin' ? '独立内置'
        : pr?.source === 'user-override' ? '自定义覆盖' : '';
      const priceText = pr
        ? (tier
            ? `当前(${tier.label}): 入 ¥${pr.effective_input_per_m_cny} ($${pr.effective_input_per_m_usd}) · 出 ¥${pr.effective_output_per_m_cny} ($${pr.effective_output_per_m_usd}) · 缓存 ¥${pr.effective_cache_read_per_m_cny} /M`
            : `入 ¥${pr.input_per_m_cny} ($${pr.input_per_m_usd}) · 出 ¥${pr.output_per_m_cny} ($${pr.output_per_m_usd}) · 缓存 ¥${pr.cache_read_per_m_cny} /M`)
        : '官方订阅或未匹配单价';
      const updBadgeHtml = upd
        ? (upd.has_update
            ? `<span class="cli-upd-badge">可更新 → v${esc(upd.latest_version)}</span>`
            : upd.latest_version
              ? `<span class="cli-upd-badge ok">最新 v${esc(upd.latest_version)}</span>`
              : upd.check_error
                ? `<span class="muted">检查失败: ${esc(upd.check_error)}</span>`
                : upd.note
                  ? `<span class="muted">${esc(upd.note)}</span>`
                  : '')
        : '';
      const showPrimaryUpdateBtn = ok && upd && upd.can_auto_update && (upd.has_update || (id === 'agy' && !upd.latest_version));
      const updateBtnLabel = isUpdating
        ? '更新中...'
        : (upd?.has_update ? '立即更新' : '检查并更新');
      const showAgyRecheckLink = ok && id === 'agy' && upd && upd.can_auto_update && Boolean(upd.latest_version) && !upd.has_update;
      const balInfo = state.accountBalances?.by_agent?.[id];
      let ecoBalHtml = '';
      if (id === 'agy' && balInfo?.ok && balInfo.summary) {
        const s = balInfo.summary;
        const wk = s.gemini_weekly_pct;
        const h5 = s.gemini_5h_pct;
        const cls = wk !== null && wk < 20 ? 'err' : (wk !== null && wk < 50 ? 'warn' : '');
        ecoBalHtml = `<div style="margin-top:2px;"><span class="eco-bal-pill ${cls}">Gemini 周余 ${wk !== null ? `${Math.round(wk)}%` : '--'} · 5h余 ${h5 !== null ? `${Math.round(h5)}%` : '--'}${s.third_party_weekly_pct !== null ? ` · 第三方 ${Math.round(s.third_party_weekly_pct)}%` : ''}</span></div>`;
      } else if (id === 'copilot' && balInfo?.ok && balInfo.summary) {
        const s = balInfo.summary;
        const pct = s.premium_remaining_pct;
        const cls = pct !== null && pct < 20 ? 'err' : (pct !== null && pct < 50 ? 'warn' : '');
        const cntTxt = s.premium_entitlement ? ` (${s.premium_remaining}/${s.premium_entitlement})` : '';
        ecoBalHtml = `<div style="margin-top:2px;"><span class="eco-bal-pill ${cls}">高级请求余 ${pct !== null ? `${pct}%` : '--'}${cntTxt}</span></div>`;
      } else if (balInfo?.billing_mode === 'subscription' || balInfo?.billing_mode === 'coding_plan') {
        const b5 = balInfo.subscription_limits?.buckets?.find((x) => x.window === '5h');
        const bwk = balInfo.subscription_limits?.buckets?.find((x) => x.window === 'weekly');
        const subText = (b5 || bwk)
          ? `套餐额度 ${bwk ? `周余 ${Math.round(bwk.remaining_pct)}%` : ''}${b5 && bwk ? ' · ' : ''}${b5 ? `5h余 ${Math.round(b5.remaining_pct)}%` : ''}`
          : '官方订阅账号 (OAuth 已登录)';
        ecoBalHtml = `<div style="margin-top:2px;"><span class="eco-bal-pill">${esc(subText)}</span></div>`;
      } else if (balInfo?.billing_mode === 'local_free') {
        ecoBalHtml = `<div style="margin-top:2px;"><span class="eco-bal-pill">本地免费模型 · ¥0</span></div>`;
      } else if (balInfo?.ok && Number.isFinite(balInfo.total_balance)) {
        const sym = balInfo.currency === 'USD' ? '$' : '¥';
        const cls = !balInfo.is_available || balInfo.total_balance <= 0 ? 'err' : (balInfo.total_balance < 5 ? 'warn' : '');
        const lifeTxt = Number.isFinite(balInfo.lifetime_cost) ? ` · 累计 ¥${Number(balInfo.lifetime_cost).toFixed(1)}` : '';
        ecoBalHtml = `<div style="margin-top:2px;"><span class="eco-bal-pill ${cls}">账户余额 ${sym}${Number(balInfo.total_balance).toFixed(2)}${lifeTxt}</span></div>`;
      }
      const isVerUnavailable = Boolean(a?.installed && !ok && a?.status_badge === '版本不可用');
      const statusPillCls = ok ? 'healthy' : (isVerUnavailable ? 'input-required' : 'unhealthy');
      const statusPillText = ok
        ? `可用 · ${a.probe_ms}ms`
        : (isVerUnavailable ? '版本不可用' : '未安装');
      const unavailableBannerHtml = isVerUnavailable
        ? `<div class="eco-unavail-note">${esc(a.unavailable_reason || '当前版本暂不可用，请等待 dsh 官方更新')}</div>`
        : '';
      return `
        <div class="eco-agent-card ${isVerUnavailable ? 'is-muted-card' : ''}">
          <div class="eco-agent-top">
            <div class="eco-agent-id">
              <div class="mini-avatar av-${mk}">${avatarGlyph(mk)}</div>
              <div>
                <div style="font-weight:600;font-size:13px;">${esc(titles[id] || id)}</div>
                <div class="muted">${a?.detected_version ? `v${esc(a.detected_version)}` : '未检测'} · 命中: ${esc(a?.resolved_from || 'not-found')}</div>
              </div>
            </div>
            <span class="pill ${statusPillCls}">${esc(statusPillText)}</span>
          </div>
          ${unavailableBannerHtml}
          ${updBadgeHtml ? `<div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">${updBadgeHtml}${showPrimaryUpdateBtn ? `<button type="button" class="btn-secondary" style="height:22px;padding:0 8px;font-size:11px;" ${isUpdating ? 'disabled' : ''} data-update-cli="${esc(id)}">${updateBtnLabel}</button>` : (showAgyRecheckLink ? `<button type="button" class="link-btn" ${isUpdating ? 'disabled' : ''} data-update-cli="${esc(id)}" title="再次运行 agy update 复查最新发行版">${isUpdating ? '检查中...' : '复查'}</button>` : '')}</div>` : ''}
          ${prov ? `
            <div class="eco-provider-box">
              <div class="eco-provider-top">
                <span class="prov-badge"><span class="prov-dot" style="background:${esc(prov.color || '#2563eb')};"></span>${esc(prov.provider_name)}</span>
                <span class="mono-ellipsis muted" title="${esc(prov.base_url || '')}">${esc(prov.actual_model || '')}${priceSrcTag ? ` · ${priceSrcTag}` : ''}</span>
              </div>
              <div class="mono-ellipsis muted" style="font-size:10.5px;" title="${esc(prov.base_url || '')}">${esc(prov.base_url || '')}</div>
              <div class="muted" style="font-size:10.5px;">${esc(priceText)}</div>
              ${ecoBalHtml}
            </div>
          ` : ''}
          <div class="eco-path" title="${esc(binTooltip)}">${esc(binLabel)}</div>
          <div class="eco-meta-row">
            <span>${ext.skills.length} Skills · ${ext.plugins.length} 插件 · ${ext.mcp_servers.length} MCP</span>
            <div style="display:flex;gap:8px;">
              <button type="button" class="link-btn" data-set-cli-path="${esc(id)}" title="当 CLI 装在非标准目录或多版本共存时，手动指定可执行文件路径">${disc.cli_overrides?.[id] ? '自定义路径(已设)' : '自定义路径'}</button>
              ${ok ? `<button type="button" class="link-btn" data-go-chat="@${esc(id)} ">去群聊呼叫</button>` : ''}
            </div>
          </div>
        </div>
      `;
    })
    .join('') + (() => {
      const others = disc.other_local_tools || [];
      if (others.length === 0) return '';
      return `
        <div class="other-tools-panel" style="grid-column:1 / -1;">
          <div class="row-between" style="flex-wrap:wrap;gap:6px;">
            <div>
              <strong style="font-size:12.5px;">本机已安装的其他 AI 工具 / CLI（${others.length}）</strong>
              <span class="muted" style="margin-left:8px;">已校验真实可执行程序或扩展（自动过滤卸载残留的空壳目录；点击可在资源管理器中定位）</span>
            </div>
            <span class="pill">真实可执行校验</span>
          </div>
          <div class="other-tools-grid">
            ${others.map((t) => {
              const tip = [
                t.version && `版本: v${t.version}`,
                t.cli_path && `CLI: ${t.cli_path}`,
                t.app_exe && `主程序: ${t.app_exe}`,
                t.ext_dir && `扩展目录: ${t.ext_dir}`,
              ].filter(Boolean).join('\n');
              const revealTarget = t.app_exe || t.cli_path || t.ext_dir || '';
              return `
                <div class="other-tool-chip" ${revealTarget ? `data-reveal-tool-path="${esc(revealTarget)}" style="cursor:pointer;"` : ''} title="${esc(tip)}">
                  <strong>${esc(t.name)}${t.version ? ` <span class="muted" style="font-weight:400;font-size:10.5px;">v${esc(t.version)}</span>` : ''}</strong>
                  <span class="tool-badge">${esc(t.status_label || (t.has_cli ? 'CLI 可用' : t.kind))}</span>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      `;
    })();

  renderUnifiedSkillHub();

  const q = state.ecoSearch.trim().toLowerCase();
  const visibleIds = state.ecoFilter === 'all' ? order : [state.ecoFilter];
  $('eco-extensions-list').innerHTML = visibleIds
    .map((id) => {
      const ext = disc.extensions?.[id];
      if (!ext) return '';
      const mk = modelKey(id);
      const skills = (ext.skills || []).filter(
        (s) => !q || s.slug.toLowerCase().includes(q) || (s.description || '').toLowerCase().includes(q)
      );
      const plugins = (ext.plugins || []).filter((p) => !q || p.toLowerCase().includes(q));
      const mcps = (ext.mcp_servers || []).filter((m) => !q || m.toLowerCase().includes(q));

      return `
        <div class="eco-panel">
          <div class="eco-panel-head">
            <div>
              <strong class="who-${mk}" style="font-size:13.5px;">@${esc(id)} 原生生态</strong>
              <span class="muted" style="margin-left:8px;">${esc(ext.mode || '')}</span>
            </div>
            <span class="pill healthy">已自动对齐</span>
          </div>
          <div class="section-label">Skills (${skills.length})</div>
          <div class="skill-grid" style="margin-bottom:14px;">
            ${skills.map((s) => `
              <div class="skill-card">
                <div class="skill-card-top">
                  <span class="skill-slug">/${esc(s.slug)}</span>
                  <button type="button" class="skill-use-btn" data-use-skill-agent="${esc(id)}" data-use-skill-slug="${esc(s.slug)}">使用</button>
                </div>
                <div class="muted" style="font-size:11px;line-height:1.4;">${esc(s.description || '')}</div>
                <div class="muted" style="font-size:10px;margin-top:auto;">来源: ${esc(s.source)}</div>
              </div>
            `).join('') || '<div class="muted">无匹配 Skill</div>'}
          </div>
          <div class="section-label">已安装插件 (${plugins.length})</div>
          <div class="tag-wrap" style="margin-bottom:12px;">
            ${plugins.map((p) => `<span class="flat-tag">${esc(p)}</span>`).join('') || '<span class="muted">无</span>'}
          </div>
          <div class="section-label">MCP 服务 (${mcps.length})</div>
          <div class="tag-wrap">
            ${mcps.map((m) => `<span class="flat-tag mcp">${esc(m)}</span>`).join('') || '<span class="muted">无</span>'}
          </div>
        </div>
      `;
    })
    .join('');
}

function renderSkillPopover() {
  const q = ($('skill-pop-search')?.value || '').trim().toLowerCase();
  const rows = [];
  for (const [agentId, info] of Object.entries(state.extensions || {})) {
    for (const s of (info.skills || [])) {
      if (q && !s.slug.toLowerCase().includes(q) && !(s.description || '').toLowerCase().includes(q) && !agentId.includes(q)) continue;
      rows.push({ agentId, ...s });
    }
  }
  $('skill-pop-list').innerHTML = rows.slice(0, 40)
    .map((r) => `
      <button type="button" class="pop-item" data-pick-skill-agent="${esc(r.agentId)}" data-pick-skill-slug="${esc(r.slug)}">
        <div class="pop-item-top">
          <span>/${esc(r.slug)}</span>
          <span class="who-${modelKey(r.agentId)}" style="font-size:11px;">@${esc(r.agentId)}</span>
        </div>
        <div class="pop-item-desc">${esc(r.description || r.source)}</div>
      </button>
    `)
    .join('') || '<div class="muted" style="padding:12px;text-align:center;">未找到匹配技能</div>';
}

/* ---------------- VIEW 3 & Drawer Ops ---------------- */
async function loadOpsData() {
  const [tasksData, artsData, aprData, patchesData, statsData, auditData] = await Promise.all([
    api('/api/tasks?limit=40'),
    api('/api/artifacts'),
    api('/api/approvals?status=pending'),
    api('/api/patches'),
    api('/api/stats'),
    api('/api/audit?limit=40'),
  ]);

  const tasks = tasksData.tasks || [];
  const arts = artsData.artifacts || [];
  const approvals = aprData.approvals || [];
  const patches = patchesData.patches || [];
  const pendingPatches = patches.filter((p) => p.status === 'pending_approval');
  const appliedPatches = patches.filter((p) => p.status === 'applied');
  const inputTasks = tasks.filter((t) => t.status === 'input-required');
  const totalInbox = approvals.length + pendingPatches.length + inputTasks.length;

  $('inbox-badge').textContent = String(totalInbox);
  $('inbox-badge').classList.toggle('hidden', totalInbox === 0);
  $('rail-inbox-dot').classList.toggle('hidden', totalInbox === 0);

  $('drawer-dag').innerHTML = tasks.slice(0, 14)
    .map((t) => `
      <div class="ops-card" style="padding:8px 10px;">
        <div class="row-between">
          <strong style="font-size:12px;">@${esc(t.assigned_agent_id)}</strong>
          <span class="pill ${esc(t.status)}">${esc(t.status)}</span>
        </div>
        <div class="muted" style="font-size:11px;margin-top:3px;">${esc((t.call_chain || []).join(' → '))}</div>
      </div>
    `)
    .join('') || '<div class="muted">暂无调用链</div>';

  $('drawer-artifacts').innerHTML = arts.slice(0, 14)
    .map((a) => `
      <div class="ops-card" style="padding:8px 10px;cursor:pointer;" data-open-artifact="${esc(a.artifact_id)}">
        <div class="row-between">
          <strong style="font-size:12px;">${esc(a.name)}</strong>
          <span class="muted">${formatBytes(a.byte_size)}</span>
        </div>
        <div class="muted" style="font-size:10.5px;">@${esc(a.producer_agent_id)}</div>
      </div>
    `)
    .join('') || '<div class="muted">暂无工件</div>';

  $('ops-inbox').innerHTML = [
    ...pendingPatches.map((p) => `
      <div class="ops-card">
        <div class="row-between">
          <strong>[L2 补丁写盘] ${esc(p.patch_app_id)}</strong>
          <span class="pill waiting-approval">待审批</span>
        </div>
        <div class="muted" style="margin:6px 0;">目标文件: ${esc(p.target_files.map((f) => f.rel_path).join(', '))}</div>
        <div style="display:flex;gap:8px;">
          <button type="button" class="btn-ok" data-decide-patch="${esc(p.patch_app_id)}" data-decision="approved">批准写入</button>
          <button type="button" class="btn-err" data-decide-patch="${esc(p.patch_app_id)}" data-decision="rejected">拒绝</button>
        </div>
      </div>
    `),
    ...approvals.map((ap) => `
      <div class="ops-card">
        <div class="row-between">
          <strong>[高危审批] ${esc(ap.approval_id)}</strong>
          <span class="pill waiting-approval">${esc(ap.danger_level)}</span>
        </div>
        <div style="margin:6px 0;">${esc(ap.action_summary)}</div>
        <div style="display:flex;gap:8px;">
          <button type="button" class="btn-ok" data-decide-approval="${esc(ap.approval_id)}" data-decision="approved">批准</button>
          <button type="button" class="btn-err" data-decide-approval="${esc(ap.approval_id)}" data-decision="rejected">拒绝</button>
        </div>
      </div>
    `),
    ...inputTasks.map((t) => `
      <div class="ops-card">
        <div class="row-between">
          <strong>[等待补参] @${esc(t.assigned_agent_id)}</strong>
          <span class="pill input-required">input-required</span>
        </div>
        <div style="margin:6px 0;">${esc(t.checkpoint_json?.question || '请补充信息')}</div>
        <div class="input-row">
          <input id="inp-${esc(t.task_id)}" type="text" placeholder="输入补充说明..." />
          <button type="button" class="btn-primary-flat" data-supply-ops="${esc(t.task_id)}">继续执行</button>
        </div>
      </div>
    `),
    ...appliedPatches.slice(0, 10).map((p) => `
      <div class="ops-card">
        <div class="row-between">
          <strong>[已应用补丁] ${esc(p.patch_app_id.slice(-10))}</strong>
          <button type="button" class="btn-err" data-rollback-patch="${esc(p.patch_app_id)}">一键回滚</button>
        </div>
        <div class="muted" style="margin-top:4px;">${esc(p.target_files.map((f) => f.rel_path).join(', '))}</div>
      </div>
    `),
  ].join('') || '<div class="muted">暂无待审批项。写盘补丁与高危确认也会直接出现在对应对话流中。</div>';

  $('ops-dag').innerHTML = tasks
    .map((t) => `
      <div class="ops-card">
        <div class="row-between">
          <strong>@${esc(t.assigned_agent_id)} · ${esc(t.task_id)}</strong>
          <span class="pill ${esc(t.status)}">${esc(t.status)}</span>
        </div>
        <div class="muted" style="margin:4px 0;font-family:var(--mono);font-size:11px;">${esc((t.call_chain || []).join(' → '))}</div>
        <div>${esc(t.goal.slice(0, 140))}</div>
      </div>
    `)
    .join('') || '<div class="muted">暂无调用链记录</div>';

  $('ops-artifacts').innerHTML = arts
    .map((a) => `
      <div class="ops-card" style="cursor:pointer;" data-open-artifact="${esc(a.artifact_id)}">
        <div class="row-between">
          <strong>${esc(a.name)}</strong>
          <span class="pill">${formatBytes(a.byte_size)}</span>
        </div>
        <div class="muted" style="margin-top:4px;">@${esc(a.producer_agent_id)} · SHA-256 ${esc(a.sha256.slice(0, 16))}...</div>
      </div>
    `)
    .join('') || '<div class="muted">暂无工件</div>';

  state.lastStatsData = statsData;
  renderOpsStats();

  $('audit-view').innerHTML = (auditData.audit_logs || [])
    .map((a) => `<div class="log-row">[${esc(a.created_at.slice(11, 19))}] <strong>${esc(a.decision.toUpperCase())}</strong> ${esc(a.actor_id)} ${esc(a.action)}: ${esc(a.reason)}</div>`)
    .join('') || '<div class="muted">暂无审计记录</div>';

  if (state.view === 'ops' && state.opsTab === 'system') {
    await loadSystemDiagnostics();
  }
  if (state.view === 'spend') {
    renderOpsStats();
  }
}

async function loadAccountBalances(force = false, quiet = true) {
  try {
    const data = force
      ? await api('/api/accounts/balances/refresh', { method: 'POST', body: '{}' })
      : await api('/api/accounts/balances');
    state.accountBalances = data;

    // Update bottom status bar & sidebar spend pill with live balance + Agy + Copilot quota
    const balBtn = $('status-balance-btn');
    const sbPill = $('sb-spend-pill');
    const okApi = (data.api_accounts || []).find((a) => a.ok && Number.isFinite(a.total_balance));
    const agySum = data.agy_quota?.ok ? data.agy_quota.summary : null;
    const copSum = data.copilot_quota?.ok ? data.copilot_quota.summary : null;

    const parts = [];
    const tipParts = [];
    if (okApi) {
      const sym = okApi.currency === 'USD' ? '$' : '¥';
      const val = Number(okApi.total_balance).toFixed(2);
      parts.push(`余额 ${sym}${val}`);
      tipParts.push(`${okApi.provider_name} 余额 ${sym}${val} (充值 ${sym}${Number(okApi.topped_up_balance || 0).toFixed(2)} · 赠送 ${sym}${Number(okApi.granted_balance || 0).toFixed(2)})`);
      if (sbPill) sbPill.textContent = `${sym}${val}`;
    }
    if (agySum && (agySum.gemini_weekly_pct !== null || agySum.gemini_5h_pct !== null)) {
      const wk = agySum.gemini_weekly_pct !== null ? `${Math.round(agySum.gemini_weekly_pct)}%` : '--';
      const h5 = agySum.gemini_5h_pct !== null ? `${Math.round(agySum.gemini_5h_pct)}%` : '--';
      parts.push(`Agy ${wk}/${h5}`);
      tipParts.push(`Agy Gemini 周余 ${wk}${agySum.gemini_weekly_reset ? ` (${agySum.gemini_weekly_reset})` : ''} · 5小时余 ${h5}${agySum.gemini_5h_reset ? ` (${agySum.gemini_5h_reset})` : ''}`);
    }
    if (copSum && copSum.premium_remaining_pct !== null) {
      const cp = `${Math.round(copSum.premium_remaining_pct)}%`;
      parts.push(`Copilot ${cp}`);
      tipParts.push(`GitHub Copilot 高级请求余 ${copSum.premium_remaining_pct}%${copSum.premium_entitlement ? ` (${copSum.premium_remaining}/${copSum.premium_entitlement})` : ''}${copSum.reset_in ? ` · ${copSum.reset_in}` : ''}`);
    }
    if (balBtn) {
      balBtn.textContent = parts.length > 0 ? parts.join(' · ') : '余额未查询';
      balBtn.title = tipParts.length > 0 ? `${tipParts.join(' | ')} · 点击查看账户余额与额度` : '点击查看账户余额、Copilot 与 Agy 额度';
    }

    if (state.view === 'spend') renderAccountBalancesPanel();
    if (state.view === 'ecology') renderEcologyView();
  } catch (err) {
    if (!quiet) toast(`查询账户余额失败: ${err.message}`, 'err');
  }
}

function renderAccountBalancesPanel() {
  const el = $('spend-balances-panel');
  if (!el) return;
  const data = state.accountBalances;
  if (!data) {
    el.innerHTML = '<div class="balance-card muted">正在查询本机全部 CLI 的账户余额与实时额度...</div>';
    return;
  }

  const cards = [];

  // 1. API Account Balance / DSH Platform Account / Coding Plan / Subscription / Local Free Cards
  for (const acc of (data.api_accounts || [])) {
    const agentsText = (acc.agents || []).map((x) => `@${x}`).join(' · ');
    if (acc.billing_mode === 'subscription' || acc.billing_mode === 'coding_plan') {
      const limBuckets = acc.subscription_limits?.buckets || [];
      const barsHtml = limBuckets.map((b) => {
        const pct = b.remaining_pct ?? 0;
        const cls = pct >= 50 ? 'hi' : (pct >= 20 ? 'mid' : 'lo');
        return `
          <div class="quota-bucket-row">
            <div class="quota-bucket-head">
              <span>${esc(b.name)}</span>
              <span>${b.reset_in ? `<span class="muted" style="margin-right:6px;">${esc(b.reset_in)}</span>` : ''}<span class="quota-pct ${cls}">${pct}%</span></span>
            </div>
            <div class="quota-bar-track"><div class="quota-bar-fill ${cls}" style="width:${Math.max(0, Math.min(100, pct))}%;"></div></div>
          </div>
        `;
      }).join('');
      cards.push(`
        <div class="balance-card">
          <div class="row-between">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <span class="prov-badge"><span class="prov-dot" style="background:${esc(acc.color || '#047857')};"></span>${esc(acc.provider_name)}</span>
              <span class="muted">${esc(agentsText)}</span>
            </div>
            <span class="pill healthy">${acc.billing_mode === 'coding_plan' ? '编程套餐额度' : '官方订阅制'}</span>
          </div>
          ${barsHtml || '<div class="muted" style="line-height:1.6;">已通过官方 OAuth 登录，费用计入订阅等效估值（不计入按量 API 支出）</div>'}
          <div class="muted" style="font-size:11px;margin-top:auto;">${esc(acc.note || '')}</div>
        </div>
      `);
    } else if (acc.billing_mode === 'local_free') {
      cards.push(`
        <div class="balance-card">
          <div class="row-between">
            <div style="display:flex;align-items:center;gap:8px;">
              <span class="prov-badge"><span class="prov-dot" style="background:${esc(acc.color || '#64748B')};"></span>${esc(acc.provider_name)}</span>
              <span class="muted">${esc(agentsText)}</span>
            </div>
            <span class="pill healthy">本地免费</span>
          </div>
          <div class="balance-big-val">¥0.00</div>
          <div class="muted" style="font-size:11px;margin-top:auto;">${esc(acc.note || '')}</div>
        </div>
      `);
    } else if (acc.ok) {
      const sym = acc.currency === 'USD' ? '$' : '¥';
      const totalStr = `${sym}${Number(acc.total_balance || 0).toFixed(2)}`;
      const topStr = `${sym}${Number(acc.topped_up_balance || 0).toFixed(2)}`;
      const grantStr = `${sym}${Number(acc.granted_balance || 0).toFixed(2)}`;
      const sharedNote = acc.agents?.length > 1
        ? (acc.key_count > 1 ? ` · 同账户 (${acc.key_count} Key)` : ' 共用账户')
        : '';
      const extraPills = [
        `<span class="flat-tag">充值余额 ${esc(topStr)}</span>`,
        `<span class="flat-tag">赠送余额 ${esc(grantStr)}</span>`,
        Number.isFinite(acc.lifetime_cost) ? `<span class="flat-tag">累计消耗 ${sym}${Number(acc.lifetime_cost).toFixed(2)}</span>` : '',
        Number.isFinite(acc.used_balance) ? `<span class="flat-tag">已用 ${sym}${Number(acc.used_balance).toFixed(2)}</span>` : '',
        acc.account_label ? `<span class="flat-tag">${esc(acc.account_label)}</span>` : `<span class="flat-tag">${esc(acc.currency || 'CNY')}</span>`,
      ].filter(Boolean).join('');
      cards.push(`
        <div class="balance-card">
          <div class="row-between">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <span class="prov-badge"><span class="prov-dot" style="background:${esc(acc.color || '#1d4ed8')};"></span>${esc(acc.provider_name)}</span>
              <span class="muted">${esc(agentsText)}${esc(sharedNote)}</span>
            </div>
            <span class="pill ${acc.is_available ? 'healthy' : 'unhealthy'}">${acc.is_available ? '账户正常' : '余额不足'}</span>
          </div>
          <div class="balance-big-val">${esc(totalStr)}</div>
          <div class="balance-sub-pills">${extraPills}</div>
          <div class="muted" style="font-size:11px;margin-top:auto;">${esc(acc.note || `官方接口实时查询 · ${acc.host || ''} · 密钥仅内存鉴权不落盘`)}</div>
        </div>
      `);
    } else {
      cards.push(`
        <div class="balance-card">
          <div class="row-between">
            <div style="display:flex;align-items:center;gap:8px;">
              <span class="prov-badge"><span class="prov-dot" style="background:${esc(acc.color || '#475569')};"></span>${esc(acc.provider_name)}</span>
              <span class="muted">${esc(agentsText)}</span>
            </div>
            <span class="pill">${acc.supported ? '查询失败' : '可配置直查'}</span>
          </div>
          <div class="muted" style="line-height:1.6;">${esc(acc.reason || '无法获取余额')}</div>
        </div>
      `);
    }
  }

  // 2. GitHub Copilot Live Quota Card (`gh api /copilot_internal/user`)
  const cop = data.copilot_quota;
  if (cop?.ok && Array.isArray(cop.buckets) && cop.buckets.length > 0) {
    const copBars = cop.buckets.map((b) => {
      const pct = b.remaining_pct !== null ? b.remaining_pct : 100;
      const cls = b.unlimited || pct >= 50 ? 'hi' : (pct >= 20 ? 'mid' : 'lo');
      return `
        <div class="quota-bucket-row">
          <div class="quota-bucket-head">
            <span>${esc(b.name)}</span>
            <span>
              ${b.reset_in ? `<span class="muted" style="margin-right:6px;">${esc(b.reset_in)}</span>` : ''}
              <span class="quota-pct ${cls}">${b.unlimited ? '∞' : `${pct.toFixed(pct % 1 === 0 ? 0 : 1)}%`}</span>
            </span>
          </div>
          <div class="quota-bar-track"><div class="quota-bar-fill ${cls}" style="width:${Math.max(0, Math.min(100, pct))}%;"></div></div>
        </div>
      `;
    }).join('');
    cards.push(`
      <div class="balance-card">
        <div class="row-between">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <span class="prov-badge"><span class="prov-dot" style="background:#0969DA;"></span>GitHub Copilot (@copilot)</span>
          </div>
          <span class="pill healthy">${esc(cop.plan_name || 'Copilot')} 实时额度</span>
        </div>
        ${copBars}
        <div class="muted" style="font-size:11px;margin-top:auto;">套餐: ${esc(cop.plan_label || 'GitHub Copilot')}${cop.reset_date ? ` · 下次重置 ${esc(cop.reset_date)}` : ''}</div>
      </div>
    `);
  } else if (cop && cop.installed) {
    cards.push(`
      <div class="balance-card">
        <div class="row-between">
          <span class="prov-badge"><span class="prov-dot" style="background:#0969DA;"></span>GitHub Copilot (@copilot)</span>
          <span class="pill">未获取</span>
        </div>
        <div class="muted" style="line-height:1.5;">${esc(cop.reason || '请先在终端运行 gh auth login')}</div>
      </div>
    `);
  }

  // 3. Antigravity (Agy) Live Quota Card via official `agy usage --json`
  const agy = data.agy_quota;
  if (agy?.ok && Array.isArray(agy.groups) && agy.groups.length > 0) {
    const groupsHtml = agy.groups.map((g) => {
      const gTitle = /gemini/i.test(g.name) ? 'Gemini 系列 (Neon / Carbon / Helium / Hydrogen)'
        : /claude|gpt/i.test(g.name) ? '第三方模型 (Claude / GPT)' : g.name;
      const bucketsHtml = (g.buckets || []).map((b) => {
        const pct = b.remaining_pct !== null ? b.remaining_pct : 0;
        const cls = pct >= 50 ? 'hi' : (pct >= 20 ? 'mid' : 'lo');
        const label = b.window === '5h' ? '5 小时额度剩余' : (b.window === 'weekly' ? '每周额度剩余' : b.name);
        return `
          <div class="quota-bucket-row" title="${esc(b.description || '')}">
            <div class="quota-bucket-head">
              <span>${esc(label)}</span>
              <span>
                ${b.reset_in ? `<span class="muted" style="margin-right:6px;">${esc(b.reset_in)}</span>` : ''}
                <span class="quota-pct ${cls}">${pct.toFixed(pct % 1 === 0 ? 0 : 1)}%</span>
              </span>
            </div>
            <div class="quota-bar-track"><div class="quota-bar-fill ${cls}" style="width:${Math.max(0, Math.min(100, pct))}%;"></div></div>
          </div>
        `;
      }).join('');
      return `
        <div class="quota-group-box">
          <div class="quota-group-title"><span>${esc(gTitle)}</span></div>
          ${bucketsHtml}
        </div>
      `;
    }).join('');

    cards.push(`
      <div class="balance-card">
        <div class="row-between">
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="prov-badge"><span class="prov-dot" style="background:#6d28d9;"></span>Antigravity (@agy) 额度</span>
          </div>
          <span class="pill healthy">官方 CLI 实时额度</span>
        </div>
        ${groupsHtml}
      </div>
    `);
  } else if (agy) {
    cards.push(`
      <div class="balance-card">
        <div class="row-between">
          <span class="prov-badge"><span class="prov-dot" style="background:#6d28d9;"></span>Antigravity (@agy) 额度</span>
          <span class="pill unhealthy">未获取</span>
        </div>
        <div class="muted">${esc(agy.reason || '暂无法获取 Agy 额度')}</div>
      </div>
    `);
  }

  el.classList.toggle('cols-3', cards.length === 3);
  el.innerHTML = cards.join('');
}

async function loadSpendLedger(quiet = false) {
  try {
    const daysParam = state.spendDays || '30';
    const ledger = await api(`/api/spend/ledger?days=${encodeURIComponent(daysParam)}`);
    state.spendLedger = ledger;
    const sbBtn = $('status-spend-btn');
    const sbPill = $('sb-spend-pill');
    if (ledger?.today) {
      const apiCny = Number(ledger.today.api_cost_cny || 0);
      const apiUsd = Number(ledger.today.api_cost_usd || 0);
      const subCny = Number(ledger.today.sub_equiv_cny || 0);
      const ds = ledger.deepseek_tier_now;
      const cur = state.discovery?.pricing?.overrides?.display_currency || 'CNY';
      const amtStr = cur === 'USD' ? `$${apiUsd.toFixed(3)}` : `¥${apiCny.toFixed(3)}`;
      if (sbBtn) {
        sbBtn.textContent = `今日API ${amtStr}${ds ? ` · ${ds.tier === 'off_peak' ? 'DS半价' : 'DS高峰'}` : ''}`;
        sbBtn.title = `今日实付 API 开销 ¥${apiCny.toFixed(4)} ($${apiUsd.toFixed(4)}) · ${ledger.today.api_requests || 0} 次请求${subCny > 0 ? ` | 订阅制(Agy等)等效估值 ¥${subCny.toFixed(2)}` : ''} · 点击查看完整账本`;
      }
      if (sbPill && !(state.accountBalances?.api_accounts || []).some((a) => a.ok)) {
        sbPill.textContent = cur === 'USD' ? `$${apiUsd.toFixed(2)}` : `¥${apiCny < 0.1 ? apiCny.toFixed(2) : apiCny.toFixed(1)}`;
      }
    }
    if (state.view === 'spend') renderOpsStats();
  } catch (err) {
    if (!quiet) toast(`加载实时开销失败: ${err.message}`, 'err');
  }
}

function renderOpsStats() {
  const el = $('ops-stats');
  if (!el) return;
  const statsData = state.lastStatsData || { usage_totals: {}, per_agent: [], total_handoffs: 0, total_failovers: 0 };
  const ut = statsData.usage_totals || {};
  const ledger = state.spendLedger;

  let ledgerHtml = '';
  if (ledger) {
    const td = ledger.today || {};
    const w7 = ledger.last_7d || {};
    const m30 = ledger.last_30d || {};
    const ds = ledger.deepseek_tier_now;
    const days = ledger.daily_7d || [];
    const hasApi7d = days.some((d) => Number(d.api_cost_cny || 0) > 0);
    const maxDay = Math.max(0.001, ...days.map((d) => Number(hasApi7d ? (d.api_cost_cny || 0) : (d.cost_cny || 0))));

    const curRange = String(state.spendDays || '30');
    const rangeLabel = curRange === 'all' ? '全部历史' : `近 ${curRange} 天`;

    ledgerHtml = `
      <div class="row-between" style="margin-bottom:10px;flex-wrap:wrap;gap:8px;">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <span class="pill healthy">独立直读 5 大 CLI 原生日志 + AgentHub 实时账本</span>
          ${ds ? `<span class="foot-tier ${ds.tier === 'off_peak' ? 'off-peak' : 'peak'}" title="${esc(ds.schedule)}">DeepSeek 当前: ${esc(ds.label)} (${esc(ds.bj_time)} CST)</span>` : ''}
        </div>
        <div style="display:flex;align-items:center;gap:10px;">
          <div class="seg-control">
            <button type="button" class="seg-btn ${curRange === '7' ? 'active' : ''}" data-spend-days="7">近 7 天</button>
            <button type="button" class="seg-btn ${curRange === '30' ? 'active' : ''}" data-spend-days="30">近 30 天</button>
            <button type="button" class="seg-btn ${curRange === 'all' ? 'active' : ''}" data-spend-days="all">全部历史</button>
          </div>
          <span class="muted">更新 ${esc(ledger.generated_at ? new Date(ledger.generated_at).toLocaleTimeString('zh-CN', { hour12: false }) : '')}</span>
        </div>
      </div>

      <div class="stat-grid" style="margin-bottom:14px;">
        <div class="stat-card">
          <div class="muted">今日实付 API (${esc(ledger.bj_today || '')})</div>
          <div class="stat-val" style="color:var(--brand);">¥${Number(td.api_cost_cny || 0).toFixed(4)} <span class="muted" style="font-size:12px;">($${Number(td.api_cost_usd || 0).toFixed(4)})</span></div>
          <div class="muted" style="font-size:11px;margin-top:4px;">${td.api_requests || 0} 次 API${(td.peak_cny || td.off_peak_cny) ? ` · 半价 ¥${Number(td.off_peak_cny || 0).toFixed(3)} / 高峰 ¥${Number(td.peak_cny || 0).toFixed(3)}` : ''}${td.sub_equiv_cny > 0 ? ` · 订阅等效 ¥${Number(td.sub_equiv_cny).toFixed(1)}` : ''}</div>
        </div>
        <div class="stat-card">
          <div class="muted">近 7 天实付 API</div>
          <div class="stat-val">¥${Number(w7.api_cost_cny || 0).toFixed(3)} <span class="muted" style="font-size:12px;">($${Number(w7.api_cost_usd || 0).toFixed(4)})</span></div>
          <div class="muted" style="font-size:11px;margin-top:4px;">${w7.api_requests || 0} 次 API${w7.sub_equiv_cny > 0 ? ` · 订阅等效 ¥${Number(w7.sub_equiv_cny).toFixed(1)}` : ''}</div>
        </div>
        <div class="stat-card">
          <div class="muted">${esc(rangeLabel)}实付 API</div>
          <div class="stat-val">¥${Number(m30.api_cost_cny || 0).toFixed(3)} <span class="muted" style="font-size:12px;">($${Number(m30.api_cost_usd || 0).toFixed(4)})</span></div>
          <div class="muted" style="font-size:11px;margin-top:4px;">${m30.api_requests || 0} 次 API · 缓存命中 ${m30.input_tokens + m30.cache_read_tokens > 0 ? Math.round((m30.cache_read_tokens / (m30.input_tokens + m30.cache_read_tokens)) * 100) : 0}%${m30.sub_equiv_cny > 0 ? ` · 订阅等效 ¥${Number(m30.sub_equiv_cny).toFixed(0)}` : ''}</div>
        </div>
        <div class="stat-card">
          <div class="muted">AgentHub 群聊速率 / 互调</div>
          <div class="stat-val" style="color:var(--ok);">${ut.avg_tok_per_sec ? `${ut.avg_tok_per_sec} tok/s` : '—'}</div>
          <div class="muted" style="font-size:11px;margin-top:4px;">互调 ${statsData.total_handoffs || 0} 次 · 降级 ${statsData.total_failovers || 0} 次</div>
        </div>
      </div>

      <div class="ops-two-col" style="margin-bottom:14px;">
        <div class="ops-card" style="margin-bottom:0;">
          <div class="section-label" style="margin-bottom:6px;">近 7 日每日${hasApi7d ? '实付 API 开销' : '调用等效估值'} (¥)</div>
          <div class="spend-bars-grid">
            ${days.map((d) => {
              const v = Number(hasApi7d ? (d.api_cost_cny || 0) : (d.cost_cny || 0));
              const pct = Math.max(4, Math.round((v / maxDay) * 100));
              return `
                <div class="spend-bar-col" title="${esc(d.date)}: 实付 API ¥${Number(d.api_cost_cny || 0).toFixed(4)} (${d.api_requests || 0} 次) | 订阅等效 ¥${Number(d.sub_equiv_cny || 0).toFixed(2)}">
                  <span class="spend-bar-val">¥${v < 1 ? v.toFixed(3) : v.toFixed(2)}</span>
                  <div class="spend-bar-track"><div class="spend-bar-fill" style="height:${pct}%;"></div></div>
                  <span class="spend-bar-day">${esc(d.date.slice(5))}</span>
                </div>
              `;
            }).join('') || '<div class="muted">近 7 天暂无本地调用日志</div>'}
          </div>
        </div>
        <div class="ops-card" style="margin-bottom:0;">
          <div class="section-label" style="margin-bottom:10px;">按本机 CLI 来源拆解（${esc(rangeLabel)} · 5 大 CLI 全覆盖）</div>
          <div style="display:flex;flex-direction:column;gap:11px;">
            ${(() => {
              const sources = ['claude', 'codex', 'agy', 'copilot', 'dsh'];
              const maxReqs = Math.max(1, ...sources.map((k) => Number(ledger.by_source?.[k]?.requests || 0)));
              return sources.map((src) => {
                const b = ledger.by_source?.[src] || {};
                const mk = modelKey(src);
                const isSub = Boolean(b.is_subscription);
                const pct = Math.max(b.requests ? 4 : 0, Math.round(((b.requests || 0) / maxReqs) * 100));
                const premNote = src === 'copilot' && b.premium_requests > 0 ? ` · ${b.premium_requests} 高级次` : '';
                const histHint = (!b.requests && b.all_time_requests > 0)
                  ? ` <span class="muted">(历史共 ${b.all_time_requests} 次 · ¥${Number(b.all_time_cost_cny || 0).toFixed(3)})</span>`
                  : '';
                return `
                  <div>
                    <div class="row-between" style="font-size:12px;">
                      <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;">
                        <div class="mini-avatar av-${mk}">${avatarGlyph(mk)}</div>
                        <strong>@${esc(src)}</strong>
                        <span class="flat-tag" style="font-size:10px;padding:1px 5px;">${isSub ? '订阅制' : '按量 API'}</span>
                        <span class="muted">${b.requests || 0} 次${esc(premNote)}</span>${histHint}
                      </div>
                      <span class="ledger-num">${isSub ? '<span class="muted">等效 </span>' : ''}<strong>¥${Number(b.cost_cny || 0).toFixed(3)}</strong> <span class="muted">($${Number(b.cost_usd || 0).toFixed(4)})</span></span>
                    </div>
                    <div class="source-share-track"><div class="source-share-fill ${mk}" style="width:${pct}%;"></div></div>
                  </div>
                `;
              }).join('');
            })()}
          </div>
        </div>
      </div>

      ${(ledger.by_model || []).length > 0 ? `
        <div class="ops-card" style="padding:0;overflow:hidden;margin-bottom:14px;">
          <div style="padding:11px 15px;border-bottom:1px solid var(--line);font-weight:600;font-size:12.5px;">按真实调用模型拆解（${esc(rangeLabel)}）</div>
          <table class="ledger-table">
            <thead>
              <tr>
                <th>真实模型</th>
                <th>计费方式</th>
                <th class="ledger-num">请求数</th>
                <th class="ledger-num">输入 / 缓存读取</th>
                <th class="ledger-num">输出 Token</th>
                <th class="ledger-num">半价 / 高峰</th>
                <th class="ledger-num">30 日开销</th>
              </tr>
            </thead>
            <tbody>
              ${ledger.by_model.map((m) => `
                <tr>
                  <td><strong style="font-family:var(--mono);font-size:11.5px;">${esc(m.model)}</strong></td>
                  <td><span class="flat-tag" style="font-size:10px;padding:1px 5px;">${m.is_subscription ? '订阅等效' : '按量 API'}</span></td>
                  <td class="ledger-num">${m.requests}</td>
                  <td class="ledger-num">${formatTokNum(m.input_tokens)} / ${formatTokNum(m.cache_read_tokens)}</td>
                  <td class="ledger-num">${formatTokNum(m.output_tokens)}</td>
                  <td class="ledger-num muted">${(m.off_peak_cny || m.peak_cny) ? `¥${Number(m.off_peak_cny || 0).toFixed(3)} / ¥${Number(m.peak_cny || 0).toFixed(3)}` : '—'}</td>
                  <td class="ledger-num"><strong>¥${Number(m.cost_cny || 0).toFixed(3)}</strong> <span class="muted">($${Number(m.cost_usd || 0).toFixed(4)})</span></td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      ` : ''}
    `;
  } else {
    ledgerHtml = '<div class="ops-card muted">正在扫描本机 Claude / Codex / Agy 原生日志计算实时开销...</div>';
  }

  el.innerHTML = ledgerHtml + `
    <div class="section-label" style="margin-top:4px;">AgentHub 群聊协作速率与统计</div>
    ${(statsData.per_agent || []).map((a) => {
      const prov = state.discovery?.providers?.[a.agent_id];
      return `
        <div class="ops-card">
          <div class="row-between">
            <div style="display:flex;align-items:center;gap:8px;">
              <strong>@${esc(a.agent_id)}</strong>
              ${prov ? `<span class="prov-badge"><span class="prov-dot" style="background:${esc(prov.color || '#2563eb')};"></span>${esc(prov.provider_name)} · ${esc(prov.actual_model || '')}</span>` : ''}
            </div>
            <span class="pill ${esc(a.health_status)}">${a.tasks_completed}/${a.tasks_total} 完成</span>
          </div>
          <div class="muted" style="margin-top:5px;">
            群聊 ${a.chat_turns} 轮 · 均耗时 ${(a.avg_duration_ms / 1000).toFixed(1)}s
            ${a.avg_tok_per_sec ? ` · ${a.avg_tok_per_sec} tok/s` : ''}
            ${a.avg_ttft_ms ? ` · 首字 ${(a.avg_ttft_ms / 1000).toFixed(2)}s` : ''}
            · Token ${formatTokNum(a.input_tokens)}入 / ${formatTokNum(a.cache_read_tokens)}缓存 / ${formatTokNum(a.output_tokens)}出
            · ¥${Number(a.cost_cny || 0).toFixed(3)} ($${Number(a.cost_usd || 0).toFixed(4)})
          </div>
        </div>
      `;
    }).join('')}
  `;
}

/* ---------------- Unified Local Historical Sessions Hub ---------------- */
async function loadUnifiedSessions(quiet = false) {
  const el = $('ops-sessions');
  try {
    const q = encodeURIComponent(state.sessionsQuery || '');
    const src = encodeURIComponent(state.sessionsFilter || 'all');
    state.unifiedSessions = await api(`/api/sessions/unified?source=${src}&q=${q}&limit=60`);
    const c = state.unifiedSessions?.counts;
    const pill = $('sb-sessions-pill');
    if (pill && c) {
      pill.textContent = String((c.claude || 0) + (c.codex || 0) + (c.agy || 0) + (c.copilot || 0) + (c.dsh || 0));
    }
    if (el && state.view === 'sessions') renderUnifiedSessions();
  } catch (err) {
    if (!quiet && el) el.innerHTML = `<div class="ops-card muted">加载历史会话失败: ${esc(err.message)}</div>`;
  }
}

function renderUnifiedSessions() {
  const el = $('ops-sessions');
  if (!el) return;
  const data = state.unifiedSessions || { total: 0, counts: { claude: 0, codex: 0, agy: 0, copilot: 0, dsh: 0 }, sessions: [] };
  const c = data.counts || { claude: 0, codex: 0, agy: 0, copilot: 0, dsh: 0 };
  const allCnt = (c.claude || 0) + (c.codex || 0) + (c.agy || 0) + (c.copilot || 0) + (c.dsh || 0);

  el.innerHTML = `
    <div class="sessions-toolbar">
      <div class="seg-control">
        <button type="button" class="seg-btn ${state.sessionsFilter === 'all' ? 'active' : ''}" data-sess-filter="all">全部 (${allCnt})</button>
        <button type="button" class="seg-btn ${state.sessionsFilter === 'claude' ? 'active' : ''}" data-sess-filter="claude">Claude (${c.claude || 0})</button>
        <button type="button" class="seg-btn ${state.sessionsFilter === 'codex' ? 'active' : ''}" data-sess-filter="codex">Codex (${c.codex || 0})</button>
        <button type="button" class="seg-btn ${state.sessionsFilter === 'agy' ? 'active' : ''}" data-sess-filter="agy">Agy (${c.agy || 0})</button>
        <button type="button" class="seg-btn ${state.sessionsFilter === 'copilot' ? 'active' : ''}" data-sess-filter="copilot">Copilot (${c.copilot || 0})</button>
        <button type="button" class="seg-btn ${state.sessionsFilter === 'dsh' ? 'active' : ''}" data-sess-filter="dsh">DSH (${c.dsh || 0})</button>
      </div>
      <div style="display:flex;gap:8px;align-items:center;">
        <div class="search-box" style="width:230px;">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
          <input id="sessions-search-input" type="text" value="${esc(state.sessionsQuery)}" placeholder="搜索标题、目录或模型..." />
        </div>
        <button type="button" class="btn-secondary" style="height:28px;padding:0 10px;" data-refresh-sessions="true">刷新</button>
      </div>
    </div>
    ${(data.sessions || []).map((s) => {
      const mk = modelKey(s.source);
      const wsShort = s.workspace_dir ? s.workspace_dir.split(/[\\/]/).filter(Boolean).slice(-2).join('\\') : '';
      const timeStr = (s.updated_at || '').slice(0, 16).replace('T', ' ');
      return `
        <div class="session-row-card">
          <div class="session-row-top">
            <div style="display:flex;align-items:center;gap:8px;min-width:0;flex:1;">
              <div class="mini-avatar av-${mk}">${avatarGlyph(mk)}</div>
              <span class="session-row-title" title="${esc(s.title)}">${esc(s.title)}</span>
            </div>
            <div style="display:flex;gap:6px;flex-shrink:0;">
              <button type="button" class="btn-secondary" style="height:25px;padding:0 9px;font-size:11.5px;" data-preview-session="${esc(s.session_id)}">预览</button>
              <button type="button" class="btn-primary-flat" style="height:25px;padding:0 10px;font-size:11.5px;" data-import-session="${esc(s.session_id)}">导入群聊继续</button>
            </div>
          </div>
          <div class="session-row-meta">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <span class="who-${mk}" style="font-weight:600;">@${esc(s.source)}</span>
              ${s.model ? `<span class="flat-tag" style="padding:1px 6px;font-size:10.5px;">${esc(s.model)}</span>` : ''}
              ${wsShort ? `<span class="mono-ellipsis" style="max-width:240px;" title="${esc(s.workspace_dir)}">${esc(wsShort)}</span>` : ''}
              <span>${s.message_count || 0} 条 · ${s.request_count || 0} 次请求</span>
            </div>
            <div style="display:flex;align-items:center;gap:10px;font-family:var(--mono);font-size:11px;">
              <span>${s.is_subscription ? '订阅等效 ' : 'API '}¥${Number(s.cost_cny || 0).toFixed(4)} ($${Number(s.cost_usd || 0).toFixed(4)})</span>
              <span>${esc(timeStr)}</span>
            </div>
          </div>
        </div>
      `;
    }).join('') || '<div class="ops-card muted">未找到匹配的本机历史会话</div>'}
  `;
}

async function openSessionPreviewModal(sessionId) {
  try {
    const res = await api(`/api/sessions/preview?id=${encodeURIComponent(sessionId)}&max_turns=24`);
    const s = res.session;
    state.previewSessionId = s.session_id;
    $('session-preview-title').textContent = `[${s.source}] ${s.title}`;
    $('session-preview-meta').textContent = `${s.model || '默认模型'} · ${s.workspace_dir || '无绑定目录'} · 更新于 ${(s.updated_at || '').slice(0, 19).replace('T', ' ')}`;
    $('session-preview-body').innerHTML = (res.turns || []).map((t) => `
      <div class="session-turn-item ${t.role === 'user' ? 'user' : ''}">
        <div style="font-size:11.5px;font-weight:600;margin-bottom:4px;color:${t.role === 'user' ? 'var(--brand)' : 'var(--ink)'};">
          ${t.role === 'user' ? '用户' : `@${esc(s.source)}`}
          <span class="muted" style="font-weight:400;margin-left:6px;">${esc((t.timestamp || '').slice(11, 19))}</span>
        </div>
        <div class="agent-prose" style="font-size:12.5px;">${renderRichText(t.text)}</div>
      </div>
    `).join('') || '<div class="muted">该会话无可读文本对话记录</div>';
    $('session-preview-modal').classList.remove('hidden');
  } catch (err) {
    toast(`预览失败: ${err.message}`, 'err');
  }
}

async function importSessionToGroupChat(sessionId) {
  try {
    const res = await api('/api/sessions/import', {
      method: 'POST',
      body: JSON.stringify({ session_id: sessionId }),
    });
    $('session-preview-modal').classList.add('hidden');
    toast(`已导入历史会话为新群聊：${res.room.title}`);
    switchView('chat');
    await loadRooms();
    await selectRoom(res.room.room_id);
  } catch (err) {
    toast(`导入失败: ${err.message}`, 'err');
  }
}

async function loadSystemDiagnostics() {
  const d = await api('/api/system/diagnostics');
  const db = d.database || {};
  const rt = d.runtime || {};
  const st = d.storage || {};
  const sc = db.stmt_cache || {};
  const sch = rt.orchestrator_mode || {};

  $('ops-system').innerHTML = `
    <div class="stat-grid">
      <div class="stat-card">
        <div class="muted">SQLite ${esc(db.sqlite_version || '')} (${esc((db.journal_mode || 'wal').toUpperCase())})</div>
        <div class="stat-val" style="font-size:15px;">${formatBytes(db.db_bytes)} <span class="muted">WAL ${formatBytes(db.wal_bytes)}</span></div>
      </div>
      <div class="stat-card">
        <div class="muted">Prepared Statement 缓存命中率</div>
        <div class="stat-val">${esc(sc.hit_rate_pct ?? 0)}% <span class="muted">${sc.size || 0}/${sc.max_size || 256}</span></div>
      </div>
      <div class="stat-card">
        <div class="muted">FTS5 全文索引 / 索引数</div>
        <div class="stat-val" style="font-size:15px;">${db.fts5_enabled ? 'Trigram 已启用' : '未启用'} · ${db.index_count || 0}</div>
      </div>
      <div class="stat-card">
        <div class="muted">调度器模式 / 内存 RSS</div>
        <div class="stat-val" style="font-size:14px;">${esc(sch.mode || 'idle')} (${sch.interval_ms || 0}ms) · ${rt.memory_rss_mb || 0} MB</div>
      </div>
    </div>

    <div class="ops-card">
      <div class="row-between" style="margin-bottom:8px;flex-wrap:wrap;">
        <div>
          <strong>数据库热备份与存储维护</strong>
          <div class="muted">SQLite 在线热备份、WAL Checkpoint 落盘、清理临时目录、PRAGMA optimize 与完整性校验</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" class="btn-secondary" data-run-backup="true">立即热备份</button>
          <button type="button" class="btn-secondary" data-run-maint="false">WAL 整理与清理</button>
          <button type="button" class="btn-primary-flat" data-run-maint="true">完整 VACUUM 压缩</button>
        </div>
      </div>
      <div class="muted" style="font-family:var(--mono);font-size:11px;">
        路径: ${esc(db.sqlite_path || '')} · 迁移: ${esc(db.latest_migration || '')} · Staging 残留: ${st.staging_entries ?? 0} · SSE: ${rt.sse_clients ?? 0} · 运行: ${rt.uptime_sec ?? 0}s
      </div>
    </div>

    <div class="ops-card">
      <div class="section-label">数据表行数统计</div>
      <div class="tag-wrap">
        ${Object.entries(db.tables || {}).map(([k, v]) => `<span class="flat-tag">${esc(k)}: <strong>${v}</strong></span>`).join('')}
      </div>
    </div>
  `;
}

/* ---------------- VIEW 6: App Settings & GitHub Releases Self-Update ---------------- */
async function loadAppSettings() {
  try {
    const [s, dInfo] = await Promise.all([
      api('/api/app/settings'),
      isElectron && window.agentHubDesktop?.getAppInfo ? window.agentHubDesktop.getAppInfo() : Promise.resolve(null),
    ]);
    state.appSettings = s;
    state.desktopInfo = dInfo;
    if (s.ui_font) {
      applyFontPreference({
        preset: s.ui_font,
        customFamily: s.custom_font_family || '',
        proseSize: s.prose_font_size || 15,
        persist: false,
      });
    }
    if (s.last_release_check && !state.appUpdateReport) state.appUpdateReport = s.last_release_check;
    const verPill = $('sb-ver-pill');
    if (verPill && s.version) verPill.textContent = `v${s.version}`;
    if (state.view === 'settings') renderSettingsView();
  } catch (err) {
    if (state.view === 'settings') toast(`读取设置失败: ${err.message}`, 'err');
  }
}

async function checkAppUpdateNow(quiet = false) {
  if (state.checkingAppUpdate) return;
  state.checkingAppUpdate = true;
  const btn = $('btn-settings-check-update');
  if (btn) { btn.disabled = true; btn.textContent = '检查更新中...'; }
  if (state.view === 'settings') renderSettingsView();
  try {
    const rep = await api('/api/app/check-update', { method: 'POST', body: '{}' });
    state.appUpdateReport = rep;
    $('sb-update-dot')?.classList.toggle('hidden', !rep.has_update);
    if (!quiet) {
      if (rep.has_update) toast(`发现新版本 v${rep.latest_version}，可一键覆盖更新`);
      else if (rep.no_releases) toast('仓库已连接，暂未发布 Release');
      else toast(`当前已是最新版本 v${rep.current_version}`);
    }
  } catch (err) {
    if (!quiet) toast(`检查更新失败: ${err.message}`, 'err');
  } finally {
    state.checkingAppUpdate = false;
    if (btn) { btn.disabled = false; btn.textContent = '检查应用更新'; }
    if (state.view === 'settings') renderSettingsView();
  }
}

async function applyAppUpdateNow(force = false) {
  if (state.applyingAppUpdate) return;
  state.applyingAppUpdate = true;
  renderSettingsView();
  toast('正在从 GitHub 下载安装包并校验 SHA-256，请稍候...');
  try {
    const res = await api('/api/app/apply-update', {
      method: 'POST',
      body: JSON.stringify({ force }),
    });
    toast(`校验通过，即将退出并覆盖更新到 v${res.target_version}...`);
    if (isElectron && window.agentHubDesktop?.quitForUpdate) {
      setTimeout(() => window.agentHubDesktop.quitForUpdate(), 800);
    }
  } catch (err) {
    toast(`更新失败: ${err.message}`, 'err');
  } finally {
    state.applyingAppUpdate = false;
    if (state.view === 'settings') renderSettingsView();
  }
}

function renderSettingsView() {
  const el = $('settings-page-body');
  if (!el) return;
  const s = state.appSettings;
  if (!s) {
    el.innerHTML = '<div class="settings-card muted">加载应用设置中...</div>';
    return;
  }
  const d = state.desktopInfo;
  const rep = state.appUpdateReport;
  const ov = state.discovery?.pricing?.overrides || { usd_to_cny: 7.2, display_currency: 'CNY', deepseek_time_pricing: true };
  const isPackaged = Boolean(d?.isPackaged);

  let releaseBoxHtml = '';
  if (rep) {
    const statusPill = rep.has_update
      ? `<span class="pill working">发现新版本 v${esc(rep.latest_version)}</span>`
      : rep.no_releases
        ? '<span class="pill">暂无 Release</span>'
        : `<span class="pill healthy">已是最新 v${esc(rep.current_version)}</span>`;
    const assetStr = rep.asset ? `${rep.asset.name} (${formatBytes(rep.asset.size)})` : '未附带 Windows ZIP 包';
    releaseBoxHtml = `
      <div class="update-release-box ${rep.has_update ? 'has-update' : ''}">
        <div class="row-between" style="flex-wrap:wrap;">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <strong>${esc(rep.release_name || (rep.latest_version ? `v${rep.latest_version}` : '检查完成'))}</strong>
            ${statusPill}
            ${rep.published_at ? `<span class="muted">${esc(rep.published_at.slice(0, 10))}</span>` : ''}
          </div>
          <div style="display:flex;gap:8px;align-items:center;">
            ${rep.asset && rep.has_update ? `<button type="button" class="btn-primary-flat" style="height:26px;" ${state.applyingAppUpdate ? 'disabled' : ''} data-apply-app-update="false">${state.applyingAppUpdate ? '下载校验中...' : '一键覆盖更新'}</button>` : ''}
            ${rep.asset && !rep.has_update && isPackaged ? `<button type="button" class="btn-secondary" style="height:26px;" ${state.applyingAppUpdate ? 'disabled' : ''} data-apply-app-update="true">${state.applyingAppUpdate ? '下载校验中...' : '重新覆盖安装此版'}</button>` : ''}
            ${rep.release_url ? `<button type="button" class="btn-secondary" style="height:26px;" data-open-ext-url="${esc(rep.release_url)}">GitHub Release</button>` : ''}
          </div>
        </div>
        <div class="muted" style="font-size:11.5px;">${rep.no_releases ? esc(rep.message || '') : `安装包: ${esc(assetStr)} · 检查于 ${esc(new Date(rep.checked_at).toLocaleTimeString('zh-CN', { hour12: false }))}`}</div>
        ${rep.release_notes ? `<pre class="update-notes-pre">${esc(rep.release_notes)}</pre>` : ''}
      </div>
    `;
  }

  const teamRosterHtml = state.room?.participants?.length
    ? `
    <div class="settings-card">
      <div class="settings-card-head">
        <div>
          <div class="settings-row-title" style="font-size:14px;">当前会话协作团队</div>
          <div class="muted" style="margin-top:2px;">会话：${esc(state.room.title || '当前对话')} · 控制各 Agent 在本群的启用/静音状态与分工顺位</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" class="btn-secondary" style="height:28px;" data-open-roles-modal="true">分配角色与顺位</button>
          <button type="button" class="btn-secondary" style="height:28px;" data-switch-view="ecology">查看本机生态</button>
        </div>
      </div>
      <div class="settings-team-grid">
        ${state.room.participants.map((p) => {
          const mk = modelKey(p.agent_id);
          const disc = state.discovery?.agents?.[p.agent_id];
          const verTip = disc?.detected_version ? ` · v${disc.detected_version}` : '';
          const roleShort = shortRoleBadge(p.role_hint, p.priority_rank);
          return `
            <div class="settings-team-item ${p.enabled ? '' : 'off'}" title="@${esc(p.agent_id)}${esc(verTip)} · ${esc(p.role_hint || p.name)}">
              <div class="mini-avatar av-${mk}">${avatarGlyph(mk)}</div>
              <div class="settings-team-meta">
                <div class="settings-team-top">
                  <span>@${esc(p.agent_id)}</span>
                  <span class="dot ${esc(p.health_status)}"></span>
                </div>
                <div class="settings-team-role">${esc(roleShort)}${verTip ? ` · ${esc(verTip.replace(' · ', ''))}` : ''}</div>
              </div>
              <input type="checkbox" class="mini-toggle" ${p.enabled ? 'checked' : ''} title="在本群启用/静音" data-toggle-participant="${esc(p.agent_id)}" />
            </div>
          `;
        }).join('')}
      </div>
    </div>`
    : '';

  el.innerHTML = `
    ${teamRosterHtml}
    <div class="settings-card">
      <div class="settings-card-head">
        <div style="display:flex;align-items:center;gap:10px;">
          <div class="hero-icon" style="width:38px;height:38px;margin:0;border-radius:10px;">${UI_ICO.appMark}</div>
          <div>
            <div style="display:flex;align-items:center;gap:8px;">
              <strong style="font-size:15px;">AgentHub v${esc(s.version)}</strong>
              <span class="pill ${isPackaged ? 'healthy' : ''}">${isPackaged ? 'Windows 桌面安装版' : '本地开发模式'}</span>
              <span class="muted">${esc(s.platform)} · Node ${esc(s.node_version)}</span>
            </div>
            <div class="muted" style="margin-top:2px;">发布仓库：<code>${esc(s.github_repo)}</code> · 更新时保留全部本地会话与 SQLite 数据</div>
          </div>
        </div>
        <button type="button" class="btn-secondary" ${state.checkingAppUpdate ? 'disabled' : ''} data-trigger-app-check="true">${state.checkingAppUpdate ? '检查中...' : '立即检查更新'}</button>
      </div>
      ${releaseBoxHtml}
      <div class="settings-row">
        <div>
          <div class="settings-row-title">启动时自动检查应用更新</div>
          <div class="muted">固定官方更新源 <code>${esc(s.github_repo)}</code>（GitHub Releases + SHA-256 校验，默认仅手动检查）</div>
        </div>
        <input class="mini-toggle" type="checkbox" ${s.auto_check_updates ? 'checked' : ''} data-toggle-autocheck="true" />
      </div>
    </div>

    <div class="settings-card">
      <div class="settings-row">
        <div>
          <div class="settings-row-title">外观主题</div>
          <div class="muted">同步适配 Windows 11 标题栏与全部视图配色</div>
        </div>
        <div class="seg-control">
          <button type="button" class="seg-btn ${state.themePref === 'light' ? 'active' : ''}" data-set-theme="light">浅色</button>
          <button type="button" class="seg-btn ${state.themePref === 'dark' ? 'active' : ''}" data-set-theme="dark">深色</button>
          <button type="button" class="seg-btn ${state.themePref === 'system' ? 'active' : ''}" data-set-theme="system">跟随系统</button>
        </div>
      </div>
      <div class="settings-row" style="align-items:flex-start;">
        <div>
          <div class="settings-row-title">界面与对话字体</div>
          <div class="muted">默认使用楷书；代码块与数字保持等宽，可一键切换或自选本机全部已安装字体</div>
        </div>
        <div class="font-picker-wrap">
          <div class="font-preset-row">
            ${Object.entries(FONT_PRESETS).map(([key, item]) => `
              <button type="button" class="font-preset-btn ${state.fontPreset === key ? 'active' : ''}" style="font-family:${esc(item.stack)};" data-set-font-preset="${esc(key)}">${esc(item.label)}</button>
            `).join('')}
          </div>
          <div class="font-custom-row">
            <select id="settings-sys-font-select" title="从本机已安装的 Windows 字体中直接选取">
              <option value="">${state.systemFontsLoaded ? `从本机 ${state.systemFonts.length} 种已安装字体中自选…` : '正在读取本机已安装字体…'}</option>
              ${state.systemFonts.map((fn) => `<option value="${esc(fn)}" ${state.fontPreset === 'custom' && state.customFontFamily === fn ? 'selected' : ''}>${esc(fn)}</option>`).join('')}
            </select>
            <input id="settings-custom-font-input" type="text" value="${esc(state.customFontFamily || '')}" placeholder="或手动输入字体名（如 KaiTi）" />
            <button type="button" class="btn-secondary" style="height:30px;" data-apply-custom-font="true">应用</button>
          </div>
          <div class="font-preview-sample">预览：工欲善其事，必先利其器 · 多 Agent 协作与分工校验 — AgentHub 123</div>
        </div>
      </div>
      <div class="settings-row">
        <div>
          <div class="settings-row-title">对话正文字号</div>
          <div class="muted">楷书类字体建议 15px 或 16px，阅读更舒适</div>
        </div>
        <div class="seg-control">
          <button type="button" class="seg-btn ${state.proseFontSize === 14 ? 'active' : ''}" data-set-prose-size="14">标准 14px</button>
          <button type="button" class="seg-btn ${state.proseFontSize === 15 ? 'active' : ''}" data-set-prose-size="15">舒适 15px</button>
          <button type="button" class="seg-btn ${state.proseFontSize === 16 ? 'active' : ''}" data-set-prose-size="16">偏大 16px</button>
        </div>
      </div>
      <div class="settings-row">
        <div>
          <div class="settings-row-title">关闭窗口时最小化到系统托盘</div>
          <div class="muted">默认开启：点击右上角关闭按钮后隐藏至任务栏托盘，任务会在后台继续运行；右键托盘可查看剩余额度、近期开销或新建对话</div>
        </div>
        <input id="settings-tray-toggle" class="mini-toggle" type="checkbox" ${(s.close_to_tray !== false && d?.closeToTray !== false) ? 'checked' : ''} data-toggle-close-to-tray="true" />
      </div>
      <div class="settings-row">
        <div>
          <div class="settings-row-title">Windows 开机自动启动</div>
          <div class="muted">${isPackaged ? '登录 Windows 后自动拉起 AgentHub（纯原生注册表启动项）' : '覆盖安装到本机后即可一键开启'}</div>
        </div>
        <input id="settings-login-toggle" class="mini-toggle" type="checkbox" ${d?.launchAtLogin ? 'checked' : ''} ${!isPackaged ? 'disabled' : ''} data-toggle-login-item="true" />
      </div>
      <div class="settings-row">
        <div style="flex:1;min-width:200px;">
          <div class="settings-row-title">项目总根目录（Projects Root）</div>
          <div class="muted">新建项目时自动在此目录下创建独立同名文件夹，彻底避免不同项目代码互串</div>
        </div>
        <div class="input-row" style="width:420px;max-width:100%;">
          <input id="app-set-projects-root" type="text" value="${esc(s.projects_root || '')}" />
          <button type="button" class="btn-secondary" style="height:30px;" data-pick-projects-root="true">浏览...</button>
          <button type="button" class="btn-secondary" style="height:30px;" data-open-dir="${esc(s.projects_root || '')}">打开</button>
          <button type="button" class="btn-secondary" style="height:30px;" data-save-projects-root="true">保存</button>
        </div>
      </div>
      <div class="settings-row">
        <div style="flex:1;min-width:200px;">
          <div class="settings-row-title">独立对话默认工作区</div>
          <div class="muted">仅用于不归属任何项目的独立临时群聊</div>
        </div>
        <div class="input-row" style="width:420px;max-width:100%;">
          <input id="app-set-default-ws" type="text" value="${esc(s.default_workspace || '')}" />
          <button type="button" class="btn-secondary" style="height:30px;" data-pick-default-ws="true">浏览...</button>
          <button type="button" class="btn-secondary" style="height:30px;" data-save-app-settings="true">保存</button>
        </div>
      </div>
    </div>

    <div class="settings-card">
      <div class="settings-row">
        <div>
          <div class="settings-row-title">独立计费与汇率偏好</div>
          <div class="muted">控制对话费用显示币种、DeepSeek 北京时间分时 5 折半价与自定义模型单价</div>
        </div>
        <div class="pricing-inline-form">
          <label class="check-row" style="font-size:12px;">
            <input id="set-ds-tier-chk" type="checkbox" ${ov.deepseek_time_pricing !== false ? 'checked' : ''} />
            <span>DeepSeek 分时半价</span>
          </label>
          <select id="set-cur-select">
            <option value="CNY" ${ov.display_currency === 'CNY' ? 'selected' : ''}>¥ CNY</option>
            <option value="USD" ${ov.display_currency === 'USD' ? 'selected' : ''}>$ USD</option>
          </select>
          <label>1$=¥ <input id="set-fx-input" type="number" step="0.05" min="1" max="20" value="${esc(ov.usd_to_cny)}" style="width:62px;" /></label>
          <button type="button" class="btn-secondary" style="height:26px;padding:0 10px;" data-open-custom-pricing="true">自定义单价</button>
          <button type="button" class="btn-secondary" style="height:26px;padding:0 10px;" data-save-settings-pricing="true">保存</button>
        </div>
      </div>
      <div class="settings-row">
        <div>
          <div class="settings-row-title">本地数据目录与维护</div>
          <div class="muted" style="font-family:var(--mono);font-size:11px;">数据: ${esc(s.data_dir)} · 安装: ${esc(d?.installDir || s.install_dir)}</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" class="btn-secondary" style="height:28px;" data-open-dir="${esc(s.data_dir)}">打开数据目录</button>
          <button type="button" class="btn-secondary" style="height:28px;" data-open-dir="${esc(d?.installDir || s.install_dir)}">打开安装目录</button>
          <button type="button" class="btn-secondary" style="height:28px;" data-run-backup="true">SQLite 热备份</button>
          <button type="button" class="btn-secondary" style="height:28px;" data-run-rescan="true">重新检索 CLI</button>
        </div>
      </div>
    </div>
  `;
}

/* ---------------- Mentions, Roles Modal, New Room, Settings ---------------- */
function parseLeadingInputMentions(val) {
  const m = String(val || '').match(/^(\s*(?:@[a-zA-Z0-9_\u4e00-\u9fa5-]+\s*)+)/);
  if (!m) return { tokens: [], rest: String(val || '') };
  const tokens = [];
  const re = /@([a-zA-Z0-9_\u4e00-\u9fa5-]+)/g;
  let hit;
  while ((hit = re.exec(m[1])) !== null) {
    const t = hit[1].toLowerCase();
    if (!tokens.includes(t)) tokens.push(t);
  }
  return { tokens, rest: String(val || '').slice(m[1].length) };
}

function syncMentionToolbar() {
  const input = $('chat-input');
  if (!input) return;
  const { tokens } = parseLeadingInputMentions(input.value);
  const isAll = tokens.includes('all');
  $('btn-mention-default')?.classList.toggle('active', tokens.length === 0);
  const enabledIds = new Set((state.room?.participants || []).filter((p) => p.enabled).map((p) => p.agent_id.toLowerCase()));
  document.querySelectorAll('[data-mention-toggle]').forEach((btn) => {
    const aid = btn.dataset.mentionToggle.toLowerCase();
    const visible = enabledIds.size === 0 ? !['copilot', 'dsh'].includes(aid) : enabledIds.has(aid);
    btn.classList.toggle('hidden', !visible);
    btn.classList.toggle('active', !isAll && tokens.includes(aid));
  });
  document.querySelectorAll('[data-mention-all]').forEach((btn) => {
    btn.classList.toggle('active', isAll);
  });
  syncComposerDirectMode();
}

function toggleMention(agentId) {
  const input = $('chat-input');
  const id = String(agentId || '').toLowerCase();
  const { tokens, rest } = parseLeadingInputMentions(input.value);
  const filtered = tokens.filter((t) => t !== 'all');
  const idx = filtered.indexOf(id);
  if (idx >= 0) filtered.splice(idx, 1);
  else filtered.push(id);
  input.value = filtered.length > 0 ? `${filtered.map((t) => `@${t}`).join(' ')} ${rest}` : rest;
  saveCurrentDraft();
  syncMentionToolbar();
  autoResizeInput();
  input.focus();
}

function insertMention(prefix) {
  const input = $('chat-input');
  const clean = String(prefix || '').trim();
  if (!clean) {
    const { rest } = parseLeadingInputMentions(input.value);
    input.value = rest;
  } else if (clean.toLowerCase() === '@all') {
    const { tokens, rest } = parseLeadingInputMentions(input.value);
    input.value = tokens.includes('all') ? rest : `@all ${rest}`;
  } else {
    return toggleMention(clean.replace(/^@/, ''));
  }
  saveCurrentDraft();
  syncMentionToolbar();
  autoResizeInput();
  input.focus();
}

let rolesDraft = [];
const QUICK_ROLE_TAGS = ['产品经理', '架构师', '主力程序员', '前端开发', '后端开发', '测试审查', 'UI/UX设计'];

function renderRolesEditor() {
  const list = $('roles-editor-list');
  if (!list) return;
  list.innerHTML = rolesDraft
    .map((p, idx) => {
      const mk = modelKey(p.agent_id);
      return `
        <div class="role-row-card">
          <div class="role-row-top">
            <div class="role-row-left">
              <span class="role-rank-badge">#${idx + 1}${idx === 0 ? ' 负责人' : ''}</span>
              <div class="mini-avatar av-${mk}">${avatarGlyph(mk)}</div>
              <strong>@${esc(p.agent_id)}</strong>
              <label class="check-row" style="font-size:11.5px;color:var(--muted);margin-left:6px;">
                <input type="checkbox" ${p.enabled ? 'checked' : ''} data-draft-enabled="${idx}" />
                <span>启用</span>
              </label>
            </div>
            <div class="role-move-btns">
              <button type="button" class="role-move-btn" title="上移提高顺位" ${idx === 0 ? 'disabled' : ''} data-draft-move="${idx}" data-dir="-1">↑</button>
              <button type="button" class="role-move-btn" title="下移" ${idx === rolesDraft.length - 1 ? 'disabled' : ''} data-draft-move="${idx}" data-dir="1">↓</button>
            </div>
          </div>
          <div class="role-input-row">
            <span class="muted" style="white-space:nowrap;">岗位角色</span>
            <input type="text" value="${esc(p.role_hint || '')}" placeholder="例如：产品经理 / 主力程序员 / 架构审查" data-draft-role="${idx}" />
          </div>
          <div class="role-quick-tags">
            ${QUICK_ROLE_TAGS.map((tag) => `<button type="button" class="role-qtag" data-draft-qtag="${idx}" data-qtag-val="${esc(tag)}">${esc(tag)}</button>`).join('')}
          </div>
        </div>
      `;
    })
    .join('');
}

function openRolesModal() {
  if (!state.room) return;
  rolesDraft = state.room.participants.map((p) => ({
    agent_id: p.agent_id,
    role_hint: p.role_hint || '',
    priority_rank: p.priority_rank,
    enabled: p.enabled,
  }));
  renderRolesEditor();
  $('roles-modal').classList.remove('hidden');
}

function openNewRoomModal() {
  $('new-room-title').value = '';
  $('new-room-ws').value = state.appSettings?.default_workspace || state.appSettings?.projects_root || '';
  if ($('new-room-direct-agent')) $('new-room-direct-agent').value = '';
  $('new-room-modal').classList.remove('hidden');
  $('new-room-title').focus();
}

function openRoomSettings() {
  if (!state.room) return;
  $('setting-title').value = state.room.title || '';
  $('setting-workspace').value = state.room.workspace_dir || '';
  $('setting-perm-mode').value = state.room.permission_mode || 'auto';
  $('setting-mode').value = state.room.default_mode;
  $('setting-max-hops').value = state.room.max_hops_per_round;
  if ($('setting-direct-agent')) $('setting-direct-agent').value = state.room.direct_agent_id || '';
  $('setting-auto-synth').checked = state.room.auto_synthesize;
  $('setting-auto-failover').checked = state.room.auto_failover;
  $('settings-modal').classList.remove('hidden');
}

/* ---------------- SSE Incremental Updates + Native Notifications ---------------- */
function appendEvent(ev) {
  if (!ev.event_id || ev.event_id <= state.lastEventId) return;
  state.lastEventId = ev.event_id;
  $('event-cursor').textContent = `Last-Event-ID: ${state.lastEventId}`;
  state.events.unshift(ev);
  if (state.events.length > 80) state.events.pop();
  if (state.view === 'ops' && state.opsTab === 'events') {
    $('events-view').innerHTML = state.events
      .map((e) => `<div class="log-row">#${e.event_id} [${esc(e.created_at.slice(11, 19))}] <strong>${esc(e.event_type)}</strong> (${esc(e.actor_id)})</div>`)
      .join('');
  }
}

let refreshTimer = null;
function scheduleRefresh(needsCurrentRoom = true) {
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    loadHealthAndDiscovery(false).catch(() => {});
    if (needsCurrentRoom) loadCurrentRoom().catch(() => {});
  }, 240);
}

let sseHasConnectedOnce = false;

function connectSse() {
  const es = new EventSource(`/api/events?last_event_id=${state.lastEventId}`);
  es.onopen = () => {
    $('sse-dot').classList.add('connected');
    $('conn-label').textContent = '已连接';
    if (sseHasConnectedOnce && state.currentRoomId) {
      // Refresh room state on reconnect so missed completion events never leave stuck spinners
      loadCurrentRoom().catch(() => {});
    }
    sseHasConnectedOnce = true;
  };
  es.onerror = () => {
    $('sse-dot').classList.remove('connected');
    $('conn-label').textContent = '正在重连...';
  };

  const durable = [
    'room.message', 'project.created', 'project.updated', 'project.roles_updated', 'project.milestones_updated', 'project.deleted',
    'task.created', 'task.started', 'task.completed', 'task.failed',
    'task.canceled', 'approval.requested', 'approval.approved', 'approval.rejected',
    'patch.approval_requested', 'patch.applied', 'patch.rejected', 'patch.rolled_back',
    'artifact.created', 'mcp.tool_called', 'agent.health_changed', 'message.progress',
  ];
  for (const name of durable) {
    es.addEventListener(name, (msg) => {
      const ev = JSON.parse(msg.data);
      appendEvent(ev);
      if (name === 'project.created' || name === 'project.updated' || name === 'project.roles_updated' || name === 'project.milestones_updated' || name === 'project.deleted') {
        loadRoomsQuietly();
        if (name === 'project.deleted') {
          if (state.room?.project_id && ev.payload?.project_id === state.room.project_id) {
            state.currentRoomId = null;
            loadRooms().catch(() => {});
          }
        } else if (state.room?.project_id && ev.payload?.project_id === state.room.project_id) {
          loadCurrentRoom().catch(() => {});
          if (name === 'project.milestones_updated' && state.activeCharterProjectId === ev.payload?.project_id && !$('project-charter-modal').classList.contains('hidden')) {
            api(`/api/projects/${ev.payload.project_id}/milestones`).then((r) => {
              state.activeMilestones = r.milestones || [];
              renderMilestonesBoard();
            }).catch(() => {});
          }
          if (ev.actor_id && ev.actor_id !== 'user') {
            toast(
              name === 'project.roles_updated'
                ? `@${ev.actor_id} 已更新并锁定项目分工`
                : name === 'project.milestones_updated'
                  ? `@${ev.actor_id} 已更新项目里程碑任务板`
                  : `@${ev.actor_id} 已更新项目章程`
            );
          }
        }
        return;
      }
      if (name === 'message.progress' && state.view === 'chat' && $('chat-drawer').classList.contains('hidden')) {
        return;
      }

      // Desktop notifications when unfocused
      if (isElectron && window.agentHubDesktop?.notify) {
        if (name === 'patch.approval_requested' || name === 'approval.requested') {
          window.agentHubDesktop.notify({ title: 'AgentHub 需要审批确认', body: '有新的补丁写入或敏感操作等待你的确认。' }).catch(() => {});
        } else if (name === 'room.message' && ev.payload?.sender_type === 'agent') {
          const snip = String(ev.payload.content || '').replace(/\s+/g, ' ').slice(0, 90);
          window.agentHubDesktop.notify({ title: `@${ev.payload.sender_id} 已回复`, body: snip }).catch(() => {});
        }
      }

      // Refresh spend ledger & balances right after an agent message (with usage_json) commits to SQLite!
      if (name === 'room.message' && ev.payload?.sender_type === 'agent') {
        loadSpendLedger(true).catch(() => {});
        setTimeout(() => loadAccountBalances(true, true).catch(() => {}), 1200);
      }

      // Scope room refresh to the active room so background rooms never wipe our DOM or text selection!
      const evRoomId = ev.payload?.room_id;
      if (evRoomId && evRoomId !== state.currentRoomId) {
        loadRoomsQuietly();
        return;
      }
      scheduleRefresh(true);
    });
  }

  es.addEventListener('room.turn_started', (msg) => {
    const p = JSON.parse(msg.data).payload || {};
    if (!p.task_id || p.room_id !== state.currentRoomId) return;
    for (const [k, v] of state.liveTurns.entries()) {
      if (v.optimistic && v.room_id === p.room_id && v.agent_id === p.agent_id) state.liveTurns.delete(k);
    }
    state.liveTurns.set(p.task_id, {
      ...p,
      partial_text: p.partial_text || '',
      started_ms: Date.parse(p.started_at || '') || Date.now(),
    });
    renderLiveTurns();
  });

  es.addEventListener('room.turn_delta', (msg) => {
    const p = JSON.parse(msg.data).payload || {};
    if (!p.task_id || p.room_id !== state.currentRoomId) return;
    let turn = state.liveTurns.get(p.task_id);
    if (!turn) {
      turn = {
        task_id: p.task_id, room_id: p.room_id, round_id: p.round_id, agent_id: p.agent_id,
        caller_id: 'user', is_synthesis: false, status_text: p.status_text || '正在输出...',
        partial_text: p.partial_text || p.delta || '', started_ms: Date.now(),
      };
      state.liveTurns.set(p.task_id, turn);
      renderLiveTurns();
      return;
    }
    if (typeof p.partial_text === 'string') turn.partial_text = p.partial_text;
    else if (typeof p.delta === 'string') turn.partial_text += p.delta;
    if (p.status_text) turn.status_text = p.status_text;
    if (Array.isArray(p.steps)) turn.steps = p.steps;
    if (Array.isArray(p.activities)) turn.activities = p.activities;
    if (typeof p.thinking_preview === 'string') turn.thinking_preview = p.thinking_preview;
    if (p.provider_name) turn.provider_name = p.provider_name;
    if (p.actual_model) turn.actual_model = p.actual_model;
    if (Number.isFinite(p.ttft_ms)) turn.ttft_ms = p.ttft_ms;
    if (Number.isFinite(p.live_tok_per_sec)) turn.live_tok_per_sec = p.live_tok_per_sec;
    scheduleStreamBubbleUpdate(turn);
  });

  es.addEventListener('room.turn_ended', (msg) => {
    const p = JSON.parse(msg.data).payload || {};
    if (!p.task_id) return;
    state.liveTurns.delete(p.task_id);
    state.expandedLiveTraces.delete(p.task_id);
    renderLiveTurns();
    scheduleRefresh(true);
    loadWorkspaceStatus().catch(() => {});
    loadSpendLedger(true).catch(() => {});
    setTimeout(() => loadAccountBalances(true, true).catch(() => {}), 1500);
  });
}

/* ---------------- Delegated Click & Input Event Wiring (Zero Inline onclick XSS) ---------------- */
function autoResizeInput() {
  const input = $('chat-input');
  if (!input) return;
  input.style.height = 'auto';
  input.style.height = `${Math.min(180, Math.max(44, input.scrollHeight))}px`;
}

function updateScrollBottomBtn() {
  const tl = $('chat-timeline');
  const btn = $('btn-scroll-bottom');
  if (!tl || !btn) return;
  if (state.chatLayout === 'split3') {
    btn.classList.add('hidden');
    return;
  }
  const dist = tl.scrollHeight - tl.scrollTop - tl.clientHeight;
  const shouldShow = (!state.chatAutoFollow && dist > 28) || dist > 140;
  btn.classList.toggle('hidden', !shouldShow);
}

// Re-render deferred updates once user releases text selection
document.addEventListener('selectionchange', () => {
  if (state.pendingDeferredRender && !hasActiveTextSelectionInChat()) {
    state.pendingDeferredRender = false;
    state.lastRenderSig = '';
    renderMessages();
  }
});

// Delegated click handler across dynamic DOM
document.addEventListener('click', async (e) => {
  const t = e.target;
  if (!(t instanceof Element)) return;

  // Close popovers if clicking outside
  const insideAnyPop =
    $('attach-popover')?.contains(t) ||
    $('skill-popover')?.contains(t) ||
    $('perm-popover')?.contains(t) ||
    $('model-popover')?.contains(t) ||
    $('inline-ac-popover')?.contains(t) ||
    $('btn-attach-file')?.contains(t) ||
    $('btn-skill-picker')?.contains(t) ||
    $('btn-perm-picker')?.contains(t) ||
    $('btn-model-picker')?.contains(t);
  if (!insideAnyPop) closeAllComposerPopovers();

  // Built-in Browser quick cards & tabs
  const btabClose = t.closest('[data-btab-close]');
  if (btabClose) {
    e.stopPropagation();
    window.agentHubDesktop?.browser?.closeTab(btabClose.dataset.btabClose).then((st) => {
      state.browser.state = st;
      renderBuiltInBrowserChrome();
    }).catch(() => {});
    return;
  }
  const btabSw = t.closest('[data-btab-switch]');
  if (btabSw) {
    window.agentHubDesktop?.browser?.switchTab(btabSw.dataset.btabSwitch).then((st) => {
      state.browser.state = st;
      renderBuiltInBrowserChrome();
    }).catch(() => {});
    return;
  }
  const browserGoBtn = t.closest('[data-browser-go]');
  if (browserGoBtn) {
    openBuiltInBrowser(browserGoBtn.dataset.browserGo);
    return;
  }

  // Safe external links inside Markdown: normal click opens in Built-In Browser; Ctrl/Shift+Click opens OS browser!
  const extLink = t.closest('a[data-ext-url]');
  if (extLink && isElectron) {
    e.preventDefault();
    const href = extLink.dataset.extUrl;
    if ((e.ctrlKey || e.metaKey || e.shiftKey) && window.agentHubDesktop?.openExternal) {
      window.agentHubDesktop.openExternal(href);
    } else {
      openBuiltInBrowser(href);
    }
    return;
  }

  // Clickable workspace file path in Markdown inline code
  const pathRef = t.closest('[data-preview-path]');
  if (pathRef) {
    openWorkspaceFilePreview(pathRef.dataset.previewPath);
    return;
  }

  // Copy code block
  const copyCodeBtn = t.closest('[data-copy-code]');
  if (copyCodeBtn) {
    const code = codeBlockStore.get(copyCodeBtn.dataset.copyCode) || '';
    await navigator.clipboard.writeText(code).catch(() => {});
    toast('已复制代码');
    return;
  }

  // Project tree & charter actions
  const openCharterBtn = t.closest('[data-open-charter]');
  if (openCharterBtn) { e.stopPropagation(); openProjectCharterModal(openCharterBtn.dataset.openCharter); return; }

  const newProjDmBtn = t.closest('[data-new-proj-dm]');
  if (newProjDmBtn) {
    e.stopPropagation();
    openNewDmModal(newProjDmBtn.dataset.newProjDm);
    return;
  }

  const pickDmAgentBtn = t.closest('[data-pick-dm-agent]');
  if (pickDmAgentBtn) {
    const aid = pickDmAgentBtn.dataset.pickDmAgent;
    const customTitle = $('new-dm-custom-title')?.value?.trim() || '';
    const pid = state.newDmProjectId;
    $('new-dm-modal').classList.add('hidden');
    await createDirectThreadNow(aid, pid, customTitle);
    return;
  }

  const spawnDmBtn = t.closest('[data-spawn-dm-agent]');
  if (spawnDmBtn) {
    const aid = spawnDmBtn.dataset.spawnDmAgent;
    await createDirectThreadNow(aid, state.room?.project_id || null);
    return;
  }

  const newProjThreadBtn = t.closest('[data-new-proj-thread]');
  if (newProjThreadBtn) {
    e.stopPropagation();
    const pid = newProjThreadBtn.dataset.newProjThread;
    const srcRid = state.room?.project_id === pid ? state.currentRoomId : null;
    createRelayThreadNow(pid, srcRid);
    return;
  }

  const toggleProjEl = t.closest('[data-toggle-project]');
  if (toggleProjEl) {
    const pid = toggleProjEl.dataset.toggleProject;
    if (state.collapsedProjects.has(pid)) state.collapsedProjects.delete(pid);
    else state.collapsedProjects.add(pid);
    renderRoomsList();
    return;
  }

  const chMoveBtn = t.closest('[data-ch-role-move]');
  if (chMoveBtn) {
    const idx = Number(chMoveBtn.dataset.chRoleMove);
    const next = idx + Number(chMoveBtn.dataset.dir);
    if (next >= 0 && next < state.charterRolesDraft.length) {
      const [item] = state.charterRolesDraft.splice(idx, 1);
      state.charterRolesDraft.splice(next, 0, item);
      renderCharterRolesEditor();
    }
    return;
  }

  const charterTabBtn = t.closest('[data-charter-tab]');
  if (charterTabBtn) {
    switchCharterModalTab(charterTabBtn.dataset.charterTab);
    return;
  }

  const msApproveBtn = t.closest('[data-ms-approve]');
  if (msApproveBtn && state.activeCharterProjectId) {
    const mid = msApproveBtn.dataset.msApprove;
    try {
      const res = await api(`/api/projects/${state.activeCharterProjectId}/milestones/${mid}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'done', evidence: '用户已实机验收通过' }),
      });
      state.activeMilestones = res.milestones || [];
      renderMilestonesBoard();
      await loadRoomsQuietly();
      await loadCurrentRoom();
      toast('里程碑已标记为验收通过 ✓');
    } catch (err) { toast(`操作失败: ${err.message}`, 'err'); }
    return;
  }

  const msDispatchBtn = t.closest('[data-ms-dispatch]');
  if (msDispatchBtn) {
    const mid = msDispatchBtn.dataset.msDispatch;
    const item = (state.activeMilestones || []).find((m) => m.milestone_id === mid);
    if (item) {
      $('project-charter-modal').classList.add('hidden');
      const target = item.owner_agent_id ? `@${item.owner_agent_id} ` : '';
      const ph = item.phase ? `[${item.phase}] ` : '';
      const acc = item.acceptance_criteria ? `；验收标准：${item.acceptance_criteria}` : '';
      const inp = $('chat-input');
      if (inp) {
        inp.value = `${target}请开始推进里程碑「${ph}${item.title}」${acc}。完成后请更新里程碑状态并附上验证结果。`;
        syncMentionToolbar();
        autoResizeInput();
        inp.focus();
      }
      toast('已填入派工指令，按回车即可发送');
    }
    return;
  }

  const msDelBtn = t.closest('[data-ms-delete]');
  if (msDelBtn && state.activeCharterProjectId) {
    const mid = msDelBtn.dataset.msDelete;
    try {
      const res = await api(`/api/projects/${state.activeCharterProjectId}/milestones/${mid}`, { method: 'DELETE' });
      state.activeMilestones = res.milestones || [];
      renderMilestonesBoard();
      await loadRoomsQuietly();
      await loadCurrentRoom();
      toast('已删除里程碑');
    } catch (err) { toast(`删除失败: ${err.message}`, 'err'); }
    return;
  }

  const chPresetBtn = t.closest('[data-ch-preset]');
  if (chPresetBtn) {
    const presets = {
      std: [
        { agent_id: 'claude', role_title: '架构师 / 主控', ownership_paths: 'src/core, src/server', responsibilities: '架构设计、接口契约、核心主流程与集成验收' },
        { agent_id: 'codex', role_title: '主力程序员', ownership_paths: 'src/ui, tests, scripts', responsibilities: '模块编码实现、边界缺陷修复与自动化测试审查' },
        { agent_id: 'agy', role_title: '产品经理 / 验收', ownership_paths: 'docs', responsibilities: '需求拆解、体验规划、里程碑推进与全局验收' },
      ],
      'pm-agy': [
        { agent_id: 'agy', role_title: '产品经理 / 总验收', ownership_paths: 'docs', responsibilities: '把控项目目标、拆解需求里程碑、全局审查验收' },
        { agent_id: 'codex', role_title: '主力程序员', ownership_paths: 'src', responsibilities: '核心功能实现、单元测试与 Bug 修复' },
        { agent_id: 'claude', role_title: '架构审查', ownership_paths: 'contracts, config', responsibilities: '架构评审、安全边界与代码质量把关' },
      ],
    };
    const chosen = presets[chPresetBtn.dataset.chPreset];
    if (chosen) {
      const byId = new Map(state.charterRolesDraft.map((r) => [r.agent_id, r]));
      state.charterRolesDraft = chosen.filter((c) => byId.has(c.agent_id)).map((c) => ({ ...byId.get(c.agent_id), ...c, enabled: true }));
      for (const r of byId.values()) if (!state.charterRolesDraft.some((x) => x.agent_id === r.agent_id)) state.charterRolesDraft.push(r);
      renderCharterRolesEditor();
    }
    return;
  }

  // Room list actions
  const renameRoomBtn = t.closest('[data-rename-room]');
  if (renameRoomBtn) { e.stopPropagation(); promptRenameRoom(renameRoomBtn.dataset.renameRoom); return; }

  const delRoomBtn = t.closest('[data-delete-room]');
  if (delRoomBtn) {
    e.stopPropagation();
    const rid = delRoomBtn.dataset.deleteRoom;
    const room = state.rooms.find((r) => r.room_id === rid);
    askConfirm({
      title: '删除会话',
      desc: `确定永久删除会话「${room?.title || rid}」及其全部消息记录吗？此操作无法撤销。`,
      okLabel: '确认删除',
      onConfirm: async () => {
        await api(`/api/rooms/${rid}`, { method: 'DELETE' });
        if (state.currentRoomId === rid) state.currentRoomId = null;
        toast('已删除会话');
        await loadRooms();
      },
    });
    return;
  }

  const selectRoomEl = t.closest('[data-select-room]');
  if (selectRoomEl) { selectRoom(selectRoomEl.dataset.selectRoom); return; }

  // Sidebar & header mention toggles (also used inside Settings -> Team Roster card)
  const togglePartEl = t.closest('[data-toggle-participant]');
  if (togglePartEl) {
    e.stopPropagation();
    const aid = togglePartEl.dataset.toggleParticipant;
    const enabled = togglePartEl.checked;
    await api(`/api/rooms/${state.currentRoomId}/participants/${aid}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    });
    toast(enabled ? `已启用 @${aid}` : `已静音 @${aid}`);
    await loadRooms();
    if (state.view === 'settings') renderSettingsView();
    loadSpendLedger(true).catch(() => {});
    loadAccountBalances(false, true).catch(() => {});
    loadUnifiedSessions(true).catch(() => {});
    return;
  }

  if (t.closest('[data-open-roles-modal]')) { openRolesModal(); return; }
  const swViewBtn = t.closest('[data-switch-view]');
  if (swViewBtn) { switchView(swViewBtn.dataset.switchView); return; }

  const layoutBtn = t.closest('[data-chat-layout]');
  if (layoutBtn) { setChatLayout(layoutBtn.dataset.chatLayout); return; }

  const focusAgentBtn = t.closest('[data-focus-agent]');
  if (focusAgentBtn) { setChatFocusAgent(focusAgentBtn.dataset.focusAgent); return; }

  const quickAskBtn = t.closest('[data-quick-ask-agent]');
  if (quickAskBtn) {
    const aid = quickAskBtn.dataset.quickAskAgent;
    const input = $('chat-input');
    if (input && aid) {
      input.value = `@${aid} `;
      syncMentionToolbar();
      autoResizeInput();
      input.focus();
    }
    return;
  }

  const toggleMentionEl = t.closest('[data-toggle-mention]');
  if (toggleMentionEl) { toggleMention(toggleMentionEl.dataset.toggleMention); return; }

  // Message-level actions
  const copyMsgBtn = t.closest('[data-copy-msg]');
  if (copyMsgBtn) {
    const m = msgStore.get(copyMsgBtn.dataset.copyMsg);
    if (m) { await navigator.clipboard.writeText(m.content || '').catch(() => {}); toast('已复制内容'); }
    return;
  }

  const editMsgBtn = t.closest('[data-edit-msg]');
  if (editMsgBtn) {
    const m = msgStore.get(editMsgBtn.dataset.editMsg);
    if (m) {
      $('chat-input').value = m.content || '';
      saveCurrentDraft();
      syncMentionToolbar();
      autoResizeInput();
      $('chat-input').focus();
      toast('已填回输入框，可修改后重新发送');
    }
    return;
  }

  const retryMsgBtn = t.closest('[data-retry-msg]');
  if (retryMsgBtn) {
    const m = msgStore.get(retryMsgBtn.dataset.retryMsg);
    if (!m) return;
    // Find triggering user message in the same round or prior user message
    const userOrig = state.messages.find((x) => x.round_id === m.round_id && x.sender_type === 'user')
      || [...state.messages].reverse().find((x) => x.sender_type === 'user');
    if (userOrig) {
      const stripped = userOrig.content.replace(/^\s*(?:@[a-zA-Z0-9_\u4e00-\u9fa5-]+\s*)+/, '').trim();
      await sendPromptNow(`@${m.sender_id} ${stripped}`);
    }
    return;
  }

  const reviewMsgBtn = t.closest('[data-review-msg]');
  if (reviewMsgBtn) {
    const m = msgStore.get(reviewMsgBtn.dataset.reviewMsg);
    const peer = reviewMsgBtn.dataset.reviewPeer;
    if (m && peer) {
      const excerpt = (m.content || '').slice(0, 600);
      $('chat-input').value = `@${peer} 请审查并补充刚才 @${m.sender_id} 的方案，指出遗漏、边界风险或更好的改进建议：\n\n> ${excerpt.replace(/\n/g, '\n> ')}`;
      syncMentionToolbar();
      autoResizeInput();
      $('chat-input').focus();
    }
    return;
  }

  const adoptBtn = t.closest('[data-adopt-msg]');
  if (adoptBtn) {
    const m = msgStore.get(adoptBtn.dataset.adoptMsg);
    if (m) {
      $('chat-input').value = `@${m.sender_id} 采纳你的方案，请按此方案继续细化并开始执行：`;
      syncMentionToolbar();
      autoResizeInput();
      $('chat-input').focus();
    }
    return;
  }

  const followupBtn = t.closest('[data-followup-msg]');
  if (followupBtn) {
    const m = msgStore.get(followupBtn.dataset.followupMsg);
    if (m) {
      $('chat-input').value = `@${m.sender_id} 请继续推进你负责的这部分：`;
      syncMentionToolbar();
      autoResizeInput();
      $('chat-input').focus();
    }
    return;
  }

  const collapseBtn = t.closest('[data-collapse-msg]');
  if (collapseBtn) {
    const id = collapseBtn.dataset.collapseMsg;
    if (state.collapsedMsgs.has(id)) state.collapsedMsgs.delete(id);
    else state.collapsedMsgs.add(id);
    renderMessages();
    return;
  }

  // Parallel comparison controls
  const cmpModeBtn = t.closest('[data-cmp-mode]');
  if (cmpModeBtn) {
    state.compareModes.set(cmpModeBtn.dataset.cmpRound, cmpModeBtn.dataset.cmpMode);
    renderMessages();
    return;
  }
  const cmpTabBtn = t.closest('[data-cmp-tab]');
  if (cmpTabBtn) {
    state.compareActiveTab.set(cmpTabBtn.dataset.cmpRound, cmpTabBtn.dataset.cmpTab);
    renderMessages();
    return;
  }
  if (t.closest('[data-trigger-synth]')) { triggerManualSynthesisNow(); return; }

  // Hero cards
  const heroPrompt = t.closest('[data-hero-prompt]');
  if (heroPrompt) {
    $('chat-input').value = heroPrompt.dataset.heroPrompt;
    syncMentionToolbar();
    autoResizeInput();
    $('chat-input').focus();
    return;
  }
  const heroView = t.closest('[data-hero-view]');
  if (heroView) { switchView(heroView.dataset.heroView); return; }

  // Artifacts, local files, workspace diff
  const openFileBtn = t.closest('[data-open-file]');
  if (openFileBtn) { openLocalFileSafe(openFileBtn.dataset.openFile); return; }

  const openArtBtn = t.closest('[data-open-artifact]');
  if (openArtBtn) { openArtifact(openArtBtn.dataset.openArtifact); return; }

  const diffFileBtn = t.closest('[data-diff-file]');
  if (diffFileBtn) { openWorkspaceDiff(diffFileBtn.dataset.diffFile); return; }

  // Remove staged attachment
  const remAtt = t.closest('[data-remove-att]');
  if (remAtt) {
    state.attachments.splice(Number(remAtt.dataset.removeAtt), 1);
    renderComposerAttachments();
    return;
  }

  // Inline AC & Command Palette items
  const acItem = t.closest('[data-ac-idx]');
  if (acItem) { acceptInlineAc(Number(acItem.dataset.acIdx)); return; }

  const cmdItem = t.closest('[data-cmd-idx]');
  if (cmdItem) {
    const it = state.cmdPalette.items[Number(cmdItem.dataset.cmdIdx)];
    closeCommandPalette();
    it?.run();
    return;
  }

  // Stop generation
  if (t.closest('[data-stop-room]')) { truncateCurrentRoom(); return; }

  // Toggle clickable expandable live tool/command/thinking drawer
  const liveTraceBtn = t.closest('[data-toggle-live-trace]');
  if (liveTraceBtn) {
    const tid = liveTraceBtn.dataset.toggleLiveTrace;
    if (tid) {
      const opening = !state.expandedLiveTraces.has(tid);
      if (opening) state.expandedLiveTraces.add(tid);
      else state.expandedLiveTraces.delete(tid);
      const box = document.querySelector(`[data-live-trace-box="${CSS.escape(tid)}"]`);
      box?.classList.toggle('open', opening);
      const turn = state.liveTurns.get(tid);
      if (turn) {
        const sum = buildLiveTraceSummary(turn);
        const badgesEl = document.querySelector(`[data-live-trace-badges="${CSS.escape(tid)}"]`);
        if (badgesEl) badgesEl.innerHTML = sum.badgesHtml;
        if (opening) {
          const bodyEl = document.querySelector(`[data-live-trace-body="${CSS.escape(tid)}"]`);
          if (bodyEl) {
            bodyEl.innerHTML = buildLiveTraceBodyHtml(turn);
            bodyEl.scrollTop = bodyEl.scrollHeight;
          }
        }
      }
    }
    return;
  }

  // Model effort buttons
  const rtBtn = t.closest('[data-rt-agent]');
  if (rtBtn) {
    const mVal = rtBtn.dataset.rtModel !== undefined ? rtBtn.dataset.rtModel : undefined;
    const eVal = rtBtn.dataset.rtEffort !== undefined ? rtBtn.dataset.rtEffort : undefined;
    setAgentRuntime(rtBtn.dataset.rtAgent, mVal, eVal);
    return;
  }

  // Skills, Ecology, Unified Skill Sync, CLI Updater, Spend Ledger, Sessions & Custom CLI Path Overrides
  if (t.closest('[data-open-new-skill]')) { openNewSkillModal(); return; }

  const syncAllBtn = t.closest('[data-sync-all-skill]');
  if (syncAllBtn) {
    const slug = syncAllBtn.dataset.syncAllSkill;
    try {
      const res = await api('/api/skills/sync', {
        method: 'POST',
        body: JSON.stringify({ slug, targets: ['claude', 'codex', 'agy', 'copilot', 'dsh'] }),
      });
      state.unifiedSkills = res.listing;
      if (res.discovery) { state.discovery = res.discovery; state.extensions = res.discovery.extensions || {}; }
      renderEcologyView();
      toast(`已将 /${slug} 同步至全部 Agent`);
    } catch (err) { toast(`同步失败: ${err.message}`, 'err'); }
    return;
  }

  const toggleSkillBtn = t.closest('[data-toggle-skill-slug]');
  if (toggleSkillBtn) {
    const slug = toggleSkillBtn.dataset.toggleSkillSlug;
    const aid = toggleSkillBtn.dataset.toggleSkillAgent;
    const nextEnabled = toggleSkillBtn.dataset.toggleSkillNext === 'true';
    try {
      const res = await api(`/api/skills/${encodeURIComponent(slug)}/target`, {
        method: 'PATCH',
        body: JSON.stringify({ agent_id: aid, enabled: nextEnabled }),
      });
      state.unifiedSkills = res.listing;
      if (res.discovery) { state.discovery = res.discovery; state.extensions = res.discovery.extensions || {}; }
      renderEcologyView();
      toast(nextEnabled ? `已同步 /${slug} 到 @${aid}` : `已从 @${aid} 移除 /${slug}`);
    } catch (err) { toast(err.message, 'err'); }
    return;
  }

  const updCliBtn = t.closest('[data-update-cli]');
  if (updCliBtn) { runCliUpdate(updCliBtn.dataset.updateCli); return; }

  if (t.closest('[data-refresh-spend]')) {
    loadAccountBalances(true, false);
    loadSpendLedger(false);
    return;
  }

  const spendDaysBtn = t.closest('[data-spend-days]');
  if (spendDaysBtn) {
    state.spendDays = spendDaysBtn.dataset.spendDays;
    loadSpendLedger(false);
    return;
  }

  const sessFilterBtn = t.closest('[data-sess-filter]');
  if (sessFilterBtn) {
    state.sessionsFilter = sessFilterBtn.dataset.sessFilter;
    loadUnifiedSessions();
    return;
  }
  if (t.closest('[data-refresh-sessions]')) { loadUnifiedSessions(); return; }

  const prevSessBtn = t.closest('[data-preview-session]');
  if (prevSessBtn) { openSessionPreviewModal(prevSessBtn.dataset.previewSession); return; }

  const impSessBtn = t.closest('[data-import-session]');
  if (impSessBtn) { importSessionToGroupChat(impSessBtn.dataset.importSession); return; }

  if (t.closest('[data-open-custom-pricing]')) { openCustomPricingModal(); return; }
  if (t.closest('[data-open-custom-balance]')) { openCustomBalanceModal(); return; }

  const cbPresetBtn = t.closest('[data-cb-preset]');
  if (cbPresetBtn) {
    const p = cbPresetBtn.dataset.cbPreset;
    if (p === 'newapi') {
      $('cb-header').value = 'Authorization';
      $('cb-prefix').value = 'Bearer ';
      $('cb-bal-path').value = 'data.total_available';
      $('cb-used-path').value = 'data.total_used';
      $('cb-divisor').value = '500000';
      $('cb-currency').value = 'CNY';
    } else if (p === 'deepseek') {
      $('cb-header').value = 'Authorization';
      $('cb-prefix').value = 'Bearer ';
      $('cb-bal-path').value = 'balance_infos.0.total_balance';
      $('cb-used-path').value = '';
      $('cb-divisor').value = '1';
      $('cb-currency').value = 'CNY';
    } else if (p === 'siliconflow') {
      $('cb-header').value = 'Authorization';
      $('cb-prefix').value = 'Bearer ';
      $('cb-bal-path').value = 'data.totalBalance';
      $('cb-used-path').value = '';
      $('cb-divisor').value = '1';
      $('cb-currency').value = 'CNY';
    }
    return;
  }

  const delCbBtn = t.closest('[data-del-custom-balance]');
  if (delCbBtn) {
    const aid = delCbBtn.dataset.delCustomBalance;
    try {
      const res = await api('/api/pricing/overrides', {
        method: 'PUT',
        body: JSON.stringify({ custom_balance_queries: { [aid]: null } }),
      });
      if (state.discovery) state.discovery.pricing = res.pricing;
      renderCustomBalanceList();
      loadAccountBalances(true, false).catch(() => {});
      toast(`已移除 @${aid} 的自定义余额接口`);
    } catch (err) { toast(`移除失败: ${err.message}`, 'err'); }
    return;
  }

  const delCustomModelBtn = t.closest('[data-del-custom-model]');
  if (delCustomModelBtn) {
    const mid = delCustomModelBtn.dataset.delCustomModel;
    try {
      const res = await api('/api/pricing/overrides', {
        method: 'PUT',
        body: JSON.stringify({ custom_models: { [mid]: null } }),
      });
      if (state.discovery) { state.discovery.pricing = res.pricing; state.discovery.providers = res.pricing.providers; }
      renderCustomPricingList();
      renderEcologyView();
      loadSpendLedger(true).catch(() => {});
      toast(`已移除自定义模型单价：${mid}`);
    } catch (err) { toast(`删除失败: ${err.message}`, 'err'); }
    return;
  }

  if (t.closest('[data-save-pricing]')) {
    const cur = $('eco-cur-select')?.value || 'CNY';
    const fx = Number($('eco-fx-input')?.value) || 7.2;
    const dsTier = $('eco-ds-tier-chk') ? $('eco-ds-tier-chk').checked : true;
    try {
      const res = await api('/api/pricing/overrides', {
        method: 'PUT',
        body: JSON.stringify({ display_currency: cur, usd_to_cny: fx, deepseek_time_pricing: dsTier }),
      });
      if (state.discovery) {
        state.discovery.pricing = res.pricing;
        state.discovery.providers = res.pricing.providers;
      }
      renderEcologyView();
      state.lastRenderSig = '';
      renderMessages();
      loadSpendLedger(true).catch(() => {});
      toast(`已保存计费设置（${cur} · 1$=¥${fx}）`);
    } catch (err) { toast(`保存失败: ${err.message}`, 'err'); }
    return;
  }

  const cliPathBtn = t.closest('[data-set-cli-path]');
  if (cliPathBtn) {
    openCliPathModal(cliPathBtn.dataset.setCliPath);
    return;
  }

  const revealTool = t.closest('[data-reveal-tool-path]');
  if (revealTool) {
    const targetPath = revealTool.dataset.revealToolPath;
    if (targetPath && isElectron && window.agentHubDesktop?.revealPath) {
      window.agentHubDesktop.revealPath(targetPath);
    } else if (targetPath) {
      navigator.clipboard?.writeText(targetPath).catch(() => {});
      toast(`已复制路径: ${targetPath}`);
    }
    return;
  }

  const goChat = t.closest('[data-go-chat]');
  if (goChat) { switchView('chat'); insertMention(goChat.dataset.goChat); return; }

  const useSkill = t.closest('[data-use-skill-slug], [data-pick-skill-slug]');
  if (useSkill) {
    const aid = useSkill.dataset.useSkillAgent || useSkill.dataset.pickSkillAgent;
    const slug = useSkill.dataset.useSkillSlug || useSkill.dataset.pickSkillSlug;
    $('skill-popover').classList.add('hidden');
    switchView('chat');
    $('chat-input').value = `@${aid} 使用 /${slug} `;
    syncMentionToolbar();
    autoResizeInput();
    $('chat-input').focus();
    return;
  }

  // Inline & Ops approvals, patches, input-required, maintenance
  const patchDec = t.closest('[data-decide-patch]');
  if (patchDec) {
    try {
      await api(`/api/patches/${patchDec.dataset.decidePatch}/decide`, {
        method: 'POST',
        body: JSON.stringify({ decision: patchDec.dataset.decision }),
      });
      toast(patchDec.dataset.decision === 'approved' ? '补丁已安全写入并保留备份' : '已拒绝补丁');
      await loadCurrentRoom({ forceRender: true });
      loadWorkspaceStatus().catch(() => {});
    } catch (err) { toast(err.message, 'err'); }
    return;
  }

  const patchRb = t.closest('[data-rollback-patch]');
  if (patchRb) {
    try {
      await api(`/api/patches/${patchRb.dataset.rollbackPatch}/rollback`, { method: 'POST', body: '{}' });
      toast('已原子回滚至原文件');
      await loadCurrentRoom({ forceRender: true });
    } catch (err) { toast(err.message, 'err'); }
    return;
  }

  const aprDec = t.closest('[data-decide-approval]');
  if (aprDec) {
    await api(`/api/approvals/${aprDec.dataset.decideApproval}/decide`, {
      method: 'POST',
      body: JSON.stringify({ decision: aprDec.dataset.decision }),
    });
    toast(aprDec.dataset.decision === 'approved' ? '已批准' : '已拒绝');
    await loadCurrentRoom({ forceRender: true });
    return;
  }

  const supInline = t.closest('[data-supply-inline]');
  if (supInline) {
    const tid = supInline.dataset.supplyInline;
    const val = $(`inline-inp-${tid}`)?.value || '确认继续';
    await api(`/api/tasks/${tid}/input`, { method: 'POST', body: JSON.stringify({ response_payload: { user_clarification: val }, note: val }) });
    toast('已补充参数并恢复执行');
    await loadCurrentRoom({ forceRender: true });
    return;
  }

  const supOps = t.closest('[data-supply-ops]');
  if (supOps) {
    const tid = supOps.dataset.supplyOps;
    const val = $(`inp-${tid}`)?.value || '确认继续';
    await api(`/api/tasks/${tid}/input`, { method: 'POST', body: JSON.stringify({ response_payload: { user_clarification: val }, note: val }) });
    toast('已补充参数并恢复执行');
    await loadCurrentRoom({ forceRender: true });
    return;
  }

  if (t.closest('[data-run-backup]')) { runHotBackup(); return; }
  if (t.closest('[data-run-rescan]')) { triggerLocalRescan(); return; }

  // App Settings & Self-Update actions
  if (t.closest('[data-trigger-app-check]')) { checkAppUpdateNow(false); return; }

  const applyUpdBtn = t.closest('[data-apply-app-update]');
  if (applyUpdBtn) {
    const force = applyUpdBtn.dataset.applyAppUpdate === 'true';
    askConfirm({
      title: force ? '重新覆盖安装桌面版' : '覆盖更新 AgentHub',
      desc: '将从 GitHub Releases 下载 Windows 安装包并校验 SHA-256，随后短暂关闭并自动重启应用。你的全部历史会话、SQLite 数据库与配置均完整保留。',
      okLabel: '开始下载并更新',
      onConfirm: () => applyAppUpdateNow(force),
    });
    return;
  }

  const openExtBtn = t.closest('[data-open-ext-url]');
  if (openExtBtn) {
    const u = openExtBtn.dataset.openExtUrl;
    if (isElectron && window.agentHubDesktop?.openExternal) window.agentHubDesktop.openExternal(u);
    else window.open(u, '_blank', 'noopener,noreferrer');
    return;
  }

  const openDirBtn = t.closest('[data-open-dir]');
  if (openDirBtn) {
    const dir = openDirBtn.dataset.openDir;
    if (isElectron && window.agentHubDesktop?.openPath) await window.agentHubDesktop.openPath(dir);
    else { navigator.clipboard?.writeText(dir); toast(`已复制路径: ${dir}`); }
    return;
  }

  const setThemeBtn = t.closest('[data-set-theme]');
  if (setThemeBtn) {
    await applyTheme(setThemeBtn.dataset.setTheme);
    renderSettingsView();
    return;
  }

  const fontPresetBtn = t.closest('[data-set-font-preset]');
  if (fontPresetBtn) {
    const key = fontPresetBtn.dataset.setFontPreset;
    applyFontPreference({ preset: key, customFamily: state.customFontFamily, proseSize: state.proseFontSize, persist: true });
    renderSettingsView();
    toast(`已切换字体：${FONT_PRESETS[key]?.label || key}`);
    return;
  }

  if (t.closest('[data-apply-custom-font]')) {
    const selVal = $('settings-sys-font-select')?.value?.trim() || '';
    const inpVal = $('settings-custom-font-input')?.value?.trim() || '';
    const chosen = inpVal || selVal;
    if (!chosen) { toast('请先选择或输入一个本机字体名称', 'err'); return; }
    applyFontPreference({ preset: 'custom', customFamily: chosen, proseSize: state.proseFontSize, persist: true });
    renderSettingsView();
    toast(`已应用自选字体：${chosen}`);
    return;
  }

  const proseSizeBtn = t.closest('[data-set-prose-size]');
  if (proseSizeBtn) {
    const sz = Number(proseSizeBtn.dataset.setProseSize) || 15;
    applyFontPreference({ preset: state.fontPreset, customFamily: state.customFontFamily, proseSize: sz, persist: true });
    renderSettingsView();
    toast(`已切换正文字号：${sz}px`);
    return;
  }

  if (t.closest('[data-pick-projects-root]')) {
    const inp = $('app-set-projects-root');
    if (inp) await pickFolderInto(inp);
    return;
  }

  if (t.closest('[data-save-projects-root]')) {
    try {
      const res = await api('/api/app/settings', {
        method: 'PUT',
        body: JSON.stringify({
          projects_root: $('app-set-projects-root')?.value?.trim(),
        }),
      });
      state.appSettings = res.settings;
      renderSettingsView();
      toast(`项目总根目录已保存：${res.settings.projects_root}`);
    } catch (err) { toast(`保存失败: ${err.message}`, 'err'); }
    return;
  }

  if (t.closest('[data-pick-default-ws]')) {
    const inp = $('app-set-default-ws');
    if (inp) await pickFolderInto(inp);
    return;
  }

  if (t.closest('[data-save-app-settings]')) {
    try {
      const res = await api('/api/app/settings', {
        method: 'PUT',
        body: JSON.stringify({
          default_workspace: $('app-set-default-ws')?.value?.trim(),
        }),
      });
      state.appSettings = res.settings;
      renderSettingsView();
      toast('默认工作区已保存');
    } catch (err) { toast(`保存失败: ${err.message}`, 'err'); }
    return;
  }

  if (t.closest('[data-save-settings-pricing]')) {
    try {
      const cur = $('set-cur-select')?.value || 'CNY';
      const fx = Number($('set-fx-input')?.value) || 7.2;
      const dsTier = $('set-ds-tier-chk') ? $('set-ds-tier-chk').checked : true;
      const res = await api('/api/pricing/overrides', {
        method: 'PUT',
        body: JSON.stringify({ display_currency: cur, usd_to_cny: fx, deepseek_time_pricing: dsTier }),
      });
      if (state.discovery) { state.discovery.pricing = res.pricing; state.discovery.providers = res.pricing.providers; }
      loadSpendLedger(true).catch(() => {});
      toast(`已保存计费设置（${cur} · 1$=¥${fx}）`);
    } catch (err) { toast(`保存失败: ${err.message}`, 'err'); }
    return;
  }

  const runMaint = t.closest('[data-run-maint]');
  if (runMaint) {
    const vac = runMaint.dataset.runMaint === 'true';
    try {
      const res = await api('/api/system/maintenance', {
        method: 'POST',
        body: JSON.stringify({ vacuum: vac, staging_max_age_ms: 0 }),
      });
      toast(`维护完成 (${res.duration_ms}ms) · 清理 ${res.staging_dirs_removed} 临时目录`);
      await loadSystemDiagnostics();
    } catch (err) { toast(`维护失败: ${err.message}`, 'err'); }
    return;
  }

  // FTS5 Jump + Highlight
  const ftsBtn = t.closest('[data-fts-room]');
  if (ftsBtn) {
    const rid = ftsBtn.dataset.ftsRoom;
    const mid = ftsBtn.dataset.ftsMsg;
    $('room-search').value = '';
    state.roomFilter = '';
    $('fts-search-results').classList.add('hidden');
    renderRoomsList();
    switchView('chat');
    await selectRoom(rid);
    setTimeout(() => {
      const targetEl = document.querySelector(`[data-msg-id="${CSS.escape(mid)}"]`);
      if (targetEl) {
        targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        targetEl.classList.add('msg-flash');
        setTimeout(() => targetEl.classList.remove('msg-flash'), 2000);
      }
    }, 120);
    return;
  }

  // Roles editor buttons
  const moveBtn = t.closest('[data-draft-move]');
  if (moveBtn) {
    const idx = Number(moveBtn.dataset.draftMove);
    const next = idx + Number(moveBtn.dataset.dir);
    if (next >= 0 && next < rolesDraft.length) {
      const [item] = rolesDraft.splice(idx, 1);
      rolesDraft.splice(next, 0, item);
      renderRolesEditor();
    }
    return;
  }
  const qtagBtn = t.closest('[data-draft-qtag]');
  if (qtagBtn) {
    const idx = Number(qtagBtn.dataset.draftQtag);
    if (rolesDraft[idx]) { rolesDraft[idx].role_hint = qtagBtn.dataset.qtagVal; renderRolesEditor(); }
  }
});

// Delegated change/input listeners for Model Popover & Roles Editor
document.addEventListener('change', (e) => {
  const t = e.target;
  if (!(t instanceof HTMLElement)) return;
  if (t.id === 'settings-sys-font-select' && t.value) {
    const inp = $('settings-custom-font-input');
    if (inp) inp.value = t.value;
    applyFontPreference({ preset: 'custom', customFamily: t.value, proseSize: state.proseFontSize, persist: true });
    renderSettingsView();
    toast(`已切换本机字体：${t.value}`);
    return;
  }
  if (t.dataset.msStatus && state.activeCharterProjectId) {
    const mid = t.dataset.msStatus;
    const nextStatus = t.value;
    api(`/api/projects/${state.activeCharterProjectId}/milestones/${mid}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: nextStatus }),
    }).then(async (res) => {
      state.activeMilestones = res.milestones || [];
      renderMilestonesBoard();
      await loadRoomsQuietly();
      await loadCurrentRoom();
    }).catch((err) => toast(`更新状态失败: ${err.message}`, 'err'));
    return;
  }
  if (t.dataset.familyAgent) setAgentFamily(t.dataset.familyAgent, t.value);
  else if (t.dataset.modelAgent) setAgentRuntime(t.dataset.modelAgent, t.value, undefined);
  else if (t.dataset.toggleAutocheck !== undefined) {
    api('/api/app/settings', {
      method: 'PUT',
      body: JSON.stringify({ auto_check_updates: t.checked }),
    }).then((res) => {
      state.appSettings = res.settings;
      toast(t.checked ? '已开启启动时自动检查更新' : '已关闭启动时自动检查更新');
    }).catch((err) => {
      t.checked = !t.checked;
      toast(`保存失败: ${err.message}`, 'err');
    });
  }
  else if (t.dataset.toggleCloseToTray !== undefined) {
    const nextVal = Boolean(t.checked);
    (async () => {
      try {
        const res = await api('/api/app/settings', {
          method: 'PUT',
          body: JSON.stringify({ close_to_tray: nextVal }),
        });
        if (isElectron && window.agentHubDesktop?.setCloseToTray) {
          await window.agentHubDesktop.setCloseToTray(nextVal);
        }
        if (res && typeof res === 'object') state.appSettings = res.settings || res;
        if (state.desktopInfo) state.desktopInfo.closeToTray = nextVal;
        toast(nextVal ? '已开启：关闭窗口时最小化到系统托盘' : '已关闭：点击关闭按钮将直接退出应用');
      } catch (err) {
        t.checked = !nextVal;
        toast(`保存失败: ${err.message}`, 'err');
      }
    })();
  }
  else if (t.dataset.toggleLoginItem !== undefined && isElectron && window.agentHubDesktop?.setLaunchAtLogin) {
    window.agentHubDesktop.setLaunchAtLogin(t.checked).then((res) => {
      if (state.desktopInfo) state.desktopInfo.launchAtLogin = Boolean(res.launchAtLogin);
      if (!res.ok) { t.checked = false; toast(res.reason || '设置失败', 'err'); }
      else toast(res.launchAtLogin ? '已开启 Windows 开机自启' : '已关闭开机自启');
    }).catch(() => {});
  }
  else if (t.dataset.draftEnabled !== undefined) {
    const idx = Number(t.dataset.draftEnabled);
    if (rolesDraft[idx]) rolesDraft[idx].enabled = t.checked;
  }
  else if (t.dataset.chRoleEn !== undefined) {
    const idx = Number(t.dataset.chRoleEn);
    if (state.charterRolesDraft[idx]) state.charterRolesDraft[idx].enabled = t.checked;
  }
});

let sessionsSearchTimer = null;
document.addEventListener('input', (e) => {
  const t = e.target;
  if (t instanceof HTMLInputElement && t.dataset.draftRole !== undefined) {
    const idx = Number(t.dataset.draftRole);
    if (rolesDraft[idx]) rolesDraft[idx].role_hint = t.value;
  } else if (t instanceof HTMLInputElement && t.dataset.chRoleTitle !== undefined) {
    const idx = Number(t.dataset.chRoleTitle);
    if (state.charterRolesDraft[idx]) state.charterRolesDraft[idx].role_title = t.value;
  } else if (t instanceof HTMLInputElement && t.dataset.chRoleOwn !== undefined) {
    const idx = Number(t.dataset.chRoleOwn);
    if (state.charterRolesDraft[idx]) state.charterRolesDraft[idx].ownership_paths = t.value;
  } else if (t instanceof HTMLInputElement && t.dataset.chRoleResp !== undefined) {
    const idx = Number(t.dataset.chRoleResp);
    if (state.charterRolesDraft[idx]) state.charterRolesDraft[idx].responsibilities = t.value;
  } else if (t instanceof HTMLInputElement && t.id === 'sessions-search-input') {
    state.sessionsQuery = t.value;
    if (sessionsSearchTimer) clearTimeout(sessionsSearchTimer);
    sessionsSearchTimer = setTimeout(() => loadUnifiedSessions(), 180);
  }
});

/* ---------------- Direct Control Bindings ---------------- */
document.querySelectorAll('.sb-nav-item[data-view]').forEach((b) => {
  b.addEventListener('click', () => switchView(b.dataset.view));
});
$('btn-toggle-sidebar').addEventListener('click', () => {
  const collapsed = $('app-frame').classList.toggle('sidebar-collapsed');
  localStorage.setItem(`${LS_PREFIX}sb_collapsed`, collapsed ? '1' : '0');
  requestAnimationFrame(() => {
    if (!$('chat-drawer')?.classList.contains('hidden')) {
      applyDrawerWidth(state.browser.drawerWidth, false);
    } else {
      scheduleBrowserBoundsSync();
    }
  });
});
$('btn-theme-toggle').addEventListener('click', () => {
  const order = ['light', 'dark', 'system'];
  const next = order[(order.indexOf(state.themePref) + 1) % order.length];
  applyTheme(next);
  toast(`外观已切换为：${next === 'light' ? '浅色' : next === 'dark' ? '深色' : '跟随系统'}`);
});
$('btn-cmd-palette').addEventListener('click', openCommandPalette);
$('cmd-palette-input').addEventListener('input', () => { state.cmdPalette.selectedIdx = 0; renderCommandPalette(); });
$('cmd-palette-input').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    state.cmdPalette.selectedIdx = Math.min(state.cmdPalette.items.length - 1, state.cmdPalette.selectedIdx + 1);
    renderCommandPalette();
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    state.cmdPalette.selectedIdx = Math.max(0, state.cmdPalette.selectedIdx - 1);
    renderCommandPalette();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const it = state.cmdPalette.items[state.cmdPalette.selectedIdx];
    closeCommandPalette();
    it?.run();
  }
});
$('cmd-palette-modal').addEventListener('click', (e) => { if (e.target === $('cmd-palette-modal')) closeCommandPalette(); });

$('status-discovery-btn').addEventListener('click', () => switchView('ecology'));
$('status-balance-btn').addEventListener('click', () => switchView('spend'));
$('status-spend-btn').addEventListener('click', () => switchView('spend'));
$('btn-title-rescan').addEventListener('click', triggerLocalRescan);
$('btn-title-settings').addEventListener('click', () => switchView('settings'));
$('btn-settings-check-update').addEventListener('click', () => checkAppUpdateNow(false));
$('btn-eco-rescan').addEventListener('click', triggerLocalRescan);
$('btn-eco-check-updates').addEventListener('click', checkCliUpdatesNow);
document.querySelectorAll('#eco-tabs .seg-btn').forEach((b) => {
  b.addEventListener('click', () => switchEcoTab(b.dataset.ecotab));
});

$('new-skill-close').addEventListener('click', () => $('new-skill-modal').classList.add('hidden'));
$('new-skill-cancel').addEventListener('click', () => $('new-skill-modal').classList.add('hidden'));
$('new-skill-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const targets = ['claude', 'codex', 'agy', 'copilot', 'dsh'].filter((id) => $(`new-skill-tgt-${id}`)?.checked);
  if (targets.length === 0) { toast('请至少选择一个目标 Agent', 'err'); return; }
  try {
    const res = await api('/api/skills/create', {
      method: 'POST',
      body: JSON.stringify({
        slug: $('new-skill-slug').value.trim(),
        name: $('new-skill-name').value.trim(),
        description: $('new-skill-desc').value.trim(),
        instructions: $('new-skill-body').value.trim(),
        targets,
      }),
    });
    state.unifiedSkills = res.listing;
    if (res.discovery) { state.discovery = res.discovery; state.extensions = res.discovery.extensions || {}; }
    $('new-skill-modal').classList.add('hidden');
    renderEcologyView();
    toast(`已创建并同步 /${res.slug} 至 ${targets.map((x) => `@${x}`).join(' ')}`);
  } catch (err) { toast(`创建失败: ${err.message}`, 'err'); }
});

$('session-preview-close').addEventListener('click', () => $('session-preview-modal').classList.add('hidden'));
$('session-preview-import').addEventListener('click', () => {
  if (state.previewSessionId) importSessionToGroupChat(state.previewSessionId);
});

$('custom-pricing-close').addEventListener('click', () => $('custom-pricing-modal').classList.add('hidden'));
$('custom-pricing-cancel').addEventListener('click', () => $('custom-pricing-modal').classList.add('hidden'));

function openCustomBalanceModal() {
  renderCustomBalanceList();
  $('custom-balance-modal').classList.remove('hidden');
}

function renderCustomBalanceList() {
  const listEl = $('custom-balance-list');
  if (!listEl) return;
  const map = state.discovery?.pricing?.overrides?.custom_balance_queries || {};
  const entries = Object.entries(map).filter(([, v]) => v && v.url);
  if (entries.length === 0) {
    listEl.innerHTML = '<div class="muted" style="padding:6px 2px;">暂未配置自定义余额接口（当前所有主流服务商、DSH、Copilot、Agy 与 NewAPI 中转站均已自动内置）</div>';
    return;
  }
  listEl.innerHTML = entries.map(([aid, cfg]) => `
    <div class="role-row-card" style="padding:8px 11px;">
      <div class="row-between">
        <strong>@${esc(aid)} · ${esc(cfg.label || '自定义接口')}</strong>
        <button type="button" class="btn-ghost-xs" style="color:var(--err);" data-del-custom-balance="${esc(aid)}">移除</button>
      </div>
      <div class="muted" style="font-family:var(--mono);font-size:11px;word-break:break-all;">
        ${esc(cfg.url)} · 路径: ${esc(cfg.balance_path)} (÷${esc(cfg.divisor || 1)} ${esc(cfg.currency || 'CNY')})
      </div>
    </div>
  `).join('');
}

$('custom-balance-close').addEventListener('click', () => $('custom-balance-modal').classList.add('hidden'));
$('custom-balance-cancel').addEventListener('click', () => $('custom-balance-modal').classList.add('hidden'));
$('custom-balance-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const aid = $('cb-agent').value;
  const urlVal = $('cb-url').value.trim();
  if (!aid || !urlVal) return;
  try {
    const res = await api('/api/pricing/overrides', {
      method: 'PUT',
      body: JSON.stringify({
        custom_balance_queries: {
          [aid]: {
            enabled: true,
            label: $('cb-label').value.trim(),
            url: urlVal,
            auth_header: $('cb-header').value.trim() || 'Authorization',
            auth_prefix: $('cb-prefix').value,
            balance_path: $('cb-bal-path').value.trim() || 'data.total_available',
            used_path: $('cb-used-path').value.trim(),
            currency: $('cb-currency').value || 'CNY',
            divisor: Number($('cb-divisor').value) || 1,
          },
        },
      }),
    });
    if (state.discovery) state.discovery.pricing = res.pricing;
    renderCustomBalanceList();
    await loadAccountBalances(true, false);
    toast(`已保存 @${aid} 自定义余额接口并刷新查询`);
  } catch (err) { toast(`保存失败: ${err.message}`, 'err'); }
});
$('custom-pricing-add-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const mid = $('cp-model-id').value.trim().toLowerCase();
  if (!mid) return;
  try {
    const res = await api('/api/pricing/overrides', {
      method: 'PUT',
      body: JSON.stringify({
        custom_models: {
          [mid]: {
            display_name: mid,
            input: Number($('cp-in').value) || 0,
            output: Number($('cp-out').value) || 0,
            cache_read: Number($('cp-cr').value) || 0,
            cache_write: Number($('cp-cw').value) || 0,
          },
        },
      }),
    });
    if (state.discovery) { state.discovery.pricing = res.pricing; state.discovery.providers = res.pricing.providers; }
    $('cp-model-id').value = '';
    renderCustomPricingList();
    renderEcologyView();
    loadSpendLedger(true).catch(() => {});
    toast(`已保存自定义单价：${mid}`);
  } catch (err) { toast(`保存失败: ${err.message}`, 'err'); }
});
$('custom-pricing-save-mult').addEventListener('click', async () => {
  try {
    const res = await api('/api/pricing/overrides', {
      method: 'PUT',
      body: JSON.stringify({
        agent_multipliers: {
          claude: Number($('cp-mult-claude')?.value) || 1,
          codex: Number($('cp-mult-codex')?.value) || 1,
          agy: Number($('cp-mult-agy')?.value) || 1,
          copilot: Number($('cp-mult-copilot')?.value) || 1,
          dsh: Number($('cp-mult-dsh')?.value) || 1,
        },
      }),
    });
    if (state.discovery) { state.discovery.pricing = res.pricing; state.discovery.providers = res.pricing.providers; }
    $('custom-pricing-modal').classList.add('hidden');
    renderEcologyView();
    loadSpendLedger(true).catch(() => {});
    toast('已保存各 Agent 渠道倍率');
  } catch (err) { toast(`保存失败: ${err.message}`, 'err'); }
});
$('room-title').addEventListener('dblclick', () => state.currentRoomId && promptRenameRoom(state.currentRoomId));

document.querySelectorAll('#ops-tabs .seg-btn').forEach((b) => b.addEventListener('click', () => switchOpsTab(b.dataset.opstab)));
document.querySelectorAll('#drawer-tabs .drawer-tab').forEach((b) => b.addEventListener('click', () => switchDrawerTab(b.dataset.dtab)));
document.querySelectorAll('#eco-filter-seg .seg-btn').forEach((b) => {
  b.addEventListener('click', () => {
    state.ecoFilter = b.dataset.agent;
    document.querySelectorAll('#eco-filter-seg .seg-btn').forEach((x) => x.classList.toggle('active', x === b));
    renderEcologyView();
  });
});
$('eco-search').addEventListener('input', (e) => { state.ecoSearch = e.target.value; renderEcologyView(); });

$('btn-open-browser-pane')?.addEventListener('click', () => {
  const drawerHidden = $('chat-drawer').classList.contains('hidden');
  if (!drawerHidden && state.drawerTab === 'browser') toggleRightDrawer(true);
  else openBuiltInBrowser();
});
$('btn-toggle-drawer').addEventListener('click', () => toggleRightDrawer(false));
$('btn-close-drawer').addEventListener('click', () => toggleRightDrawer(true));
$('btn-drawer-refresh').addEventListener('click', () => {
  if (state.drawerTab === 'browser') {
    window.agentHubDesktop?.browser?.reload().catch(() => {});
    probeBrowserLocalServers(true).catch(() => {});
  } else {
    loadWorkspaceStatus();
    loadOpsData().catch(() => {});
  }
});

// Resizable Right Workbench Drawer Handle
(() => {
  const handle = $('drawer-resize-handle');
  if (!handle) return;
  let dragging = false;
  handle.addEventListener('mousedown', (e) => {
    e.preventDefault();
    dragging = true;
    handle.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const nextW = window.innerWidth - e.clientX;
    applyDrawerWidth(nextW, false);
  });
  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    handle.classList.remove('dragging');
    document.body.style.cursor = '';
    localStorage.setItem(`${LS_PREFIX}drawer_w`, String(state.browser.drawerWidth));
    scheduleBrowserBoundsSync();
  });
})();

// Built-In Browser Toolbar Bindings
$('btn-browser-new-tab')?.addEventListener('click', async () => {
  if (!window.agentHubDesktop?.browser) return;
  state.browser.state = await window.agentHubDesktop.browser.newTab('about:blank');
  renderBuiltInBrowserChrome();
  $('browser-url-input')?.focus();
});
$('btn-browser-back')?.addEventListener('click', () => window.agentHubDesktop?.browser?.back().catch(() => {}));
$('btn-browser-fwd')?.addEventListener('click', () => window.agentHubDesktop?.browser?.forward().catch(() => {}));
$('btn-browser-reload')?.addEventListener('click', () => {
  if (state.browser.state?.active_tab?.loading) window.agentHubDesktop?.browser?.stop().catch(() => {});
  else window.agentHubDesktop?.browser?.reload().catch(() => {});
});
$('browser-url-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const val = $('browser-url-input')?.value?.trim();
  if (!val) return;
  $('browser-url-input').blur();
  await openBuiltInBrowser(val);
});
$('btn-browser-devtools')?.addEventListener('click', () => {
  window.agentHubDesktop?.browser?.openDevTools().catch((err) => toast(`DevTools 失败: ${err.message}`, 'err'));
});
$('btn-browser-wide')?.addEventListener('click', () => {
  const wideW = Math.round(window.innerWidth * 0.56);
  const isWide = state.browser.drawerWidth >= Math.round(window.innerWidth * 0.46);
  applyDrawerWidth(isWide ? 420 : Math.max(620, wideW), true);
});
$('btn-browser-ext')?.addEventListener('click', () => {
  const curUrl = state.browser.state?.active_tab?.url;
  if (curUrl && /^https?:\/\//i.test(curUrl)) {
    window.agentHubDesktop?.openExternal?.(curUrl);
  } else {
    toast('当前未打开有效网页');
  }
});
$('btn-browser-probe')?.addEventListener('click', () => probeBrowserLocalServers(false));
$('btn-browser-capture')?.addEventListener('click', captureBuiltInBrowserToChat);
$('btn-browser-errors')?.addEventListener('click', pasteBrowserErrorsToChat);
$('btn-browser-clear-console')?.addEventListener('click', async () => {
  if (!window.agentHubDesktop?.browser) return;
  await window.agentHubDesktop.browser.getConsole({ level: 'all', limit: 1, clear: true }).catch(() => {});
  state.browser.state = await window.agentHubDesktop.browser.getState();
  renderBuiltInBrowserChrome();
  toast('已清空当前标签页控制台日志');
});
$('btn-diff-close').addEventListener('click', () => $('drawer-ws-diff-box').classList.add('hidden'));
$('btn-diff-reveal').addEventListener('click', () => {
  if (state.drawerDiffPath && isElectron && window.agentHubDesktop?.revealPath) {
    window.agentHubDesktop.revealPath(state.drawerDiffPath);
  }
});
$('btn-prev-copy').addEventListener('click', async () => {
  await navigator.clipboard.writeText(state.drawerPreview.content || '').catch(() => {});
  toast('已复制预览内容');
});
$('btn-prev-reveal').addEventListener('click', () => {
  if (state.drawerPreview.absPath && isElectron && window.agentHubDesktop?.revealPath) {
    window.agentHubDesktop.revealPath(state.drawerPreview.absPath);
  }
});
$('btn-prev-patch').addEventListener('click', () => requestPatchApply(state.drawerPreview.artifact));

$('btn-open-ws').addEventListener('click', () => openRightDrawer('workspace'));
$('status-ws-btn').addEventListener('click', () => openRightDrawer('workspace'));

// Intentional sticky-follow scroll tracking: scrolling UP by even 1 notch detaches immediately!
const chatTimelineEl = $('chat-timeline');
chatTimelineEl.addEventListener('wheel', (e) => {
  if (state.chatLayout === 'split3') {
    const colBody = e.target instanceof Element ? e.target.closest('.split3-col-body[data-split3-scroll]') : null;
    if (colBody) {
      const aid = colBody.dataset.split3Scroll;
      if (e.deltaY < 0) state.split3AutoFollow.set(aid, false);
    }
    return;
  }
  if (e.deltaY < 0) {
    detachTimelineAutoFollow();
  }
}, { passive: true });

chatTimelineEl.addEventListener('pointerdown', (e) => {
  // Clicking/dragging directly on the vertical scrollbar track immediately detaches auto-follow
  if (state.chatLayout === 'split3') return;
  const rect = chatTimelineEl.getBoundingClientRect();
  if (e.clientX >= rect.right - 18) {
    detachTimelineAutoFollow();
  }
}, { passive: true });

chatTimelineEl.addEventListener('scroll', () => {
  const curTop = chatTimelineEl.scrollTop;
  const dist = chatTimelineEl.scrollHeight - curTop - chatTimelineEl.clientHeight;
  // Moving UP is ALWAYS user intent (scrollTimelineToBottom only ever moves down)
  if (curTop < lastTimelineScrollTop - 2) {
    state.chatAutoFollow = false;
  } else if (!timelineIgnoreNextScroll && performance.now() > timelineSmoothUntil) {
    if (dist <= 16) {
      state.chatAutoFollow = true;
    } else if (dist > 40) {
      state.chatAutoFollow = false;
    }
  }
  lastTimelineScrollTop = curTop;
  updateScrollBottomBtn();
}, { passive: true });

chatTimelineEl.addEventListener('scroll', (e) => {
  const colBody = e.target instanceof Element ? e.target.closest('.split3-col-body[data-split3-scroll]') : null;
  if (!colBody) return;
  const aid = colBody.dataset.split3Scroll;
  const dist = colBody.scrollHeight - colBody.scrollTop - colBody.clientHeight;
  state.split3AutoFollow.set(aid, dist <= 24);
}, true);

$('btn-scroll-bottom').addEventListener('click', () => scrollTimelineToBottom(true));
$('btn-load-more').addEventListener('click', async () => {
  const oldest = state.messages[0]?.created_at;
  if (oldest) await loadCurrentRoom({ forceRender: true, prependBefore: oldest });
});

// FTS5 Search
let ftsTimer = null;
$('room-search').addEventListener('input', (e) => {
  state.roomFilter = e.target.value;
  renderRoomsList();
  const q = state.roomFilter.trim();
  const box = $('fts-search-results');
  if (!q) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  if (ftsTimer) clearTimeout(ftsTimer);
  ftsTimer = setTimeout(async () => {
    try {
      const res = await api(`/api/rooms/search?q=${encodeURIComponent(q)}&limit=12`);
      const hits = res.matches || [];
      if (hits.length === 0) { box.classList.add('hidden'); box.innerHTML = ''; return; }
      box.classList.remove('hidden');
      box.innerHTML = `<div class="fts-head">消息匹配 (${hits.length})</div>` + hits
        .map((m) => `
          <button type="button" class="fts-item" data-fts-room="${esc(m.room_id)}" data-fts-msg="${esc(m.room_msg_id)}">
            <div class="fts-item-top"><span>${esc(m.room_title || m.room_id)}</span><span class="muted">@${esc(m.sender_id)}</span></div>
            <div class="fts-item-snip">${esc(m.content.replace(/\s+/g, ' ').slice(0, 90))}</div>
          </button>
        `)
        .join('');
    } catch { box.classList.add('hidden'); }
  }, 180);
});

// Composer Mentions & Attachments
$('btn-mention-default').addEventListener('click', () => insertMention(''));
document.querySelectorAll('[data-mention-toggle]').forEach((b) => b.addEventListener('click', () => toggleMention(b.dataset.mentionToggle)));
document.querySelectorAll('[data-mention-all]').forEach((b) => b.addEventListener('click', () => insertMention('@all')));

$('chat-input').addEventListener('input', () => {
  saveCurrentDraft();
  syncMentionToolbar();
  autoResizeInput();
  handleComposerInlineAc();
});

$('chat-input').addEventListener('paste', async (e) => {
  const items = e.clipboardData?.items || [];
  for (const it of items) {
    if (it.kind === 'file') {
      const file = it.getAsFile();
      if (file) {
        e.preventDefault();
        try {
          await uploadBrowserFile(file);
          toast(`已附加剪贴板${file.type.startsWith('image/') ? '截图' : '文件'}`);
        } catch (err) { toast(`附加失败: ${err.message}`, 'err'); }
      }
    }
  }
});

async function triggerPickLocalFiles() {
  if (isElectron && window.agentHubDesktop?.pickFiles) {
    const picked = await window.agentHubDesktop.pickFiles(state.room?.workspace_dir || undefined);
    for (const f of picked || []) addLocalFileRef(f.path, f.name, f.size, 'file');
    if (picked?.length) toast(`已附加 ${picked.length} 个本地文件`);
  } else {
    $('hidden-file-input').click();
  }
}

async function triggerPickLocalFolders() {
  if (isElectron && window.agentHubDesktop?.pickFolders) {
    const picked = await window.agentHubDesktop.pickFolders(state.room?.workspace_dir || undefined);
    for (const d of picked || []) addLocalFileRef(d.path, d.name, 0, 'folder');
    if (picked?.length) toast(`已引用 ${picked.length} 个本地文件夹`);
  } else {
    const manual = window.prompt('输入要引用的本地 Windows 文件夹路径：', state.room?.workspace_dir || '');
    if (manual && manual.trim()) {
      addLocalFileRef(manual.trim(), null, 0, 'folder');
      toast('已引用本地文件夹');
    }
  }
}

$('btn-attach-file').addEventListener('click', (e) => {
  e.stopPropagation();
  const pop = $('attach-popover');
  if (!pop) {
    triggerPickLocalFiles();
    return;
  }
  const opening = pop.classList.contains('hidden');
  closeAllComposerPopovers();
  if (opening) pop.classList.remove('hidden');
});
document.querySelectorAll('#attach-popover [data-attach-action]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const action = btn.dataset.attachAction;
    closeAllComposerPopovers();
    if (action === 'snip-region') {
      await captureScreenRegionToChat({ hideMainWindow: false });
    } else if (action === 'snip-hide-window') {
      await captureScreenRegionToChat({ hideMainWindow: true });
    } else if (action === 'snip-browser') {
      await captureBuiltInBrowserToChat();
    } else if (action === 'paste-clipboard-img') {
      await pasteClipboardImageToChat();
    } else if (action === 'pick-files') {
      await triggerPickLocalFiles();
    } else if (action === 'pick-folders') {
      await triggerPickLocalFolders();
    }
  });
});
$('btn-attach-folder')?.addEventListener('click', triggerPickLocalFolders);

// Native Modal Bindings: Custom CLI Path & Rename Room (replaces unsupported Electron window.prompt)
$('cli-path-close')?.addEventListener('click', () => $('cli-path-modal')?.classList.add('hidden'));
$('cli-path-cancel')?.addEventListener('click', () => $('cli-path-modal')?.classList.add('hidden'));
$('btn-cli-path-browse')?.addEventListener('click', async () => {
  if (isElectron && window.agentHubDesktop?.pickCliFile) {
    const picked = await window.agentHubDesktop.pickCliFile($('cli-path-input')?.value?.trim() || undefined);
    if (picked) $('cli-path-input').value = picked;
  } else if (isElectron && window.agentHubDesktop?.pickFiles) {
    const picked = await window.agentHubDesktop.pickFiles();
    if (picked?.[0]?.path) $('cli-path-input').value = picked[0].path;
  } else {
    toast('请直接粘贴本机可执行文件的完整 Windows 路径');
  }
});
$('btn-cli-path-reset')?.addEventListener('click', async () => {
  if (!pendingCliPathAgentId) return;
  await submitCliPathOverride(pendingCliPathAgentId, '');
});
$('cli-path-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!pendingCliPathAgentId) return;
  await submitCliPathOverride(pendingCliPathAgentId, $('cli-path-input')?.value || '');
});

$('rename-room-close')?.addEventListener('click', () => $('rename-room-modal')?.classList.add('hidden'));
$('rename-room-cancel')?.addEventListener('click', () => $('rename-room-modal')?.classList.add('hidden'));
$('rename-room-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const roomId = pendingRenameRoomId;
  const nextTitle = ($('rename-room-input')?.value || '').trim();
  if (!roomId || !nextTitle) return;
  try {
    await api(`/api/rooms/${roomId}`, {
      method: 'PATCH',
      body: JSON.stringify({ title: nextTitle }),
    });
    $('rename-room-modal')?.classList.add('hidden');
    toast('已重命名会话');
    await loadRooms();
  } catch (err) {
    toast(`重命名失败: ${err.message}`, 'err');
  }
});
$('hidden-file-input').addEventListener('change', async (e) => {
  for (const file of Array.from(e.target.files || [])) {
    try { await uploadBrowserFile(file); } catch (err) { toast(err.message, 'err'); }
  }
  e.target.value = '';
});

// Drag & Drop local folders and files onto Composer
const dropzone = $('composer-dropzone');
dropzone.addEventListener('dragover', (e) => { e.preventDefault(); $('drop-overlay').classList.remove('hidden'); });
dropzone.addEventListener('dragleave', (e) => {
  if (!dropzone.contains(e.relatedTarget)) $('drop-overlay').classList.add('hidden');
});
dropzone.addEventListener('drop', async (e) => {
  e.preventDefault();
  $('drop-overlay').classList.add('hidden');
  const files = Array.from(e.dataTransfer?.files || []);
  if (files.length === 0) return;

  if (isElectron && window.agentHubDesktop?.getPathForFile && window.agentHubDesktop?.inspectPaths) {
    const nativePaths = files.map((f) => window.agentHubDesktop.getPathForFile(f)).filter(Boolean);
    if (nativePaths.length > 0) {
      try {
        const inspected = await window.agentHubDesktop.inspectPaths(nativePaths);
        let dirCnt = 0;
        let fileCnt = 0;
        for (const item of inspected || []) {
          addLocalFileRef(item.path, item.name, item.size, item.kind);
          if (item.kind === 'folder') dirCnt += 1;
          else fileCnt += 1;
        }
        if (dirCnt || fileCnt) {
          const parts = [];
          if (dirCnt) parts.push(`${dirCnt} 个文件夹`);
          if (fileCnt) parts.push(`${fileCnt} 个文件`);
          toast(`已引用 ${parts.join('、')}`);
          return;
        }
      } catch { /* fallback below */ }
    }
  }

  for (const file of files) {
    try { await uploadBrowserFile(file); } catch (err) { toast(err.message, 'err'); }
  }
});

// Popovers
$('btn-skill-picker').addEventListener('click', (e) => {
  e.stopPropagation();
  const pop = $('skill-popover');
  const opening = pop.classList.contains('hidden');
  closeAllComposerPopovers();
  if (opening) {
    pop.classList.remove('hidden');
    renderSkillPopover();
    $('skill-pop-search').value = '';
    $('skill-pop-search').focus();
  }
});
$('skill-pop-search').addEventListener('input', renderSkillPopover);

$('btn-perm-picker').addEventListener('click', (e) => {
  e.stopPropagation();
  const pop = $('perm-popover');
  const opening = pop.classList.contains('hidden');
  closeAllComposerPopovers();
  if (opening) { syncRuntimeControlPills(); pop.classList.remove('hidden'); }
});
document.querySelectorAll('#perm-popover [data-perm-mode]').forEach((btn) => {
  btn.addEventListener('click', () => setRoomPermissionMode(btn.dataset.permMode));
});

$('btn-model-picker').addEventListener('click', (e) => {
  e.stopPropagation();
  const pop = $('model-popover');
  const opening = pop.classList.contains('hidden');
  closeAllComposerPopovers();
  if (opening) { renderModelPopover(); pop.classList.remove('hidden'); }
});
$('btn-reset-models').addEventListener('click', async () => {
  if (!state.currentRoomId || !state.room) return;
  try {
    const res = await api(`/api/rooms/${state.currentRoomId}/runtime-config`, {
      method: 'PUT',
      body: JSON.stringify({
        participants: state.room.participants.map((p) => ({ agent_id: p.agent_id, model_override: '', effort_level: '' })),
      }),
    });
    state.room = res.room;
    syncRuntimeControlPills();
    renderModelPopover();
    toast('已全部恢复本机默认模型与思考强度');
  } catch (err) { toast(`重置失败: ${err.message}`, 'err'); }
});

// Confirm Dialog
$('confirm-close').addEventListener('click', closeConfirm);
$('confirm-cancel').addEventListener('click', closeConfirm);
$('confirm-ok').addEventListener('click', async () => {
  const fn = state.confirmAction;
  closeConfirm();
  if (fn) {
    try { await fn(); } catch (err) { toast(err.message, 'err'); }
  }
});

// Roles Modal
$('btn-assign-roles').addEventListener('click', openRolesModal);
$('roles-close').addEventListener('click', () => $('roles-modal').classList.add('hidden'));
$('roles-cancel').addEventListener('click', () => $('roles-modal').classList.add('hidden'));
document.querySelectorAll('[data-role-preset]').forEach((b) => {
  b.addEventListener('click', () => {
    const configs = {
      std: [
        { agent_id: 'claude', role_hint: '架构师' },
        { agent_id: 'codex', role_hint: '主力程序员' },
        { agent_id: 'agy', role_hint: '产品经理' },
      ],
      'pm-agy': [
        { agent_id: 'agy', role_hint: '产品经理' },
        { agent_id: 'codex', role_hint: '主力程序员' },
        { agent_id: 'claude', role_hint: '架构审查' },
      ],
      'dev-codex': [
        { agent_id: 'codex', role_hint: '主程' },
        { agent_id: 'claude', role_hint: '架构师' },
        { agent_id: 'agy', role_hint: '测试与体验' },
      ],
      'full-5': [
        { agent_id: 'claude', role_hint: '总架构师' },
        { agent_id: 'codex', role_hint: '核心后端主程' },
        { agent_id: 'agy', role_hint: '产品与验收' },
        { agent_id: 'copilot', role_hint: '前端与工具链' },
        { agent_id: 'dsh', role_hint: '算法与测试审计' },
      ],
    };
    const chosen = configs[b.dataset.rolePreset];
    if (!chosen) return;
    const byId = new Map(rolesDraft.map((r) => [r.agent_id, r]));
    rolesDraft = chosen.filter((c) => byId.has(c.agent_id)).map((c) => ({ ...byId.get(c.agent_id), role_hint: c.role_hint, enabled: true }));
    for (const r of byId.values()) if (!rolesDraft.some((x) => x.agent_id === r.agent_id)) rolesDraft.push(r);
    renderRolesEditor();
  });
});
$('btn-save-roles').addEventListener('click', async () => {
  if (!state.currentRoomId) return;
  try {
    await api(`/api/rooms/${state.currentRoomId}/roles`, {
      method: 'PUT',
      body: JSON.stringify({
        participants: rolesDraft.map((p, idx) => ({ agent_id: p.agent_id, role_hint: p.role_hint, priority_rank: idx + 1, enabled: p.enabled })),
      }),
    });
    $('roles-modal').classList.add('hidden');
    toast('已更新成员角色与顺位');
    await loadRooms();
  } catch (err) { toast(`保存失败: ${err.message}`, 'err'); }
});

// Folder Pickers & Settings Modal
async function pickFolderInto(inputEl) {
  if (isElectron && window.agentHubDesktop?.pickFolder) {
    const picked = await window.agentHubDesktop.pickFolder(inputEl.value || undefined);
    if (picked) inputEl.value = picked;
  } else { toast('请直接输入本地 Windows 路径'); }
}
$('btn-pick-folder').addEventListener('click', () => pickFolderInto($('setting-workspace')));
$('btn-new-room-pick').addEventListener('click', () => pickFolderInto($('new-room-ws')));

$('btn-room-settings').addEventListener('click', openRoomSettings);
$('btn-dock-mode').addEventListener('click', openRoomSettings);
$('settings-close').addEventListener('click', () => $('settings-modal').classList.add('hidden'));
$('settings-cancel').addEventListener('click', () => $('settings-modal').classList.add('hidden'));
$('btn-save-settings').addEventListener('click', async () => {
  if (!state.currentRoomId) return;
  try {
    await api(`/api/rooms/${state.currentRoomId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        title: $('setting-title').value.trim() || undefined,
        workspace_dir: $('setting-workspace').value.trim() || undefined,
        permission_mode: $('setting-perm-mode').value,
        default_mode: $('setting-mode').value,
        max_hops_per_round: Number($('setting-max-hops').value) || 5,
        direct_agent_id: $('setting-direct-agent') ? ($('setting-direct-agent').value || null) : undefined,
        auto_synthesize: $('setting-auto-synth').checked,
        auto_failover: $('setting-auto-failover').checked,
      }),
    });
    $('settings-modal').classList.add('hidden');
    toast('会话设置已保存');
    await loadRooms();
  } catch (err) { toast(`保存失败: ${err.message}`, 'err'); }
});

// New Project & Project Charter Modals
$('btn-new-project').addEventListener('click', openNewProjectModal);
$('new-project-close').addEventListener('click', () => $('new-project-modal').classList.add('hidden'));
$('new-project-cancel').addEventListener('click', () => $('new-project-modal').classList.add('hidden'));
$('new-proj-mode-auto').addEventListener('click', () => setNewProjectDirMode('auto'));
$('new-proj-mode-existing').addEventListener('click', () => setNewProjectDirMode('existing'));
$('new-proj-name').addEventListener('input', updateNewProjectDirPreview);
$('new-proj-root').addEventListener('input', updateNewProjectDirPreview);
$('new-proj-folder').addEventListener('input', () => {
  newProjFolderTouched = $('new-proj-folder').value.trim().length > 0;
  updateNewProjectDirPreview();
});
$('new-proj-ws').addEventListener('input', updateNewProjectDirPreview);
$('btn-new-proj-pick-root').addEventListener('click', async () => {
  await pickFolderInto($('new-proj-root'));
  updateNewProjectDirPreview();
});
$('btn-new-proj-pick').addEventListener('click', async () => {
  await pickFolderInto($('new-proj-ws'));
  updateNewProjectDirPreview();
});
$('new-project-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const name = $('new-proj-name').value.trim();
    const payload = {
      name,
      preset: $('new-proj-preset').value,
      initial_room_title: $('new-proj-first-room').value.trim() || '立项与方案对齐',
      charter: {
        goal: $('new-proj-goal').value.trim(),
        stack: $('new-proj-stack').value.trim(),
        stage: '立项与规划',
      },
    };
    if (newProjDirMode === 'auto') {
      payload.auto_create_dir = true;
      payload.projects_root = $('new-proj-root').value.trim() || null;
      payload.folder_name = $('new-proj-folder').value.trim() || name;
      payload.save_projects_root = true;
    } else {
      const existingWs = $('new-proj-ws').value.trim();
      if (!existingWs) {
        toast('请先选择本机已有项目文件夹，或切回「自动新建文件夹」', 'err');
        return;
      }
      payload.auto_create_dir = false;
      payload.workspace_dir = existingWs;
    }
    const res = await api('/api/projects', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (res.projects_root && state.appSettings) {
      state.appSettings.projects_root = res.projects_root;
    }
    $('new-project-modal').classList.add('hidden');
    toast(res.created_dir
      ? `已创建项目「${res.project.name}」并新建文件夹：${res.project.workspace_dir}`
      : `已创建项目「${res.project.name}」（目录：${res.project.workspace_dir}）`);
    switchView('chat');
    await loadRooms();
    if (res.initial_room?.room_id) await selectRoom(res.initial_room.room_id);
  } catch (err) { toast(`创建项目失败: ${err.message}`, 'err'); }
});

$('btn-open-project-charter').addEventListener('click', () => {
  if (state.room?.project_id) openProjectCharterModal(state.room.project_id, 'charter');
});
$('btn-open-project-milestones')?.addEventListener('click', () => {
  if (state.room?.project_id) openProjectCharterModal(state.room.project_id, 'milestones');
});
$('ms-add-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.activeCharterProjectId) return;
  const title = $('ms-in-title')?.value?.trim();
  if (!title) return;
  try {
    const res = await api(`/api/projects/${state.activeCharterProjectId}/milestones`, {
      method: 'POST',
      body: JSON.stringify({
        phase: $('ms-in-phase')?.value?.trim() || '',
        title,
        owner_agent_id: $('ms-in-owner')?.value || '',
        acceptance_criteria: $('ms-in-acc')?.value?.trim() || '',
        status: 'todo',
      }),
    });
    state.activeMilestones = res.milestones || [];
    $('ms-in-title').value = '';
    $('ms-in-acc').value = '';
    renderMilestonesBoard();
    await loadRoomsQuietly();
    await loadCurrentRoom();
    toast('已添加里程碑');
  } catch (err) { toast(`添加失败: ${err.message}`, 'err'); }
});
$('btn-ai-plan-milestones')?.addEventListener('click', async () => {
  $('project-charter-modal').classList.add('hidden');
  if (!state.currentRoomId) return;
  if (isRoomGenerating()) { toast('当前有成员正在回复中，请稍候'); return; }
  try {
    await sendPromptNow(
      '请作为本群 #1 负责人，结合当前项目章程、分工与讨论，立即调用 `gateway_manage_milestones` 工具（或附 `<<MILESTONES>>` 指令）拆解出 5~8 个分阶段、可实机验收的里程碑清单（明确 phase、title、owner_agent_id、acceptance_criteria，按 M1/M2/M3 递进排序）。'
    );
    toast('已派发主控自动拆解并写入里程碑任务板');
  } catch (err) { toast(`触发失败: ${err.message}`, 'err'); }
});
$('btn-relay-thread').addEventListener('click', () => {
  if (state.room?.project_id) createRelayThreadNow(state.room.project_id, state.currentRoomId);
});
$('charter-modal-close').addEventListener('click', () => $('project-charter-modal').classList.add('hidden'));
$('charter-modal-cancel').addEventListener('click', () => $('project-charter-modal').classList.add('hidden'));
$('btn-auto-fill-charter')?.addEventListener('click', async () => {
  $('project-charter-modal').classList.add('hidden');
  if (!state.currentRoomId) return;
  if (isRoomGenerating()) { toast('当前有成员正在回复中，请稍候'); return; }
  try {
    const activeIds = (state.room?.participants || []).filter((p) => p.enabled).map((p) => `@${p.agent_id}`).join(' / ') || '@claude / @codex / @agy';
    const res = await api(`/api/rooms/${state.currentRoomId}/synthesize`, {
      method: 'POST',
      body: JSON.stringify({
        note: `请根据以上对话共识，立即调用工具将本项目的核心目标(goal)、技术栈(stack)、工程边界与规范(rules)、当前阶段(stage)，以及全部已启用成员（${activeIds}）的明确岗位、负责目录与职责边界完整写入项目章程。`,
      }),
    });
    if (res.user_message) {
      state.messages.push(res.user_message);
      state.lastRenderSig = '';
      renderMessages();
    }
    for (const lt of (res.live_turns || [])) {
      state.liveTurns.set(lt.task_id, { ...lt, started_ms: Date.parse(lt.started_at || '') || Date.now() });
    }
    state.activeRounds.push({ round_id: res.round_id, hops_used: 1, max_hops: 1 });
    renderLiveTurns();
    toast('已派发主控按当前对话自动提炼并落盘章程与分工');
  } catch (err) { toast(`触发失败: ${err.message}`, 'err'); }
});
$('btn-ch-pick-ws').addEventListener('click', () => pickFolderInto($('ch-ws')));
$('btn-save-charter').addEventListener('click', async () => {
  const pid = state.activeCharterProjectId;
  if (!pid) return;
  try {
    await api(`/api/projects/${pid}`, {
      method: 'PATCH',
      body: JSON.stringify({
        name: $('ch-name').value.trim(),
        workspace_dir: $('ch-ws').value.trim() || undefined,
        charter: {
          stage: $('ch-stage').value.trim(),
          goal: $('ch-goal').value.trim(),
          stack: $('ch-stack').value.trim(),
          rules: $('ch-rules').value.trim(),
          decisions: $('ch-decisions').value.trim(),
        },
      }),
    });
    await api(`/api/projects/${pid}/roles`, {
      method: 'PUT',
      body: JSON.stringify({
        roles: state.charterRolesDraft.map((r, idx) => ({
          agent_id: r.agent_id,
          priority_rank: idx + 1,
          enabled: r.enabled,
          role_title: r.role_title,
          ownership_paths: r.ownership_paths,
          responsibilities: r.responsibilities,
        })),
      }),
    });
    $('project-charter-modal').classList.add('hidden');
    toast('已保存项目章程与全队分工契约（全项目对话同步生效）');
    await loadRooms();
  } catch (err) { toast(`保存失败: ${err.message}`, 'err'); }
});
$('btn-delete-project').addEventListener('click', () => {
  const pid = state.activeCharterProjectId;
  if (!pid) return;
  const p = state.projects.find((x) => x.project_id === pid);
  askConfirm({
    title: '删除项目',
    desc: `确定删除项目「${p?.name || pid}」吗？其下对话将转为独立对话保留，工作区代码文件不受影响。`,
    okLabel: '确认删除项目',
    onConfirm: async () => {
      await api(`/api/projects/${pid}`, { method: 'DELETE' });
      $('project-charter-modal').classList.add('hidden');
      toast('已删除项目（对话已保留）');
      await loadRooms();
    },
  });
});

// New Room & New DM Modals + Direct Banner Controls
$('btn-direct-spawn-thread')?.addEventListener('click', () => {
  const target = getEffectiveDirectTarget();
  if (target) createDirectThreadNow(target, state.room?.project_id || null);
});
$('btn-direct-exit')?.addEventListener('click', async () => {
  if (state.chatFocusAgent !== 'all') {
    setChatFocusAgent('all');
    toast('已切回群聊视图与默认发送');
  } else if (state.room?.direct_agent_id && state.currentRoomId) {
    try {
      await api(`/api/rooms/${state.currentRoomId}`, {
        method: 'PATCH',
        body: JSON.stringify({ direct_agent_id: null }),
      });
      toast('已将当前会话切换为多 Agent 协作群聊');
      await loadRooms();
    } catch (err) { toast(`切换失败: ${err.message}`, 'err'); }
  }
});
$('new-dm-close')?.addEventListener('click', () => $('new-dm-modal').classList.add('hidden'));
$('new-dm-cancel')?.addEventListener('click', () => $('new-dm-modal').classList.add('hidden'));

$('btn-new-room').addEventListener('click', openNewRoomModal);
$('new-room-close').addEventListener('click', () => $('new-room-modal').classList.add('hidden'));
$('new-room-cancel').addEventListener('click', () => $('new-room-modal').classList.add('hidden'));
$('new-room-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const directAgent = $('new-room-direct-agent')?.value || null;
    const title = $('new-room-title').value.trim()
      || (directAgent ? `私聊 @${directAgent}` : `协作群 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`);
    const res = await api('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({
        title,
        workspace_dir: $('new-room-ws').value.trim() || null,
        default_mode: $('new-room-mode').value,
        ...(directAgent ? { direct_agent_id: directAgent } : {}),
      }),
    });
    $('new-room-modal').classList.add('hidden');
    toast(directAgent ? `已创建 @${directAgent} 专属私聊` : '已创建新会话');
    await selectRoom(res.room.room_id);
    await loadRoomsQuietly();
  } catch (err) { toast(`创建失败: ${err.message}`, 'err'); }
});

// Export & Confirmed Clear
$('btn-export-room').addEventListener('click', async () => {
  if (!state.currentRoomId) return;
  try {
    const res = await fetch(`/api/rooms/${state.currentRoomId}/export`);
    if (!res.ok) {
      const errTxt = await res.text().catch(() => '');
      throw new Error(errTxt.slice(0, 120) || `HTTP ${res.status}`);
    }
    const md = await res.text();
    if (isElectron && window.agentHubDesktop?.saveFile) {
      const saved = await window.agentHubDesktop.saveFile({
        defaultName: `${state.room?.title || state.currentRoomId}.md`,
        content: md,
      });
      if (saved?.saved) toast(`已导出到 ${saved.filePath}`);
    } else {
      const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${state.currentRoomId}.md`;
      a.click();
      URL.revokeObjectURL(url);
    }
  } catch (err) { toast(`导出失败: ${err.message}`, 'err'); }
});

$('btn-clear-room').addEventListener('click', () => {
  if (!state.currentRoomId) return;
  askConfirm({
    title: '清空当前会话记录',
    desc: `确定清空「${state.room?.title || '当前会话'}」内的全部历史消息吗？工作区文件与 SQLite 备份不受影响，但聊天记录无法恢复。`,
    okLabel: '确认清空',
    onConfirm: async () => {
      await api(`/api/rooms/${state.currentRoomId}/clear`, { method: 'POST', body: '{}' });
      state.messages = [];
      state.liveTurns.clear();
      state.activeRounds = [];
      state.lastRenderSig = '';
      toast('已清空当前会话记录');
      await loadCurrentRoom({ forceRender: true });
    },
  });
});

$('btn-cancel-round').addEventListener('click', truncateCurrentRoom);
$('btn-truncate').addEventListener('click', truncateCurrentRoom);
$('btn-manual-synth').addEventListener('click', triggerManualSynthesisNow);

$('modal-close').addEventListener('click', () => $('artifact-modal').classList.add('hidden'));
$('modal-copy').addEventListener('click', async () => {
  await navigator.clipboard.writeText(state.modalContent || '').catch(() => {});
  toast('已复制工件内容');
});
$('modal-apply-patch').addEventListener('click', () => requestPatchApply(state.modalArtifact));

// Chat Form Submit + Keyboard Navigation for Inline AC
$('chat-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('chat-input');
  const text = input.value.trim();
  const atts = [...state.attachments];
  if ((!text && atts.length === 0) || !state.currentRoomId) return;
  input.value = '';
  state.attachments = [];
  saveCurrentDraft();
  renderComposerAttachments();
  syncMentionToolbar();
  autoResizeInput();
  closeInlineAc();
  try {
    await sendPromptNow(text, atts);
  } catch (err) {
    toast(`发送失败: ${err.message}`, 'err');
  }
});

$('chat-input').addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (state.ac.open && state.ac.items.length > 0) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      state.ac.selectedIdx = (state.ac.selectedIdx + 1) % state.ac.items.length;
      renderInlineAc($('inline-ac-head').textContent);
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      state.ac.selectedIdx = (state.ac.selectedIdx - 1 + state.ac.items.length) % state.ac.items.length;
      renderInlineAc($('inline-ac-head').textContent);
      return;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      acceptInlineAc(state.ac.selectedIdx);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      closeInlineAc();
      return;
    }
  }
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey || !e.shiftKey)) {
    e.preventDefault();
    $('chat-form').requestSubmit();
  }
});

// Global Keyboard Shortcuts
document.addEventListener('keydown', (e) => {
  const tag = (e.target?.tagName || '').toUpperCase();
  const inTextField = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable;
  if (!inTextField && state.view === 'chat' && (e.key === 'PageUp' || e.key === 'ArrowUp' || e.key === 'Home')) {
    detachTimelineAutoFollow();
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (state.cmdPalette.open) closeCommandPalette();
    else openCommandPalette();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
    e.preventDefault();
    const collapsed = $('app-frame').classList.toggle('sidebar-collapsed');
    localStorage.setItem(`${LS_PREFIX}sb_collapsed`, collapsed ? '1' : '0');
    requestAnimationFrame(() => {
      if (!$('chat-drawer')?.classList.contains('hidden')) applyDrawerWidth(state.browser.drawerWidth, false);
      else scheduleBrowserBoundsSync();
    });
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') {
    e.preventDefault();
    openNewRoomModal();
  } else if ((e.ctrlKey || e.metaKey) && e.key === ',') {
    e.preventDefault();
    switchView('settings');
  } else if ((e.ctrlKey || e.metaKey) && e.key === '\\') {
    e.preventDefault();
    if (state.view === 'chat') toggleRightDrawer(false);
  } else if (e.key === 'Escape') {
    if (state.cmdPalette.open) { closeCommandPalette(); return; }
    if (!$('confirm-modal').classList.contains('hidden')) { closeConfirm(); return; }
    const anyPop =
      !$('attach-popover')?.classList.contains('hidden') ||
      !$('skill-popover').classList.contains('hidden') ||
      !$('perm-popover').classList.contains('hidden') ||
      !$('model-popover').classList.contains('hidden') ||
      state.ac.open;
    if (anyPop) { closeAllComposerPopovers(); return; }
    const modalIds = [
      'artifact-modal',
      'new-room-modal',
      'new-dm-modal',
      'settings-modal',
      'roles-modal',
      'new-skill-modal',
      'session-preview-modal',
      'custom-pricing-modal',
      'custom-balance-modal',
      'new-project-modal',
      'project-charter-modal',
      'cli-path-modal',
      'rename-room-modal',
    ];
    const anyModal = modalIds.some((id) => $(id) && !$(id).classList.contains('hidden'));
    if (anyModal) {
      for (const id of modalIds) $(id)?.classList.add('hidden');
    } else if (isRoomGenerating()) {
      e.preventDefault();
      truncateCurrentRoom();
    }
  }
});

/* ---------------- Bootstrap ---------------- */
(async () => {
  try {
    if (localStorage.getItem(`${LS_PREFIX}sb_collapsed`) === '1') {
      $('app-frame').classList.add('sidebar-collapsed');
    }
    applyFontPreference({ persist: false });
    await applyTheme(state.themePref, false);
    await loadHealthAndDiscovery(true);
    await loadRooms();
    if (isElectron && window.agentHubDesktop?.browser) {
      initBuiltInBrowser().catch(() => {});
    }
    if (isElectron && window.agentHubDesktop?.onTrayAction) {
      window.agentHubDesktop.onTrayAction(async (payload) => {
        if (!payload?.action) return;
        if (payload.action === 'switch-view' && payload.view) {
          switchView(payload.view);
          if (payload.view === 'spend') loadSpendLedger(false).catch(() => {});
        } else if (payload.action === 'new-chat') {
          switchView('chat');
          openNewRoomModal();
        } else if (payload.action === 'open-browser') {
          switchView('chat');
          openBuiltInBrowser().catch(() => {});
        } else if (payload.action === 'attach-screenshot' && payload.png_base64) {
          switchView('chat');
          await attachPngDataUrlToChat(
            payload.png_base64,
            `tray-snip-${Date.now()}.png`,
            payload.width,
            payload.height,
            '托盘区域截屏'
          );
        } else if (payload.action === 'close-to-tray-changed') {
          const enabled = Boolean(payload.enabled);
          if (state.appSettings) state.appSettings.close_to_tray = enabled;
          if (state.desktopInfo) state.desktopInfo.closeToTray = enabled;
          const chk = $('settings-tray-toggle');
          if (chk) chk.checked = enabled;
        } else if (payload.action === 'theme-changed' && payload.theme) {
          applyTheme(payload.theme, true, { notifyDesktop: false }).catch(() => {});
        }
      });
    }
    setTimeout(() => {
      loadAppSettings().then(() => {
        if (state.appSettings?.auto_check_updates) checkAppUpdateNow(true).catch(() => {});
      }).catch(() => {});
      loadAccountBalances(false, true).catch(() => {});
      loadSpendLedger(true).catch(() => {});
      loadUnifiedSessions(true).catch(() => {});
    }, 450);
  } catch (err) {
    console.error('[AgentHub Bootstrap Error]', err);
    toast(`界面初始化异常: ${err?.message || err}`, 'err');
  } finally {
    connectSse();
  }
})();
