/** Remote entry point: `npm start`. See ../http.ts. */
import { createLearner, readConfig } from "../app.ts";
import { createHttpServer, MIN_TOKEN_LENGTH } from "../http.ts";

const token = process.env.KK_TOKEN ?? "";
const allowNoAuth = process.env.KK_ALLOW_NO_AUTH === "1";
if (!allowNoAuth && token.length < MIN_TOKEN_LENGTH) {
  process.stderr.write(
    `kanjikatch: set KK_TOKEN to a long random secret (${MIN_TOKEN_LENGTH}+ characters), for example:\n` +
      "  KK_TOKEN=$(node -e \"console.log(require('crypto').randomBytes(32).toString('base64url'))\")\n" +
      "To run with no auth on a machine nobody else can reach, set KK_ALLOW_NO_AUTH=1.\n",
  );
  process.exit(1);
}

const config = readConfig();
const learner = await createLearner(config);
const port = Number(process.env.PORT ?? 8787);
const host = process.env.KK_HOST ?? "127.0.0.1";

createHttpServer(learner, { token, allowNoAuth }).listen(port, host, () => {
  const pack = learner.pack(config.lang);
  process.stderr.write(
    `kanjikatch: listening on http://${host}:${port}/mcp (${allowNoAuth ? "NO AUTH" : "bearer token"})\n` +
      `kanjikatch: learner file ${config.dbPath}; language '${config.lang}' ` +
      `${pack ? `with pack "${pack.name}"` : `has no pack (run: npm run pack:${config.lang})`}\n`,
  );
});
