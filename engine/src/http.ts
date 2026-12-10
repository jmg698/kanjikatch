/**
 * MCP over Streamable HTTP, for claude.ai and the phone apps. Those clients
 * call from the vendor's servers, so this has to be reachable on a public
 * HTTPS address (a tunnel or a small VPS), and it has to be protected.
 *
 * Auth here is a static bearer token, which Claude custom connectors accept.
 * ChatGPT accepts only OAuth or no auth; OAuth is the next thing to build.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Learner } from "./learner.ts";
import { buildServer } from "./tools.ts";

export const MIN_TOKEN_LENGTH = 24;

export interface HttpOptions {
  /** Shared secret the client sends as `Authorization: Bearer <token>`. */
  token?: string;
  /** Serve with no auth at all. Only for a machine nobody else can reach. */
  allowNoAuth?: boolean;
}

const digest = (s: string) => createHash("sha256").update(s).digest();
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

function clientOf(req: IncomingMessage): string | null {
  const ua = String(req.headers["user-agent"] ?? "").toLowerCase();
  if (ua.includes("claude")) return "claude";
  if (ua.includes("openai") || ua.includes("chatgpt")) return "chatgpt";
  return null;
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
}

/**
 * With no token, the only thing between a web page and this server is the
 * browser. A page can reach a local port (directly, or by DNS rebinding), and
 * browsers label such requests with an Origin, so refuse any that is not local.
 */
function foreignOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    return !LOOPBACK.has(new URL(origin).hostname);
  } catch {
    return true;
  }
}

export function createHttpServer(learner: Learner, opts: HttpOptions): Server {
  const open = opts.allowNoAuth === true;
  const token = opts.token ?? "";
  if (!open && token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`The bearer token must be at least ${MIN_TOKEN_LENGTH} characters.`);
  }
  const expected = digest(`Bearer ${token}`);
  const authorized = (req: IncomingMessage) =>
    open ? !foreignOrigin(req) : timingSafeEqual(digest(req.headers.authorization ?? ""), expected);

  return createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (path === "/healthz") return send(res, 200, { ok: true });
    if (path !== "/mcp") return send(res, 404, { error: "not found" });
    if (!authorized(req)) return send(res, 401, { error: "unauthorized" }, open ? {} : { "www-authenticate": "Bearer" });
    if (req.method !== "POST") return send(res, 405, { error: "method not allowed" }, { allow: "POST" });
    // Stateless: every request gets its own protocol server over the shared learner.
    const server = buildServer(learner, { client: clientOf(req) });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      process.stderr.write(`kanjikatch: ${err instanceof Error ? err.stack : String(err)}\n`);
      if (!res.headersSent) send(res, 500, { jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    }
  });
}
