# Deploying to Fly.io

Written so that a chat agent can follow it. The owner can also run it by hand.
At the end there is a server at `https://<app>.fly.dev/mcp` that Claude (and
ChatGPT, where the plan allows it) can connect to.

Status: `fly.toml` follows Fly's documentation, and the container has been run
under the same memory limit. The deploy itself has not been done yet. If a step
behaves differently from what is written here, say so and fix this file.

## Who does what

| The owner | The agent |
| --- | --- |
| Has a Fly.io account with a payment card (about $7 a month) | Everything in "Steps" below |
| Approves one browser login | |
| Chooses the KanjiKatch password | |
| Adds the connector in Claude and types that password | |

Rules for the agent:

- Tell the owner the monthly cost and the app name before creating anything.
- Do not choose the password or invent one. See step 3.
- Never run more than one machine. Each has its own disk, so a second one would
  be a second, empty record. Do not use `fly scale count` or `--ha`.
- Never delete the volume, and never run `fly apps destroy`, unless the owner
  asks for exactly that. The learner's record lives there.

## Steps

Run these from the `engine/` directory.

### 1. Install the tool and sign in

```bash
curl -L https://fly.io/install.sh | sh     # macOS: brew install flyctl
fly auth login                             # prints a link; the owner opens it
fly auth whoami
```

### 2. Create the app

Ask the owner for a name and the nearest region. The name must be unused across
all of Fly and becomes the address. Regions open to new apps: `sjc` (San Jose),
`iad` (Virginia), `lhr` (London), `fra` (Frankfurt), `nrt` (Tokyo), `sin`
(Singapore).

Put both in `fly.toml` (`app` and `primary_region`), then:

```bash
fly apps create <app>
fly volumes create kanjikatch_data --size 1 --region <region> --app <app> --yes
```

### 3. Set the address and the password

```bash
fly secrets set --stage KK_PUBLIC_URL=https://<app>.fly.dev
```

The password is what the owner types to let a chat app in. It must be 12
characters or more; a phrase of several words is best. It should not end up in
a chat history, so ask the owner to run this themselves in their own terminal:

```bash
fly secrets set --stage KK_PASSWORD='a long passphrase of your own' --app <app>
```

If the owner has no terminal, they can tell the agent a temporary one, and
change it later with the same command without `--stage`.

Both must be set before the first deploy: the server refuses to start with only
one of them.

### 4. Deploy

```bash
fly deploy --ha=false
```

The first start downloads the dictionary, which takes a few seconds.

### 5. Check it

```bash
curl -s https://<app>.fly.dev/healthz                    # {"ok":true}
curl -si -X POST https://<app>.fly.dev/mcp | head -20    # 401, with a www-authenticate line naming https://<app>.fly.dev
fly machine list                                         # exactly one machine, started
fly logs --no-tail                                       # "listening on ... (sign-in)" and "with pack"
```

Then check that the server sees real addresses. Ask the owner to open
`https://<app>.fly.dev/authorize` in a browser. It shows an error page, which is
expected. The log line for it ends in `from <address>`. That must be the
owner's own address (as shown by a site such as ifconfig.me), not one that
belongs to the app (`fly ips list`). If it is the app's, change
`KK_TRUST_PROXY` in `fly.toml` and deploy again; the README explains the
setting under "Behind a proxy".

### 6. Connect Claude (the owner)

In Claude: Settings, Connectors, add a custom connector, and enter
`https://<app>.fly.dev/mcp`. A page on the new server opens. Check that it says
access will be sent to `claude.ai`, type the password, and press Connect.

Then start a new chat and say: "Start a KanjiKatch session." The tutor should
call `start_session`. Send a photo of some Japanese and say "add this".

### 7. Bring the old data over (optional)

In the web app: Settings, **Export my data**. Then, with the file on the
computer that has `fly`:

```bash
fly ssh sftp put kanjikatch-export.json /data/export.json
fly ssh console -C "sh -c 'cd /app && KK_DATA_DIR=/data node src/bin/import-legacy.ts /data/export.json'"
fly ssh console -C "rm /data/export.json"
```

It prints what it imported. A second import is refused, so nothing is doubled.
Photos are not in the export, only links to them.

## Later

```bash
fly deploy --ha=false                                                                     # after pulling new code
fly ssh console -C "sh -c 'cd /app && KK_DATA_DIR=/data node src/bin/connections.ts'"      # which apps are signed in
fly ssh console -C "sh -c 'cd /app && KK_DATA_DIR=/data node src/bin/backup.ts /data/backup.sqlite'"
fly ssh sftp get /data/backup.sqlite && fly ssh console -C "rm /data/backup.sqlite"        # keep a copy off Fly
```

Fly also snapshots the disk every day; `fly.toml` keeps fourteen days of them.

## If something goes wrong

| What you see | Why, and what to do |
| --- | --- |
| The machine restarts over and over, with "out of memory" in the logs | It needs 1 GB. Check `[[vm]]` in `fly.toml` |
| "Only one of them is set" in the logs | `KK_PUBLIC_URL` or `KK_PASSWORD` is missing. Repeat step 3, then deploy |
| "could not build the dictionary" in the logs | The download failed. `fly machine restart <id>` tries again |
| Claude says it cannot connect | The address must be exactly `https://<app>.fly.dev/mcp`, and `KK_PUBLIC_URL` the same without `/mcp` |
| "Too many wrong passwords" | Wait fifteen minutes |
