/**
 * Sign-in for chat apps: a small OAuth 2.1 authorization server with exactly
 * one account, the owner's.
 *
 * Claude and ChatGPT connect to a remote MCP server by OAuth: the app
 * registers itself, sends the owner's browser to an approval page here, and
 * gets tokens back. The protocol plumbing (metadata, registration, PKCE
 * checks, the token endpoint) is the MCP SDK's; this file supplies the parts
 * that are decisions: who may approve (whoever knows the owner's password),
 * what an app is shown as, and how long tokens live.
 *
 * What lets someone in is not stored readable: codes and tokens are random
 * 256-bit strings kept only as SHA-256 hashes, and the password is never
 * written anywhere. The one exception is a client secret, for an app that
 * registers with one: the SDK compares it as given, so it is kept as given.
 * It identifies the app and opens nothing without an approval.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Response } from "express";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTargetError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** How long the owner has to type the password once an app opens the approval page. */
const REQUEST_TTL = 10 * MINUTE;
const CODE_TTL = 5 * MINUTE;
const ACCESS_TTL = 60 * MINUTE;
/** A connection nobody uses for this long has to be approved again. */
const REFRESH_TTL = 180 * DAY;
/**
 * A used refresh token keeps working this long, so a client whose request got
 * through but whose response was lost can retry. Used again after that, it is
 * treated as stolen and the whole connection is cut.
 */
const REFRESH_GRACE = MINUTE;

const ATTEMPTS_PER_REQUEST = 5;
const ATTEMPTS_WINDOW = 15 * MINUTE;
const ATTEMPTS_PER_WINDOW = 20;
/** Apps register themselves without asking. Ones that never get approved are cleared out. */
const UNAPPROVED_CLIENT_TTL = DAY;
const MAX_UNAPPROVED_CLIENTS = 200;

export const MIN_PASSWORD_LENGTH = 12;
export const SCOPES = ["learner", "offline_access"];

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Schemes a browser might execute or read locally instead of handing to an app. */
const FORBIDDEN_SCHEMES = new Set(["javascript:", "data:", "vbscript:", "file:", "blob:", "about:"]);

const sha256 = (s: string) => createHash("sha256").update(s).digest();
const hash = (s: string) => sha256(s).toString("hex");
const secret = () => randomBytes(32).toString("base64url");
/** Same URL apart from a fragment and one trailing slash. */
const comparable = (u: string | URL) => String(u).replace(/#.*$/, "").replace(/\/$/, "");

const SCHEMA = `
  CREATE TABLE clients (id TEXT PRIMARY KEY, info TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE requests (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES clients (id) ON DELETE CASCADE,
    params TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0
  );
  -- One row per approval by the owner: one connected app.
  CREATE TABLE grants (
    id INTEGER PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES clients (id) ON DELETE CASCADE,
    scopes TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );
  CREATE TABLE codes (
    hash TEXT PRIMARY KEY,
    grant_id INTEGER NOT NULL REFERENCES grants (id) ON DELETE CASCADE,
    redirect_uri TEXT NOT NULL,
    challenge TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  );
  CREATE TABLE tokens (
    hash TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    grant_id INTEGER NOT NULL REFERENCES grants (id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    replaced_at INTEGER
  );
  CREATE INDEX tokens_grant ON tokens (grant_id);
`;

interface RequestParams {
  redirectUri: string;
  state?: string;
  codeChallenge: string;
  scopes: string[];
}

interface GrantRow {
  id: number;
  client_id: string;
  scopes: string;
  created_at: number;
  last_used_at: number | null;
}

export interface Connection {
  id: number;
  app: string;
  sendsTo: string;
  connectedAt: number;
  lastUsedAt: number | null;
}

export type Decision = { redirect: string } | { status: number; html: string };

export interface OwnerAuthOptions {
  /** File for registered apps and token hashes, or ":memory:". Kept apart from the learner's own file. */
  dbPath: string;
  /** Where the server is reachable from outside, e.g. https://kk.example.com. Origin only. */
  publicUrl: URL;
  /** What the owner types on the approval page. */
  password: string;
  now?: () => number;
}

export class OwnerAuth implements OAuthServerProvider {
  readonly issuer: URL;
  /** The MCP endpoint, exactly as the owner enters it in a chat app. Tokens are valid for this and nothing else. */
  readonly resource: URL;
  private readonly db: DatabaseSync;
  private readonly password: Buffer;
  private readonly now: () => number;
  private failures: number[] = [];

  constructor(opts: OwnerAuthOptions) {
    if (opts.password.length < MIN_PASSWORD_LENGTH) {
      throw new Error(`The approval password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
    }
    const u = opts.publicUrl;
    if ((u.pathname !== "/" && u.pathname !== "") || u.search || u.hash || u.username || u.password) {
      throw new Error(`The public URL must be just the address, like https://kk.example.com (got ${u.href}).`);
    }
    if (u.protocol !== "https:" && !LOOPBACK.has(u.hostname)) {
      throw new Error(`The public URL must use https (got ${u.href}).`);
    }
    this.issuer = new URL(u.origin);
    this.resource = new URL("/mcp", u.origin);
    this.password = sha256(opts.password);
    this.now = opts.now ?? Date.now;

    if (opts.dbPath !== ":memory:") mkdirSync(dirname(opts.dbPath), { recursive: true });
    this.db = new DatabaseSync(opts.dbPath);
    this.db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    if (opts.dbPath !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL");
    const { user_version } = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
    if (user_version === 0) this.db.exec(`BEGIN; ${SCHEMA} PRAGMA user_version = 1; COMMIT;`);
  }

  close(): void {
    this.db.close();
  }

  // ── apps registering themselves ──────────────────────────────────────

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (id) => this.client(id),
      registerClient: (client) => {
        const info = client as OAuthClientInformationFull;
        if (!info.redirect_uris?.length || info.redirect_uris.length > 10) {
          throw new InvalidClientMetadataError("Between 1 and 10 redirect_uris are required");
        }
        for (const uri of info.redirect_uris) checkRedirectUri(String(uri));
        const json = JSON.stringify(info);
        if (json.length > 8000) throw new InvalidClientMetadataError("Client metadata is too large");
        this.prune();
        this.db.prepare("INSERT INTO clients (id, info, created_at) VALUES (?, ?, ?)").run(info.client_id, json, this.now());
        return info;
      },
    };
  }

  private client(id: string): OAuthClientInformationFull | undefined {
    const row = this.db.prepare("SELECT info FROM clients WHERE id = ?").get(id) as { info: string } | undefined;
    return row ? (JSON.parse(row.info) as OAuthClientInformationFull) : undefined;
  }

  // ── the approval page ────────────────────────────────────────────────

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.checkResource(params.resource);
    this.prune();
    const id = secret();
    const stored: RequestParams = {
      redirectUri: params.redirectUri,
      state: params.state,
      codeChallenge: params.codeChallenge,
      scopes: grantedScopes(params.scopes),
    };
    this.db
      .prepare("INSERT INTO requests (id, client_id, params, expires_at) VALUES (?, ?, ?, ?)")
      .run(hash(id), client.client_id, JSON.stringify(stored), this.now() + REQUEST_TTL);
    sendPage(res, 200, approvalPage({ app: appName(client), sendsTo: describeRedirect(stored.redirectUri), request: id }));
  }

  /** The owner pressed a button on the approval page. */
  decide(input: { request?: unknown; password?: unknown; action?: unknown }): Decision {
    const now = this.now();
    const id = typeof input.request === "string" ? input.request : "";
    const row = this.db.prepare("SELECT client_id, params, attempts FROM requests WHERE id = ? AND expires_at > ?").get(hash(id), now) as
      | { client_id: string; params: string; attempts: number }
      | undefined;
    const client = row && this.client(row.client_id);
    if (!row || !client) {
      return { status: 400, html: messagePage("This page has expired", "Go back to the app and start connecting again.") };
    }
    const params = JSON.parse(row.params) as RequestParams;
    const back = (query: Record<string, string>) => {
      const u = new URL(params.redirectUri);
      for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
      if (params.state) u.searchParams.set("state", params.state);
      return { redirect: u.href };
    };
    const forget = () => this.db.prepare("DELETE FROM requests WHERE id = ?").run(hash(id));
    const page = (error: string) =>
      approvalPage({ app: appName(client), sendsTo: describeRedirect(params.redirectUri), request: id, error });

    if (input.action === "deny") {
      forget();
      return back({ error: "access_denied", error_description: "The owner did not approve the connection" });
    }

    // Guessing is limited twice: per approval page, and across all of them.
    this.failures = this.failures.filter((t) => t > now - ATTEMPTS_WINDOW);
    if (this.failures.length >= ATTEMPTS_PER_WINDOW) {
      const minutes = Math.ceil((this.failures[0]! + ATTEMPTS_WINDOW - now) / MINUTE);
      return { status: 429, html: page(`Too many wrong passwords. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`) };
    }
    const given = typeof input.password === "string" ? input.password : "";
    if (!timingSafeEqual(sha256(given), this.password)) {
      this.failures.push(now);
      if (row.attempts + 1 >= ATTEMPTS_PER_REQUEST) {
        forget();
        return { status: 429, html: messagePage("Too many wrong passwords", "Go back to the app and start connecting again.") };
      }
      this.db.prepare("UPDATE requests SET attempts = attempts + 1 WHERE id = ?").run(hash(id));
      return { status: 403, html: page("That password is not right.") };
    }

    forget();
    const grantId = Number(
      this.db
        .prepare("INSERT INTO grants (client_id, scopes, created_at) VALUES (?, ?, ?)")
        .run(client.client_id, params.scopes.join(" "), now).lastInsertRowid,
    );
    const code = secret();
    this.db
      .prepare("INSERT INTO codes (hash, grant_id, redirect_uri, challenge, expires_at) VALUES (?, ?, ?, ?, ?)")
      .run(hash(code), grantId, params.redirectUri, params.codeChallenge, now + CODE_TTL);
    return back({ code });
  }

  // ── codes and tokens ─────────────────────────────────────────────────

  private code(client: OAuthClientInformationFull, code: string) {
    const row = this.db
      .prepare(
        `SELECT c.grant_id, c.redirect_uri, c.challenge, c.expires_at, c.used_at
         FROM codes c JOIN grants g ON g.id = c.grant_id WHERE c.hash = ? AND g.client_id = ?`,
      )
      .get(hash(code), client.client_id) as
      | { grant_id: number; redirect_uri: string; challenge: string; expires_at: number; used_at: number | null }
      | undefined;
    if (!row) throw new InvalidGrantError("Invalid authorization code");
    if (row.used_at != null) {
      // A code presented twice means it leaked. Cut the connection it created.
      this.revoke(row.grant_id);
      throw new InvalidGrantError("Authorization code was already used");
    }
    if (row.expires_at <= this.now()) throw new InvalidGrantError("Authorization code has expired");
    return row;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    return this.code(client, authorizationCode).challenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const row = this.code(client, authorizationCode);
    if (redirectUri !== undefined && redirectUri !== row.redirect_uri) throw new InvalidGrantError("redirect_uri does not match");
    this.checkResource(resource);
    this.db.prepare("UPDATE codes SET used_at = ? WHERE hash = ?").run(this.now(), hash(authorizationCode));
    return this.issue(row.grant_id);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    _scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const now = this.now();
    const row = this.db
      .prepare(
        `SELECT t.grant_id, t.expires_at, t.replaced_at
         FROM tokens t JOIN grants g ON g.id = t.grant_id WHERE t.hash = ? AND t.kind = 'refresh' AND g.client_id = ?`,
      )
      .get(hash(refreshToken), client.client_id) as { grant_id: number; expires_at: number; replaced_at: number | null } | undefined;
    if (!row) throw new InvalidGrantError("Invalid refresh token");
    if (row.expires_at <= now) throw new InvalidGrantError("Refresh token has expired");
    if (row.replaced_at != null && now - row.replaced_at > REFRESH_GRACE) {
      this.revoke(row.grant_id);
      throw new InvalidGrantError("Refresh token was already used");
    }
    this.checkResource(resource);
    if (row.replaced_at == null) this.db.prepare("UPDATE tokens SET replaced_at = ? WHERE hash = ?").run(now, hash(refreshToken));
    return this.issue(row.grant_id);
  }

  private issue(grantId: number): OAuthTokens {
    const now = this.now();
    const grant = this.db.prepare("SELECT scopes FROM grants WHERE id = ?").get(grantId) as { scopes: string };
    const access = secret();
    const refresh = secret();
    const insert = this.db.prepare("INSERT INTO tokens (hash, kind, grant_id, expires_at) VALUES (?, ?, ?, ?)");
    insert.run(hash(access), "access", grantId, now + ACCESS_TTL);
    insert.run(hash(refresh), "refresh", grantId, now + REFRESH_TTL);
    this.db.prepare("UPDATE grants SET last_used_at = ? WHERE id = ?").run(now, grantId);
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL / 1000, refresh_token: refresh, scope: grant.scopes };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const now = this.now();
    const row = this.db
      .prepare(
        `SELECT t.expires_at, g.id AS grant_id, g.client_id, g.scopes, g.last_used_at
         FROM tokens t JOIN grants g ON g.id = t.grant_id WHERE t.hash = ? AND t.kind = 'access'`,
      )
      .get(hash(token)) as { expires_at: number; grant_id: number; client_id: string; scopes: string; last_used_at: number | null } | undefined;
    if (!row || row.expires_at <= now) throw new InvalidTokenError("Invalid or expired access token");
    if (now - (row.last_used_at ?? 0) > MINUTE) this.db.prepare("UPDATE grants SET last_used_at = ? WHERE id = ?").run(now, row.grant_id);
    const client = this.client(row.client_id);
    return {
      token,
      clientId: row.client_id,
      scopes: row.scopes.split(" "),
      expiresAt: Math.floor(row.expires_at / 1000),
      resource: this.resource,
      extra: { app: client ? appName(client) : null },
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const row = this.db
      .prepare("SELECT t.grant_id FROM tokens t JOIN grants g ON g.id = t.grant_id WHERE t.hash = ? AND g.client_id = ?")
      .get(hash(request.token), client.client_id) as { grant_id: number } | undefined;
    if (row) this.revoke(row.grant_id);
  }

  /**
   * This server issues tokens for one thing only, its own MCP endpoint. A
   * client that names some other server as the audience is refused; one that
   * names none gets a token for this one.
   */
  private checkResource(resource: URL | undefined): void {
    if (resource && new URL(resource).origin !== this.issuer.origin) {
      throw new InvalidTargetError(`This server only issues tokens for ${comparable(this.resource)}`);
    }
  }

  // ── the owner's view ─────────────────────────────────────────────────

  /** Apps that currently hold a working connection. */
  connections(): Connection[] {
    const now = this.now();
    const rows = this.db
      .prepare(
        `SELECT g.*, c.info FROM grants g JOIN clients c ON c.id = g.client_id
         WHERE EXISTS (SELECT 1 FROM tokens t WHERE t.grant_id = g.id AND t.kind = 'refresh' AND t.replaced_at IS NULL AND t.expires_at > ?)
         ORDER BY g.id`,
      )
      .all(now) as unknown as (GrantRow & { info: string })[];
    return rows.map((r) => {
      const info = JSON.parse(r.info) as OAuthClientInformationFull;
      return {
        id: r.id,
        app: appName(info),
        sendsTo: describeRedirect(String(info.redirect_uris[0])),
        connectedAt: r.created_at,
        lastUsedAt: r.last_used_at,
      };
    });
  }

  /** Disconnects one app, or every app when no id is given. Returns how many were cut. */
  revoke(grantId?: number): number {
    const res = grantId == null ? this.db.prepare("DELETE FROM grants").run() : this.db.prepare("DELETE FROM grants WHERE id = ?").run(grantId);
    return Number(res.changes);
  }

  private prune(): void {
    const now = this.now();
    this.db.prepare("DELETE FROM requests WHERE expires_at <= ?").run(now);
    this.db.prepare("DELETE FROM codes WHERE expires_at <= ?").run(now);
    this.db.prepare("DELETE FROM tokens WHERE expires_at <= ?").run(now);
    this.db
      .prepare(
        `DELETE FROM grants WHERE created_at <= ?
           AND NOT EXISTS (SELECT 1 FROM tokens t WHERE t.grant_id = grants.id)
           AND NOT EXISTS (SELECT 1 FROM codes c WHERE c.grant_id = grants.id)`,
      )
      .run(now - CODE_TTL);
    const unapproved = `NOT EXISTS (SELECT 1 FROM grants g WHERE g.client_id = clients.id)
                    AND NOT EXISTS (SELECT 1 FROM requests r WHERE r.client_id = clients.id)`;
    this.db.prepare(`DELETE FROM clients WHERE created_at <= ? AND ${unapproved}`).run(now - UNAPPROVED_CLIENT_TTL);
    this.db
      .prepare(
        `DELETE FROM clients WHERE id IN (
           SELECT id FROM clients WHERE NOT EXISTS (SELECT 1 FROM grants g WHERE g.client_id = clients.id)
           ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?)`,
      )
      .run(MAX_UNAPPROVED_CLIENTS - 1);
  }
}

function grantedScopes(requested: string[] | undefined): string[] {
  const asked = (requested ?? []).filter((s) => SCOPES.includes(s));
  return asked.length ? [...new Set(["learner", ...asked])] : [...SCOPES];
}

function checkRedirectUri(uri: string): void {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    throw new InvalidClientMetadataError("redirect_uris must be absolute URLs");
  }
  if (uri.length > 2000 || u.hash) throw new InvalidClientMetadataError("redirect_uris must be short and have no fragment");
  if (u.protocol === "https:") return;
  if (u.protocol === "http:") {
    if (!LOOPBACK.has(u.hostname)) throw new InvalidClientMetadataError("http redirect_uris are only allowed for localhost");
    return;
  }
  // Anything else is an installed app's own scheme (cursor://, vscode://).
  if (FORBIDDEN_SCHEMES.has(u.protocol)) throw new InvalidClientMetadataError(`redirect_uris may not use ${u.protocol}`);
}

/** The app's name is whatever it says it is, so it is shown as a claim and never trusted. */
function appName(client: OAuthClientInformationFull): string {
  // Invisible and direction-changing characters could make one name read as another.
  const name =
    typeof client.client_name === "string"
      ? client.client_name.replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}]/gu, " ").replace(/\s+/g, " ").trim()
      : "";
  return name ? name.slice(0, 80) : "An app that gave no name";
}

/** Where the approval is sent. This, unlike the name, cannot be faked, so the page leads with it. */
function describeRedirect(uri: string): string {
  const u = new URL(uri);
  if (u.protocol === "http:" || u.protocol === "https:") return LOOPBACK.has(u.hostname) ? "an app on this device" : u.hostname;
  return `an app on this device (${u.protocol}//)`;
}

// ── pages ──────────────────────────────────────────────────────────────

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const STYLE = `
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; padding: 24px; display: grid; place-items: center; min-height: 100vh; box-sizing: border-box; }
  main { max-width: 26rem; width: 100%; }
  h1 { font-size: 1.35rem; margin: 0 0 .75rem; }
  p { margin: .6rem 0; }
  .to { font-weight: 600; overflow-wrap: anywhere; }
  .muted { opacity: .75; font-size: .92rem; }
  .error { color: #b3261e; font-weight: 600; }
  label { display: block; margin: 1.1rem 0 .3rem; font-weight: 600; }
  input { font: inherit; width: 100%; padding: .6rem; box-sizing: border-box; border: 1px solid #8a8a8a; border-radius: 8px; }
  .row { display: flex; gap: .6rem; margin-top: 1rem; }
  button { font: inherit; padding: .6rem 1rem; border-radius: 8px; border: 1px solid #8a8a8a; background: transparent; color: inherit; cursor: pointer; }
  button.go { flex: 1; background: #1f4fd8; border-color: #1f4fd8; color: #fff; font-weight: 600; }
`;

function shell(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
}

function approvalPage(p: { app: string; sendsTo: string; request: string; error?: string }): string {
  return shell(
    "Connect to KanjiKatch",
    `<h1>Connect to your KanjiKatch record?</h1>
     <p>Access will be sent to <span class="to">${esc(p.sendsTo)}</span>.</p>
     <p class="muted">The app calls itself “${esc(p.app)}”. It will be able to read and change your study record. Approve only if you started this yourself, just now.</p>
     ${p.error ? `<p class="error" role="alert">${esc(p.error)}</p>` : ""}
     <form method="post" action="/consent">
       <input type="hidden" name="request" value="${esc(p.request)}">
       <label for="password">Your KanjiKatch password</label>
       <input id="password" name="password" type="password" autocomplete="current-password" autofocus>
       <div class="row">
         <button class="go" name="action" value="approve">Connect</button>
         <button name="action" value="deny" formnovalidate>Cancel</button>
       </div>
     </form>`,
  );
}

function messagePage(title: string, text: string): string {
  return shell(title, `<h1>${esc(title)}</h1><p>${esc(text)}</p>`);
}

/**
 * No script, no outside resources, and no framing. `form-action` is left
 * unset on purpose: browsers apply it to the redirect that follows the form,
 * which is how the approval gets back to the app.
 */
export function sendPage(res: Response, status: number, html: string): void {
  res
    .status(status)
    .set({
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    })
    .send(html);
}
