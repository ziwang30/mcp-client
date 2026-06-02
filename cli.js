#!/usr/bin/env node
// Interactive command-line MCP client (Streamable HTTP).
// Usage: node cli.js <server-url> [--token <bearer>] [--json]
//        MCP_TOKEN=<bearer> node cli.js <server-url>

const readline = require('readline');
const fs = require('fs');
const { McpConnection, McpHttpError, probe } = require('./mcp-core');

// ---- tiny ANSI helpers (no-op when not a TTY) ----
const useColor = process.stdout.isTTY;
const c = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const bold = c(1), dim = c(2), red = c(31), green = c(32), yellow = c(33), cyan = c(36);

// ---- arg parsing ----
function parseArgs(argv) {
  const out = { urls: [], token: process.env.MCP_TOKEN || null, json: false, csv: false, file: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--token' || a === '-t') out.token = argv[++i];
    else if (a === '--json' || a === '-j') out.json = true;
    else if (a === '--csv') out.csv = true;
    else if (a === '--out' || a === '-o') out.out = argv[++i];
    else if (a === '--file' || a === '-f') out.file = argv[++i];
    else if (a === '--help' || a === '-h') out.help = true;
    else if (!a.startsWith('-')) out.urls.push(a);
  }
  return out;
}

// Read URLs from a file (one per line; blank lines and # comments ignored).
function loadUrlsFromFile(file) {
  const text = fs.readFileSync(file, 'utf8');
  return text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
}

function usage() {
  console.log(`${bold('MCP Client (CLI)')}

Usage:
  node cli.js check <url> [<url2> ...] [--file <list>] [--token <bearer>] [--json]
                                                Check one or many URLs: Streamable HTTP? OAuth?
  node cli.js <server-url> [--token <bearer>] [--json]
                                                Connect and use the server (REPL)

Options:
  -f, --file <path>      Read URLs to check from a file (one per line; # comments ok)
  -t, --token <bearer>   Bearer token for auth (or set MCP_TOKEN env var)
  -j, --json             Raw JSON output (check: full probe; REPL: raw JSON-RPC)
      --csv              CSV output for check (one row per URL; for spreadsheets)
  -o, --out <path>       Write check output to a file (CSV unless --json); e.g. results.csv
  -h, --help             Show this help

Examples:
  node cli.js check https://a/mcp https://b/mcp https://c/mcp
  node cli.js check --file servers.txt --json

Once connected, type ${cyan('help')} for in-session commands.`);
}

// Probe one URL, never throwing — failures come back as a result-shaped object.
async function safeProbe(url, token) {
  try { return await probe(url, token); }
  catch (e) {
    return { url, reachable: false, transport: null, streamableHttp: false, auth: { required: null, type: null }, oauth: null, errors: [String(e.message || e)] };
  }
}

// Print the human-readable block for a single probe result.
function printCheckResult(r) {
  const yes = green('yes'), no = red('no');
  if (!r.reachable) {
    console.log(`  ${bold('Reachable:')}        ${no}  ${dim((r.errors || []).join('; '))}`);
    return;
  }
  console.log(`  ${bold('Reachable:')}        ${yes}  ${dim('(HTTP ' + r.httpStatus + (r.contentType ? ', ' + r.contentType.split(';')[0] : '') + ')')}`);

  const sh = r.streamableHttp ? `${yes} ${green('✓')}`
    : (r.transport === 'Legacy SSE' ? `${no} ${dim('— looks like legacy HTTP+SSE, not Streamable HTTP')}` : `${no} ${dim('— ' + (r.transport || 'unknown'))}`);
  console.log(`  ${bold('Streamable HTTP:')}  ${sh}`);

  if (r.auth.required === true) {
    const isOauth = (r.auth.type || '').toLowerCase().includes('oauth');
    console.log(`  ${bold('OAuth required:')}   ${isOauth ? yes + ' ' + green('✓') : yellow('auth required')}  ${dim('(' + (r.auth.type || 'unknown') + ')')}`);
    if (r.oauth) {
      if (r.oauth.authorizationServer) console.log(`    ${dim('Authorization server:')} ${r.oauth.authorizationServer}`);
      console.log(`    ${dim('Dynamic registration:')} ${r.oauth.dynamicRegistration ? green('supported') : yellow('not supported (bring your own client_id)')}`);
      if (r.oauth.scopes && r.oauth.scopes.length) console.log(`    ${dim('Scopes:')} ${r.oauth.scopes.join(' ')}`);
    } else {
      console.log(`    ${dim('(could not fetch OAuth metadata — see errors)')}`);
    }
  } else if (r.auth.required === false) {
    console.log(`  ${bold('OAuth required:')}   ${no}  ${dim(r.auth.type === 'token accepted' ? '(token accepted)' : '(open / no auth)')}`);
  } else {
    console.log(`  ${bold('OAuth required:')}   ${dim('unknown')}`);
  }

  if (r.errors && r.errors.length) console.log(dim('  notes: ' + r.errors.join('; ')));
}

// Compact summary table across many results.
function printSummary(results) {
  const cell = (r) => ({
    stream: r.streamableHttp ? 'yes' : 'no',
    oauth: r.auth.required === true ? ((r.auth.type || '').toLowerCase().includes('oauth') ? 'yes' : 'auth') : (r.auth.required === false ? 'no' : '?'),
  });
  console.log('\n' + bold('Summary'));
  console.log(dim('  streamable  oauth   url'));
  for (const r of results) {
    const { stream, oauth } = cell(r);
    // Pad on the raw text width (color codes have zero display width) so columns line up.
    const s = pad(stream, 11); const o = pad(oauth, 7);
    const sc = stream === 'yes' ? green(s) : red(s);
    const oc = oauth === 'yes' ? green(o) : oauth === 'no' ? o : yellow(o);
    console.log(`  ${sc}${oc}${r.url}`);
  }
  const okCount = results.filter((r) => r.streamableHttp).length;
  console.log(dim(`\n  ${okCount}/${results.length} are Streamable HTTP`));
}

function pad(s, w) { s = String(s); return s.length >= w ? s + ' ' : s + ' '.repeat(w - s.length); }

// CSV (RFC-4180-ish): quote fields containing comma, quote, or newline; double internal quotes.
function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function toCsv(results) {
  const cols = ['url', 'reachable', 'streamable_http', 'transport', 'oauth_required', 'auth_type',
    'authorization_server', 'dynamic_registration', 'scopes', 'http_status', 'errors'];
  const rows = [cols.join(',')];
  for (const r of results) {
    const o = r.oauth || {};
    rows.push([
      r.url,
      r.reachable,
      r.streamableHttp,
      r.transport || '',
      r.auth.required === null ? 'unknown' : r.auth.required,
      r.auth.type || '',
      o.authorizationServer || '',
      o.dynamicRegistration === undefined ? '' : o.dynamicRegistration,
      (o.scopes && o.scopes.length) ? o.scopes.join(' ') : '',
      r.httpStatus == null ? '' : r.httpStatus,
      (r.errors || []).join('; '),
    ].map(csvCell).join(','));
  }
  return rows.join('\n');
}

// Check one or many URLs and report. Returns process exit code.
async function runCheck(opts) {
  const urls = opts.urls;
  const results = await Promise.all(urls.map((u) => safeProbe(u, opts.token)));
  const exit = results.every((r) => r.streamableHttp) ? 0 : 1;

  // Machine formats can be written to a file with --out (defaults to CSV if --out
  // is given without --json).
  if (opts.csv || opts.json || opts.out) {
    const asJson = opts.json && !opts.csv;
    const body = asJson
      ? JSON.stringify(results.length === 1 ? results[0] : results, null, 2)
      : toCsv(results);
    if (opts.out) {
      fs.writeFileSync(opts.out, body + '\n');
      console.error(dim(`Wrote ${results.length} result(s) to ${opts.out}`));
    } else {
      console.log(body);
    }
    return exit;
  }

  if (urls.length === 1) {
    process.stdout.write(dim(`Checking ${urls[0]}${opts.token ? ' (with token)' : ''}...\n\n`));
    printCheckResult(results[0]);
  } else {
    process.stdout.write(dim(`Checking ${urls.length} URLs${opts.token ? ' (with token)' : ''}...\n`));
    results.forEach((r) => { console.log('\n' + bold(r.url)); printCheckResult(r); });
    printSummary(results);
  }
  return exit;
}

// ---- output rendering ----
function printTools(tools, filter) {
  const f = (filter || '').toLowerCase();
  const list = tools.filter((t) => !f || t.name.toLowerCase().includes(f) || (t.description || '').toLowerCase().includes(f));
  if (!list.length) { console.log(dim('  (no tools)')); return; }
  for (const t of list) {
    const d = (t.description || '').split('\n')[0].slice(0, 80);
    console.log(`  ${bold(cyan(t.name))}${d ? dim(' — ' + d) : ''}`);
  }
  console.log(dim(`  ${list.length} tool(s)${f ? ` matching "${filter}"` : ''}`));
}

function renderResult(msg, jsonMode) {
  if (jsonMode) { console.log(JSON.stringify(msg, null, 2)); return; }
  if (msg.error) { console.log(red('JSON-RPC error: ') + JSON.stringify(msg.error, null, 2)); return; }
  const result = msg.result || {};
  if (result.isError) console.log(red('⚠ tool reported an error:'));
  const content = Array.isArray(result.content) ? result.content : [];
  if (!content.length) {
    if (result.structuredContent) console.log(JSON.stringify(result.structuredContent, null, 2));
    else console.log(dim('(empty result)'));
  }
  for (const b of content) {
    if (!b || typeof b !== 'object') { console.log(String(b)); continue; }
    if (b.type === 'text') console.log(b.text || '');
    else if (b.type === 'image') console.log(dim(`[image: ${b.mimeType || 'image'} , ${(b.data || '').length} base64 chars]`));
    else if (b.type === 'audio') console.log(dim(`[audio: ${b.mimeType || 'audio'} , ${(b.data || '').length} base64 chars]`));
    else if (b.type === 'resource' && b.resource) {
      console.log(dim(`[resource: ${b.resource.uri || ''}${b.resource.mimeType ? ' (' + b.resource.mimeType + ')' : ''}]`));
      if (b.resource.text) console.log(b.resource.text);
    } else console.log(JSON.stringify(b, null, 2));
  }
}

// ---- schema-driven argument prompting ----
function fieldType(spec) {
  let ty = spec.type;
  if (Array.isArray(ty)) ty = ty.find((x) => x !== 'null') || ty[0];
  if (!ty && spec.enum) ty = 'string';
  return ty || 'string';
}

function coerce(raw, spec) {
  const ty = fieldType(spec);
  if (ty === 'boolean') return /^(true|yes|y|1)$/i.test(raw.trim());
  if (ty === 'number' || ty === 'integer') {
    const n = Number(raw);
    if (Number.isNaN(n)) throw new Error('not a valid number');
    return ty === 'integer' ? Math.trunc(n) : n;
  }
  if (ty === 'object' || ty === 'array') return JSON.parse(raw);
  return raw;
}

async function promptArgs(ask, tool) {
  const schema = tool.inputSchema || tool.input_schema || {};
  const props = schema.properties || {};
  const required = new Set(schema.required || []);
  const keys = Object.keys(props);
  const args = {};
  if (!keys.length) return args;

  console.log(dim('  (enter arguments — blank to skip optional; type /cancel to abort)'));
  for (const key of keys) {
    const spec = props[key] || {};
    const ty = fieldType(spec);
    const isReq = required.has(key);
    const desc = spec.description ? ` — ${spec.description.split('\n')[0]}` : '';
    const en = Array.isArray(spec.enum) ? ` {${spec.enum.join('|')}}` : '';
    while (true) {
      const label = `  ${bold(key)}${isReq ? red('*') : ''} ${dim(`(${ty})${en}${desc}`)}: `;
      const raw = await ask(label);
      if (raw === undefined) return null; // EOF
      if (raw.trim() === '/cancel') return null;
      if (raw.trim() === '') {
        if (isReq) { console.log(yellow('  required — please enter a value (or /cancel)')); continue; }
        break; // skip optional
      }
      try { args[key] = coerce(raw, spec); break; }
      catch (e) { console.log(red(`  invalid ${ty}: ${e.message}`)); }
    }
  }
  return args;
}

// ---- main ----
async function main() {
  const raw = process.argv.slice(2);
  let mode = 'repl';
  if (raw[0] === 'check') { mode = 'check'; raw.shift(); }

  const opts = parseArgs(raw);
  if (opts.help) { usage(); process.exit(0); }

  // Gather URLs from positionals and/or --file.
  if (opts.file) {
    try { opts.urls.push(...loadUrlsFromFile(opts.file)); }
    catch (e) { console.error(red('Cannot read --file: ') + (e.message || e)); process.exit(1); }
  }
  if (!opts.urls.length) { usage(); process.exit(1); }

  const bad = opts.urls.filter((u) => { try { new URL(u); return false; } catch { return true; } });
  if (bad.length) { console.error(red('Invalid URL(s): ') + bad.join(', ')); process.exit(1); }

  if (mode === 'check') { process.exit(await runCheck(opts)); }

  // REPL mode uses a single server.
  if (opts.urls.length > 1) console.error(dim(`(REPL connects to one server; using the first: ${opts.urls[0]})`));
  const url = opts.urls[0];

  let jsonMode = opts.json;
  const conn = new McpConnection(url, opts.token);

  process.stdout.write(dim(`Connecting to ${url}${opts.token ? ' (with token)' : ''}... `));
  try {
    await conn.connect();
  } catch (e) {
    process.stdout.write('\n');
    if (e instanceof McpHttpError && (e.status === 401 || e.status === 403)) {
      console.error(red(`Authorization required (HTTP ${e.status}).`));
      console.error(dim('Pass a bearer token with --token <token> or the MCP_TOKEN env var.'));
    } else {
      console.error(red('Connect failed: ') + (e.message || e));
    }
    process.exit(1);
  }
  console.log(green('connected.'));

  const si = conn.serverInfo || {};
  console.log(`${bold(si.name || '(unnamed server)')} ${dim(si.version || '')}  ${dim('· ' + (conn.protocolVersion || ''))}`);
  console.log(green('Transport: Streamable HTTP') + dim(`  · ${conn.tools.length} tool(s)`));
  if (conn.instructions) console.log(dim('Server instructions: ') + conn.instructions);
  console.log(dim("Type 'help' for commands, 'quit' to exit."));

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  // Line-queue input model: buffer every line so none are lost between prompts
  // (works for both interactive typing and piped/scripted input). ask() writes
  // the prompt, then resolves with the next line, or undefined on EOF.
  const lineQueue = [];
  let waiter = null;
  let eof = false;
  rl.on('line', (l) => { if (waiter) { const w = waiter; waiter = null; w(l); } else lineQueue.push(l); });
  rl.on('close', () => { eof = true; if (waiter) { const w = waiter; waiter = null; w(undefined); } });
  const ask = (q) => {
    if (q) process.stdout.write(q);
    if (lineQueue.length) return Promise.resolve(lineQueue.shift());
    if (eof) return Promise.resolve(undefined);
    return new Promise((res) => { waiter = res; });
  };

  function help() {
    console.log(`${bold('Commands:')}
  ${cyan('tools')} [filter]        list tools (optionally filtered)
  ${cyan('call')} <tool> [json]    call a tool; prompts for args, or pass inline JSON
  ${cyan('schema')} <tool>         show a tool's input schema
  ${cyan('desc')} <tool>           show a tool's full description
  ${cyan('info')}                  show server info & capabilities
  ${cyan('refresh')}               reload the tool list
  ${cyan('json')}                  toggle raw JSON output (now: ${jsonMode ? 'on' : 'off'})
  ${cyan('help')}                  show this help
  ${cyan('quit')}                  exit`);
  }

  function findTool(name) { return conn.tools.find((t) => t.name === name); }

  help.shown = false;
  while (true) {
    const line = await ask(bold('\nmcp> '));
    if (line === undefined) break; // EOF -> close handler exits
    const trimmed = line.trim();
    if (!trimmed) continue;
    const sp = trimmed.indexOf(' ');
    const cmd = (sp === -1 ? trimmed : trimmed.slice(0, sp)).toLowerCase();
    const rest = sp === -1 ? '' : trimmed.slice(sp + 1).trim();

    try {
      if (cmd === 'quit' || cmd === 'exit' || cmd === 'q') { break; }
      else if (cmd === 'help' || cmd === '?') { help(); }
      else if (cmd === 'json') { jsonMode = !jsonMode; console.log(dim('raw JSON output ' + (jsonMode ? 'on' : 'off'))); }
      else if (cmd === 'info') {
        console.log(JSON.stringify({
          server: conn.serverInfo, protocolVersion: conn.protocolVersion,
          transport: 'Streamable HTTP', capabilities: conn.capabilities,
        }, null, 2));
      }
      else if (cmd === 'tools' || cmd === 'ls') { printTools(conn.tools, rest); }
      else if (cmd === 'refresh') { await conn.listTools(); console.log(dim(`${conn.tools.length} tool(s).`)); }
      else if (cmd === 'schema') {
        const t = findTool(rest);
        if (!t) { console.log(red('unknown tool: ') + rest); continue; }
        console.log(JSON.stringify(t.inputSchema || t.input_schema || {}, null, 2));
      }
      else if (cmd === 'desc') {
        const t = findTool(rest);
        if (!t) { console.log(red('unknown tool: ') + rest); continue; }
        console.log(t.description || dim('(no description)'));
      }
      else if (cmd === 'call') {
        // call <tool> [inline JSON]
        let toolName = rest, inline = null;
        const brace = rest.search(/[\{\[]/);
        if (brace !== -1) {
          toolName = rest.slice(0, brace).trim();
          try { inline = JSON.parse(rest.slice(brace)); }
          catch (e) { console.log(red('invalid inline JSON: ') + e.message); continue; }
        }
        const t = findTool(toolName);
        if (!t) { console.log(red('unknown tool: ') + (toolName || '(none)')); continue; }
        let args = inline;
        if (args === null) {
          args = await promptArgs(ask, t);
          if (args === null) { console.log(dim('cancelled.')); continue; }
        }
        process.stdout.write(dim('calling... '));
        const msg = await conn.callTool(t.name, args);
        process.stdout.write('\n');
        if (!msg) { console.log(red('no response from server')); continue; }
        renderResult(msg, jsonMode);
      }
      else { console.log(red('unknown command: ') + cmd + dim("  (type 'help')")); }
    } catch (e) {
      if (e instanceof McpHttpError) {
        if (e.status === 404) console.log(red('Session expired on the server. Restart the CLI to reconnect.'));
        else if (e.status === 401 || e.status === 403) console.log(red('Authorization rejected. Restart with a valid --token.'));
        else console.log(red(`MCP HTTP ${e.status}`) + (e.body ? dim('\n' + e.body.slice(0, 300)) : ''));
      } else {
        console.log(red('error: ') + (e.message || e));
      }
    }
  }

  await conn.close().catch(() => {});
  console.log(dim('bye.'));
  rl.close();
}

main().catch((e) => { console.error(red('fatal: ') + (e.stack || e)); process.exit(1); });
