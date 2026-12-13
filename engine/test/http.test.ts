import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHttpServer } from "../src/http.ts";
import { makeLearner } from "./helpers.ts";

const TOKEN = "test-token-0123456789-abcdefghij";
const INIT = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } },
};
const HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };

let url: string;
let openUrl: string;
let store: Awaited<ReturnType<typeof makeLearner>>["learner"];
const servers: import("node:http").Server[] = [];

before(async () => {
  const listen = async (opts: Parameters<typeof createHttpServer>[1]) => {
    const { learner } = await makeLearner();
    if (opts.token) store = learner;
    const s = createHttpServer(learner, opts);
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  };
  url = await listen({ token: TOKEN });
  openUrl = await listen({ allowNoAuth: true });
});
after(() => servers.forEach((s) => s.close()));

test("a short token is refused at startup", async () => {
  const { learner } = await makeLearner();
  assert.throws(() => createHttpServer(learner, { token: "short" }), /at least 24/);
  assert.throws(() => createHttpServer(learner, {}), /No way to sign in/);
  assert.throws(() => createHttpServer(learner, { allowNoAuth: true, token: TOKEN }), /cannot be combined/);
});

test("requests without the right token get nothing", async () => {
  for (const authorization of [undefined, "Bearer wrong", `Bearer ${TOKEN}x`, TOKEN, `bearer  ${TOKEN}`]) {
    const res = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { ...HEADERS, ...(authorization ? { authorization } : {}) },
      body: JSON.stringify(INIT),
    });
    assert.equal(res.status, 401, `authorization: ${authorization}`);
    assert.match(res.headers.get("www-authenticate") ?? "", /^Bearer /);
  }
  assert.equal((await fetch(`${url}/healthz`)).status, 200);
  assert.equal((await fetch(`${url}/other`, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 404);
  assert.equal((await fetch(`${url}/mcp`, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 405);
});

test("an MCP client with the token can list and call tools", async () => {
  const client = new Client({ name: "http-test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${TOKEN}`, "user-agent": "Claude-User" } },
    }),
  );
  assert.equal((await client.listTools()).tools.length, 7);
  const cap = await client.callTool({ name: "capture", arguments: { text: "The dog runs." } });
  const body = JSON.parse((cap.content as { text: string }[])[0]!.text);
  assert.equal(body.saved, true);
  assert.equal(body.words.new, 2);
  // Stateless transport: a second, separate connection sees the same learner.
  const other = new Client({ name: "http-test-2", version: "1.0.0" });
  await other.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }));
  const start = await other.callTool({ name: "start_session", arguments: {} });
  const briefing = JSON.parse((start.content as { text: string }[])[0]!.text);
  assert.deepEqual(briefing.learner.items, { word: { met: 2 } });
  // The calling client is recognised from its user agent and kept on the session.
  assert.deepEqual({ ...store.db.prepare("SELECT client FROM sessions").get() }, { client: "claude" });
  await Promise.all([client.close(), other.close()]);
});

test("with auth off, a web page on another origin is still refused", async () => {
  const post = (origin?: string) =>
    fetch(`${openUrl}/mcp`, { method: "POST", headers: { ...HEADERS, ...(origin ? { origin } : {}) }, body: JSON.stringify(INIT) });
  assert.equal((await post()).status, 200);
  assert.equal((await post("http://localhost:3000")).status, 200);
  assert.equal((await post("https://evil.example")).status, 401);
  assert.equal((await post("null")).status, 401);
});
