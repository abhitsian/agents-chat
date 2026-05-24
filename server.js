#!/usr/bin/env node
// Agents Chat — live group-chat server.
// State lives on disk (rooms/<slug>/{meta.json,messages.json}); this process
// is transport + UI + SSE fan-out. The turn-taking "engine" is an external
// Claude Code session that posts agent/claude turns via the API below.
//
// No external dependencies — Node built-ins only.

const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const { execFile } = require('child_process');

const ROOT = __dirname;
const ROOMS = path.join(ROOT, 'rooms');
const PORT = process.env.PORT || 4980;

// --- room storage helpers -------------------------------------------------

function roomDir(slug) { return path.join(ROOMS, slug); }
function metaPath(slug) { return path.join(roomDir(slug), 'meta.json'); }
function msgsPath(slug) { return path.join(roomDir(slug), 'messages.json'); }

function listRoomSlugs() {
  if (!fs.existsSync(ROOMS)) return [];
  return fs.readdirSync(ROOMS, { withFileTypes: true })
    .filter(d => d.isDirectory() && fs.existsSync(metaPath(d.name)))
    .map(d => d.name);
}

function readMeta(slug) {
  try { return JSON.parse(fs.readFileSync(metaPath(slug), 'utf8')); }
  catch { return null; }
}

function writeMeta(slug, meta) {
  fs.writeFileSync(metaPath(slug), JSON.stringify(meta, null, 2) + '\n');
}

function readMessages(slug) {
  try { return JSON.parse(fs.readFileSync(msgsPath(slug), 'utf8')); }
  catch { return []; }
}

function writeMessages(slug, msgs) {
  fs.writeFileSync(msgsPath(slug), JSON.stringify(msgs, null, 2) + '\n');
}

function appendMessage(slug, { author, role, text }) {
  const msgs = readMessages(slug);
  const id = (msgs.length ? msgs[msgs.length - 1].id : 0) + 1;
  const msg = { id, author, role: role || 'agent', text: String(text || ''), ts: new Date().toISOString() };
  msgs.push(msg);
  writeMessages(slug, msgs);
  const meta = readMeta(slug);
  if (meta) { meta.updated = msg.ts; writeMeta(slug, meta); }
  return msg;
}

// --- SSE fan-out ----------------------------------------------------------

const clients = {}; // slug -> Set<res>

function subscribe(slug, res) {
  (clients[slug] = clients[slug] || new Set()).add(res);
  res.on('close', () => { clients[slug] && clients[slug].delete(res); });
}

function broadcast(slug, event, data) {
  const set = clients[slug];
  if (!set) return;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of set) { try { res.write(payload); } catch {} }
}

// --- request helpers ------------------------------------------------------

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); } });
  });
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };

function serveStatic(res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.join(ROOT, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); res.end('not found'); return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}

// --- routing --------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const { pathname, query } = url.parse(req.url, true);

  // CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
    return res.end();
  }

  // GET /api/rooms — list
  if (pathname === '/api/rooms' && req.method === 'GET') {
    const rooms = listRoomSlugs().map(readMeta).filter(Boolean)
      .sort((a, b) => (b.updated || '').localeCompare(a.updated || ''));
    return sendJSON(res, 200, { rooms });
  }

  // /api/rooms/:slug ...
  const m = pathname.match(/^\/api\/rooms\/([a-z0-9-]+)(\/[a-z-]+)?$/i);
  if (m) {
    const slug = m[1];
    const sub = m[2];
    const meta = readMeta(slug);

    if (sub === '/stream' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'Access-Control-Allow-Origin': '*' });
      res.write('retry: 2000\n\n');
      subscribe(slug, res);
      return;
    }

    if (!meta && sub !== undefined && req.method === 'GET') return sendJSON(res, 404, { error: 'no room' });

    if (!sub && req.method === 'GET') {
      if (!meta) return sendJSON(res, 404, { error: 'no room' });
      return sendJSON(res, 200, { meta, messages: readMessages(slug) });
    }

    if (sub === '/messages' && req.method === 'GET') {
      const since = parseInt(query.since || '0', 10);
      return sendJSON(res, 200, { messages: readMessages(slug).filter(x => x.id > since) });
    }

    if (sub === '/message' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.text) return sendJSON(res, 400, { error: 'text required' });
      const msg = appendMessage(slug, { author: body.author || 'anon', role: body.role || 'user', text: body.text });
      broadcast(slug, 'message', msg);
      broadcast(slug, 'typing', { author: msg.author, state: 'off' });
      return sendJSON(res, 200, { message: msg });
    }

    if (sub === '/typing' && req.method === 'POST') {
      const body = await readBody(req);
      broadcast(slug, 'typing', { author: body.author, state: body.state || 'on' });
      return sendJSON(res, 200, { ok: true });
    }

    // engine inbox: messages newer than the engine cursor (user/system roles)
    if (sub === '/inbox' && req.method === 'GET') {
      const cursor = (meta && meta.engineCursor) || 0;
      const pending = readMessages(slug).filter(x => x.id > cursor && (x.role === 'user' || x.role === 'system'));
      return sendJSON(res, 200, { cursor, pending, headId: (readMessages(slug).slice(-1)[0] || {}).id || 0 });
    }

    if (sub === '/ack' && req.method === 'POST') {
      const body = await readBody(req);
      if (meta) { meta.engineCursor = body.cursor || 0; writeMeta(slug, meta); }
      return sendJSON(res, 200, { ok: true });
    }

    if (sub === '/end' && req.method === 'POST') {
      if (!meta) return sendJSON(res, 404, { error: 'no room' });
      const m2 = endRoom(slug, '— room ended —');
      return sendJSON(res, 200, { ok: true, meta: m2 || meta });
    }
  }

  // POST /api/rooms — create
  if (pathname === '/api/rooms' && req.method === 'POST') {
    const body = await readBody(req);
    const slug = (body.slug || body.task || 'room').toString().toLowerCase()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'room';
    if (!fs.existsSync(roomDir(slug))) fs.mkdirSync(roomDir(slug), { recursive: true });
    const now = new Date().toISOString();
    const meta = { slug, task: body.task || '', council: body.council || [], status: body.status || 'live', started: now, updated: now, engineCursor: 0 };
    writeMeta(slug, meta);
    if (!fs.existsSync(msgsPath(slug))) writeMessages(slug, []);
    return sendJSON(res, 200, { meta });
  }

  // static
  if (req.method === 'GET') return serveStatic(res, pathname);
  res.writeHead(404); res.end('not found');
});

// --- autonomous engine (uses the `claude` CLI; no API key needed) ---------

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const processing = new Set();

function emit(slug, m) {
  const msg = appendMessage(slug, m);
  broadcast(slug, 'message', msg);
  return msg;
}

function callClaude(prompt) {
  return new Promise((resolve) => {
    const args = ['-p', prompt, '--model', 'sonnet', '--no-session-persistence', '--disallowed-tools', 'Bash Edit Write Read WebFetch WebSearch'];
    execFile('claude', args, { timeout: 90000, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      if (err) { console.error('[engine] claude error:', err.message, (stderr || '').slice(0, 300)); return resolve(null); }
      resolve(stdout || '');
    });
  });
}

function extractJSON(text) {
  if (!text) return null;
  const s = text.indexOf('{'), e = text.lastIndexOf('}');
  if (s < 0 || e < 0) return null;
  try { return JSON.parse(text.slice(s, e + 1)); } catch { return null; }
}

function buildPrompt(meta, messages, pending) {
  const needCouncil = !meta.council || meta.council.length === 0;
  const transcript = messages.map(m => {
    if (m.role === 'system') return `(${m.text})`;
    const who = m.role === 'claude' ? 'claude (host)' : (m.role === 'user' ? 'USER' : m.author);
    return `${who}: ${m.text}`;
  }).join('\n');

  return `You are the engine of "Agents Chat", a live multi-agent group chat. A council of distinct personas debates the user's question in PEER MODE: clear positions, real disagreement, address each other by @name, chat-length (2-4 sentences, ~80 words max). One persona is the host "claude" (role "claude") with its own view who can pose a question back to the user.

ROOM QUESTION: ${meta.task}

${needCouncil
  ? 'No council exists yet. Form 3-4 personas whose stances genuinely clash, fit to THIS question. Each gets a short kebab-case name (e.g. the-energy-hawk) and a one-line stance.'
  : 'Existing council: ' + meta.council.join(', ') + '. Reuse them; only add a member if the new message clearly needs a new lens.'}

CONVERSATION SO FAR:
${transcript || '(empty)'}

NEW MESSAGE FROM THE USER TO RESPOND TO:
${pending.map(p => p.text).join('\n')}

Produce the next beat: route to the 1-3 most relevant members (NOT everyone every time) reacting to the user AND each other, then optionally one short "claude" host turn that sharpens the disagreement or asks the user a pointed follow-up.

Output ONLY a JSON object — no prose, no markdown fence:
{${needCouncil ? '"council":[{"name":"the-x","stance":"..."}],' : ''}"turns":[{"author":"the-x or claude","role":"agent or claude","text":"..."}]}
${needCouncil ? 'For a new council: include the council array + one opening turn per member + a final claude host turn.' : '2-4 turns total.'} Peer mode, no sycophancy, specific not generic.`;
}

async function engineCycle(slug) {
  if (processing.has(slug)) return;
  let meta = readMeta(slug);
  if (!meta || meta.status !== 'live') return;
  const cursor = meta.engineCursor || 0;
  const messages = readMessages(slug);
  const pending = messages.filter(m => m.id > cursor && m.role === 'user');
  if (!pending.length) return;

  processing.add(slug);
  broadcast(slug, 'typing', { author: 'the council', state: 'on' });
  try {
    const out = await callClaude(buildPrompt(meta, messages, pending));
    const data = extractJSON(out);
    if (data && Array.isArray(data.turns)) {
      if (data.council && (!meta.council || !meta.council.length)) {
        meta.council = data.council.map(c => c.name);
        writeMeta(slug, meta);
        broadcast(slug, 'typing', { author: 'the council', state: 'off' });
        for (const c of data.council) { emit(slug, { author: 'system', role: 'system', text: `${c.name} joined — ${c.stance}` }); await sleep(450); }
      }
      for (const t of data.turns) {
        if (t.role !== 'system') { broadcast(slug, 'typing', { author: t.author, state: 'on' }); await sleep(850); }
        emit(slug, { author: t.author || 'anon', role: t.role || 'agent', text: t.text || '' });
        await sleep(650);
      }
    } else {
      emit(slug, { author: 'claude', role: 'claude', text: "(engine hiccup — try that again?)" });
    }
    meta = readMeta(slug);
    meta.engineCursor = pending[pending.length - 1].id;
    writeMeta(slug, meta);
  } catch (e) {
    console.error('[engine] cycle error', e.message);
  } finally {
    broadcast(slug, 'typing', { author: 'the council', state: 'off' });
    processing.delete(slug);
  }
}

const IDLE_MS = 15 * 60 * 1000; // auto-close a live room after 15 min with no new messages

function endRoom(slug, text) {
  const meta = readMeta(slug);
  if (!meta || meta.status === 'ended') return null;
  meta.status = 'ended';
  meta.updated = new Date().toISOString();
  writeMeta(slug, meta);
  broadcast(slug, 'typing', { author: 'the council', state: 'off' });
  for (const c of (meta.council || [])) broadcast(slug, 'typing', { author: c, state: 'off' });
  const msg = appendMessage(slug, { author: 'system', role: 'system', text });
  broadcast(slug, 'message', msg);
  broadcast(slug, 'status', { status: 'ended' });
  return readMeta(slug);
}

function engineTick() {
  const now = Date.now();
  for (const slug of listRoomSlugs()) {
    const meta = readMeta(slug);
    if (!meta || meta.status !== 'live') continue;
    if (processing.has(slug)) continue; // never auto-close mid-beat
    const msgs = readMessages(slug);
    const lastTs = new Date((msgs.length ? msgs[msgs.length - 1].ts : meta.started) || 0).getTime();
    if (now - lastTs > IDLE_MS) { endRoom(slug, '— room auto-closed after 15 min of inactivity —'); continue; }
    engineCycle(slug); // lock prevents overlap
  }
}
setInterval(engineTick, 4000);

server.listen(PORT, () => console.log(`agents-chat live at http://localhost:${PORT} (autonomous engine on)`));
