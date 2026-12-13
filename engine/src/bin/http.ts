/** Remote entry point: `npm start`. See ../http.ts and ../auth.ts. */
import { join } from "node:path";
import { createLearner, readConfig } from "../app.ts";
import { MIN_PASSWORD_LENGTH, OwnerAuth } from "../auth.ts";
import { createHttpServer, MIN_TOKEN_LENGTH } from "../http.ts";

const env = process.env;
const say = (line: string) => process.stderr.write(`kanjikatch: ${line}\n`);
function fail(message: string): never {
  say(message);
  process.exit(1);
}

const token = env.KK_TOKEN ?? "";
const password = env.KK_PASSWORD ?? "";
const publicUrl = env.KK_PUBLIC_URL ?? "";
const allowNoAuth = env.KK_ALLOW_NO_AUTH === "1";

if (token && token.length < MIN_TOKEN_LENGTH) fail(`KK_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters.`);
if (Boolean(publicUrl) !== Boolean(password)) {
  fail("Sign-in for chat apps needs both KK_PUBLIC_URL (https://your-address) and KK_PASSWORD. Only one of them is set.");
}
if (allowNoAuth && (publicUrl || password || token)) {
  fail(
    "KK_ALLOW_NO_AUTH=1 switches all protection off, so it cannot be combined with KK_PUBLIC_URL, KK_PASSWORD or KK_TOKEN. " +
      "Remove it to use sign-in or a token.",
  );
}
if (!publicUrl && !token && !allowNoAuth) {
  fail(
    "nothing is protecting this server yet. Set one of:\n" +
      "  KK_PUBLIC_URL and KK_PASSWORD   sign-in for Claude and ChatGPT (recommended)\n" +
      "  KK_TOKEN                        a fixed bearer token, for clients that take a header\n" +
      "  KK_ALLOW_NO_AUTH=1              no protection; only on a machine nobody else can reach",
  );
}

const config = readConfig();

// A container starts with an empty data volume: fetch the dictionary on first boot.
if (env.KK_AUTO_PACK === "1" && config.lang === "ja") {
  const { existsSync } = await import("node:fs");
  const { fetchAndBuildJaPack, jaPackPath } = await import("../packs/ja/build.ts");
  if (!existsSync(jaPackPath(config.dataDir))) {
    try {
      await fetchAndBuildJaPack(config.dataDir, say);
    } catch (err) {
      say(`could not build the dictionary (${err instanceof Error ? err.message : String(err)}). Starting without it; it will be tried again on the next start.`);
    }
  }
}

let oauth: OwnerAuth | undefined;
if (publicUrl) {
  if (password.length < MIN_PASSWORD_LENGTH) fail(`KK_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  try {
    oauth = new OwnerAuth({ dbPath: env.KK_AUTH_DB ?? join(config.dataDir, "auth.sqlite"), publicUrl: new URL(publicUrl), password });
  } catch (err) {
    fail(`KK_PUBLIC_URL: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const learner = await createLearner(config);
const port = Number(env.PORT ?? 8787);
const host = env.KK_HOST ?? "127.0.0.1";
// A public HTTPS address means a proxy or tunnel is in front; count it unless told otherwise.
const trustProxy = env.KK_TRUST_PROXY != null ? Number(env.KK_TRUST_PROXY) : publicUrl ? 1 : 0;

const server = createHttpServer(learner, {
  oauth,
  token,
  allowNoAuth,
  trustProxy,
  log: env.KK_LOG === "0" ? undefined : (line) => process.stdout.write(`${line}\n`),
});

server.listen(port, host, () => {
  const pack = learner.pack(config.lang);
  const ways = [oauth && "sign-in", token && "bearer token", allowNoAuth && "NO AUTH"].filter(Boolean).join(" + ");
  say(`listening on http://${host}:${port} (${ways})`);
  if (oauth) say(`connect chat apps to ${oauth.resource.href}`);
  say(`learner file ${config.dbPath}; language '${config.lang}' ${pack ? `with pack "${pack.name}"` : `has no pack (run: npm run pack:${config.lang})`}`);
});

// Finish what is in flight, then close the files cleanly.
let stopping = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (stopping) process.exit(1);
    stopping = true;
    say(`${signal}: shutting down`);
    const done = () => {
      learner.db.close();
      oauth?.close();
      process.exit(0);
    };
    server.close(done);
    server.closeIdleConnections();
    setTimeout(done, 5000).unref();
  });
}
