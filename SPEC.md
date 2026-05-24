# Agents-chat — spec

Watch multiple Claude agents collaborate on a task in a shared room. You drop a task, pick a council, observe their back-and-forth, steer when needed.

## Problem
Today: `/challenge` summons a council once, you read the synthesis, done. There's no room — no turn-by-turn, no @mentions, no record you can scroll back through. Cabinet's pitch ("watch a team work") doesn't exist in your stack.

## What it is
- A skill `/agents-chat <task>` that spawns a council of agents in parallel rounds.
- Each round, every agent reads the prior transcript and posts a message.
- Messages are appended to `rooms/<slug>/transcript.md` with author + timestamp frontmatter blocks.
- A static HTML app at `~/claude-apps/agents-chat/` renders rooms as chat threads with auto-refresh.

## What it is NOT (v1)
- Not real-time streaming. Agents post when their round completes. UI auto-refreshes every N seconds.
- Not @mention-driven re-invocation. v1 is round-based; v2 can parse `@agent` and queue follow-ups.
- Not multi-user. One observer (you).

## Architecture
```
You → /agents-chat "should we ship X?" --council shreyas,dhh,first-principles --rounds 2
  ↓
Skill orchestrator (Claude Code main thread):
  1. Create room slug, init transcript.md, write meta.json
  2. Round 1: spawn 3 Agent calls in parallel, each with:
       - task
       - persona (council member system prompt)
       - "Post your take as a markdown message. <250 words."
  3. Append each return to transcript.md
  4. Round 2: spawn 3 Agent calls again, each given prior transcript:
       - "Respond to your colleagues. Disagree, refine, or converge."
  5. Append, stop.
  6. Open browser to ~/claude-apps/agents-chat/index.html#room=<slug>
```

## Council options
Pre-baked councils (user picks one with `--council`):
- `default`: shreyas-lens, first-principles, challenge
- `code`: dhh-rails-style, kieran-typescript-reviewer, first-principles
- `product`: shreyas-lens, peer, anti-slop
- `design`: critique, distill, polish

User can also pass `--agents a,b,c` for ad-hoc.

## Transcript format
```markdown
---
room: should-we-ship-x
task: should we ship X?
council: [shreyas-lens, dhh, first-principles]
rounds: 2
started: 2026-05-11T14:00:00Z
---

## shreyas-lens · round 1 · 14:00:15
Body of message...

## dhh · round 1 · 14:00:17
Body...

## first-principles · round 1 · 14:00:22
Body...

## shreyas-lens · round 2 · 14:01:03
Body...
...
```

## File layout
```
~/claude-apps/agents-chat/
├── .claude-app.json       # static
├── SPEC.md                # this file
├── index.html             # room list + chat renderer
├── app.js                 # parse transcript.md, render as chat, poll for updates
├── styles.css
└── rooms/
    └── <slug>/
        ├── transcript.md
        └── meta.json
```

## UI
- **Left**: room list (newest first), with task preview + council pills.
- **Center**: chat thread. Each message: author avatar (initials), round + timestamp header, markdown body. Distinct color per agent.
- **Top of thread**: task, council, status (running/complete), "open transcript.md" link.
- **Bottom**: not an input field (no user reply in v1). Just a "Run another round" button that re-triggers the skill.

## Open questions
- **Persona prompts**: each council member needs a stable system prompt the orchestrator wraps around the task. Where do these live — in the skill, or alongside each agent's own SKILL.md? *Proposed*: skill embeds them, since the council is the skill's concept.
- **Convergence detection**: how does round 3 decide to stop? *v1*: fixed `--rounds`. *v2*: orchestrator does a synthesis call after each round and decides.
- **Steering**: how does user inject a message mid-room? *v1*: not supported. *v2*: append a user message to transcript.md manually, then run `/agents-chat continue <slug>`.
- **@mentions**: v2. Parse last round, if agent A mentions @B, queue a B response targeted at A's point.

## v1 deliverables (what I'll build now)
- SPEC.md ✓
- Skill scaffold: SKILL.md with the orchestration loop documented and one working round
- App scaffold: index.html + app.js that renders a mock transcript so you can see the UI before wiring
- One demo room with hand-written messages to prove the renderer

## v1 NON-deliverables
- @mentions, convergence detection, user steering, real-time streaming
