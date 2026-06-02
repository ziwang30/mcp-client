const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { McpConnection, McpHttpError, buildInitRequest } = require('./mcp-core');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Live MCP sessions: connectionId -> { conn: McpConnection, createdAt, lastUsed }
const connections = new Map();

// In-flight OAuth flows: state -> { mcpUrl, codeVerifier, clientId, tokenEndpoint, redirectUri, createdAt }
const oauthFlows = new Map();

const CONNECTION_TTL_MS = 30 * 60 * 1000;
const OAUTH_TTL_MS = 10 * 60 * 1000;

function gc() {
  const now = Date.now();
  for (const [k, v] of connections.entries()) {
    if (now - (v.lastUsed || v.createdAt) > CONNECTION_TTL_MS) connections.delete(k);
  }
  for (const [k, v] of oauthFlows.entries()) {
    if (now - v.createdAt > OAUTH_TTL_MS) oauthFlows.delete(k);
  }
}

// ---- API: connect / call / tools / disconnect ----

app.post('/api/connect', async (req, res) => {
  gc();
  const { url, token } = req.body || {};
  if (!url || typeof url !== 'string') return res.status(400).json({ error: 'url required' });
  try { new URL(url); } catch { return res.status(400).json({ error: 'invalid url' }); }

  const conn = new McpConnection(url, token);
  try {
    await conn.connect();
  } catch (e) {
    if (e instanceof McpHttpError && (e.status === 401 || e.status === 403)) {
      return res.json({ needAuth: true, url, wwwAuthenticate: e.wwwAuthenticate, usedToken: !!conn.token });
    }
    return res.status(502).json({ error: String(e.message || e), rpcError: e.rpcError || null });
  }

  const connectionId = crypto.randomUUID();
  connections.set(connectionId, { conn, createdAt: Date.now(), lastUsed: Date.now() });

  res.json({
    connectionId,
    serverInfo: conn.serverInfo,
    protocolVersion: conn.protocolVersion,
    capabilities: conn.capabilities,
    instructions: conn.instructions,
    transport: conn.transport,
    usedToken: !!conn.token,
    tools: conn.tools,
    toolsError: conn.toolsError,
  });
});

app.post('/api/call', async (req, res) => {
  gc();
  const { connectionId, name, arguments: args } = req.body || {};
  const entry = connectionId && connections.get(connectionId);
  if (!entry) return res.status(404).json({ error: 'Unknown or expired connection', connectionGone: true });
  if (!name || typeof name !== 'string') return res.status(400).json({ error: 'tool name required' });

  entry.lastUsed = Date.now();
  try {
    const msg = await entry.conn.callTool(name, args);
    if (!msg) return res.status(502).json({ error: 'No response from server' });
    if (msg.error) return res.json({ rpcError: msg.error, raw: msg });
    return res.json({
      result: msg.result || null,
      isError: !!(msg.result && msg.result.isError),
      raw: msg,
    });
  } catch (e) {
    if (e instanceof McpHttpError) {
      if (e.status === 404) return res.json({ sessionExpired: true, error: 'Session expired on the server. Reconnect.' });
      if (e.status === 401 || e.status === 403) return res.json({ needAuth: true, error: 'Authorization rejected. Reconnect / re-authenticate.' });
      return res.status(502).json({ error: `MCP HTTP ${e.status}`, body: e.body });
    }
    return res.status(502).json({ error: String(e.message || e) });
  }
});

app.post('/api/tools', async (req, res) => {
  gc();
  const { connectionId } = req.body || {};
  const entry = connectionId && connections.get(connectionId);
  if (!entry) return res.status(404).json({ error: 'Unknown or expired connection', connectionGone: true });
  entry.lastUsed = Date.now();
  try {
    await entry.conn.listTools();
    res.json({ tools: entry.conn.tools, toolsError: entry.conn.toolsError });
  } catch (e) {
    res.status(502).json({ error: String(e.message || e) });
  }
});

app.post('/api/disconnect', async (req, res) => {
  const { connectionId } = req.body || {};
  const entry = connectionId && connections.get(connectionId);
  if (entry) {
    await entry.conn.close();
    connections.delete(connectionId);
  }
  res.json({ ok: true });
});

// ---- OAuth (PKCE + dynamic client registration) ----

function base64url(buf) {
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function discoverOAuth(mcpUrl, resourceMetadataHint) {
  const origin = new URL(mcpUrl).origin;
  const candidates = [];
  if (resourceMetadataHint) candidates.push(resourceMetadataHint);
  candidates.push(origin + '/.well-known/oauth-protected-resource' + new URL(mcpUrl).pathname);
  candidates.push(origin + '/.well-known/oauth-protected-resource');

  let resourceMeta = null;
  for (const u of candidates) {
    try {
      const r = await fetch(u);
      if (r.ok && (r.headers.get('content-type') || '').includes('json')) {
        resourceMeta = await r.json();
        break;
      }
    } catch (_) {}
  }

  let authServerUrls = [origin];
  if (resourceMeta && Array.isArray(resourceMeta.authorization_servers) && resourceMeta.authorization_servers.length) {
    authServerUrls = resourceMeta.authorization_servers;
  }

  for (const asUrl of authServerUrls) {
    const asOrigin = new URL(asUrl).origin;
    const trimmed = asUrl.replace(/\/$/, '');
    const wellKnowns = [
      trimmed + '/.well-known/oauth-authorization-server',
      trimmed + '/.well-known/openid-configuration',
      asOrigin + '/.well-known/oauth-authorization-server',
      asOrigin + '/.well-known/openid-configuration',
    ];
    for (const u of wellKnowns) {
      try {
        const r = await fetch(u);
        if (r.ok && (r.headers.get('content-type') || '').includes('json')) {
          const meta = await r.json();
          if (meta.authorization_endpoint && meta.token_endpoint) {
            return { authMeta: meta, resourceMeta };
          }
        }
      } catch (_) {}
    }
  }
  throw new Error('Could not discover OAuth authorization server metadata');
}

async function registerClient(registrationEndpoint, redirectUri) {
  const body = {
    redirect_uris: [redirectUri],
    client_name: 'MCP Client',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
  const r = await fetch(registrationEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    const text = await r.text().catch(() => '');
    throw new Error(`Dynamic client registration failed (${r.status}): ${text.slice(0, 300)}`);
  }
  return await r.json();
}

app.post('/api/oauth/start', async (req, res) => {
  const { url, clientId: providedClientId, scope: providedScope } = req.body || {};
  if (!url) return res.status(400).json({ error: 'url required' });

  // Probe once to grab the resource_metadata hint from WWW-Authenticate, if present.
  let resourceHint = null;
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify(buildInitRequest(1)),
    });
    const wwwAuth = r.headers.get('www-authenticate');
    if (wwwAuth) {
      const m = wwwAuth.match(/resource_metadata="([^"]+)"/);
      if (m) resourceHint = m[1];
    }
    try { await r.body?.cancel?.(); } catch (_) {}
  } catch (_) {}

  let discovery;
  try {
    discovery = await discoverOAuth(url, resourceHint);
  } catch (e) {
    return res.status(502).json({ error: e.message });
  }

  const { authMeta, resourceMeta } = discovery;
  const redirectUri = `${req.protocol}://${req.get('host')}/oauth/callback`;

  let clientId = providedClientId;
  if (!clientId) {
    if (!authMeta.registration_endpoint) {
      return res.status(400).json({
        needClientId: true,
        authorizationServer: authMeta.issuer || null,
        authorizationEndpoint: authMeta.authorization_endpoint,
        redirectUri,
        scopesSupported: authMeta.scopes_supported || (resourceMeta && resourceMeta.scopes_supported) || null,
        error: `This server does not support dynamic client registration. Create an OAuth app at the authorization server, set its callback URL to ${redirectUri}, then paste its client_id.`,
      });
    }
    try {
      const reg = await registerClient(authMeta.registration_endpoint, redirectUri);
      clientId = reg.client_id;
    } catch (e) {
      return res.status(502).json({ error: e.message, authMeta });
    }
  }

  const codeVerifier = base64url(crypto.randomBytes(32));
  const codeChallenge = base64url(crypto.createHash('sha256').update(codeVerifier).digest());
  const state = base64url(crypto.randomBytes(16));

  oauthFlows.set(state, {
    mcpUrl: url,
    codeVerifier,
    clientId,
    tokenEndpoint: authMeta.token_endpoint,
    redirectUri,
    createdAt: Date.now(),
  });
  gc();

  const authUrl = new URL(authMeta.authorization_endpoint);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', clientId);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('resource', url);
  if (providedScope) authUrl.searchParams.set('scope', providedScope);
  else if (Array.isArray(authMeta.scopes_supported) && authMeta.scopes_supported.length) {
    authUrl.searchParams.set('scope', authMeta.scopes_supported.join(' '));
  }

  res.json({ authUrl: authUrl.toString(), state, clientId });
});

app.get('/oauth/callback', async (req, res) => {
  const { code, state, error, error_description } = req.query;
  res.setHeader('Content-Type', 'text/html');
  if (error) return res.send(renderCallbackPage({ ok: false, error: `${error}: ${error_description || ''}` }));
  if (!code || !state) return res.send(renderCallbackPage({ ok: false, error: 'Missing code or state' }));

  const flow = oauthFlows.get(state);
  if (!flow) return res.send(renderCallbackPage({ ok: false, error: 'Unknown state (expired or invalid)' }));
  oauthFlows.delete(state);

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: flow.redirectUri,
    client_id: flow.clientId,
    code_verifier: flow.codeVerifier,
    resource: flow.mcpUrl,
  });

  let tokenResp;
  try {
    const r = await fetch(flow.tokenEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: body.toString(),
    });
    if (!r.ok) {
      const text = await r.text().catch(() => '');
      return res.send(renderCallbackPage({ ok: false, error: `Token exchange failed (${r.status}): ${text.slice(0, 300)}` }));
    }
    tokenResp = await r.json();
  } catch (e) {
    return res.send(renderCallbackPage({ ok: false, error: `Token exchange error: ${e.message}` }));
  }

  const accessToken = tokenResp.access_token;
  if (!accessToken) return res.send(renderCallbackPage({ ok: false, error: 'No access_token in response' }));

  res.send(renderCallbackPage({ ok: true, token: accessToken, mcpUrl: flow.mcpUrl }));
});

function renderCallbackPage({ ok, error, token, mcpUrl }) {
  const payload = ok ? { status: 'ok', token, mcpUrl } : { status: 'error', error };
  return `<!doctype html><html><body style="font-family:-apple-system,sans-serif;padding:24px;">
    <h2>${ok ? '✓ Authorized' : '✗ Authorization failed'}</h2>
    ${error ? `<pre style="background:#fee;padding:10px;border-radius:6px;white-space:pre-wrap;">${escapeHtml(error)}</pre>` : ''}
    <p>You can close this window.</p>
    <script>
      try {
        if (window.opener) window.opener.postMessage(${JSON.stringify(payload)}, '*');
      } catch (e) {}
      setTimeout(() => window.close(), ${ok ? 800 : 4000});
    </script>
  </body></html>`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

const PORT = process.env.PORT || 4040;
app.listen(PORT, () => {
  console.log(`MCP Client running at http://localhost:${PORT}`);
});
