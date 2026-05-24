#!/usr/bin/env node
// One-time: convert each room's transcript.md into messages.json + add
// engineCursor to meta.json. Idempotent — safe to re-run.
const fs = require('fs');
const path = require('path');

const ROOMS = path.join(__dirname, 'rooms');
const headerRe = /^##\s+([^·\n]+?)\s+·\s+round\s+(\d+)\s+·\s+(.+)$/;

for (const slug of fs.readdirSync(ROOMS, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name)) {
  const dir = path.join(ROOMS, slug);
  const txPath = path.join(dir, 'transcript.md');
  const metaPath = path.join(dir, 'meta.json');
  const msgsPath = path.join(dir, 'messages.json');
  if (!fs.existsSync(metaPath)) continue;

  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  if (meta.engineCursor === undefined) meta.engineCursor = 0;

  let messages = [];
  if (fs.existsSync(txPath)) {
    const text = fs.readFileSync(txPath, 'utf8').replace(/^---[\s\S]*?---\s*/, '');
    let cur = null, id = 0;
    for (const line of text.split('\n')) {
      const h = line.match(headerRe);
      if (h) {
        if (cur) messages.push(cur);
        cur = { id: ++id, author: h[1].trim(), role: 'agent', text: '', ts: meta.started || new Date().toISOString() };
      } else if (cur) { cur.text += line + '\n'; }
    }
    if (cur) messages.push(cur);
    messages = messages.map(m => ({ ...m, text: m.text.trim() }));
  }

  // Engine has already "seen" all migrated history.
  meta.engineCursor = messages.length ? messages[messages.length - 1].id : 0;
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n');
  if (!fs.existsSync(msgsPath)) fs.writeFileSync(msgsPath, JSON.stringify(messages, null, 2) + '\n');
  console.log(`${slug}: ${messages.length} messages, cursor=${meta.engineCursor}`);
}
