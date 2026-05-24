// Agents Chat — live group-chat client.
// Talks to the local server: GET /api/rooms, GET /api/rooms/:slug,
// POST /api/rooms/:slug/message, and subscribes to SSE at /:slug/stream.

const state = {
  rooms: [],
  slug: null,
  msgIds: new Set(),
  es: null,
  typing: {},        // author -> timeout id
  stickToBottom: true,
};

const $ = (s) => document.querySelector(s);
const api = (p) => fetch(p).then(r => r.json());

async function init() {
  await loadRooms();
  const initial = location.hash.replace('#room=', '') || (state.rooms[0] && state.rooms[0].slug);
  if (initial) openRoom(initial);

  // Refresh the room list periodically so new rooms appear.
  setInterval(loadRooms, 8000);

  const messages = $('#messages');
  messages.addEventListener('scroll', () => {
    const nearBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 80;
    state.stickToBottom = nearBottom;
  });

  $('#composer').addEventListener('submit', sendMessage);
  $('#ask').addEventListener('submit', spawnRoom);
  $('#end-room').addEventListener('click', endRoomClick);
}

async function endRoomClick() {
  if (!state.slug) return;
  const btn = $('#end-room');
  btn.disabled = true;
  try {
    await fetch(`/api/rooms/${state.slug}/end`, { method: 'POST' });
    // the 'status' SSE event updates the UI; refresh the list badge too
    loadRooms();
  } catch { setConn(false); btn.disabled = false; }
}

function applyStatus(status) {
  const live = status === 'live' || status === 'running';
  const el = $('#thread-status');
  el.textContent = live ? 'live' : (status || 'ended');
  el.className = 'status ' + (live ? 'status-live' : 'status-done');
  const btn = $('#end-room');
  btn.hidden = !live;
  btn.disabled = false;
  $('#composer').hidden = !live;
}

async function spawnRoom(e) {
  e.preventDefault();
  const ta = $('#ask-input');
  const task = ta.value.trim();
  if (!task) return;
  ta.value = '';
  try {
    const { meta } = await fetch('/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task, status: 'live', council: [] }),
    }).then(r => r.json());
    // Post the question as the opening user message so the engine forms a council.
    await fetch(`/api/rooms/${meta.slug}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ author: 'abhishek', role: 'user', text: task }),
    });
    await loadRooms();
    openRoom(meta.slug);
  } catch { setConn(false); }
}

async function loadRooms() {
  try {
    const { rooms } = await api('/api/rooms');
    state.rooms = rooms || [];
    setConn(true);
    renderRoomList();
  } catch { setConn(false); }
}

function setConn(ok) {
  const el = $('#conn');
  el.classList.toggle('on', ok);
  el.classList.toggle('off', !ok);
}

function renderRoomList() {
  const ul = $('#rooms-list');
  ul.innerHTML = '';
  for (const room of state.rooms) {
    const li = document.createElement('li');
    li.className = 'room' + (room.slug === state.slug ? ' active' : '');
    const live = room.status === 'live' || room.status === 'running';
    li.innerHTML = `
      <div class="room-task">${escapeHtml(room.task || room.slug)}</div>
      <div class="room-meta">
        <span class="badge ${live ? 'badge-live' : 'badge-done'}">${live ? 'live' : 'done'}</span>
        <span>${(room.council || []).length} agents</span>
        <span>${formatRel(room.updated)}</span>
      </div>`;
    li.addEventListener('click', () => openRoom(room.slug));
    ul.appendChild(li);
  }
}

async function openRoom(slug) {
  if (state.es) { state.es.close(); state.es = null; }
  state.slug = slug;
  state.msgIds = new Set();
  state.typing = {};
  location.hash = `room=${slug}`;
  renderRoomList();

  const { meta, messages } = await api(`/api/rooms/${slug}`);
  $('#thread-head').hidden = false;
  $('#composer').hidden = false;
  $('#empty') && $('#empty').remove();
  $('#thread-task').textContent = meta.task || slug;
  $('#thread-council').textContent = (meta.council || []).join(' · ');
  applyStatus(meta.status);

  $('#messages').innerHTML = '';
  for (const m of messages) addMessage(m, false);
  scrollToBottom(true);

  // Live stream
  const es = new EventSource(`/api/rooms/${slug}/stream`);
  state.es = es;
  es.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    addMessage(m, true);
  });
  es.addEventListener('typing', (e) => {
    const t = JSON.parse(e.data);
    setTyping(t.author, t.state !== 'off');
  });
  es.addEventListener('status', (e) => applyStatus(JSON.parse(e.data).status));
  es.onerror = () => setConn(false);
  es.onopen = () => setConn(true);
}

function addMessage(m, animate) {
  if (state.msgIds.has(m.id)) return;
  state.msgIds.add(m.id);
  setTyping(m.author, false);

  const wrap = document.createElement('div');
  wrap.className = `msg role-${m.role}` + (animate ? ' enter' : '');
  const initials = m.author.split(/[-\s]/).map(w => w[0] || '').join('').slice(0, 2).toUpperCase();
  wrap.innerHTML = `
    <div class="avatar ${avatarClass(m.author, m.role)}">${escapeHtml(initials)}</div>
    <div class="bubble">
      <div class="bubble-head">
        <span class="author">${escapeHtml(label(m.author, m.role))}</span>
        <span class="time">${formatTime(m.ts)}</span>
      </div>
      <div class="markdown">${renderMarkdown(m.text)}</div>
    </div>`;
  $('#messages').appendChild(wrap);
  if (state.stickToBottom) scrollToBottom();
}

function label(author, role) {
  if (role === 'user') return author === 'abhishek' ? 'you' : author;
  if (role === 'claude') return 'claude (host)';
  return author;
}

function setTyping(author, on) {
  if (on) {
    if (state.typing[author]) clearTimeout(state.typing[author]);
    state.typing[author] = setTimeout(() => setTyping(author, false), 25000);
  } else {
    if (state.typing[author]) { clearTimeout(state.typing[author]); delete state.typing[author]; }
  }
  renderTyping();
}

function renderTyping() {
  const authors = Object.keys(state.typing);
  const row = $('#typing-row');
  if (!authors.length) { row.innerHTML = ''; return; }
  const names = authors.join(', ');
  row.innerHTML = `<span class="typing-pill"><span class="dots"><i></i><i></i><i></i></span>${escapeHtml(names)} ${authors.length > 1 ? 'are' : 'is'} thinking…</span>`;
  if (state.stickToBottom) scrollToBottom();
}

async function sendMessage(e) {
  e.preventDefault();
  const input = $('#composer-input');
  const text = input.value.trim();
  if (!text || !state.slug) return;
  input.value = '';
  state.stickToBottom = true;
  try {
    await fetch(`/api/rooms/${state.slug}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ author: 'abhishek', role: 'user', text }),
    });
    // The message arrives back via SSE; nothing else to do.
  } catch { setConn(false); }
}

// --- helpers --------------------------------------------------------------

function scrollToBottom(instant) {
  const m = $('#messages');
  m.scrollTo({ top: m.scrollHeight, behavior: instant ? 'auto' : 'smooth' });
}

function avatarClass(author, role) {
  if (role === 'user') return 'avatar-user';
  if (role === 'claude') return 'avatar-claude';
  const a = author.toLowerCase();
  if (a.includes('shreyas')) return 'avatar-shreyas';
  if (a.includes('first')) return 'avatar-first';
  if (a.includes('disrupt')) return 'avatar-disrupt';
  if (a.includes('operator')) return 'avatar-operator';
  if (a.includes('dhh')) return 'avatar-dhh';
  return 'avatar-default';
}

function formatRel(iso) {
  if (!iso) return '';
  const sec = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h`;
  return `${Math.floor(sec / 86400)}d`;
}

function formatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderMarkdown(md) {
  if (!md) return '';
  let html = escapeHtml(md);
  html = html.replace(/^### (.*)$/gm, '<h3>$1</h3>');
  html = html.replace(/^## (.*)$/gm, '<h3>$1</h3>');
  html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
  html = html.replace(/(@[a-z-]+)/g, '<span class="mention">$1</span>');
  html = html.replace(/((?:^[-*] .+\n?)+)/gm, (b) => {
    const items = b.trim().split('\n').map(l => `<li>${l.replace(/^[-*] /, '')}</li>`).join('');
    return `<ul>${items}</ul>`;
  });
  html = html.split(/\n{2,}/).map(c => {
    if (/^\s*<(h\d|ul|ol|pre|blockquote)/.test(c)) return c;
    return `<p>${c.replace(/\n/g, ' ')}</p>`;
  }).join('\n');
  return html;
}

init();
