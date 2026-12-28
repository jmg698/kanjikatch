/**
 * MCP over Streamable HTTP, for claude.ai, ChatGPT and the phone apps. Those
 * clients call from the vendor's servers, so this has to be reachable on a
 * public HTTPS address, and it has to be protected.
 *
 * Two ways in, and either or both can be switched on:
 *  - Sign-in (OAuth): the chat app sends the owner to an approval page here.
 *    This is what ChatGPT needs and what Claude does by default. See auth.ts.
 *  - A fixed bearer token, for clients that let you type a header.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { messagePage, type OwnerAuth, SCOPES, sendPage } from "./auth.ts";
import type { Learner } from "./learner.ts";
import { buildServer } from "./tools.ts";

export const MIN_TOKEN_LENGTH = 24;

export interface HttpOptions {
  /** Sign-in for chat apps. */
  oauth?: OwnerAuth;
  /** Shared secret a client sends as `Authorization: Bearer <token>`. */
  token?: string;
  /** Serve with no auth at all. Only for a machine nobody else can reach. */
  allowNoAuth?: boolean;
  /** How many reverse proxies sit in front (Express "trust proxy"). */
  trustProxy?: number;
  /**
   * One line per request: time, route, status, duration; for MCP calls the method and tool; for sign-in routes
   * the address it came from. Never content.
   */
  log?: (line: string) => void;
}

const digest = (s: string) => createHash("sha256").update(s).digest();
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const SIGN_IN = new Set(["/authorize", "/consent", "/token", "/register", "/revoke"]);

/**
 * With no token, the only thing between a web page and this server is the
 * browser. A page can reach a local port (directly, or by DNS rebinding), and
 * browsers label such requests with an Origin, so refuse any that is not local.
 */
function foreignOrigin(req: Request): boolean {
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    return !LOOPBACK.has(new URL(origin).hostname);
  } catch {
    return true;
  }
}

/** Which chat app is calling: what it registered as when it signed in, else its user agent. */
function clientOf(req: Request): string | null {
  const app = (req as Request & { auth?: AuthInfo }).auth?.extra?.app;
  const hint = `${typeof app === "string" ? app : ""} ${String(req.headers["user-agent"] ?? "")}`.toLowerCase();
  if (hint.includes("claude")) return "claude";
  if (hint.includes("chatgpt") || hint.includes("openai")) return "chatgpt";
  return null;
}

export function createHttpApp(learner: Learner, opts: HttpOptions): express.Express {
  const { oauth } = opts;
  const open = opts.allowNoAuth === true;
  const token = opts.token ?? "";
  if (token && token.length < MIN_TOKEN_LENGTH) throw new Error(`The bearer token must be at least ${MIN_TOKEN_LENGTH} characters.`);
  if (!open && !token && !oauth) throw new Error("No way to sign in is configured: set up sign-in, a bearer token, or both.");
  // Otherwise a leftover "no protection" switch would quietly win over the sign-in next to it.
  if (open && (token || oauth)) throw new Error("Running with no protection cannot be combined with sign-in or a bearer token.");
  const expected = token ? digest(token) : null;

  const app = express();
  app.disable("x-powered-by");
  if (opts.trustProxy) app.set("trust proxy", opts.trustProxy);

  if (opts.log) {
    const log = opts.log;
    app.use((req, res, next) => {
      const started = Date.now();
      // Read now: routers rewrite it while they handle the request. Routes match in any
      // letter case and with a trailing slash, so the log has to as well.
      const path = req.path.toLowerCase().replace(/\/+$/, "");
      if (path !== "/mcp" && !SIGN_IN.has(path)) return next();
      res.on("finish", () => {
        const body = path === "/mcp" ? (req.body as { method?: unknown; params?: { name?: unknown } } | undefined) : undefined;
        const rpc = [body?.method, body?.method === "tools/call" ? body.params?.name : null].filter((x) => typeof x === "string");
        const from = SIGN_IN.has(path) ? `from ${req.ip ?? "unknown"}` : "";
        log([new Date(started).toISOString(), req.method, path, res.statusCode, `${Date.now() - started}ms`, ...rpc, clientOf(req) ?? "", from].filter((x) => x !== "").join(" "));
      });
      next();
    });
  }

  app.get("/healthz", (_req, res) => void res.json({ ok: true }));
  app.get("/", (_req, res) => void res.type("text/plain").send("KanjiKatch is running. Chat apps connect to /mcp on this address.\n"));

  if (oauth) {
    // What /authorize answers is read by the owner, in a browser. The SDK reports a bad
    // request by sending the browser to the app's address, or as bare JSON. Apps register
    // themselves, so that address is unchecked: before the password, nothing sends the
    // browser anywhere, and every problem is a page here that says what went wrong.
    app.use("/authorize", (_req, res, next) => {
      const explain = (status: number, error: unknown, description: unknown) => {
        const what = [description, error].find((x) => typeof x === "string" && x) ?? "The request was not valid";
        sendPage(res, status, messagePage("This connection request did not work", `${String(what).slice(0, 300)}. Go back to the app and start connecting again; if it keeps happening, remove this server in the app and add it again.`));
        return res;
      };
      res.redirect = ((...args: unknown[]) => {
        const target = URL.parse(String(args[args.length - 1]));
        explain(400, target?.searchParams.get("error"), target?.searchParams.get("error_description"));
      }) as typeof res.redirect;
      res.json = ((body?: { error?: unknown; error_description?: unknown }) =>
        explain(res.statusCode >= 400 ? res.statusCode : 400, body?.error, body?.error_description)) as typeof res.json;
      next();
    });
    app.use(
      mcpAuthRouter({
        provider: oauth,
        issuerUrl: oauth.issuer,
        resourceServerUrl: oauth.resource,
        scopesSupported: SCOPES,
        resourceName: "KanjiKatch",
        // An app that registered with a secret keeps working for as long as its connection does.
        clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
      }),
    );
    // The SDK serves the resource metadata under the endpoint's own path; some clients ask at the root.
    app.get("/.well-known/oauth-protected-resource", (_req, res) => {
      res.set("Access-Control-Allow-Origin", "*").json({
        resource: oauth.resource.href,
        authorization_servers: [oauth.issuer.href],
        scopes_supported: SCOPES,
        resource_name: "KanjiKatch",
      });
    });
    app.post("/consent", express.urlencoded({ extended: false, limit: "8kb" }), (req, res) => {
      const decision = oauth.decide((req.body ?? {}) as Record<string, unknown>, req.ip);
      if ("redirect" in decision) return res.set("Cache-Control", "no-store").redirect(302, decision.redirect);
      sendPage(res, decision.status, decision.html);
    });
  }

  const bearer = requireBearerAuth({
    verifier: {
      async verifyAccessToken(presented: string): Promise<AuthInfo> {
        if (expected && timingSafeEqual(digest(presented), expected)) {
          return { token: presented, clientId: "bearer-token", scopes: SCOPES, expiresAt: Math.floor(Date.now() / 1000) + 3600 };
        }
        if (oauth) return oauth.verifyAccessToken(presented);
        throw new InvalidTokenError("Invalid token");
      },
    },
    // Tells a chat app where to start signing in.
    resourceMetadataUrl: oauth ? getOAuthProtectedResourceMetadataUrl(oauth.resource) : undefined,
  });
  const guard: RequestHandler = open
    ? (req, res, next) => (foreignOrigin(req) ? void res.status(401).json({ error: "unauthorized" }) : next())
    : bearer;

  app.post("/mcp", guard, express.json({ limit: "4mb" }), async (req, res) => {
    // Stateless: every request gets its own protocol server over the shared learner.
    const server = buildServer(learner, { client: clientOf(req) });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.all("/mcp", guard, (_req, res) => void res.status(405).set("Allow", "POST").json({ error: "method not allowed" }));

  app.use((_req, res) => void res.status(404).json({ error: "not found" }));
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = (err as { status?: number }).status;
    if (res.headersSent) return;
    if (status && status >= 400 && status < 500) {
      // A body that is too large or is not JSON.
      return void res.status(status).json({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null });
    }
    process.stderr.write(`kanjikatch: ${err instanceof Error ? err.stack : String(err)}\n`);
    res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
  });
  return app;
}

export function createHttpServer(learner: Learner, opts: HttpOptions): Server {
  return createServer(createHttpApp(learner, opts));
}
