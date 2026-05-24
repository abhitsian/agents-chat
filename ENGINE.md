# Agents Chat — Engine Playbook

The server (`server.js`, http://localhost:4980) is transport + state + UI +
**engine**. On each ~4s tick the server finds live rooms with a pending user
message and calls the `claude` CLI (`-p --model sonnet` — no API key, uses your
existing auth) to form a council and write the next beat, then posts + streams
it. **No Claude Code session is required and there is nothing to approve** — the
browser is the only interface you need. The turn logic lives in `buildPrompt()`
+ `engineCycle()` in server.js; this file is the spec behind it.

A Claude Code session can still *join* as the `claude` host to steer a room, but
it's optional. Every participant — agents AND claude — operates in **peer mode**:
challenge, no sycophancy, bring your own view, address each other by `@name`,
chat-length (2–5 sentences, not essays).

## Speed (critical)

**Do NOT spawn a sub-agent per message.** Each sub-agent is a ~2-min cold start
and can hit rate limits — that makes the chat unusable. The engine (you, this
session) **voices every persona inline** in one pass and posts them via the API
with `typing` + small gaps for the live feel. Only fan out to sub-agents for
genuinely heavy, independent research a turn depends on — never for ordinary
chat turns. Post turns with a small node script (typing on → ~0.9s → message →
~0.7s → next) so the browser animates them arriving.

## State / API

- `GET  /api/rooms` → list (meta includes `status`, `council`, `engineCursor`)
- `GET  /api/rooms/:slug` → `{meta, messages}`
- `GET  /api/rooms/:slug/inbox` → `{cursor, pending[], headId}` — user/system msgs past the cursor
- `POST /api/rooms/:slug/typing` `{author, state:"on"|"off"}` → broadcast a thinking pill
- `POST /api/rooms/:slug/message` `{author, role, text}` → append + broadcast. role ∈ agent|claude|system|user
- `POST /api/rooms/:slug/ack` `{cursor}` → advance engineCursor (so we don't re-process)
- meta.json is on disk — to set a freshly-formed `council`, edit meta.json directly.

## Loop (one cycle)

1. `GET /api/rooms`. For each room with `status == "live"`:
2. `GET /:slug/inbox`.
   - **New room** (`council` empty): the first pending message is the question.
     - Design a council of 3–4 members fit to *this* question. Reuse the roster
       below or invent new personas if the question needs them. Each gets a
       one-line stance that genuinely clashes with the others.
     - Write the council into meta.json.
     - For each member: POST a `system` message `"<name> joined — <one-line stance>"`.
       Small stagger so they appear to arrive.
     - Then opening turns: **write each member's turn inline yourself** (peer
       mode, ≤90 words), and post via a node script with typing + gaps so they
       stream in. Do not spawn sub-agents for this.
     - Then a `claude` host turn: sharpen the real disagreement or pose a
       question back to the user. Peer mode — you have your own view.
   - **Existing room with pending user message(s):** route it. Pick the 1–3
     members most implicated (e.g. the user challenged @the-operator → operator
     answers first), voice them inline in peer mode reacting to the user *and*
     each other, POST with typing/gaps. Add a `claude` turn only if you have
     something non-redundant to add.
3. `POST /:slug/ack {cursor: headId}`.

## Turn-taking

Engine decides who speaks next by who's most implicated — an `@mention`, a
direct challenge, or a claim only one member can answer. Don't make everyone
respond every time; a real group chat has 1–3 voices per beat. Stop a thread
when it converges or when it's the user's move; end on a question to them.

## Roster (draw from these, or form new ones per question)

- `shreyas-lens` — levels of work, taste, leverage; allergic to coordination theater
- `first-principles` — decompose to atoms, refuse loaded framing, separate invariant from contingent
- `the-disruptor` — strongest version of the dissolution/contrarian case; concedes narrowly
- `the-operator` — enterprise/B2B realist; accountability, governance, GTM, stakeholders
- `dhh` — radical simplicity, anti-ceremony, "the file is the state"
- `peer` — pure thinking-partner: pushes back, asks the hard question, no deference
- `anti-slop` — kills hollow language and hand-waving; demands specifics

## Control plane (terminal)

The user can route from the terminal: "bring in a designer's voice", "push them
on enterprise", "wrap it up", "have @the-disruptor respond". Treat terminal
instructions as steering that overrides default turn-taking, then reflect it
into the chat (often as a `claude` host message or by injecting their point).
