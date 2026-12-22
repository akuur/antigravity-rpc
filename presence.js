#!/usr/bin/env node
'use strict';
/*
 * antigravity-rpc — Discord Rich Presence for Google Antigravity (2.x desktop hub)
 * and Antigravity IDE, on Linux.
 *
 * No third-party dependencies: speaks the Discord IPC protocol directly over the
 * local unix socket ($XDG_RUNTIME_DIR/discord-ipc-0).
 *
 * All user-facing text lives in ~/.config/antigravity-rpc/config.json
 * (env override: ANTIGRAVITY_RPC_CONFIG).
 */

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const readline = require('node:readline');
const { execFileSync } = require('child_process');

const HOME = os.homedir();
const CONFIG_PATH = process.env.ANTIGRAVITY_RPC_CONFIG
  || path.join(HOME, '.config', 'antigravity-rpc', 'config.json');

// Public Discord application owned by the project; used when the user leaves
// discord.appId empty. Identifier only - it carries no credentials.
const SHARED_APP_ID = '1577048677141192757';

const DEFAULTS = {
  discord: {
    appId: '',
    useSharedAppId: true,
    largeImageKey: '',
    largeImageText: '',
    smallImageKey: '',
    smallImageText: '',
    buttons: [],
  },
  pollIntervalMs: 5000,
  timestampMode: 'process-start', // process-start | daemon-start | none
  activityType: 0,                // 0 playing, 1 streaming, 2 listening, 3 watching
  showWhenIdle: false,
  agent: {
    enabled: true,
    stateFile: '~/.gemini/antigravity/antigravity_state.pbtxt',
    database: '~/.gemini/antigravity/conversation_summaries.db',
    // Opaque placeholder ids from antigravity_state.pbtxt -> display names,
    // keyed by the canonical id (aliases resolve through aliasMapFile).
    modelNames: {},
    // Optional: Antigravity bundles an alias table (id -> canonical id) we use
    // for diagnostics only. Empty = auto-detect common install paths.
    aliasMapFile: '',
    showUnknownModel: false,
    // Ship the ids discovered on Antigravity 2.36.0 as defaults; the user's own
    // modelNames always win and this can be turned off.
    useBundledModelNames: true,
    staleSeconds: 300,
  },
  priority: ['antigravity-ide', 'antigravity'],
  targets: {
    antigravity: {
      enabled: true,
      executable: '/opt/Antigravity/antigravity-app',
      executables: ['/opt/Antigravity/antigravity-app', '/opt/Antigravity/antigravity'],
      matchSubstring: '/opt/Antigravity/',
      details: 'Antigravity 2.0 · {model}',
      state: 'Idle',
      detailsRunning: 'Antigravity 2.0 · {model}',
      stateRunning: 'Agent working ({agent})',
      timestampWhenRunning: 'agent-start',
      idleDetails: 'Antigravity 2.0',
      idleState: 'Idle',
    },
    'antigravity-ide': {
      enabled: true,
      executable: '/opt/antigravity-ide/antigravity-ide',
      matchSubstring: '/opt/antigravity-ide/',
      details: 'Antigravity IDE',
      state: 'Editing code',
      idleDetails: 'Antigravity IDE',
      idleState: 'Idle',
    },
  },
};

function effectiveAppId(cfg) {
  const configured = String((cfg.discord && cfg.discord.appId) || '').trim();
  if (configured) return { id: configured, source: 'config' };
  if (!cfg.discord || cfg.discord.useSharedAppId === false) return { id: '', source: 'disabled' };
  return { id: SHARED_APP_ID, source: 'shared' };
}

const VERBOSE = process.argv.includes('--verbose') || process.argv.includes('-v');

function log(...args) {
  const ts = new Date().toLocaleString('sv-SE'); // local time, YYYY-MM-DD HH:MM:SS
  console.log(`[${ts}]`, ...args);
}

function debug(...args) {
  if (VERBOSE) log('[debug]', ...args);
}

/* ------------------------------------------------------------------ config */

function deepMerge(base, override) {
  if (Array.isArray(base) || Array.isArray(override)) return override ?? base;
  if (typeof base !== 'object' || base === null) return override ?? base;
  if (typeof override !== 'object' || override === null) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(override)) {
    out[k] = k in base ? deepMerge(base[k], v) : v;
  }
  return out;
}

function loadConfig() {
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') log(`Config ${CONFIG_PATH} unreadable (${err.message}); using defaults.`);
  }
  const cfg = deepMerge(DEFAULTS, raw);
  cfg.targets = cfg.targets || {};
  cfg.priority = (cfg.priority || []).filter((name) => cfg.targets[name]);
  for (const name of Object.keys(cfg.targets)) {
    if (!cfg.priority.includes(name)) cfg.priority.push(name);
  }
  cfg.pollIntervalMs = Math.max(2000, Number(cfg.pollIntervalMs) || DEFAULTS.pollIntervalMs);
  return cfg;
}

/* -------------------------------------------------------- process detection */

function readCmdline(pid) {
  try {
    const buf = fs.readFileSync(`/proc/${pid}/cmdline`);
    if (!buf.length) return null;
    return buf.toString('utf8').split('\0').filter((s) => s.length > 0);
  } catch {
    return null;
  }
}

function listPids() {
  try {
    return fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d));
  } catch {
    return [];
  }
}

function bootTimeSec() {
  try {
    const stat = fs.readFileSync('/proc/stat', 'utf8');
    const m = stat.match(/^btime\s+(\d+)$/m);
    if (m) return Number(m[1]);
  } catch { /* fall through */ }
  return Math.floor(Date.now() / 1000 - os.uptime());
}

function processStartSec(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    const fields = stat.slice(close + 2).split(' ');
    const startTicks = Number(fields[19]); // field 22 overall (0-based after state)
    if (!Number.isFinite(startTicks)) return null;
    return bootTimeSec() + Math.floor(startTicks / 100);
  } catch {
    return null;
  }
}

// Some processes are exec'd with the whole command line as a single argv entry,
// so tokenize on whitespace as well as NUL before looking for flags.
function tokens(argv) {
  return argv.flatMap((a) => String(a).split(/\s+/)).filter(Boolean);
}

// A "main" process is the one consumers should report:
// no Electron --type= helper and no --import= Node sidecar.
function isMainProcess(argv) {
  const flags = tokens(argv);
  return !flags.some((a) => a.startsWith('--type=') || a.startsWith('--import='));
}

function matchesTarget(argv, target) {
  const raw = tokens(argv)[0] || '';
  const exe = raw.replace(/ \(deleted\)$/, '');
  const exes = [
    ...(Array.isArray(target.executables) ? target.executables : []),
    ...(target.executable ? [target.executable] : []),
  ];
  if (exes.includes(exe)) return true;
  // Fallback for wrappers/relocated installs: same substring AND same binary name,
  // so unrelated helpers (e.g. resources/bin/language_server) never match.
  if (target.matchSubstring && exes.length) {
    const base = path.basename(exe);
    return exe.includes(target.matchSubstring)
      && exes.some((e) => path.basename(e) === base);
  }
  if (target.matchSubstring) return exe.includes(target.matchSubstring);
  return false;
}

function detectProcesses(cfg) {
  const found = [];
  const pids = listPids();
  for (const pidStr of pids) {
    const pid = Number(pidStr);
    if (pid === process.pid) continue;
    const argv = readCmdline(pid);
    if (!argv || !isMainProcess(argv)) continue;
    for (const name of cfg.priority) {
      const target = cfg.targets[name];
      if (!target || target.enabled === false) continue;
      if (!matchesTarget(argv, target)) continue;
      found.push({
        name,
        pid,
        argv: argv.join(' '),
        startedAt: processStartSec(pid),
      });
      break;
    }
  }
  // priority order, then oldest first
  found.sort((a, b) => {
    const pa = cfg.priority.indexOf(a.name);
    const pb = cfg.priority.indexOf(b.name);
    if (pa !== pb) return pa - pb;
    return (a.startedAt || 0) - (b.startedAt || 0);
  });
  return found;
}

/* ------------------------------------------------- agent state (model/run) */

let sqliteModule;

function expandHome(p) {
  if (!p) return '';
  return p.replace(/^~(?=\/|$)/, HOME);
}

function parseUtcStamp(value) {
  if (!value) return null;
  let s = String(value).trim().replace(' ', 'T');
  // Truncate sub-millisecond fractional digits (e.g. Go nanosecond timestamps).
  s = s.replace(/(\.\d{3})\d+/, '$1');
  // Append Z only when no timezone offset is already present.
  if (!/(?:[Zz]|[+-]\d{2}:?\d{2})$/.test(s)) s += 'Z';
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

const aliasCache = new Map();

// Scans the bundled binary for its alias table: "MODEL_PLACEHOLDER_M5xx": "MODEL_PLACEHOLDER_M4yy".
function scanAliasMap(file) {
  const out = {};
  const pattern = /"(MODEL_PLACEHOLDER_M\d+)"\s*:\s*"(MODEL_PLACEHOLDER_M\d+)"/g;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return out;
  }
  try {
    const CHUNK = 8 * 1024 * 1024;
    const OVERLAP = 64 * 1024;
    let pos = 0;
    let carry = '';
    for (;;) {
      const buf = Buffer.alloc(CHUNK);
      const read = fs.readSync(fd, buf, 0, CHUNK, pos);
      if (read <= 0) break;
      const text = carry + buf.subarray(0, read).toString('latin1');
      pattern.lastIndex = 0;
      let m;
      while ((m = pattern.exec(text))) out[m[1]] = m[2];
      carry = text.slice(-OVERLAP);
      pos += read;
      if (read < CHUNK) break;
    }
  } catch (err) {
    debug('alias map scan failed:', err.message);
  } finally {
    try { if (fd !== undefined) fs.closeSync(fd); } catch { /* ignore */ }
  }
  return out;
}

const DEFAULT_ALIAS_FILES = [
  '/opt/Antigravity/resources/bin/language_server',
  '/opt/antigravity/resources/bin/language_server',
  '/usr/share/antigravity/resources/bin/language_server',
  '/usr/lib/antigravity/resources/bin/language_server',
];

function readAliasMap(cfg) {
  const configured = expandHome((cfg.agent && cfg.agent.aliasMapFile) || '');
  const candidates = configured ? [configured] : DEFAULT_ALIAS_FILES;
  for (const file of candidates) {
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    const cached = aliasCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs) return cached.map;
    const map = scanAliasMap(file);
    aliasCache.set(file, { mtimeMs: stat.mtimeMs, map });
    if (Object.keys(map).length) debug(`alias table: ${Object.keys(map).length} ids from ${file}`);
    return map;
  }
  return {};
}

let bundledNamesCache = null;

function bundledModelNames(cfg) {
  const agent = cfg.agent || {};
  if (agent.useBundledModelNames === false) return {};
  if (bundledNamesCache) return bundledNamesCache;
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(__dirname, 'models.bundled.json'), 'utf8'));
    bundledNamesCache = Object.fromEntries(
      Object.entries(parsed).filter(([key]) => key.startsWith('MODEL_')),
    );
  } catch {
    bundledNamesCache = {};
  }
  return bundledNamesCache;
}

function resolveModel(cfg, raw) {
  const agent = cfg.agent || {};
  const canonical = (readAliasMap(cfg)[raw]) || raw;
  // User mappings win over the bundled defaults. Only exact ids are
  // trustworthy: one canonical id can cover different families and thinking
  // depths, so it is never used for display.
  const names = agent.modelNames || {};
  const name = names[raw] || bundledModelNames(cfg)[raw] || '';
  return { raw, canonical, name };
}

// antigravity_state.pbtxt stores an opaque id such as MODEL_PLACEHOLDER_M526.
function readModelName(cfg) {
  const agent = cfg.agent || {};
  if (!agent.enabled || !agent.stateFile) return null;
  let text;
  try {
    text = fs.readFileSync(expandHome(agent.stateFile), 'utf8');
  } catch {
    return null;
  }
  const match = text.match(/^last_selected_agent_model:\s*(\S+)/m);
  if (!match) return null;
  return resolveModel(cfg, match[1]);
}

// Checks conversation_summaries.status for an actively working agent.
// Relying on not_fully_idle alone causes stuck "Agent working" states when
// status has already returned to CASCADE_RUN_STATUS_IDLE (or on killed/stale rows).
function readAgentRun(cfg, hit) {
  const agent = cfg.agent || {};
  if (!agent.enabled || !agent.database) return { ok: true, run: null };
  const dbPath = expandHome(agent.database);
  if (!fs.existsSync(dbPath)) return { ok: true, run: null };
  try {
    sqliteModule ||= require('node:sqlite');
    const db = new sqliteModule.DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare(`
        SELECT conversation_id, status, not_fully_idle, killed, last_user_input_time, last_modified_time
        FROM conversation_summaries
        WHERE COALESCE(killed, 0) = 0
          AND (
            upper(status) IN (
              'CASCADE_RUN_STATUS_RUNNING',
              'CASCADE_RUN_STATUS_BUSY',
              'RUN_STATE_RUNNING',
              'RUNNING', 'IN_PROGRESS', 'BUSY', 'ACTIVE', 'WORKING'
            )
            OR (
              (status = '' OR upper(status) = 'CASCADE_RUN_STATUS_UNSPECIFIED')
              AND not_fully_idle <> 0
            )
          )
        ORDER BY last_modified_time DESC
        LIMIT 1`).get();
      if (!row) return { ok: true, run: null };
      const lastModifiedAt = parseUtcStamp(row.last_modified_time);
      // Ignore stale rows left behind by a previous crashed Antigravity session.
      if (hit && hit.startedAt && lastModifiedAt && lastModifiedAt < hit.startedAt - 10) {
        return { ok: true, run: null };
      }
      return {
        ok: true,
        run: {
          id: row.conversation_id,
          status: row.status,
          startedAt: parseUtcStamp(row.last_user_input_time) || lastModifiedAt,
          lastModifiedAt,
        },
      };
    } finally {
      try { db.close(); } catch { /* ignore */ }
    }
  } catch (err) {
    debug('agent state unavailable:', err.message);
    return { ok: false, run: null };
  }
}

/* ------------------------------------------------------------------ Discord */

const OP_HANDSHAKE = 0;
const OP_FRAME = 1;
const OP_CLOSE = 2;
const OP_PING = 3;
const OP_PONG = 4;

const MAX_FRAME_BYTES = 1024 * 1024;

function socketCandidates() {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  const dirs = [
    process.env.ANTIGRAVITY_RPC_SOCKET_DIR, // explicit override (used by tests)
    process.env.XDG_RUNTIME_DIR,
    `/run/user/${uid}`,
  ].filter(Boolean);
  const out = [];
  for (const dir of dirs) {
    for (let i = 0; i < 10; i++) out.push(path.join(dir, `discord-ipc-${i}`));
  }
  return [...new Set(out)];
}

// Only trust sockets we own: /tmp is world-writable, so never fall back there.
function findSocket() {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  for (const candidate of socketCandidates()) {
    try {
      const st = fs.statSync(candidate);
      if (!st.isSocket()) continue;
      if (st.uid !== uid) {
        debug(`ignoring ${candidate}: owned by uid ${st.uid}, not ${uid}`);
        continue;
      }
      return candidate;
    } catch { /* not present, keep looking */ }
  }
  return null;
}

class DiscordIPC {
  constructor(appId) {
    this.appId = appId;
    this.sock = null;
    this.buf = Buffer.alloc(0);
    this.ready = false;
    this.handlers = { ready: [], close: [], error: [] };
    this.probe = null;
    this.ended = false;
  }

  on(event, fn) { (this.handlers[event] ||= []).push(fn); return this; }
  emit(event, ...args) { for (const fn of this.handlers[event] || []) fn(...args); }

  connect() {
    const candidate = findSocket();
    if (!candidate) {
      this.emit('error', new Error('no Discord IPC socket found (is the Discord desktop app running?)'));
      this.emit('close', false);
      return;
    }
    debug('connecting to', candidate);
    const sock = net.createConnection(candidate);
    this.sock = sock;
    this.buf = Buffer.alloc(0);
    this.ended = false;

    // Exactly one terminal event per connection lifetime, whichever comes first.
    const endOnce = (reason) => {
      if (this.ended) return;
      this.ended = true;
      const wasReady = this.ready;
      this.teardown();
      if (reason) this.emit('error', reason);
      this.emit('close', wasReady);
    };

    sock.on('connect', () => {
      this.send(OP_HANDSHAKE, { v: 1, client_id: this.appId });
      this.probe = setTimeout(() => {
        if (!this.ready) endOnce(new Error('handshake timed out (no READY from Discord)'));
      }, 8000);
    });

    sock.on('data', (chunk) => this.onData(chunk));

    sock.on('error', (err) => endOnce(err));
    sock.on('close', () => endOnce(null));
  }

  onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 8) {
      const op = this.buf.readUInt32LE(0);
      const len = this.buf.readUInt32LE(4);
      if (len > MAX_FRAME_BYTES) {
        this.emit('error', new Error(`oversized frame from Discord IPC (${len} bytes)`));
        this.teardown();
        return;
      }
      if (this.buf.length < 8 + len) return;
      const payloadRaw = this.buf.subarray(8, 8 + len).toString('utf8');
      this.buf = this.buf.subarray(8 + len);
      let payload;
      try { payload = JSON.parse(payloadRaw); } catch { payload = payloadRaw; }
      this.onFrame(op, payload);
    }
  }

  onFrame(op, payload) {
    if (op === OP_PING) {
      this.send(OP_PONG, payload);
      return;
    }
    if (op === OP_CLOSE) {
      const code = payload && payload.code;
      const message = (payload && payload.message) || 'closed by Discord';
      const err = new Error(`Discord closed the connection: ${code} ${message}`);
      err.code = code;
      this.emit('error', err);
      this.teardown(); // the socket may stay half-open; drop it now
      this.emit('close', true);
      return;
    }
    if (op === OP_FRAME && payload && payload.cmd === 'DISPATCH' && payload.evt === 'READY') {
      this.ready = true;
      if (this.probe) { clearTimeout(this.probe); this.probe = null; }
      const user = payload.data && payload.data.user;
      this.emit('ready', user && user.username);
      return;
    }
    if (op === OP_FRAME && payload && payload.cmd === 'SET_ACTIVITY') {
      if (payload.evt === 'ERROR') {
        const data = payload.data || {};
        this.emit('error', new Error(`SET_ACTIVITY rejected: ${data.code || '?'} ${data.message || ''}`.trim()));
      } else {
        debug('SET_ACTIVITY acknowledged');
      }
    }
  }

  send(op, obj) {
    if (!this.sock || this.sock.destroyed) return false;
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    const header = Buffer.alloc(8);
    header.writeUInt32LE(op, 0);
    header.writeUInt32LE(body.length, 4);
    try {
      this.sock.write(Buffer.concat([header, body]));
      return true;
    } catch (err) {
      this.emit('error', err);
      return false;
    }
  }

  setActivity(activity) {
    const nonce = crypto.randomUUID();
    return this.send(OP_FRAME, {
      cmd: 'SET_ACTIVITY',
      args: { pid: process.pid, activity },
      nonce,
    });
  }

  teardown() {
    if (this.probe) { clearTimeout(this.probe); this.probe = null; }
    this.ready = false;
    if (this.sock) {
      this.sock.removeAllListeners();
      this.sock.on('error', () => {});
      try { this.sock.destroy(); } catch { /* ignore */ }
      this.sock = null;
    }
  }

  destroy() {
    this.ended = true;
    this.teardown();
  }
}

/* ------------------------------------------------------------------ runtime */

function formatUptime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function render(template, vars) {
  const out = String(template ?? '').replace(/\{(\w+)\}/g, (m, key) =>
    (key in vars ? String(vars[key]) : m));
  // Drop empty placeholders cleanly, e.g. "Editing code ({uptime})" -> "Editing code".
  return out
    .replace(/\s*\(\s*\)/g, '')
    .replace(/\s*·\s*$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function buildActivity(cfg, hit, daemonStart, ctx) {
  const target = cfg.targets[hit.name] || {};
  const run = ctx.run || null;
  const uptime = hit.startedAt ? Math.floor(Date.now() / 1000) - hit.startedAt : null;
  const agentUptime = run && run.startedAt ? Math.floor(Date.now() / 1000) - run.startedAt : null;
  const vars = {
    app: target.label || hit.name,
    pid: hit.pid,
    uptime: formatUptime(uptime),
    agent: formatUptime(agentUptime),
    model: (ctx.model && (ctx.model.name
      || (cfg.agent && cfg.agent.showUnknownModel
        ? String(ctx.model.canonical || ctx.model.raw).replace(/^MODEL_PLACEHOLDER_/, '')
        : ''))) || '',
    target: hit.name,
  };

  const detailsTemplate = run && target.detailsRunning ? target.detailsRunning : target.details;
  const stateTemplate = run && target.stateRunning ? target.stateRunning : target.state;

  const activity = {
    type: Number(cfg.activityType) || 0,
    details: render(detailsTemplate, vars).slice(0, 128),
    state: render(stateTemplate, vars).slice(0, 128),
    instance: false,
  };

  const wantAgentTimer = run && (target.timestampWhenRunning || 'agent-start') === 'agent-start';
  const startSrc = wantAgentTimer && run.startedAt ? run.startedAt
    : cfg.timestampMode === 'process-start' ? hit.startedAt
      : cfg.timestampMode === 'daemon-start' ? daemonStart
        : null;
  if (startSrc) activity.timestamps = { start: startSrc * 1000 };

  const imageTarget = target.images || cfg.discord;
  const assets = {};
  if (imageTarget.largeImageKey) {
    assets.large_image = imageTarget.largeImageKey;
    // Discord ignores *_text without a matching image key.
    if (imageTarget.largeImageText) assets.large_text = render(imageTarget.largeImageText, vars);
  }
  if (imageTarget.smallImageKey) {
    assets.small_image = imageTarget.smallImageKey;
    if (imageTarget.smallImageText) assets.small_text = render(imageTarget.smallImageText, vars);
  }
  if (Object.keys(assets).length) activity.assets = assets;

  const buttons = (imageTarget.buttons || []).filter((b) => b && b.label && b.url).slice(0, 2);
  if (buttons.length) activity.buttons = buttons.map((b) => ({ label: b.label, url: b.url }));

  if (!activity.details) delete activity.details;
  if (!activity.state) delete activity.state;
  return activity;
}

function fingerprint(activity) {
  return JSON.stringify(activity ?? null);
}

function findConfigDir() {
  return path.dirname(CONFIG_PATH);
}

class Daemon {
  constructor() {
    this.cfg = loadConfig();
    this.daemonStart = Math.floor(Date.now() / 1000);
    this.rpc = null;
    this.lastSent = null;
    this.retryTimer = null;
    this.pollTimer = null;
    this.stopping = false;
    this.waitUntil = 0;
    this.agentCache = { at: 0, run: null };
    this.modelLogged = '';
  }

  start() {
    log(`antigravity-rpc starting (config: ${CONFIG_PATH})`);
    const app = effectiveAppId(this.cfg);
    if (!app.id) {
      log('discord.appId is empty and useSharedAppId is false → not connecting.');
    } else if (app.source === 'shared') {
      log(`Using the shared Discord application ID ${app.id} (set discord.appId to override).`);
    } else if (!/^\d{15,25}$/.test(app.id)) {
      log('discord.appId looks malformed (expected 15-25 digits).');
    }
    this.watchConfig();
    this.connect();
    this.tick();
    this.pollTimer = setInterval(() => this.tick(), this.cfg.pollIntervalMs);
  }

  watchConfig() {
    const dir = findConfigDir();
    const startWatch = () => {
      try {
        const watcher = fs.watch(dir, { persistent: false }, (_event, filename) => {
          if (filename && filename !== path.basename(CONFIG_PATH)) return;
          // Editors often fire several events per save; coalesce them.
          clearTimeout(this.reloadTimer);
          this.reloadTimer = setTimeout(() => this.reload('config file changed'), 150);
        });
        watcher.on('error', (err) => {
          log(`Config watcher failed (${err.message}); polling instead.`);
          try { watcher.close(); } catch { /* ignore */ }
          startWatchFile();
        });
      } catch (err) {
        debug('config watch unavailable:', err.message);
        startWatchFile();
      }
    };
    const startWatchFile = () => {
      fs.unwatchFile(CONFIG_PATH);
      fs.watchFile(CONFIG_PATH, { interval: 2000 }, () => this.reload('config file changed'));
    };
    startWatch();
  }

  reload(reason) {
    const previousAppId = effectiveAppId(this.cfg).id;
    try {
      this.cfg = loadConfig();
    } catch (err) {
      log(`Config reload failed: ${err.message}`);
      return;
    }
    log(`Reloaded config (${reason}).`);
    clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => this.tick(), this.cfg.pollIntervalMs);
    if (String(previousAppId) !== String(effectiveAppId(this.cfg).id)) {
      log('appId changed → reconnecting.');
      this.waitUntil = 0;
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
      this.shutdownRpc(true); // clear the old app's presence before switching
      this.lastSent = null;
      this.connect();
    } else {
      this.lastSent = null; // force a refresh with new texts
      this.tick();
    }
  }

  connect() {
    if (this.stopping) return;
    const app = effectiveAppId(this.cfg);
    if (!app.id) return;
    if (Date.now() < this.waitUntil) {
      this.scheduleReconnect(this.waitUntil - Date.now() + 500);
      return;
    }
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    this.shutdownRpc(false);
    const rpc = new DiscordIPC(app.id);
    this.rpc = rpc;
    this.lastSent = null;

    rpc.on('ready', (username) => {
      this.warnedNoSocket = false;
      log(`Connected to Discord IPC${username ? ` as ${username}` : ''}.`);
      this.tick();
    });
    rpc.on('error', (err) => {
      const noSocket = err.message.includes('no Discord IPC socket found');
      if (noSocket) {
        if (!this.warnedNoSocket) {
          this.warnedNoSocket = true;
          log('Waiting for the Discord desktop app (no IPC socket yet)…');
        }
        debug(err.message);
        return;
      }
      log(`RPC error: ${err.message}`);
      if (err.code === 4000 || err.message.includes('Invalid Client ID')) {
        this.waitUntil = Date.now() + 60000;
        log(`Fix discord.appId in ${CONFIG_PATH}; retrying in 60s.`);
        this.scheduleReconnect(60000);
      }
    });
    rpc.on('close', () => {
      if (this.stopping) return;
      this.scheduleReconnect();
    });
    rpc.connect();
  }

  scheduleReconnect(delayOverride) {
    if (this.retryTimer || this.stopping) return;
    const delay = delayOverride
      || Math.max(3000, Math.min(this.cfg.pollIntervalMs, 15000));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
  }

  shutdownRpc(clearActivity) {
    if (!this.rpc) return;
    const rpc = this.rpc;
    this.rpc = null;
    if (clearActivity && rpc.ready) {
      try { rpc.setActivity(null); } catch { /* ignore */ }
    }
    rpc.destroy();
  }

  // Keeps the last known agent state briefly, so a locked DB does not flicker presence.
  readAgentRun(hit) {
    const result = readAgentRun(this.cfg, hit);
    const now = Math.floor(Date.now() / 1000);
    if (result.ok) {
      this.agentCache = { at: now, run: result.run };
      return result.run;
    }
    const stale = Number(this.cfg.agent && this.cfg.agent.staleSeconds) || 300;
    if (this.agentCache && this.agentCache.run && now - this.agentCache.at <= stale) {
      return this.agentCache.run;
    }
    return null;
  }

  tick() {
    if (this.stopping) return;
    const hits = detectProcesses(this.cfg);
    const hit = hits[0] || null;
    const idleName = this.cfg.showWhenIdle ? this.cfg.priority[0] : undefined;
    const active = hit || (idleName
      ? { name: idleName, pid: process.pid, startedAt: null }
      : null);

    if (!active) {
      if (this.lastSent !== null) {
        debug('Antigravity not running → clearing presence');
        if (this.rpc && this.rpc.ready) this.rpc.setActivity(null);
        this.lastSent = null;
      }
      return;
    }

    const target = this.cfg.targets[active.name] || {};
    const ctx = { model: null, run: null };
    if (hit && hit.name === 'antigravity' && this.cfg.agent && this.cfg.agent.enabled) {
      ctx.model = readModelName(this.cfg);
      if (ctx.model && !ctx.model.name && ctx.model.canonical !== this.modelLogged) {
        this.modelLogged = ctx.model.canonical;
        const extra = ctx.model.canonical === ctx.model.raw ? '' : ` (selected as ${ctx.model.raw})`;
        log(`Unknown model ${ctx.model.canonical}${extra}; run "antigravity-rpc --map-model \\"<name>\\"" to display it.`);
      }
      ctx.run = this.readAgentRun(hit);
    }

    const activity = buildActivity(
      this.cfg,
      hit || { ...active, name: active.name },
      this.daemonStart,
      ctx,
    );
    if (!hit) {
      activity.details = target.idleDetails || activity.details;
      activity.state = target.idleState || activity.state;
    }

    // Discord rejects a completely empty activity object.
    if (!activity.details && !activity.state && !activity.assets) return;

    const fp = fingerprint(activity);
    if (fp === this.lastSent) return;

    if (!effectiveAppId(this.cfg).id) {
      debug('would set activity:', fp);
      return;
    }
    if (!this.rpc || !this.rpc.ready) {
      debug('RPC not ready yet, will retry');
      return;
    }
    if (this.rpc.setActivity(activity)) {
      this.lastSent = fp;
      log(`Presence → ${activity.details}${activity.state ? ' / ' + activity.state : ''}`);
    }
  }

  stop(exitCode = 0) {
    if (this.stopping) return;
    this.stopping = true;
    clearInterval(this.pollTimer);
    clearTimeout(this.retryTimer);
    // Give the final "clear presence" frame a chance to reach Discord.
    const finish = () => {
      if (this.rpc) this.rpc.destroy();
      log('Stopped.');
      process.exit(exitCode);
    };
    if (this.rpc && this.rpc.ready) {
      this.rpc.setActivity(null);
      setTimeout(finish, 200);
    } else {
      finish();
    }
  }
}

/* --------------------------------------------------------------------- CLI */

function printStatus() {
  const cfg = loadConfig();
  const hits = detectProcesses(cfg);
  console.log(`Config: ${CONFIG_PATH}`);
  const app = effectiveAppId(cfg);
  console.log(`appId: ${app.id ? `${app.id} (${app.source})` : '(none — presence disabled)'}`);
  console.log(`Discord IPC socket: ${findSocket() || '(none found)'}`);
  if (!hits.length) {
    console.log('Detected Antigravity processes: none');
  } else {
    console.log('Detected Antigravity processes:');
    for (const h of hits) {
      const started = h.startedAt ? new Date(h.startedAt * 1000).toISOString() : '?';
      console.log(`  - ${h.name} pid=${h.pid} started=${started}`);
      console.log(`    ${h.argv}`);
    }
  }
  const first = hits[0];
  if (first) {
    const ctx = { model: null, run: null };
    if (first.name === 'antigravity') {
      ctx.model = readModelName(cfg);
      const agent = readAgentRun(cfg, first);
      ctx.run = agent.run;
      const modelLabel = ctx.model
        ? (ctx.model.name || `${ctx.model.canonical} (unmapped — run: antigravity-rpc --map-model "<name>")`)
        : '(not found)';
      console.log(`Model: ${modelLabel}${ctx.model && ctx.model.raw !== ctx.model.canonical ? ` [selected as ${ctx.model.raw}]` : ''}`);
      console.log(`Agent state: ${ctx.run
        ? `working since ${ctx.run.startedAt ? new Date(ctx.run.startedAt * 1000).toLocaleString('sv-SE') : 'unknown'} (status=${ctx.run.status || '?'})`
        : 'idle'}`);
    }
    const act = buildActivity(cfg, first, Math.floor(Date.now() / 1000), ctx);
    console.log('Activity that would be sent:');
    console.log(JSON.stringify(act, null, 2));
  }
}

function mapModelToConfig(displayName) {
  const cfg = loadConfig();
  const model = readModelName(cfg);
  if (!model) {
    console.error(`No model id found in ${expandHome(cfg.agent.stateFile)}. Is Antigravity running?`);
    process.exit(1);
  }
  let rawCfg = {};
  try {
    rawCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error(`Cannot read ${CONFIG_PATH}: ${err.message}`);
      process.exit(1);
    }
  }
  rawCfg.agent = rawCfg.agent || {};
  rawCfg.agent.modelNames = rawCfg.agent.modelNames || {};

  // Exact id only: different families and thinking depths share canonical ids,
  // so a canonical fallback would show a wrong model.
  rawCfg.agent.modelNames[model.raw] = displayName;

  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(rawCfg, null, 2) + '\n');
  const alias = model.canonical !== model.raw ? ` (canonical ${model.canonical})` : '';
  console.log(`Mapped ${model.raw} -> ${displayName}${alias}`);
  console.log(`Written to ${CONFIG_PATH}; the daemon reloads automatically and Discord updates within ~5 s.`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Official slug + display name list straight from the bundled CLI.
function loadOfficialModels() {
  const cli = path.join(HOME, '.gemini', 'bin', 'agy');
  try {
    const out = execFileSync(cli, ['models'], {
      encoding: 'utf8',
      timeout: 30000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.split('\n')
      .map((line) => line.split('\t'))
      .filter((parts) => parts.length >= 2 && parts[0].trim())
      .map(([slug, name]) => ({ slug: slug.trim(), name: name.trim() }));
  } catch {
    return [];
  }
}

async function learnMode() {
  const models = loadOfficialModels();
  if (models.length) {
    console.log(`Loaded ${models.length} official model names from \`agy models\`.`);
  } else {
    console.log('Could not load the official model list; type names manually.');
  }
  console.log('Switch models in Antigravity. Each new model is asked once. Ctrl+C to finish.\n');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q) => new Promise((resolve) => rl.question(q, resolve));

  let lastRaw = null;
  for (;;) {
    const model = readModelName(loadConfig());
    if (model && model.raw !== lastRaw) {
      lastRaw = model.raw;
      if (model.name) {
        console.log(`✓ ${model.raw} -> ${model.name}`);
      } else {
        const alias = model.canonical !== model.raw ? ` (canonical ${model.canonical})` : '';
        console.log(`\nNew model selected: ${model.raw}${alias}`);
        models.forEach((m, i) => console.log(`  ${String(i + 1).padStart(2)}. ${m.name}  [${m.slug}]`));
        const answer = (await ask('Number, name, or empty to skip: ')).trim();
        if (answer) {
          const index = Number(answer);
          const name = Number.isInteger(index) && index >= 1 && index <= models.length
            ? models[index - 1].name
            : answer;
          mapModelToConfig(name);
        }
      }
    }
    await sleep(1000);
  }
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--learn')) {
    learnMode().catch((err) => {
      console.error(err && err.message ? err.message : err);
      process.exit(1);
    });
    return;
  }
  const mapArg = args.find((a) => a === '--map-model' || a.startsWith('--map-model='));
  if (mapArg) {
    const name = mapArg.includes('=') ? mapArg.split('=').slice(1).join('=') : args[args.indexOf(mapArg) + 1];
    if (!name) {
      console.error('Usage: antigravity-rpc --map-model "<nimi jonka Antigravity näyttää>"');
      process.exit(2);
    }
    mapModelToConfig(name);
    return;
  }
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`antigravity-rpc — Discord Rich Presence for Antigravity

Usage:
  antigravity-rpc                        run the daemon (normally via systemd)
  antigravity-rpc --status               print detection + the activity payload
  antigravity-rpc --map-model "<nimi>"   map the currently selected model id to a name
  antigravity-rpc --learn                capture models interactively (switch each once)
  antigravity-rpc --verbose              run with debug logging

Config: ${CONFIG_PATH}
Doc:    ${path.join(HOME, '.local/share/antigravity-rpc/README.md')}`);
    return;
  }
  if (args.includes('--status')) {
    printStatus();
    return;
  }
  const daemon = new Daemon();
  process.on('SIGINT', () => daemon.stop());
  process.on('SIGTERM', () => daemon.stop());
  process.on('uncaughtException', (err) => {
    log('Uncaught exception:', err && err.stack ? err.stack : err);
    daemon.stop(1);
  });
  daemon.start();
}

main();
