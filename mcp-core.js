// Shared MCP (Streamable HTTP) client logic used by both the web server and the CLI.
// Handles the initialize handshake, session id, JSON or SSE responses, and tool calls.

const JSONRPC_VERSION = '2.0';
const PROTOCOL_VERSION = '2025-06-18';

function buildInitRequest(id) {
  return {
    jsonrpc: JSONRPC_VERSION,
    id,
    method: 'initialize',
    params: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'mcp-client', version: '0.1.0' },
    },
  };
}

function buildInitializedNotification() {
  return { jsonrpc: JSONRPC_VERSION, method: 'notifications/initialized' };
}

function buildToolsListRequest(id) {
  return { jsonrpc: JSONRPC_VERSION, id, method: 'tools/list', params: {} };
}

function buildToolsCallRequest(id, name, args) {
  return { jsonrpc: JSONRPC_VERSION, id, method: 'tools/call', params: { name, arguments: args || {} } };
}

// Parse a text/event-stream body, returning the JSON-RPC messages it carries.
async function readSseEvents(response, { stopOnId = null, timeoutMs = 30000 } = {}) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const messages = [];
  let buffer = '';

  const timer = setTimeout(() => { try { reader.cancel(); } catch (_) {} }, timeoutMs);

  try {
    while (true) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (_) {
        break;
      }
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });

      let idx;
      while ((idx = buffer.search(/\r?\n\r?\n/)) !== -1) {
        const event = buffer.slice(0, idx);
        buffer = buffer.slice(idx).replace(/^\r?\n\r?\n/, '');
        const dataLines = event
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).replace(/^ /, ''));
        if (!dataLines.length) continue;
        const dataStr = dataLines.join('\n');
        try {
          const parsed = JSON.parse(dataStr);
          messages.push(parsed);
          if (stopOnId !== null && parsed.id === stopOnId) {
            clearTimeout(timer);
            try { await reader.cancel(); } catch (_) {}
            return messages;
          }
        } catch (_) {
          messages.push({ raw: dataStr });
        }
      }
    }
  } finally {
    clearTimeout(timer);
  }
  return messages;
}

class McpHttpError extends Error {
  constructor(status, wwwAuthenticate, body) {
    super(`MCP HTTP ${status}`);
    this.status = status;
    this.wwwAuthenticate = wwwAuthenticate || null;
    this.body = body;
  }
}

/**
 * A live MCP connection over Streamable HTTP. Construct, call connect(), then
 * listTools()/callTool(). Keeps the mcp-session-id across requests.
 */
class McpConnection {
  constructor(url, token) {
    this.url = url;
    this.token = token && String(token).trim() ? String(token).trim() : null;
    this.sessionId = null;
    this.protocolVersion = null;
    this.serverInfo = null;
    this.capabilities = null;
    this.instructions = null;
    this.transport = null;
    this.tools = [];
    this.toolsError = null;
    this._id = 0;
  }

  _nextId() { this._id += 1; return this._id; }

  // POST one JSON-RPC message; return { message, transport } or, for notifications, { httpStatus }.
  async _request(payload, { expectId = null, timeoutMs = 30000 } = {}) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (this.token) headers['Authorization'] = `Bearer ${this.token}`;
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId;
    if (this.protocolVersion) headers['MCP-Protocol-Version'] = this.protocolVersion;

    const resp = await fetch(this.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      redirect: 'follow',
    });

    const sid = resp.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;

    if (resp.status === 401 || resp.status === 403) {
      let body = '';
      try { body = await resp.text(); } catch (_) {}
      throw new McpHttpError(resp.status, resp.headers.get('www-authenticate'), body);
    }

    if (expectId === null) {
      try { await resp.body?.cancel?.(); } catch (_) {}
      return { httpStatus: resp.status };
    }

    if (!resp.ok) {
      let body = '';
      try { body = await resp.text(); } catch (_) {}
      throw new McpHttpError(resp.status, resp.headers.get('www-authenticate'), body);
    }

    const ct = resp.headers.get('content-type') || '';
    if (ct.includes('text/event-stream')) {
      const events = await readSseEvents(resp, { stopOnId: expectId, timeoutMs });
      const match = events.find((e) => e.id === expectId);
      return { message: match || events[events.length - 1] || null, transport: 'Streamable HTTP (SSE)' };
    }
    if (ct.includes('application/json')) {
      return { message: await resp.json(), transport: 'Streamable HTTP (JSON)' };
    }
    let text = '';
    try { text = await resp.text(); } catch (_) {}
    return {
      message: { error: { message: `Unexpected content-type: ${ct || 'none'}`, data: text.slice(0, 500) } },
      transport: `Unknown (${ct || 'none'})`,
    };
  }

  async connect() {
    const initId = this._nextId();
    const init = await this._request(buildInitRequest(initId), { expectId: initId });
    const msg = init.message;
    if (!msg || msg.error) {
      const e = new Error(msg && msg.error ? JSON.stringify(msg.error) : 'No initialize response');
      e.rpcError = msg && msg.error;
      throw e;
    }
    this.transport = init.transport;
    if (msg.result) {
      this.serverInfo = msg.result.serverInfo || null;
      this.protocolVersion = msg.result.protocolVersion || this.protocolVersion || PROTOCOL_VERSION;
      this.capabilities = msg.result.capabilities || null;
      this.instructions = msg.result.instructions || null;
    }

    try {
      await this._request(buildInitializedNotification(), { expectId: null });
    } catch (_) {
      // Non-fatal; some servers don't require the initialized notification.
    }

    await this.listTools();
    return this;
  }

  async listTools() {
    const id = this._nextId();
    const res = await this._request(buildToolsListRequest(id), { expectId: id });
    const msg = res.message;
    if (msg && msg.error) {
      this.tools = [];
      this.toolsError = msg.error;
      return this.tools;
    }
    this.tools = (msg && msg.result && Array.isArray(msg.result.tools)) ? msg.result.tools : [];
    this.toolsError = null;
    return this.tools;
  }

  // Returns the raw JSON-RPC response message ({ result } or { error }).
  async callTool(name, args) {
    const id = this._nextId();
    const out = await this._request(buildToolsCallRequest(id, name, args), { expectId: id });
    return out.message;
  }

  async close() {
    if (!this.sessionId) return;
    try {
      const headers = { 'mcp-session-id': this.sessionId };
      if (this.token) headers['Authorization'] = `Bearer ${this.token}`;
      await fetch(this.url, { method: 'DELETE', headers });
    } catch (_) {}
  }
}

// Discover OAuth authorization-server metadata for an MCP URL.
// Returns { authMeta, resourceMeta } or throws if nothing usable is found.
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
      if (r.ok && (r.headers.get('content-type') || '').includes('json')) { resourceMeta = await r.json(); break; }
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
          if (meta.authorization_endpoint && meta.token_endpoint) return { authMeta: meta, resourceMeta };
        }
      } catch (_) {}
    }
  }
  throw new Error('Could not discover OAuth authorization server metadata');
}

// Lightweight probe: is the URL a Streamable HTTP MCP endpoint, and does it require OAuth?
// Does NOT authenticate — just inspects the initialize response and OAuth metadata.
async function probe(url, token) {
  const res = {
    url,
    reachable: false,
    transport: null,        // 'Streamable HTTP' | 'Legacy SSE' | 'Unknown'
    streamableHttp: false,
    auth: { required: null, type: null, wwwAuthenticate: null },
    oauth: null,            // { authorizationServer, dynamicRegistration, scopes } when OAuth
    httpStatus: null,
    contentType: null,
    errors: [],
  };

  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  let r;
  try {
    r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(buildInitRequest(1)), redirect: 'follow' });
  } catch (e) {
    res.errors.push(String(e.message || e));
    return res;
  }

  res.reachable = true;
  res.httpStatus = r.status;
  const ct = r.headers.get('content-type') || '';
  const www = r.headers.get('www-authenticate');
  res.contentType = ct;
  try { await r.body?.cancel?.(); } catch (_) {}

  if (r.status === 401 || r.status === 403) {
    // It answered an MCP POST with an auth challenge -> a Streamable HTTP endpoint behind auth.
    res.transport = 'Streamable HTTP';
    res.streamableHttp = true;
    res.auth.required = true;
    res.auth.wwwAuthenticate = www || null;
    const scheme = (www || '').trim().split(/[\s,]/)[0];
    res.auth.type = scheme && scheme.toLowerCase() === 'bearer' ? 'OAuth 2.0 (Bearer)' : (scheme || 'unknown');

    let hint = null;
    if (www) { const m = www.match(/resource_metadata="([^"]+)"/); if (m) hint = m[1]; }
    try {
      const { authMeta } = await discoverOAuth(url, hint);
      res.oauth = {
        authorizationServer: authMeta.issuer || authMeta.authorization_endpoint || null,
        dynamicRegistration: !!authMeta.registration_endpoint,
        scopes: authMeta.scopes_supported || null,
      };
    } catch (e) {
      res.errors.push('OAuth metadata: ' + (e.message || e));
    }
    return res;
  }

  if (ct.includes('text/event-stream') || ct.includes('application/json')) {
    res.transport = 'Streamable HTTP';
    res.streamableHttp = true;
    res.auth.required = false;
    if (token) res.auth.type = 'token accepted';
    return res;
  }

  // Not a Streamable HTTP POST response — check for a legacy GET/SSE endpoint.
  try {
    const g = await fetch(url, { method: 'GET', headers: { Accept: 'text/event-stream' }, redirect: 'follow' });
    const gct = g.headers.get('content-type') || '';
    try { await g.body?.cancel?.(); } catch (_) {}
    if (g.ok && gct.includes('text/event-stream')) {
      res.transport = 'Legacy SSE';
      res.auth.required = false;
      return res;
    }
  } catch (_) {}

  res.transport = 'Unknown';
  res.errors.push(`Unexpected POST response (status ${r.status}, content-type ${ct || 'none'})`);
  return res;
}

module.exports = {
  JSONRPC_VERSION,
  PROTOCOL_VERSION,
  buildInitRequest,
  buildInitializedNotification,
  buildToolsListRequest,
  buildToolsCallRequest,
  readSseEvents,
  McpHttpError,
  McpConnection,
  discoverOAuth,
  probe,
};
