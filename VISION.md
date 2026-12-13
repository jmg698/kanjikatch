# KanjiKatch: vision

Status: design agreed December 2026. Step 1 of the build order is built in
[`engine/`](engine/README.md). The existing Next.js app in `src/` keeps working
until the engine replaces it; its only change is that the data export now
includes grammar points and study guides, so they can be carried over.

## The idea

The tutor is now a commodity. Claude, ChatGPT and whatever comes next can
explain grammar, read a photo of your notes and hold a conversation, and they
improve without anyone here doing anything.

What no chat model has is a durable, structured, honest record of what you
know. So KanjiKatch stops being a place you go to learn and becomes the
**learner model**: the memory, the measuring instruments and the map. Any AI
plugs into it over MCP.

```
Claude / ChatGPT / any MCP client      tutor: explains, converses, reads your photos
      │ capture, notes, evidence   ▲ briefing, coverage, what's next
      ▼                            │
KanjiKatch engine:  evidence ledger → memory model → scheduler, coverage, map
      ▲                                   ▲
Deck, Reader, Map (in chat and as PWA)  Language pack (open reference data)
```

It is open source, built for one learner per instance, and meant to be
self-hosted. It does not try to make money. The inference bill belongs to
whichever AI subscription you already have.

## Principles

1. **The model proposes, the server decides.** A chat model may log typed
   observations. It can never write a mastery number. Rules that must hold live
   in code, not in prompts.
2. **Store evidence, derive mastery.** Everything the learner does is an
   append-only observation. Memory state is a cache that can be rebuilt from
   the ledger, so a better algorithm later improves the whole history.
3. **Correct with zero conversational evidence.** Models skip tool calls and
   grade generously. The deck alone must keep the model honest; conversation
   only ever adds.
4. **Capture is not commitment.** Sending a screenshot records what you met.
   It does not put sixty cards in tomorrow's queue.
5. **Notes are content, not evidence.** Saving an explanation does not mean
   you know the thing explained.
6. **Uncertainty is shown, not hidden.** Estimates are drawn as estimates and
   coverage is a range.
7. **The core does not know Japanese.** Anything language-specific lives in a
   language pack.

## Scope

Fluency here means **reading plus JLPT**. Both are receptive, so the first
skills modelled are recognising meaning and reading aloud. Listening is a third
of the JLPT score and is not measured. Conversation is allowed as an activity,
with the tutor pitching its language from the map, but output is not scored
until it can be scored well.

## Core concepts

| Concept | What it is | Japanese example |
|---|---|---|
| Item | Anything knowable, with a stable key | a word, a kanji, a grammar point |
| Link | Typed connection between items | 学校 is composed of 学 and 校 |
| Skill | A way of knowing an item | meaning, reading |
| Evidence | One observation, with source and trust | missed the reading of 把握 in the deck |
| Corpus | A weighted set of items | the N3 lists, a manga volume, one screenshot |
| Note | Something written down to keep | an explanation, a mnemonic, a study guide |

Goals, captured sources and JLPT levels are all corpora, so "progress on this
textbook page" and "N3 readiness" are the same calculation.

## Language packs

| Tier | What the pack provides | What you get |
|---|---|---|
| None | Nothing; the tutor supplies dictionary forms | Ledger, notes, scheduling, deck |
| Lexicon | Dictionary and frequency | Plus coverage, goals, what to learn next |
| Rich | Components, level lists, grammar, a tokenizer | Plus the full map |

Japanese is a rich pack built from JMdict, KANJIDIC and KRADFILE (EDRDG,
CC BY-SA 4.0) with the Lindera tokenizer and UniDic. The pack is a read-only
data file built locally by a script; the data is not committed to this repo.

A throwaway second-language pack gets built early, to prove the boundary.

## Chat is the front door

This part works like the app does today, with chat as the UI.

**Screenshots.** You send a screenshot or photo to the tutor and say "add
this". The tutor transcribes the text and calls `capture`. The server
tokenizes it, resolves each word against the dictionary and stores:

- the words and kanji you met, with readings and meanings from the dictionary
  rather than from the model
- the sentence each one appeared in, kept as its example
- the source itself, named, as a corpus you can track progress on
- any grammar points the tutor identified, with its explanation

The tutor then tells you what was new. You correct by saying so; there is no
confirmation screen. The image itself is never uploaded to the server.

**Documenting what you talk about.** When the tutor explains a nuance, gives
you a mnemonic or corrects a sentence, it can save that as a note attached to
the items involved. Notes come back on card backs, in lookups and in the next
session's briefing, so a later chat (in Claude or ChatGPT) knows how the thing
was explained last time. A study guide is just a long note.

Saving happens on "save this" or at wrap-up, when the tutor proposes in one
line what it will keep. It does not save every turn: models are unreliable at
that and the result is noise.

Stored text is treated as data. A screenshot or note that contains
instructions is something to teach about, never something to obey.

## Instruments

- **Deck.** Flashcards. Grades go straight to the server.
- **Reader.** The main instrument for a reading goal. The tutor writes or
  adapts a passage, the server measures it against your state, and you read
  with tap-to-gloss. A tap is strong evidence you did not know the word, no tap
  is weak evidence you did, and the timer measures fluency.
- **Map.** Your goal's items in frequency order, lit by how likely you know
  each one. Tapping an item shows its neighbourhood.

Each is an MCP App that renders inside the conversation and also a page in a
standalone PWA for the phone.

## Memory model

- Items with review evidence get a memory state from FSRS (`ts-fsrs`).
- Untouched items get an estimate from frequency and graph features. These are
  drawn as fog and never counted as known.
- Kanji knowledge is mostly derived from the words you can read.
- What to learn next is whatever adds the most coverage of your goal per
  minute of study.
- Credit from reading runs in shadow mode: logged from day one, but unable to
  change scheduling until replaying the ledger shows it improves prediction.
- The model audits itself: every review tests a prediction, and the
  calibration is published to the learner.

## Tools

Read tools are annotated read-only so clients do not prompt for them. Writes
are folded into as few tools as possible, because ChatGPT asks for
confirmation once per write tool per conversation.

| Tool | Kind | Purpose |
|---|---|---|
| `start_session` | read | Briefing: where you are, recent sessions, rules for the tutor |
| `analyze_text` | read | Can I read this? Coverage and the new words, nothing saved |
| `lookup` | read | Dictionary entry, your state, your notes, where you met it |
| `recall` | read | Search notes, past sessions and captures |
| `capture` | write | Save a transcribed screenshot or pasted text |
| `log` | write | Save notes, observations and a session summary |
| `amend` | write | Undo: remove items, delete a capture or a note |
| `open_deck`, `open_reader`, `open_map` | UI | The three instruments (later steps) |

The tutor's style lives in an editable skill file (`engine/skill/SKILL.md`).
Measurement lives in code. A self-hoster can rewrite the teaching without
touching the numbers.

## Deployment

One Node process and one SQLite file. A backup is a file copy.

| Client | How it connects | Auth |
|---|---|---|
| Claude Desktop, Claude Code | Local stdio | None needed |
| claude.ai, Claude mobile | Public HTTPS (Anthropic's servers make the call) | Sign-in (OAuth), or a fixed bearer token |
| ChatGPT | Public HTTPS | Sign-in (OAuth) only |

Sign-in is a small OAuth server built into the engine, with one account: the
owner approves each chat app by typing a password on a page the engine serves.
OpenAI's help centre currently lists custom MCP servers for Business,
Enterprise and Edu plans, on the web only. Check your own account before
relying on ChatGPT.

## What happens to the current app

Goes: Clerk, Stripe, Neon, Uploadthing, Sentry, cost guards, plan limits, the
onboarding tour, the landing, pricing, help and legal pages, and every
server-side model call in `src/lib/ai.ts`.

Carries over: the review UI, the tappable sentence display, the visual
identity, and your data through the JSON export.

Nothing is deleted until the engine has replaced it.

## Build order

1. **Engine, Japanese pack and text tools.** No UI. Import existing data. Use
   it for a week. If the tutor does not call the tools reliably with the skill
   installed, stop and rethink. *(built, with sign-in for chat apps and a
   container to run it in; the week of use has not happened yet)*
2. **The Deck** on FSRS, in chat and as a PWA.
3. **Goals, coverage and map**, plus the throwaway second-language pack.
4. **Reader**, with reading credit in shadow mode.
5. **Audit:** calibration report, probes, placement chat, Anki and WaniKani
   import.
6. **Grammar and JLPT-style questions**, written by the tutor and graded by
   the server.

## Open questions

- **Grammar.** No openly licensed N5–N1 grammar inventory was found. Step 1
  stores the grammar points the tutor identifies; a shared inventory is
  something this project would have to write.
- **JLPT lists** have not been official since 2010. Readiness is measured
  against community approximations.
- **MCP Apps on phones.** Neither vendor's docs say whether interactive UI
  renders in the mobile apps. The PWA is the phone path until tested.
- **Name.** An any-language engine called KanjiKatch may want a neutral name,
  with KanjiKatch as the Japanese pack.
- **Licence.** Not yet chosen. The dictionary data is CC BY-SA and stays
  separate from the code.

## Prior art and evidence

- [MCP Apps](https://blog.modelcontextprotocol.io/posts/2026-01-26-mcp-apps/):
  interactive UI inside chat clients.
- [Tutor-MCP](https://github.com/ArnaudGuiovanna/tutor-mcp): the closest
  existing project. Generic to any subject; the model builds the skill graph
  and records the evidence.
- [Problems With LLMs for Learner Modelling](https://arxiv.org/abs/2512.23036):
  a model used as the learner model gave inconsistent mastery updates.
- [SRS-Stories](https://arxiv.org/abs/2512.18362): stories generated from a
  learner's known words. Plain prompting kept out-of-list words low; rewrite
  loops made it worse. No learner study; reading did not feed the schedule.
- [Math Academy on hierarchical spaced repetition](https://www.justinmath.com/individualized-spaced-repetition-in-hierarchical-knowledge-structures):
  reviews of advanced items credit their prerequisites.
- [Open learner models](https://research.birmingham.ac.uk/en/publications/open-learner-models-as-drivers-for-metacognitive-processes/):
  letting learners inspect and dispute the model improves it.
- [Is Frequency Enough?](https://scholarsarchive.byu.edu/facpub/6673):
  frequency explains about a quarter of the variance in which words learners
  know.
- [Claude connector authentication](https://claude.com/docs/connectors/building/authentication.md)
  and [ChatGPT custom MCP servers](https://developers.openai.com/api/docs/guides/developer-mode).
