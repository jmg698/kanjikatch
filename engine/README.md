# KanjiKatch engine

The learner record behind a chat tutor. You talk to Claude (or another chat
client that speaks MCP); this server keeps what you have met, what was
explained to you, and what you have shown you know. The design and the reasons
for it are in [`../VISION.md`](../VISION.md).

This is step 1 of the build order: the store, the Japanese dictionary pack and
the text tools. There are no flashcards, reader or map yet.

## What it does today

| You say | The tutor calls | What happens |
| --- | --- | --- |
| *(start of a chat)* | `start_session` | Reads where you stand and what happened last time |
| "Add this" + a screenshot or photo | `capture` | The tutor transcribes the text; the server finds the words and kanji, looks them up in the dictionary and records where you met each one |
| "Can I read this?" | `analyze_text` | Share of the content words you can probably read, and which are new. Saves nothing |
| "What does 把握 mean?" | `lookup` | Dictionary entry, your state for it, your notes about it, the sentences you met it in |
| "Save that" / end of a chat | `log` | Keeps explanations, mnemonics and corrections as notes linked to the words they are about, plus a short summary of the session |
| "What did we say about は and が?" | `recall` | Searches notes, session summaries and captured texts |
| "Undo that" / "I don't need that word" | `amend` | Removes a capture or a note, or parks words |

Readings and meanings come from the dictionary, not from the model. A capture
schedules nothing: words are recorded as met. Notes are kept as content and do
not change what the server thinks you know.

## Set up

Needs Node 22.18 or newer. Nothing is compiled: Node runs the TypeScript
directly, and SQLite is built into Node. On Node 22 you will see an
`ExperimentalWarning` about SQLite, and `npm install` will warn that `ts-fsrs`
asks for Node 24. Both are harmless: the tests pass on Node 22 and 24.

```bash
cd engine
npm install
npm run pack:ja     # downloads JMdict, KANJIDIC2 and KRADFILE (about 12 MB) and builds data/packs/ja.sqlite
npm test
```

Everything of yours lives in one file, `data/learner.sqlite`. Back that file
up. The dictionary pack can be rebuilt at any time.

### Bring your data over from the web app

In the web app, export your data (Settings, or `GET /api/account/export`), then:

```bash
npm run import:legacy -- path/to/kanjikatch-export-2026-12-10.json
```

Words are matched to dictionary entries. Review history is replayed through
the new memory model. Cards that were reviewed but have no history keep their
old schedule. Grammar points and study guides come over if the export has them
(exports made after the `schemaVersion: 2` change do).

## Connect a chat client

### Claude Desktop and Claude Code (on your own computer)

The client starts the server itself, over stdio. Nothing is exposed to the
network.

Claude Code:

```bash
claude mcp add kanjikatch -- node /absolute/path/to/kanjikatch/engine/src/bin/stdio.ts
```

Claude Desktop, in `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "kanjikatch": {
      "command": "node",
      "args": ["/absolute/path/to/kanjikatch/engine/src/bin/stdio.ts"]
    }
  }
}
```

The `node` the client finds must be 22.18 or newer.

### claude.ai and the Claude phone apps

These call your server from Anthropic's network, so it has to be reachable at
a public HTTPS address, and it has to be protected.

```bash
export KK_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")
echo "$KK_TOKEN"    # keep this
npm start           # http://127.0.0.1:8787/mcp
```

Put it behind HTTPS with a tunnel (Cloudflare Tunnel, Tailscale Funnel) or run
it on a small server behind a reverse proxy. Then add a custom connector in
Claude with the URL `https://your-host/mcp` and, as its credential, the request
header `Authorization: Bearer <your token>`.

Anyone who has the token can read and change your record. Treat it like a
password.

### ChatGPT

Not yet. ChatGPT accepts only OAuth or no authentication for custom MCP
servers, not a fixed token, and running this with no authentication on the
public internet is not safe. OAuth is the first item of step 2. Also check
that your ChatGPT plan allows custom MCP servers at all: OpenAI's help centre
lists Business, Enterprise and Edu, on the web.

### The tutor skill

[`skill/SKILL.md`](skill/SKILL.md) tells the tutor how to behave: when to
capture, what to save, what never to guess. The server already sends the short
version of these rules with `start_session`, so the skill is optional, but it
makes behaviour steadier.

- Claude Code: copy the `skill` folder to `~/.claude/skills/kanjikatch-tutor`.
- claude.ai: zip the folder and add it under Skills in settings.
- Anything else: paste the body of the file into the project's or assistant's
  custom instructions.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `KK_DATA_DIR` | `engine/data` | Where packs and the learner file live |
| `KK_DB` | `<data dir>/learner.sqlite` | The learner file |
| `KK_LANG` | `ja` | Language used when the tutor does not name one |
| `KK_TOKEN` | *(none)* | Bearer token for the HTTP server, 24+ characters |
| `KK_ALLOW_NO_AUTH` | off | `1` serves HTTP with no token. Only for a machine nobody else can reach |
| `KK_HOST`, `PORT` | `127.0.0.1`, `8787` | Where the HTTP server listens |
| `KK_FSRS_VERSION` | `FSRS-7` | Memory model version passed to ts-fsrs |

## Other languages

The core does not know Japanese. With no pack installed for a language, the
tutor passes dictionary forms itself (`items` in `capture`), and the record
still works; what is missing is the dictionary, automatic word finding and
coverage. A pack implements the `LanguagePack` interface in
[`src/types.ts`](src/types.ts); the Japanese one is in
[`src/packs/ja`](src/packs/ja). The tests in `test/` run the core against a
made-up language to keep that boundary honest.

## Known limits

- Until the Deck exists, nothing new can become *known*: a captured word is
  *met*, and a word you say you know is *claimed*. Only reviews (today, the
  ones imported from the web app) count toward the low end of "can read".
- "Can read" measures content words only. Particles and grammar are not
  measured.
- The memory model uses the default FSRS parameters, which forget slowly: one
  successful review still predicts about 67% recall a year later. Whether these
  numbers are right for you is what the calibration audit (step 5) is for.
- The tokenizer makes mistakes, mostly on names, slang and rare words. Words it
  cannot place are returned as `not_in_dictionary` and are not saved unless the
  tutor adds them explicitly.
- Tested with MCP SDK clients over stdio and HTTP. Not yet exercised against
  the Claude apps themselves.

## Layout

```
src/db.ts            schema and migrations (SQLite)
src/learner.ts       the learner model: items, evidence, captures, notes, knowledge
src/memory.ts        FSRS, through ts-fsrs
src/tools.ts         the MCP tools; the only way a chat model reaches the record
src/http.ts          Streamable HTTP transport with bearer auth
src/import-legacy.ts import from the web app's JSON export
src/packs/ja/        Japanese: dictionary build, lookup, tokenizer
skill/SKILL.md       tutor behaviour
```

## Dictionary data

The Japanese pack is built from [JMdict](https://www.edrdg.org/jmdict/j_jmdict.html),
[KANJIDIC2](https://www.edrdg.org/wiki/index.php/KANJIDIC_Project) and
[KRADFILE](https://www.edrdg.org/krad/kradinf.html), property of the
[Electronic Dictionary Research and Development Group](https://www.edrdg.org/)
and used under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).
The files are downloaded when you build the pack and are not part of this
repository. Tokenization uses [Lindera](https://github.com/lindera/lindera) with
UniDic.
