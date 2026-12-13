# KanjiKatch engine

The learner record behind a chat tutor. You talk to Claude or ChatGPT; this
server keeps what you have met, what was explained to you, and what you have
shown you know. The design and the reasons for it are in
[`../VISION.md`](../VISION.md).

Built so far: the store, the Japanese dictionary pack, the text tools, and
sign-in for chat apps. There are no flashcards, reader or map yet.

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

## Two ways to run it

- **On your own computer**, started by Claude Desktop or Claude Code. Nothing
  is exposed to the network. Five minutes. Start here.
- **Online**, so claude.ai, the phone apps and ChatGPT can reach it. Needs a
  machine that stays on, a public HTTPS address and a password.

Both use the same learner file, so you can start locally and move it later.

## On your own computer

Needs Node 22.18 or newer. Nothing is compiled: Node runs the TypeScript
directly, and SQLite is built into Node. On Node 22 you may see an
`ExperimentalWarning` about SQLite, and `npm install` will warn that `ts-fsrs`
asks for Node 24. Both are harmless: the tests pass on Node 22 and 24.

```bash
cd engine
npm install
npm run pack:ja     # downloads JMdict, KANJIDIC2 and KRADFILE (about 12 MB) and builds data/packs/ja.sqlite
npm test
```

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

## Bring your data over from the web app

In the web app, go to Settings and press **Export my data**, then:

```bash
npm run import:legacy -- path/to/kanjikatch-export-2026-12-13.json
```

If the engine runs in a container, copy the file in first:

```bash
docker compose cp kanjikatch-export-2026-12-13.json kanjikatch:/data/export.json
docker compose exec kanjikatch node src/bin/import-legacy.ts /data/export.json
```

Words are matched to dictionary entries. Review history is replayed through
the new memory model. Cards that were reviewed but have no history keep their
old schedule. Grammar points and study guides come over if the export has them
(exports with `"schemaVersion": 2` do).

## Online

Claude and ChatGPT call your server from their own networks, so it must be
reachable at a public HTTPS address. Three things are needed:

1. Somewhere to run one process that stays on, with 1 GB of memory. The
   Japanese tokenizer's dictionary takes about 650 MB of it. In a container
   capped at 512 MB the server is killed as it starts; at 768 MB it ran.
2. A disk that survives restarts. Everything is in one directory, well under
   1 GB.
3. HTTPS in front of it: a host that provides it, a tunnel, or a reverse proxy.

### Run it

With Docker, on any machine:

```bash
cd engine
cp .env.example .env    # set KK_PUBLIC_URL and KK_PASSWORD
docker compose up -d --build
```

This listens on `127.0.0.1:8787` and keeps its data in a Docker volume. On the
first start it downloads the dictionary by itself. Put HTTPS in front with a
tunnel (Cloudflare Tunnel, Tailscale Funnel) or a reverse proxy (Caddy, nginx)
pointing at `http://127.0.0.1:8787`.

On a container host (Fly.io, Railway, Render and the like), deploy the
`Dockerfile` with a persistent disk mounted at `/data` and two secrets,
`KK_PUBLIC_URL` and `KK_PASSWORD`. As an example, for Fly.io:

```toml
# fly.toml, next to the Dockerfile
app = "your-app-name"
primary_region = "nrt"

[http_service]
  internal_port = 8787
  force_https = true

[[vm]]
  memory = "1gb"

[mounts]
  source = "kanjikatch_data"
  destination = "/data"
```

```bash
fly launch --no-deploy --copy-config
fly volumes create kanjikatch_data --size 1
fly secrets set KK_PUBLIC_URL=https://your-app-name.fly.dev KK_PASSWORD='a long passphrase'
fly deploy
```

The container has been built and run here, including a first start on an empty
disk and a restart. The Fly.io recipe above has not been run; treat it as a
starting point.

Without Docker: `KK_PUBLIC_URL=... KK_PASSWORD=... npm start`.

Check it: `https://your-address/` should say that KanjiKatch is running.

### Connect Claude

In Claude, open Settings, then Connectors, and add a custom connector with the
URL `https://your-address/mcp`. Claude sends you to a page on your server that
asks for your KanjiKatch password. Type it, press Connect, and you are done.
Claude's web, desktop and phone apps all connect this way. For Claude Code,
`claude mcp add --transport http kanjikatch https://your-address/mcp` and then
`/mcp` to sign in.

### Connect ChatGPT

In ChatGPT on the web, open Plugins, choose **Add custom MCP server**, enter
`https://your-address/mcp`, and choose OAuth if it asks how to sign in. The
same approval page appears.

Two things to know. OpenAI's help centre says custom MCP servers are available
to Business, Enterprise and Edu accounts, on the web only, so a personal plan
may not offer this at all. And this path is built to OpenAI's published
requirements but has not been tried against ChatGPT itself.

### The approval page

Any app can ask to connect; only someone with your password can say yes. The
page leads with where access will be sent (for example `claude.ai` or
`chatgpt.com`), because that is the one thing an app cannot fake. The name an
app gives itself is shown too, labelled as unchecked.

Connect only when you started the connection yourself, a moment ago. If a link
someone sent you opens this page, press Cancel, even when it says `claude.ai`
or `chatgpt.com`: the link may have been made from *their* account, and your
password would then connect their chat app to your record. That is the one
thing the page cannot check for you.

Until the password has been typed, the server never sends your browser to
another site. Cancel, an expired page and a malformed request all end on a
page of this server.

Wrong passwords are limited: five per page, twenty per fifteen minutes from one
address, three hundred per fifteen minutes overall. Someone guessing from one
address cannot lock you out. If the overall limit is ever reached, restarting
the server clears it.

Connecting an app a second time does not disconnect the first connection. Use
`npm run connections` (below) to see what is connected and remove what you no
longer use.

Apps that receive the approval through their own link scheme instead of a web
address (Cursor does, with `cursor://`) are refused unless you name the scheme
in `KK_APP_SCHEMES`. Claude and ChatGPT do not need this.

### Behind a proxy

The limits above, and the ones on registering and signing in, are counted per
address, so the server has to see the real address of each caller. With a
public URL it assumes one proxy in front (`KK_TRUST_PROXY=1`), which is right
for a single tunnel or reverse proxy. Hosting platforms sometimes put two in
front; this has not been checked for any of them. The proxy must set
`X-Forwarded-For` itself rather than pass along whatever the caller sent; the
usual ones do. Two things go wrong otherwise: if the number is too low, every
caller looks like the proxy and shares one limit; if it is too high, a caller
can pretend to be anyone. To check, look at the `from` address on the sign-in
lines of the log: when you open the approval page it should be your own
address, not the proxy's. If it is the proxy's, raise the number by one.

Do not publish the container's port to the internet directly. The compose file
binds it to `127.0.0.1`; with plain `docker run`, use `-p 127.0.0.1:8787:8787`.

### A fixed token instead

For a client that lets you set a request header, set `KK_TOKEN` to a long
random string and send `Authorization: Bearer <token>`. It can be used along
with sign-in or without it. Anyone holding the token can read and change your
record.

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

## Looking after it

Everything of yours is in the data directory (`engine/data`, or `/data` in the
container):

| File | What it is | If lost |
| --- | --- | --- |
| `learner.sqlite` | Your record | Gone. Back this up |
| `auth.sqlite` | Which apps are signed in | Apps have to connect again |
| `packs/`, `cache/` | The dictionary | Rebuilt by `npm run pack:ja` or on the next container start |

All of these are safe to run while the server is up. In the container, replace
`npm run <name> --` with `docker compose exec kanjikatch node src/bin/<name>.ts`.

```bash
npm run backup                        # a checked copy in data/backups/
npm run backup -- /somewhere/else.sqlite
npm run connections                   # which apps are signed in, and when they were last used
npm run connections -- revoke 2       # disconnect one
npm run connections -- revoke all     # disconnect every app
```

A backup is an ordinary learner file. To restore, stop the server, put the
copy where `learner.sqlite` was, and delete `learner.sqlite-wal` and
`learner.sqlite-shm` if they are there.

If your password may have leaked, change `KK_PASSWORD`, restart, and run
`connections -- revoke all`.

To update the dictionary, delete `packs/ja.sqlite` and the `cache` directory,
then run `npm run pack:ja` or restart the container. Your words stay attached:
they are stored by dictionary entry number.

The server writes one line per request to standard output: time, route,
status, duration, for tool calls the tool's name, and for sign-in routes the
address the request came from. It never logs what was sent or returned.

## The tutor skill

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
| `KK_PUBLIC_URL` | *(none)* | The server's public address, like `https://kk.example.com`. No path. With `KK_PASSWORD`, turns on sign-in |
| `KK_PASSWORD` | *(none)* | What you type to approve a chat app. 12 characters or more |
| `KK_TOKEN` | *(none)* | A fixed bearer token, 24 characters or more |
| `KK_ALLOW_NO_AUTH` | off | `1` serves HTTP with no protection. Only for a machine nobody else can reach. Cannot be combined with the three settings above |
| `KK_DATA_DIR` | `engine/data` | Where the files above live |
| `KK_DB` | `<data dir>/learner.sqlite` | The learner file |
| `KK_LANG` | `ja` | Language used when the tutor does not name one |
| `KK_HOST`, `PORT` | `127.0.0.1`, `8787` | Where the HTTP server listens. The container sets `0.0.0.0` |
| `KK_AUTO_PACK` | off | `1` builds the dictionary at startup if it is missing. The container sets it |
| `KK_APP_SCHEMES` | *(none)* | Link schemes of installed apps that may connect, comma-separated, like `cursor` |
| `KK_TRUST_PROXY` | `1` with a public URL, else `0` | How many proxies sit in front of the server. See "Behind a proxy" |
| `KK_LOG` | on | `0` turns the request log off |
| `KK_FSRS_VERSION` | `FSRS-7` | Memory model version passed to ts-fsrs |

The server refuses to start unless sign-in, a token, or `KK_ALLOW_NO_AUTH=1` is
configured.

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
- Tested with the MCP SDK's own client, including its sign-in flow, over stdio
  and HTTP. Not yet connected to the Claude or ChatGPT apps themselves.
- The server holds about 650 MB of memory, nearly all of it the tokenizer's
  dictionary (UniDic). A smaller dictionary would cut that at some cost in
  accuracy; it has not been tried.
- One learner per server. There are no accounts.

## Layout

```
src/db.ts            schema and migrations (SQLite)
src/learner.ts       the learner model: items, evidence, captures, notes, knowledge
src/memory.ts        FSRS, through ts-fsrs
src/tools.ts         the MCP tools; the only way a chat model reaches the record
src/http.ts          the HTTP server: routes, who gets in, request log
src/auth.ts          sign-in for chat apps (OAuth), the approval page
src/import-legacy.ts import from the web app's JSON export
src/packs/ja/        Japanese: dictionary build, lookup, tokenizer
src/bin/             entry points: http, stdio, import-legacy, connections, backup
skill/SKILL.md       tutor behaviour
Dockerfile           the container; docker-compose.yml runs it on one machine
```

## Dictionary data

The Japanese pack is built from [JMdict](https://www.edrdg.org/jmdict/j_jmdict.html),
[KANJIDIC2](https://www.edrdg.org/wiki/index.php/KANJIDIC_Project) and
[KRADFILE](https://www.edrdg.org/krad/kradinf.html), property of the
[Electronic Dictionary Research and Development Group](https://www.edrdg.org/)
and used under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).
The files are downloaded when you build the pack and are not part of this
repository or of the container image. Tokenization uses
[Lindera](https://github.com/lindera/lindera) with UniDic.
