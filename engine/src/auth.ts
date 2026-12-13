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
 * Apps register themselves without asking, so nothing an app says about
 * itself is trusted, and the owner's browser is sent to an app's address only
 * after the password has been typed. Before that, every outcome is a page here.
 *
 * What lets someone in is not stored readable: codes and tokens are 256-bit
 * strings kept only as SHA-256 hashes, and the password is never written
 * anywhere. Two things are stored as they are. A client secret, for an app
 * that registers with one: the SDK compares it as given. And the key that
 * refreshed tokens are derived with, which is useless without a token.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { isIPv4, isIPv6 } from "node:net";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Response } from "express";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidRequestError,
  InvalidTargetError,
  InvalidTokenError,
  OAuthError,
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
 * A used refresh token answers again for this long, with the same new tokens,
 * so a client whose request got through but whose response was lost can retry.
 * Used again after that, it is treated as stolen and the whole connection is cut.
 */
const REFRESH_GRACE = MINUTE;

/**
 * Wrong passwords are counted three ways: per approval page, per address they
 * come from, and overall. The overall limit is far above the per-address one
 * so that one person guessing cannot lock the owner out.
 */
const ATTEMPTS_PER_REQUEST = 5;
const ATTEMPTS_WINDOW = 15 * MINUTE;
const ATTEMPTS_PER_ADDRESS = 20;
const ATTEMPTS_OVERALL = 300;

/** Apps register themselves without asking. Ones that never get approved are cleared out. */
const UNAPPROVED_CLIENT_TTL = 30 * DAY;
const MAX_UNAPPROVED_CLIENTS = 200;
/** Approval pages waiting for a password. The oldest give way. */
const MAX_PENDING = 500;
const MAX_PENDING_PER_CLIENT = 5;
const MAX_STATE_LENGTH = 2000;
/** An S256 challenge: 43 to 128 characters of base64url (RFC 7636). */
const CHALLENGE = /^[A-Za-z0-9._~-]{43,128}$/;

export const MIN_PASSWORD_LENGTH = 12;
export const SCOPES = ["learner", "offline_access"];

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Schemes a browser might execute or read locally instead of handing to an app. */
const WEB_OR_UNSAFE = new Set(["http:", "https:", "javascript:", "data:", "vbscript:", "file:", "blob:", "about:"]);

const sha256 = (s: string) => createHash("sha256").update(s).digest();
const hash = (s: string) => sha256(s).toString("hex");
const secret = () => randomBytes(32).toString("base64url");
/** Same URL apart from a fragment and one trailing slash. */
const comparable = (u: string | URL) => String(u).replace(/#.*$/, "").replace(/\/$/, "");

const VERSION = 2;
const SCHEMA = `
  CREATE TABLE settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE clients (
    id TEXT PRIMARY KEY,
    info TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    -- Set the first time the owner approves the app. An approved app is kept, so it can connect again later.
    approved_at INTEGER
  );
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
    redirect_uri TEXT NOT NULL,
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
  redirect_uri: string;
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
  /**
   * Link schemes of installed apps that may receive an approval, like "cursor".
   * None by default: such a link can be handed to anything, so the owner names the ones they use.
   */
  appSchemes?: string[];
  now?: () => number;
}

export class OwnerAuth implements OAuthServerProvider {
  readonly issuer: URL;
  /** The MCP endpoint, exactly as the owner enters it in a chat app. Tokens are valid for this and nothing else. */
  readonly resource: URL;
  private readonly db: DatabaseSync;
  private readonly password: Buffer;
  private readonly tokenKey: Buffer;
  private readonly appSchemes: Set<string>;
  private readonly now: () => number;
  private failures: { at: number; from: string }[] = [];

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
    this.appSchemes = new Set();
    for (const raw of opts.appSchemes ?? []) {
      const scheme = `${raw.trim().toLowerCase().replace(/:(\/\/)?$/, "")}:`;
      if (!/^[a-z][a-z0-9+.-]*:$/.test(scheme) || WEB_OR_UNSAFE.has(scheme)) {
        throw new Error(`"${raw}" cannot be used as an app link scheme.`);
      }
      this.appSchemes.add(scheme);
    }

    if (opts.dbPath !== ":memory:") mkdirSync(dirname(opts.dbPath), { recursive: true });
    this.db = new DatabaseSync(opts.dbPath);
    this.db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    if (opts.dbPath !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL");
    const { user_version } = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
    if (user_version > VERSION) throw new Error(`${opts.dbPath} was made by a newer version of KanjiKatch.`);
    if (user_version < VERSION) {
      // Version 1 was never released. Sign-in state is disposable: apps connect again.
      const drop = ["tokens", "codes", "grants", "requests", "clients", "settings"].map((t) => `DROP TABLE IF EXISTS ${t};`).join(" ");
      this.db.exec(`BEGIN; ${drop} ${SCHEMA} PRAGMA user_version = ${VERSION}; COMMIT;`);
    }
    const key = () => this.db.prepare("SELECT value FROM settings WHERE name = 'token_key'").get() as { value: string } | undefined;
    if (!key()) {
      this.db.prepare("INSERT OR IGNORE INTO settings (name, value) VALUES ('token_key', ?)").run(randomBytes(32).toString("base64url"));
    }
    this.tokenKey = Buffer.from(key()!.value, "base64url");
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
        for (const uri of info.redirect_uris) this.checkRedirectUri(String(uri));
        const json = JSON.stringify(info);
        if (json.length > 8000) throw new InvalidClientMetadataError("Client metadata is too large");
        this.db.prepare("INSERT INTO clients (id, info, created_at) VALUES (?, ?, ?)").run(info.client_id, json, this.now());
        this.prune();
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
    return this.reported("authorize", () => {
      this.checkResource(params.resource);
      if (!CHALLENGE.test(params.codeChallenge)) throw new InvalidRequestError("code_challenge is not a valid S256 challenge");
      if ((params.state?.length ?? 0) > MAX_STATE_LENGTH) throw new InvalidRequestError("state is too long");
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
      // Tidy up only now: a waiting page is what keeps its app from being cleared out.
      const newest = "ORDER BY expires_at DESC, rowid DESC LIMIT ?";
      this.db
        .prepare(`DELETE FROM requests WHERE client_id = ? AND id NOT IN (SELECT id FROM requests WHERE client_id = ? ${newest})`)
        .run(client.client_id, client.client_id, MAX_PENDING_PER_CLIENT);
      this.db.prepare(`DELETE FROM requests WHERE id NOT IN (SELECT id FROM requests ${newest})`).run(MAX_PENDING);
      this.prune();
      sendPage(res, 200, approvalPage({ app: appName(client), sendsTo: describeRedirect(stored.redirectUri), request: id }));
    });
  }

  /**
   * The owner pressed a button on the approval page. `from` is the address the
   * request came from, used only to count wrong passwords.
   */
  decide(input: { request?: unknown; password?: unknown; action?: unknown }, from?: string): Decision {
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
    const forget = () => this.db.prepare("DELETE FROM requests WHERE id = ?").run(hash(id));
    const page = (error: string) =>
      approvalPage({ app: appName(client), sendsTo: describeRedirect(params.redirectUri), request: id, error });

    if (input.action === "deny") {
      // Not sent back to the app: its address is unchecked, and nobody has shown they are the owner.
      forget();
      return { status: 200, html: messagePage("Cancelled", "Nothing was connected. You can close this page.") };
    }

    const source = sourceKey(from);
    this.failures = this.failures.filter((f) => f.at > now - ATTEMPTS_WINDOW);
    const mine = this.failures.filter((f) => f.from === source);
    const full = mine.length >= ATTEMPTS_PER_ADDRESS ? mine : this.failures.length >= ATTEMPTS_OVERALL ? this.failures : null;
    if (full) {
      const minutes = Math.ceil((full[0]!.at + ATTEMPTS_WINDOW - now) / MINUTE);
      return { status: 429, html: page(`Too many wrong passwords. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`) };
    }
    const given = typeof input.password === "string" ? input.password : "";
    if (!timingSafeEqual(sha256(given), this.password)) {
      this.failures.push({ at: now, from: source });
      if (row.attempts + 1 >= ATTEMPTS_PER_REQUEST) {
        forget();
        return { status: 429, html: messagePage("Too many wrong passwords", "Go back to the app and start connecting again.") };
      }
      this.db.prepare("UPDATE requests SET attempts = attempts + 1 WHERE id = ?").run(hash(id));
      return { status: 403, html: page("That password is not right.") };
    }

    forget();
    this.db.prepare("UPDATE clients SET approved_at = COALESCE(approved_at, ?) WHERE id = ?").run(now, client.client_id);
    const grantId = Number(
      this.db
        .prepare("INSERT INTO grants (client_id, redirect_uri, scopes, created_at) VALUES (?, ?, ?, ?)")
        .run(client.client_id, params.redirectUri, params.scopes.join(" "), now).lastInsertRowid,
    );
    const code = secret();
    this.db
      .prepare("INSERT INTO codes (hash, grant_id, redirect_uri, challenge, expires_at) VALUES (?, ?, ?, ?, ?)")
      .run(hash(code), grantId, params.redirectUri, params.codeChallenge, now + CODE_TTL);
    const back = new URL(params.redirectUri);
    back.searchParams.set("code", code);
    if (params.state) back.searchParams.set("state", params.state);
    return { redirect: back.href };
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
    if (row.expires_at <= this.now()) throw new InvalidGrantError("Authorization code has expired");
    return row;
  }

  /** Called before the app has proved anything, so this only answers; it changes nothing. */
  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    return this.reported("token", () => this.code(client, authorizationCode).challenge);
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    return this.reported("token", () => {
      // By now the app has shown the secret that goes with the code (PKCE).
      const row = this.code(client, authorizationCode);
      if (row.used_at != null) {
        // A live code presented twice, with its secret, has leaked along with it. Cut the connection it created.
        this.revoke(row.grant_id);
        throw new InvalidGrantError("Authorization code was already used");
      }
      if (redirectUri !== undefined && redirectUri !== row.redirect_uri) throw new InvalidGrantError("redirect_uri does not match");
      this.checkResource(resource);
      this.db.prepare("UPDATE codes SET used_at = ? WHERE hash = ?").run(this.now(), hash(authorizationCode));
      return this.issue(row.grant_id);
    });
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    _scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    return this.reported("token", () => {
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
      return this.issue(row.grant_id, refreshToken);
    });
  }

  /**
   * New tokens for a connection. After an approval they are random. After a
   * refresh they are derived from the refresh token that was traded in, so a
   * retry gets the same pair back instead of starting a second line of tokens
   * that nothing would ever notice.
   */
  private issue(grantId: number, from?: string): OAuthTokens {
    const now = this.now();
    const grant = this.db.prepare("SELECT scopes FROM grants WHERE id = ?").get(grantId) as { scopes: string };
    const make = (kind: string) => (from ? createHmac("sha256", this.tokenKey).update(`${kind}:${from}`).digest("base64url") : secret());
    const access = make("access");
    const refresh = make("refresh");
    const insert = this.db.prepare("INSERT OR IGNORE INTO tokens (hash, kind, grant_id, expires_at) VALUES (?, ?, ?, ?)");
    insert.run(hash(access), "access", grantId, now + ACCESS_TTL);
    insert.run(hash(refresh), "refresh", grantId, now + REFRESH_TTL);
    this.db.prepare("UPDATE grants SET last_used_at = ? WHERE id = ?").run(now, grantId);
    const { expires_at } = this.db.prepare("SELECT expires_at FROM tokens WHERE hash = ?").get(hash(access)) as { expires_at: number };
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: Math.max(1, Math.round((expires_at - now) / 1000)),
      refresh_token: refresh,
      scope: grant.scopes,
    };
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
    return this.reported("revoke", () => {
      const row = this.db
        .prepare("SELECT t.grant_id, t.kind, t.replaced_at FROM tokens t JOIN grants g ON g.id = t.grant_id WHERE t.hash = ? AND g.client_id = ?")
        .get(hash(request.token), client.client_id) as { grant_id: number; kind: string; replaced_at: number | null } | undefined;
      if (!row) return;
      // Giving up the current refresh token ends the connection. An access token is
      // just dropped, and a refresh token already traded in has nothing left to end:
      // an app tidying up after a refresh must not disconnect itself.
      if (row.kind === "access") this.db.prepare("DELETE FROM tokens WHERE hash = ?").run(hash(request.token));
      else if (row.replaced_at == null) this.revoke(row.grant_id);
    });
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
        sendsTo: describeRedirect(r.redirect_uri),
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
    // Never an app the owner has approved, and never one with an approval page open.
    const idle = `approved_at IS NULL AND NOT EXISTS (SELECT 1 FROM requests r WHERE r.client_id = clients.id)`;
    this.db.prepare(`DELETE FROM clients WHERE created_at <= ? AND ${idle}`).run(now - UNAPPROVED_CLIENT_TTL);
    this.db
      .prepare(`DELETE FROM clients WHERE id IN (SELECT id FROM clients WHERE ${idle} ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?)`)
      .run(MAX_UNAPPROVED_CLIENTS);
  }

  private checkRedirectUri(uri: string): void {
    let u: URL;
    try {
      u = new URL(uri);
    } catch {
      throw new InvalidClientMetadataError("redirect_uris must be absolute URLs");
    }
    if (uri.length > 2000 || u.hash || u.username || u.password) {
      throw new InvalidClientMetadataError("redirect_uris must be short, with no fragment and no user name");
    }
    if (u.protocol === "https:") return;
    if (u.protocol === "http:") {
      if (!LOOPBACK.has(u.hostname)) throw new InvalidClientMetadataError("http redirect_uris are only allowed for localhost");
      return;
    }
    // Anything else is an installed app's own link scheme (cursor://, vscode://).
    if (!this.appSchemes.has(u.protocol)) {
      throw new InvalidClientMetadataError(`redirect_uris may not use ${u.protocol} links unless the owner allows that scheme`);
    }
  }

  /**
   * The SDK turns anything a provider throws into a plain "server_error" and
   * says nothing. Refusals are expected; anything else is a fault worth a line.
   */
  private async reported<T>(what: string, run: () => T): Promise<T> {
    try {
      return run();
    } catch (err) {
      if (!(err instanceof OAuthError)) process.stderr.write(`kanjikatch: sign-in (${what}) failed: ${err instanceof Error ? err.stack : String(err)}\n`);
      throw err;
    }
  }
}

/** Wrong passwords are counted per IPv4 address, or per /64 for IPv6, where one machine has many. */
function sourceKey(address: string | undefined): string {
  const a = (address ?? "").replace(/^::ffff:/i, "").replace(/%.*$/, "");
  if (isIPv4(a)) return a;
  if (!isIPv6(a)) return "unknown";
  const [head = "", tail] = a.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return groups.slice(0, 4).map((g) => g.toLowerCase().replace(/^0+(?=.)/, "")).join(":");
}

function grantedScopes(requested: string[] | undefined): string[] {
  const asked = (requested ?? []).filter((s) => SCOPES.includes(s));
  return asked.length ? [...new Set(["learner", ...asked])] : [...SCOPES];
}

/**
 * The app's name is whatever it says it is, so it is shown as a claim, on a
 * line of its own, and cut down to letters, digits and plain punctuation: no
 * invisible or direction-changing characters, no quotation marks, no symbols
 * that could pass for part of this page.
 */
function appName(client: OAuthClientInformationFull): string {
  const raw = typeof client.client_name === "string" ? client.client_name : "";
  const name = raw
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}\p{M} .,&+()_/-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return name ? name.slice(0, 60) : "(no name given)";
}

/**
 * Where the approval is sent: the one thing on the page an app cannot make up.
 * For a web address that is the host. A localhost address, or an app link the
 * owner has allowed, is handled by something on the device the browser is on.
 */
function describeRedirect(uri: string): string {
  const u = new URL(uri);
  if (u.protocol === "https:" || u.protocol === "http:") return LOOPBACK.has(u.hostname) ? "an app on this device" : u.hostname;
  return `whatever opens ${u.protocol}// links on this device`;
}

// ── pages ──────────────────────────────────────────────────────────────

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const STYLE = `
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; padding: 24px; display: grid; place-items: center; min-height: 100vh; box-sizing: border-box; }
  main { max-width: 26rem; width: 100%; }
  h1 { font-size: 1.35rem; margin: 0 0 .75rem; }
  p { margin: .6rem 0; }
  dl { margin: .9rem 0; }
  dt { opacity: .75; font-size: .92rem; margin-top: .6rem; }
  dd { margin: 0; overflow-wrap: anywhere; }
  .to { font-weight: 600; font-size: 1.1rem; }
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
     <dl>
       <dt>Access will be sent to</dt>
       <dd><span class="to">${esc(p.sendsTo)}</span></dd>
       <dt>Name the app gave, which nothing has checked</dt>
       <dd><span class="app">${esc(p.app)}</span></dd>
     </dl>
     <p class="muted">It will be able to read and change your study record. Connect only if you started this yourself, just now. If a link someone sent you brought you here, press Cancel.</p>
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

export function messagePage(title: string, text: string): string {
  return shell(title, `<h1>${esc(title)}</h1><p>${esc(text)}</p>`);
}

/**
 * No script, no outside resources, and no framing. `form-action` is left
 * unset on purpose: browsers apply it to the redirect that follows the form,
 * which is how an approval gets back to the app.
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
