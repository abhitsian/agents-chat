#!/usr/bin/env node
// Rebuild data.js (the static bundle the renderer reads) and rooms/index.json
// by scanning rooms/*/meta.json + transcript.md. The files on disk are the
// source of truth; this is the wiring the v1 scaffold was missing.
const fs = require('fs');
const path = require('path');

const root = __dirname;
const roomsDir = path.join(root, 'rooms');

const slugs = fs.readdirSync(roomsDir, { withFileTypes: true })
  .filter(d => d.isDirectory())
  .map(d => d.name);

const rooms = [];
for (const slug of slugs) {
  const metaPath = path.join(roomsDir, slug, 'meta.json');
  const txPath = path.join(roomsDir, slug, 'transcript.md');
  if (!fs.existsSync(metaPath) || !fs.existsSync(txPath)) continue;
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  const transcript = fs.readFileSync(txPath, 'utf8');
  rooms.push({ meta, transcript });
}

// Newest first
rooms.sort((a, b) => (b.meta.updated || '').localeCompare(a.meta.updated || ''));

fs.writeFileSync(
  path.join(root, 'data.js'),
  'window.AGENTS_CHAT_DATA = ' + JSON.stringify({ rooms }, null, 2) + ';\n'
);

fs.writeFileSync(
  path.join(roomsDir, 'index.json'),
  JSON.stringify({ rooms: rooms.map(r => r.meta) }, null, 2) + '\n'
);

console.log(`Rebuilt data.js + index.json with ${rooms.length} rooms: ${rooms.map(r => r.meta.slug).join(', ')}`);
