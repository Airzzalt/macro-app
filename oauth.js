// OAuth 2.1 (Authorization Code + PKCE) authorization server.
// Purpose: let ChatGPT's custom-MCP connector authenticate without the user
// hand-pasting an API key. Flow:
//   1. ChatGPT reads /.well-known/oauth-protected-resource from /mcp's 401
//   2. ChatGPT reads /.well-known/oauth-authorization-server
//   3. ChatGPT registers itself at /oauth/register (RFC 7591)
//   4. User is redirected to /oauth/authorize → sees consent, signs in, approves
//   5. ChatGPT exchanges the code at /oauth/token for a Bearer token (an mcp_… key)
//   6. That Bearer hits /mcp like any other api_key would.

import crypto from "node:crypto";
import express from "express";
import bcrypt from "bcryptjs";

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const b64url = (buf) => buf.toString("base64url");
const sha256b64url = (s) => b64url(crypto.createHash("sha256").update(s).digest());

// In-memory short-lived auth codes (10 min). A restart invalidates in-flight codes — fine, user retries.
const codes = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of codes) if (v.expires < now) codes.delete(k);
}, 60_000).unref();

export function mountOauth(app, { sql, resolveUser, createSession, sha256 }) {
  const form = express.urlencoded({ extended: false });
  const issuer = (req) => {
    const proto = req.headers["x-forwarded-proto"] || req.protocol || "https";
    return `${proto}://${req.headers.host}`;
  };

  // ---------- discovery ----------
  app.get("/.well-known/oauth-protected-resource", (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json({
      resource: `${issuer(req)}/mcp`,
      authorization_servers: [issuer(req)],
      scopes_supported: ["macro:write"],
      bearer_methods_supported: ["header"],
    });
  });
  // Also expose at the "resource-scoped" path some clients probe.
  app.get("/.well-known/oauth-protected-resource/mcp", (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json({
      resource: `${issuer(req)}/mcp`,
      authorization_servers: [issuer(req)],
      scopes_supported: ["macro:write"],
      bearer_methods_supported: ["header"],
    });
  });

  app.get("/.well-known/oauth-authorization-server", (req, res) => {
    const iss = issuer(req);
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json({
      issuer: iss,
      authorization_endpoint: `${iss}/oauth/authorize`,
      token_endpoint: `${iss}/oauth/token`,
      registration_endpoint: `${iss}/oauth/register`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["macro:write"],
    });
  });

  // ---------- Dynamic Client Registration (RFC 7591) ----------
  app.post("/oauth/register", async (req, res, next) => {
    try {
      res.setHeader("Access-Control-Allow-Origin", "*");
      const b = req.body || {};
      const redirectUris = Array.isArray(b.redirect_uris) ? b.redirect_uris.filter((u) => typeof u === "string") : [];
      if (!redirectUris.length)
        return res.status(400).json({ error: "invalid_client_metadata", error_description: "redirect_uris required" });
      const client_id = `cli_${crypto.randomBytes(16).toString("base64url")}`;
      await sql`INSERT INTO oauth_clients (client_id, redirect_uris, client_name) VALUES (${client_id}, ${redirectUris}, ${b.client_name || null})`;
      res.status(201).json({
        client_id,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        redirect_uris: redirectUris,
        client_name: b.client_name || "MCP Client",
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
      });
    } catch (e) { next(e); }
  });

  // CORS preflight for registration/token (some clients probe)
  app.options(["/oauth/register", "/oauth/token"], (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.sendStatus(204);
  });

  // ---------- /oauth/authorize ----------
  app.get("/oauth/authorize", async (req, res, next) => {
    try {
      const { response_type, client_id, redirect_uri, state, code_challenge, code_challenge_method, scope } = req.query;
      if (response_type !== "code") return res.status(400).send(errorHtml("unsupported_response_type", "Only response_type=code is supported."));
      if (!client_id || !redirect_uri) return res.status(400).send(errorHtml("invalid_request", "client_id and redirect_uri are required."));
      if (code_challenge && code_challenge_method !== "S256") return res.status(400).send(errorHtml("invalid_request", "PKCE S256 is required."));

      const [cli] = await sql`SELECT redirect_uris, client_name FROM oauth_clients WHERE client_id = ${client_id}`;
      if (!cli) return res.status(400).send(errorHtml("invalid_client", "Unknown client_id. Re-register and try again."));
      if (!cli.redirect_uris.includes(redirect_uri)) return res.status(400).send(errorHtml("invalid_request", "redirect_uri is not registered for this client."));

      const userId = await resolveUser(req);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.send(consentHtml({
        clientName: cli.client_name || "ChatGPT",
        signedIn: !!userId,
        params: { response_type, client_id, redirect_uri, state: state || "", code_challenge: code_challenge || "", code_challenge_method: code_challenge_method || "", scope: scope || "" },
      }));
    } catch (e) { next(e); }
  });

  app.post("/oauth/authorize", form, async (req, res, next) => {
    try {
      const { response_type, client_id, redirect_uri, state, code_challenge, code_challenge_method, scope, action, username, password } = req.body || {};
      if (!client_id || !redirect_uri) return res.status(400).send(errorHtml("invalid_request", "Missing client_id or redirect_uri."));

      const [cli] = await sql`SELECT redirect_uris, client_name FROM oauth_clients WHERE client_id = ${client_id}`;
      if (!cli || !cli.redirect_uris.includes(redirect_uri)) return res.status(400).send(errorHtml("invalid_client", "Client / redirect_uri mismatch."));

      if (action === "deny") {
        const redir = new URL(redirect_uri);
        redir.searchParams.set("error", "access_denied");
        if (state) redir.searchParams.set("state", state);
        return res.redirect(redir.toString());
      }

      let userId = await resolveUser(req);
      if (!userId) {
        // Try username+password from the consent form
        const rows = await sql`SELECT id, password_hash FROM users WHERE username = ${username || ""}`;
        if (!rows.length || !(await bcrypt.compare(password || "", rows[0].password_hash))) {
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          return res.status(401).send(consentHtml({
            clientName: cli.client_name || "ChatGPT",
            signedIn: false,
            error: "Wrong username or password.",
            params: { response_type, client_id, redirect_uri, state: state || "", code_challenge: code_challenge || "", code_challenge_method: code_challenge_method || "", scope: scope || "" },
          }));
        }
        userId = rows[0].id;
        await createSession(res, userId); // also sign them in on the device
      }

      const code = crypto.randomBytes(24).toString("base64url");
      codes.set(code, {
        client_id, user_id: userId, redirect_uri,
        code_challenge: code_challenge || null,
        expires: Date.now() + 10 * 60 * 1000,
      });

      const redir = new URL(redirect_uri);
      redir.searchParams.set("code", code);
      if (state) redir.searchParams.set("state", state);
      res.redirect(redir.toString());
    } catch (e) { next(e); }
  });

  // ---------- /oauth/token ----------
  app.post("/oauth/token", form, async (req, res, next) => {
    try {
      res.setHeader("Access-Control-Allow-Origin", "*");
      const { grant_type, code, client_id, redirect_uri, code_verifier } = req.body || {};
      if (grant_type !== "authorization_code") return res.status(400).json({ error: "unsupported_grant_type" });
      const entry = codes.get(code);
      if (!entry) return res.status(400).json({ error: "invalid_grant" });
      codes.delete(code); // one-shot
      if (entry.expires < Date.now()) return res.status(400).json({ error: "invalid_grant", error_description: "code expired" });
      if (entry.client_id !== client_id) return res.status(400).json({ error: "invalid_grant", error_description: "client mismatch" });
      if (entry.redirect_uri !== redirect_uri) return res.status(400).json({ error: "invalid_grant", error_description: "redirect_uri mismatch" });
      if (entry.code_challenge) {
        if (!code_verifier) return res.status(400).json({ error: "invalid_grant", error_description: "code_verifier required" });
        if (sha256b64url(code_verifier) !== entry.code_challenge)
          return res.status(400).json({ error: "invalid_grant", error_description: "PKCE verifier mismatch" });
      }

      // Mint an access token stored in api_keys (same table used for user-created keys)
      const token = `mcp_${crypto.randomBytes(24).toString("base64url")}`;
      const prefix = token.slice(0, 10) + "…";
      const [cli] = await sql`SELECT client_name FROM oauth_clients WHERE client_id = ${client_id}`;
      const label = cli?.client_name ? `${cli.client_name} (OAuth)` : "OAuth client";
      await sql`INSERT INTO api_keys (user_id, key_hash, prefix, label)
        VALUES (${entry.user_id}, ${sha256(token)}, ${prefix}, ${label})`;

      res.json({
        access_token: token,
        token_type: "Bearer",
        expires_in: 180 * 24 * 60 * 60, // 180 days
        scope: "macro:write",
      });
    } catch (e) { next(e); }
  });
}

// ---------- HTML templates ----------
function consentHtml({ clientName, signedIn, params, error }) {
  const hid = (k, v) => `<input type="hidden" name="${esc(k)}" value="${esc(v || "")}">`;
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Connect ${esc(clientName)} to Macro</title>
<meta name="theme-color" content="#090B10">
<link rel="stylesheet" href="/styles.css?v=7">
<style>
  body { padding: 48px 20px; }
  .consent-wrap { max-width: 420px; margin: 0 auto; display: flex; flex-direction: column; gap: 18px; }
  .consent-wrap .perms {
    padding: 16px; background: var(--surface); border: 1px solid var(--hairline);
    border-radius: 14px; font-size: 13.5px; color: var(--text-2); line-height: 1.6;
  }
  .consent-wrap .perms b { color: var(--text); font-weight: 650; }
  .consent-wrap ul { margin: 8px 0 0 20px; padding: 0; }
  .consent-wrap ul li { margin: 3px 0; }
  .row-buttons { display: flex; gap: 10px; }
  .row-buttons .btn { flex: 1; }
  .err { color: var(--bad); font-size: 13px; text-align: center; }
</style>
</head><body>
<div class="consent-wrap">
  <div style="text-align:center">
    <div class="hero-mark"><svg viewBox="0 0 48 48" fill="none"><circle cx="24" cy="24" r="16" stroke="currentColor" stroke-width="6"/><path d="M24 8 a16 16 0 0 1 13.8 24" stroke="currentColor" stroke-width="6" stroke-linecap="round"/></svg></div>
    <h1 style="font-size:24px">Connect to Macro</h1>
    <p class="sub" style="margin-top:6px"><b style="color:var(--text)">${esc(clientName)}</b> wants to access your account.</p>
  </div>

  <div class="perms">
    <b>It will be able to:</b>
    <ul>
      <li>See your daily totals, entries and goals</li>
      <li>Log food, water and weight for you</li>
      <li>Delete entries you tell it to</li>
    </ul>
  </div>

  <form method="POST" action="/oauth/authorize" class="stack" style="gap:12px">
    ${Object.entries(params).map(([k, v]) => hid(k, v)).join("")}
    ${!signedIn ? `
      <p class="sub" style="text-align:center;font-size:13.5px">Sign in to your Macro account to continue.</p>
      ${error ? `<p class="err">${esc(error)}</p>` : ""}
      <label class="field">Username<input name="username" autocomplete="username" required minlength="2" maxlength="32" autocapitalize="none" autocorrect="off"></label>
      <label class="field">Password<input name="password" type="password" autocomplete="current-password" required minlength="6"></label>
    ` : ""}
    <div class="row-buttons">
      <button type="submit" name="action" value="deny" class="btn btn-glass">Cancel</button>
      <button type="submit" name="action" value="allow" class="btn">${signedIn ? "Approve" : "Sign in & approve"}</button>
    </div>
  </form>
</div>
</body></html>`;
}

function errorHtml(code, msg) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Error</title>
<link rel="stylesheet" href="/styles.css?v=7">
<style>body { padding: 60px 20px; text-align: center; } .card { max-width: 400px; margin: 0 auto; }</style>
</head><body><div class="card"><h1 style="font-size:22px">Couldn't connect</h1>
<p class="sub" style="margin-top:8px"><b style="color:var(--text)">${esc(code)}</b></p>
<p class="sub" style="margin-top:4px">${esc(msg)}</p></div></body></html>`;
}
