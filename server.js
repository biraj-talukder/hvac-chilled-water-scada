require("dotenv").config();

const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const { OPCUAClient, AttributeIds, DataType, MessageSecurityMode, SecurityPolicy } = require('node-opcua');
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const ExcelJS = require('exceljs');
const bcrypt = require('bcryptjs');
const session = require('express-session');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ noServer: true });

const SESSION_SECRET = process.env.SESSION_SECRET;

if (!SESSION_SECRET) {
  throw new Error(
    '[SECURITY] SESSION_SECRET is missing. Add it to your .env file.'
  );
}

const sessionParser = session({
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 8 * 60 * 60 * 1000
  }
});

app.use(express.json());
app.use(sessionParser);

// Pages that need a signed-in user are only SENT to one. The static handler used to hand index.html to anyone,
// and the browser only discovered it had to leave once its own script asked /auth/me - so the dashboard was
// visible for a moment before the login page replaced it. Deciding on the server removes the flash entirely.
// (no-store keeps the browser's back/forward cache from replaying a dashboard after sign-out.)
const PUBLIC_DIR = path.resolve('public');
function pageGuard(file, permission) {
  return (req, res) => {
    const user = syncSessionUser(req);
    res.set('Cache-Control', 'no-store');
    if (!user) return res.redirect(302, '/login.html');
    if (permission && (user.mustChangePassword || !ROLE_PERMISSIONS[user.role]?.has(permission))) return res.redirect(302, '/');
    res.sendFile(path.join(PUBLIC_DIR, file));
  };
}
app.get(['/', '/index.html'], pageGuard('index.html'));
app.get('/user-management.html', pageGuard('user-management.html', 'user_management'));
// The reverse flash: someone who is already signed in should not see the login form at all.
app.get('/login.html', (req, res, next) => {
  if (syncSessionUser(req)) { res.set('Cache-Control', 'no-store'); return res.redirect(302, '/'); }
  next();
});
// ============================================================
// BROWSER LIBRARIES, SERVED LOCALLY
// ------------------------------------------------------------
// The dashboard used to load Tailwind, Chart.js and Lucide from public CDNs, so a plant network without internet
// access got an unstyled page with no charts or icons. Tailwind is now a pre-built /tailwind.css (see
// tailwind.config.js and "npm run build:css"); the other two are served straight out of node_modules, which keeps
// their version pinned by package-lock.json:   npm install --save-exact chart.js lucide
// The first candidate file that exists wins, so a file rename between library versions does not break the page.
const VENDOR_FILES = {
  '/vendor/chart.umd.js': { pkg: 'chart.js', candidates: ['dist/chart.umd.js', 'dist/chart.umd.min.js'] },
  '/vendor/lucide.min.js': { pkg: 'lucide', candidates: ['dist/umd/lucide.min.js', 'dist/umd/lucide.js'] }
};
for (const [url, { pkg, candidates }] of Object.entries(VENDOR_FILES)) {
  const root = path.resolve('node_modules', pkg);
  const file = candidates.map(c => path.join(root, c)).find(f => fs.existsSync(f));
  if (file) app.get(url, (req, res) => res.sendFile(file, { maxAge: '1d' }));
  else console.warn(`[VENDOR] ${pkg} not found in node_modules - the dashboard will be broken. Run: npm install --save-exact ${pkg}`);
}
if (!fs.existsSync(path.join(PUBLIC_DIR, 'tailwind.css'))) {
  console.warn('[VENDOR] public/tailwind.css is missing - pages will be unstyled. Run: npm run build:css');
}
app.use(express.static('public', { index: false }));   // index:false - "/" is answered by the guard above

// ============================================================
// HISTORY / TRENDING LAYER
// ------------------------------------------------------------
// Two tables:
//   events  - edge-triggered (state changes only). Covers alarms,
//             faults, run/stop transitions, mode/manual-select
//             changes. This is the "what happened at 2:47am" log.
//   trend   - periodic-ish analog history for charting over time
//             ranges the live dashboard doesn't keep (it only
//             holds the last MAX_DATA_POINTS in memory client-side).
//             Deadband-filtered: a new row is only written when the
//             value has moved enough to matter, not on every OPC UA
//             publish tick, or the DB would grow unmanageably fast
//             and the trend chart would be dominated by noise.
// ============================================================

const DB_PATH = process.env.HISTORY_DB_PATH || path.join(__dirname, 'history.db');
const historyDb = new Database(DB_PATH);
historyDb.pragma('journal_mode = WAL'); // avoid blocking reads while the OPC UA subscription writes

// Root-level, persistent .xlsx file that mirrors history.db. This is the
// file meant to survive after the app or the machine is closed - it lives
// on disk independent of the server process and can be opened directly in
// Excel at any time, no server request required. Defaults to the project
// root; override with LIVE_HISTORY_XLSX_PATH to point it anywhere else
// (a mapped drive, a synced folder, etc).
const LIVE_XLSX_PATH = process.env.LIVE_HISTORY_XLSX_PATH || path.join(__dirname, 'HVAC_Plant01_History_Live.xlsx');
const LIVE_XLSX_SYNC_INTERVAL_MS = 30_000; // see syncLiveWorkbook() for why 30s
const LIVE_XLSX_WINDOW_DAYS = Number(process.env.LIVE_XLSX_WINDOW_DAYS) || 60;   // the live file only mirrors the last N days (the full retained history stays in history.db / the on-demand export)

historyDb.exec(`
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    tag TEXT NOT NULL,
    old_value TEXT,
    new_value TEXT,
    severity TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
  CREATE INDEX IF NOT EXISTS idx_events_tag ON events(tag);

  CREATE TABLE IF NOT EXISTS trend (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    tag TEXT NOT NULL,
    value REAL NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_trend_tag_ts ON trend(tag, ts);
  CREATE INDEX IF NOT EXISTS idx_trend_ts ON trend(ts);   -- lets the retention prune find old rows without a full scan
`);

// ------------------------------------------------------------
// RETENTION
// trend rows older than TREND_RETENTION_DAYS and events older than EVENT_RETENTION_DAYS are deleted so history.db
// stops growing without limit. Runs 10 s after start, then every 6 h, in small batches so the OPC UA subscription
// is never blocked for long. SQLite reuses the freed pages, so the file size levels off instead of growing; it does
// not shrink on its own. (audit_log is not pruned - it is the security record.)
// ------------------------------------------------------------
const DAY_MS = 86_400_000;
const TREND_RETENTION_DAYS = Number(process.env.TREND_RETENTION_DAYS) || 90;
const EVENT_RETENTION_DAYS = Number(process.env.EVENT_RETENTION_DAYS) || 180;
const PRUNE_INTERVAL_MS = 6 * 3600_000;
const PRUNE_BATCH = 20_000;
let pruning = false;

async function pruneTable(table, cutoffTs) {
  const stmt = historyDb.prepare(`DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} WHERE ts < ? LIMIT ${PRUNE_BATCH})`);
  let total = 0, n;
  do {
    n = stmt.run(cutoffTs).changes;
    total += n;
    if (n === PRUNE_BATCH) await new Promise(resolve => setImmediate(resolve));   // let other work run between batches
  } while (n === PRUNE_BATCH);
  return total;
}

async function pruneHistory() {
  if (pruning) return;
  pruning = true;
  try {
    const now = Date.now();
    const trendDeleted = await pruneTable('trend', now - TREND_RETENTION_DAYS * DAY_MS);
    const eventsDeleted = await pruneTable('events', now - EVENT_RETENTION_DAYS * DAY_MS);
    if (trendDeleted || eventsDeleted) {
      historyDb.pragma('wal_checkpoint(TRUNCATE)');   // also keeps the -wal file small
      console.log(`[HISTORY] Retention: removed ${trendDeleted} trend rows (> ${TREND_RETENTION_DAYS} d) and ${eventsDeleted} events (> ${EVENT_RETENTION_DAYS} d)`);
    }
  } catch (err) {
    console.error('[HISTORY] Retention prune failed:', err.message);
  } finally {
    pruning = false;
  }
}
setTimeout(pruneHistory, 10_000);
setInterval(pruneHistory, PRUNE_INTERVAL_MS);


// ============================================================
// AUTHENTICATION / ROLE-BASED ACCESS CONTROL
// ============================================================

historyDb.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('developer', 'admin', 'engineer', 'operator', 'viewer')),
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    last_login INTEGER,
    email TEXT,
    must_change_password INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    username TEXT,
    role TEXT,
    action TEXT NOT NULL,
    tag TEXT,
    value TEXT,
    ip TEXT
  );

  -- A "forgot password" request left by someone at the login screen. Purely
  -- an in-app notification queue - no email is ever sent. A developer (any
  -- requester) or an admin (requesters below admin) sees pending rows via
  -- GET /auth/pending-resets and resolves one by issuing a temporary
  -- password through POST /api/users/:id/reset-password (or dismisses it).
  -- One pending row per username.
  CREATE TABLE IF NOT EXISTS password_reset_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    email TEXT NOT NULL,
    requested_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'resolved')),
    resolved_by TEXT,
    resolved_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_reset_requests_status ON password_reset_requests(status);
`);

// Backward-compatible migrations for databases created by earlier RBAC versions.
const userColumns = historyDb.prepare(`PRAGMA table_info(users)`).all().map(c => c.name);
const userSchema = historyDb.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'`).get()?.sql || '';
if (!userColumns.includes('is_active')) {
  historyDb.exec(`ALTER TABLE users ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1`);
}
if (!userColumns.includes('email')) {
  historyDb.exec(`ALTER TABLE users ADD COLUMN email TEXT`);
}
if (!userColumns.includes('must_change_password')) {
  historyDb.exec(`ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0`);
}
if (!userSchema.includes('developer') || !userSchema.includes('viewer')) {
  historyDb.exec(`
    BEGIN;
    CREATE TABLE users_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('developer', 'admin', 'engineer', 'operator', 'viewer')),
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      last_login INTEGER,
      email TEXT,
      must_change_password INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO users_new (id, username, password_hash, role, is_active, created_at, last_login, email, must_change_password)
      SELECT id, username, password_hash, role,
             COALESCE(is_active, 1), created_at, last_login,
             email, COALESCE(must_change_password, 0)
      FROM users;
    DROP TABLE users;
    ALTER TABLE users_new RENAME TO users;
    COMMIT;
  `);
}

const ROLE_LEVEL = {
  viewer: 10,
  operator: 20,
  engineer: 30,
  admin: 40,
  developer: 50
};

const ROLE_PERMISSIONS = {
  // password_reset = receives "forgot password" requests and can issue temporary passwords. Having the permission is
  // not enough on its own: canResetPasswordFor() below limits admins to roles below admin.
  developer: new Set(['graphic', 'telemetry', 'history', 'diagnostic', 'control', 'setpoints', 'manual', 'protection', 'user_management', 'password_reset']),
  admin: new Set(['graphic', 'telemetry', 'history', 'diagnostic', 'control', 'setpoints', 'manual', 'protection', 'user_management', 'password_reset']),
  engineer: new Set(['graphic', 'telemetry', 'history', 'control', 'setpoints', 'manual', 'protection']),
  operator: new Set(['graphic', 'control', 'manual']),
  // Read-only: can look at the plant, its trends and history. No control,
  // no setpoints, no diagnostic (PID internals / raw timers). Also has no
  // entry in ROLE_WRITE_TAGS below, so every write is refused server-side.
  viewer: new Set(['graphic', 'telemetry', 'history'])
};

const ROLE_WRITE_TAGS = {
  developer: null,
  admin: null,
  engineer: new Set([
    'PlantEnable', 'PlantStop', 'EStop_Active', 'EStop_Reset',
    'ManualChillerSelect', 'ManualCh1_Select', 'ManualCh2_Select',
    'ChwSupply_SP', 'CwSupply_SP', 'DiffPress_SP', 'BuildingLoad_kW',
    'Ch1_ProtectionReset', 'Ch2_ProtectionReset', 'OccupiedMode',
    'MakeupValveFault', 'BasinIntakeAuto', 'BasinIntakeManualOpen',
    'BasinDrainOpen', 'BasinDrainRate_pctps',
    'EvapRateMultiplier', 'OutdoorWetBulb'
  ]),
  operator: new Set([
    'PlantEnable', 'PlantStop', 'EStop_Active', 'EStop_Reset',
    'ManualChillerSelect', 'ManualCh1_Select', 'ManualCh2_Select',
    'OccupiedMode', 'BasinIntakeAuto', 'BasinIntakeManualOpen'
  ]),
  viewer: new Set()   // read-only: may not write any tag
};

// The session cookie caches {id, username, role} from login time and lives
// for 8 hours. Re-read the account on every request so that deactivating,
// deleting or re-roling a user takes effect immediately instead of when
// their session eventually expires. One indexed SQLite lookup per request.
function getLiveUser(id) {
  return historyDb.prepare(`SELECT id, username, role, is_active, must_change_password FROM users WHERE id = ?`).get(id);
}

// Presence: when each account last made an authenticated request (in memory, resets when the gateway restarts).
// "Online" = an open dashboard WebSocket, or activity within PRESENCE_ONLINE_MS. A logout clears the entry.
const presenceSeen = new Map();
const PRESENCE_ONLINE_MS = 2 * 60 * 1000;

function userHasOpenSocket(userId) {
  for (const c of wss.clients) {
    if (c.readyState === WebSocket.OPEN && c.user && c.user.id === userId) return true;
  }
  return false;
}

function syncSessionUser(req) {
  const sessionUser = req.session?.user;
  if (!sessionUser) return null;

  const live = getLiveUser(sessionUser.id);
  if (!live || !live.is_active) {
    req.session.destroy(() => {});
    return null;
  }
  if (live.role !== sessionUser.role || live.username !== sessionUser.username) {
    sessionUser.role = live.role;
    sessionUser.username = live.username;
  }
  // Kept in sync every request so a temp password issued mid-session (or
  // a change-password call from this same session) takes effect immediately
  // rather than waiting for the next login.
  sessionUser.mustChangePassword = Boolean(live.must_change_password);
  presenceSeen.set(sessionUser.id, Date.now());
  return sessionUser;
}

// Close any open dashboard WebSockets belonging to this user (account
// deactivated / removed / role changed). The browser reconnects, and the
// fresh session check decides what it may see.
function kickUserSockets(userId, reason) {
  wss.clients.forEach(c => {
    if (c.user && c.user.id === userId) {
      try { c.close(4401, reason); } catch (_) {}
    }
  });
}

// A distinct HTTP status (not 401/403) so the frontend can tell "you're not
// logged in" and "you're not allowed" apart from "you're logged in but must
// change your temporary password first" - the last one should pop the
// change-password screen, not bounce back to the login page.
const PASSWORD_CHANGE_REQUIRED_STATUS = 428;

function requireAuth(req, res, next) {
  const user = syncSessionUser(req);
  if (!user) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  if (user.mustChangePassword) {
    return res.status(PASSWORD_CHANGE_REQUIRED_STATUS).json({ error: 'Password change required', mustChangePassword: true });
  }
  next();
}

function requirePermission(permission) {
  return (req, res, next) => {
    const user = syncSessionUser(req);
    if (!user) return res.status(401).json({ error: 'Authentication required' });
    if (user.mustChangePassword) {
      return res.status(PASSWORD_CHANGE_REQUIRED_STATUS).json({ error: 'Password change required', mustChangePassword: true });
    }

    if (!ROLE_PERMISSIONS[user.role]?.has(permission)) {
      return res.status(403).json({ error: 'Access denied' });
    }
    next();
  };
}

function canWriteTag(role, tagName) {
  const allowed = ROLE_WRITE_TAGS[role];
  return allowed === null || Boolean(allowed?.has(tagName));
}

function writeAudit({ user, action, tag = null, value = null, ip = null }) {
  historyDb.prepare(`
    INSERT INTO audit_log (ts, username, role, action, tag, value, ip)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    Date.now(),
    user?.username || null,
    user?.role || null,
    action,
    tag,
    value === null ? null : JSON.stringify(value),
    ip
  );
}

function getUserById(id) {
  return historyDb.prepare(`
    SELECT id, username, role, is_active, created_at, last_login
    FROM users WHERE id = ?
  `).get(id);
}

function countActiveRole(role) {
  return historyDb.prepare(`SELECT COUNT(*) AS count FROM users WHERE role = ? AND is_active = 1`).get(role).count;
}

function canManageUser(actor, target) {
  if (!actor || !target) return false;
  if (actor.role === 'developer') return true;
  if (actor.role === 'admin') return ROLE_LEVEL[target.role] < ROLE_LEVEL.admin;
  return false;
}

// Who may issue a temporary password to whom: developers -> anyone (other than themselves, checked at the
// endpoint); admins -> engineer / operator / viewer only, never another admin or a developer. Requests from
// accounts an actor may not reset are invisible to that actor, so they never appear in the admin's list,
// badge count or user table.
function canResetPasswordFor(actor, target) {
  return Boolean(actor && target && ROLE_PERMISSIONS[actor.role]?.has('password_reset') && canManageUser(actor, target));
}

function requireUserManagement(req, res, next) {
  const role = req.session?.user?.role;
  if (!['developer', 'admin'].includes(role)) {
    return res.status(403).json({ error: 'User-management permission required' });
  }
  next();
}

function targetActionAllowed(actor, target, action) {
  if (!canManageUser(actor, target)) return false;
  if (actor.role === 'admin' && target.role === 'admin') return false;
  if (action === 'delete' && actor.role !== 'developer') return false;
  return true;
}

// ------------------------------------------------------------------
// Login throttling. Keyed by username+address together (not either alone):
// address-only would let one shared/office IP lock out every legitimate
// user behind it; username-only would let an attacker lock out a real
// operator on purpose just by failing their username from anywhere. Tied
// to a real account+address pair, an attacker guessing passwords still
// gets stopped, and a genuine user mistyping their own password from
// their own machine is the only one who can trip their own limit.
// ------------------------------------------------------------------
const LOGIN_ATTEMPT_MAX = Number(process.env.LOGIN_ATTEMPT_MAX) || 5;
const LOGIN_ATTEMPT_WINDOW_MS = Number(process.env.LOGIN_ATTEMPT_WINDOW_MS) || 15 * 60 * 1000;
const LOGIN_LOCKOUT_MS = Number(process.env.LOGIN_LOCKOUT_MS) || 15 * 60 * 1000;
const loginAttempts = new Map();   // "username|address" -> timestamps of recent failures

function loginKey(username, ip) {
  return `${username.toLowerCase()}|${ip}`;
}

// Returns the lockout's remaining seconds if this key is currently locked
// out, or 0 if it is free to try. Does not itself record an attempt -
// call recordLoginFailure() separately once the password check fails.
function loginLockedOutSeconds(key) {
  const now = Date.now();
  const recent = (loginAttempts.get(key) || []).filter(t => now - t < LOGIN_ATTEMPT_WINDOW_MS);
  loginAttempts.set(key, recent);
  if (recent.length < LOGIN_ATTEMPT_MAX) return 0;
  // Locked out starting from the attempt that tipped it over the limit,
  // not from "now" - so the lockout has a fixed end time rather than
  // sliding forward on every subsequent try while it is in effect.
  const tippingPoint = recent[recent.length - LOGIN_ATTEMPT_MAX];
  const remaining = LOGIN_LOCKOUT_MS - (now - tippingPoint);
  return remaining > 0 ? Math.ceil(remaining / 1000) : 0;
}

function recordLoginFailure(key) {
  const now = Date.now();
  const recent = (loginAttempts.get(key) || []).filter(t => now - t < LOGIN_ATTEMPT_WINDOW_MS);
  recent.push(now);
  loginAttempts.set(key, recent);
  if (loginAttempts.size > 5000) {   // housekeeping so the map cannot grow without bound
    for (const [k, v] of loginAttempts) if (!v.some(t => now - t < LOGIN_ATTEMPT_WINDOW_MS)) loginAttempts.delete(k);
  }
}

function clearLoginFailures(key) {
  loginAttempts.delete(key);
}

app.post('/auth/login', async (req, res) => {
  try {
    const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';

    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password are required' });
    }

    const key = loginKey(username, req.ip);
    const lockedSeconds = loginLockedOutSeconds(key);
    if (lockedSeconds > 0) {
      writeAudit({ user: null, action: 'LOGIN_RATE_LIMITED', value: { username }, ip: req.ip });
      const minutes = Math.ceil(lockedSeconds / 60);
      return res.status(429).json({ error: `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.` });
    }

    const user = historyDb.prepare(`
      SELECT id, username, password_hash, role, is_active, must_change_password, last_login
      FROM users
      WHERE username = ?
    `).get(username);

    if (!user || !user.is_active || !(await bcrypt.compare(password, user.password_hash))) {
      recordLoginFailure(key);
      writeAudit({ user: null, action: 'LOGIN_FAILED', value: { username }, ip: req.ip });
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    clearLoginFailures(key);

    req.session.regenerate(err => {
      if (err) return res.status(500).json({ error: 'Login failed' });

      req.session.user = {
        id: user.id,
        username: user.username,
        role: user.role,
        mustChangePassword: Boolean(user.must_change_password)
      };
      req.session.signedInAt = Date.now();
      req.session.previousLogin = user.last_login || null;   // shown in My Account as "Last sign-in"

      req.session.save(saveErr => {
        if (saveErr) return res.status(500).json({ error: 'Login failed' });

        historyDb.prepare('UPDATE users SET last_login = ? WHERE id = ?')
          .run(Date.now(), user.id);

        writeAudit({ user: req.session.user, action: 'LOGIN', ip: req.ip });

        res.json({ authenticated: true, user: req.session.user });
      });
    });
  } catch (err) {
    console.error('[AUTH] Login error:', err.message);
    res.status(500).json({ error: 'Login failed' });
  }
});

app.post('/auth/logout', (req, res) => {
  const user = req.session?.user;
  if (user) { writeAudit({ user, action: 'LOGOUT', ip: req.ip }); presenceSeen.delete(user.id); }

  req.session.destroy(err => {
    if (err) return res.status(500).json({ error: 'Logout failed' });
    res.clearCookie('connect.sid');
    res.json({ success: true });
  });
});

app.get('/auth/me', (req, res) => {
  const user = syncSessionUser(req);
  if (!user) return res.status(401).json({ authenticated: false });
  const row = historyDb.prepare('SELECT created_at FROM users WHERE id = ?').get(user.id);
  const expires = req.session.cookie && req.session.cookie.expires ? new Date(req.session.cookie.expires).getTime() : null;
  res.json({
    authenticated: true,
    user,
    permissions: Array.from(ROLE_PERMISSIONS[user.role] || []),
    account: { createdAt: row ? row.created_at : null, previousLogin: req.session.previousLogin || null },
    // Durations, not clock times: the browser's clock may differ from this machine's, a "how long" cannot.
    session: {
      signedInAgoMs: req.session.signedInAt ? Date.now() - req.session.signedInAt : null,
      expiresInMs: expires ? Math.max(0, expires - Date.now()) : null
    }
  });
});

// ============================================================
// USER MANAGEMENT API
// ============================================================

app.get('/api/users', requireAuth, requireUserManagement, (req, res) => {
  const users = historyDb.prepare(`
    SELECT id, username, role, is_active, created_at, last_login
    FROM users ORDER BY id ASC
  `).all();
  // Flag pending reset requests - but only for accounts this person is allowed to reset.
  const nowMs = Date.now();
  users.forEach(u => {
    const seen = presenceSeen.get(u.id) || null;
    u.online = Boolean(u.is_active) && (userHasOpenSocket(u.id) || (seen !== null && nowMs - seen < PRESENCE_ONLINE_MS));
    u.last_seen = seen;
  });
  const actor = req.session.user;
  if (ROLE_PERMISSIONS[actor.role]?.has('password_reset')) {
    const pending = new Set(historyDb.prepare(`SELECT DISTINCT username FROM password_reset_requests WHERE status = 'pending'`).all().map(r => r.username));
    users.forEach(u => { u.reset_requested = pending.has(u.username) && canResetPasswordFor(actor, u); });
  }
  res.json({ users });
});

app.post('/api/users', requireAuth, requireUserManagement, async (req, res) => {
  const actor = req.session.user;
  const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const role = typeof req.body.role === 'string' ? req.body.role : '';

  if (!username || password.length < 8 || !Object.hasOwn(ROLE_LEVEL, role)) {
    return res.status(400).json({ error: 'Username, password (8+ chars), and valid role are required' });
  }
  if (actor.role === 'admin' && role === 'developer') {
    return res.status(403).json({ error: 'Admins cannot create developer accounts' });
  }

  try {
    const hash = await bcrypt.hash(password, 12);
    const result = historyDb.prepare(`
      INSERT INTO users (username, password_hash, role, is_active, created_at)
      VALUES (?, ?, ?, 1, ?)
    `).run(username, hash, role, Date.now());
    writeAudit({ user: actor, action: 'USER_CREATED', value: { userId: result.lastInsertRowid, username, role }, ip: req.ip });
    res.status(201).json({ success: true, user: getUserById(result.lastInsertRowid) });
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) return res.status(409).json({ error: 'Username already exists' });
    console.error('[USER CREATE]', err.message);
    res.status(500).json({ error: 'Could not create user' });
  }
});

app.patch('/api/users/:id', requireAuth, requireUserManagement, async (req, res) => {
  const actor = req.session.user;
  const target = getUserById(req.params.id);
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (target.id === actor.id) return res.status(400).json({ error: 'You cannot change your own role or status' });
  if (!targetActionAllowed(actor, target, 'update')) return res.status(403).json({ error: 'You cannot modify this user' });

  const nextRole = req.body.role;
  const nextActive = req.body.is_active;
  if (nextActive !== undefined && typeof nextActive !== 'boolean') {
    return res.status(400).json({ error: 'is_active must be true or false' });
  }
  if (nextRole !== undefined && !Object.hasOwn(ROLE_LEVEL, nextRole)) {
    return res.status(400).json({ error: 'Invalid role' });
  }
  if (actor.role === 'admin' && nextRole === 'developer') {
    return res.status(403).json({ error: 'Admins cannot promote users to developer' });
  }
  // The last ACTIVE developer must stay a developer and stay active, otherwise
  // nobody is left who can manage admins. Demotion needs the same protection
  // as deactivation. (An already-inactive developer is not the one being protected.)
  const demoting = target.role === 'developer' && nextRole !== undefined && nextRole !== 'developer';
  const deactivating = nextActive === false;
  if (target.role === 'developer' && target.is_active && (demoting || deactivating) && countActiveRole('developer') <= 1) {
    return res.status(400).json({ error: 'Cannot demote or deactivate the last active developer' });
  }
  if (target.role === 'admin' && actor.role === 'admin') {
    return res.status(403).json({ error: 'Admins cannot modify administrators' });
  }

  const updatedRole = nextRole ?? target.role;
  const updatedActive = nextActive === undefined ? target.is_active : (nextActive ? 1 : 0);
  historyDb.prepare(`UPDATE users SET role = ?, is_active = ? WHERE id = ?`).run(updatedRole, updatedActive, target.id);
  writeAudit({ user: actor, action: 'USER_UPDATED', value: { targetId: target.id, username: target.username, role: updatedRole, is_active: updatedActive }, ip: req.ip });
  if (updatedActive === 0 || updatedRole !== target.role) kickUserSockets(target.id, 'Account changed');
  res.json({ success: true, user: getUserById(target.id) });
});

app.delete('/api/users/:id', requireAuth, requireUserManagement, (req, res) => {
  const actor = req.session.user;
  if (actor.role !== 'developer') return res.status(403).json({ error: 'Only developers can permanently remove users' });
  const target = getUserById(req.params.id);
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (target.id === actor.id) return res.status(400).json({ error: 'You cannot remove your own account' });
  if (target.role === 'developer' && target.is_active && countActiveRole('developer') <= 1) return res.status(400).json({ error: 'Cannot remove the last active developer' });

  historyDb.prepare(`DELETE FROM users WHERE id = ?`).run(target.id);
  kickUserSockets(target.id, 'Account removed');
  writeAudit({ user: actor, action: 'USER_DELETED', value: { targetId: target.id, username: target.username, role: target.role }, ip: req.ip });
  res.json({ success: true });
});

// ============================================================
// PASSWORD RESET (in-app notification, no email is sent)
// ------------------------------------------------------------
// Flow: someone at the login screen who forgot their password submits
// their username + email -> a row lands in password_reset_requests ->
// every developer - and every admin, for requesters below admin - sees a
// badge/count on the dashboard (it refreshes on its own) -> one of them
// checks the request is genuine and issues a one-time temporary password
// -> the account is
// flagged must_change_password so the very next successful login is
// forced through POST /auth/change-password before a real session
// is granted.
// ============================================================

function generateTempPassword() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%&*?';
  const bytes = crypto.randomBytes(16);
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += chars[bytes[i] % chars.length];
  return out;
}

// The endpoint is public, so throttle it per client address. Without this a script
// could bury the developers' notification list. Limits can be tuned via env vars.
// Kept modest since the only cost of a request is one row in the notification
// queue (no password guessing happens here) - legitimate use is essentially
// always a single submission.
const RESET_RATE_MAX = Number(process.env.RESET_RATE_MAX) || 5;
const RESET_RATE_WINDOW_MS = Number(process.env.RESET_RATE_WINDOW_MS) || 15 * 60 * 1000;
const resetAttempts = new Map();   // client address -> timestamps of recent attempts

function resetRateLimited(key) {
  const now = Date.now();
  const recent = (resetAttempts.get(key) || []).filter(t => now - t < RESET_RATE_WINDOW_MS);
  if (recent.length >= RESET_RATE_MAX) { resetAttempts.set(key, recent); return true; }
  recent.push(now);
  resetAttempts.set(key, recent);
  if (resetAttempts.size > 1000) {   // housekeeping so the map cannot grow without bound
    for (const [k, v] of resetAttempts) if (!v.some(t => now - t < RESET_RATE_WINDOW_MS)) resetAttempts.delete(k);
  }
  return false;
}

// Public - no auth. Anyone can reach this from the login screen, which is
// the point: they are, by definition, locked out and cannot authenticate.
app.post('/auth/request-reset', (req, res) => {
  if (resetRateLimited(req.ip)) {
    return res.status(429).json({ error: 'Too many requests. Please wait a few minutes and try again.' });
  }

  const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
  const email = typeof req.body.email === 'string' ? req.body.email.trim() : '';
  const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  if (!username || !email || email.length > 254 || !emailPattern.test(email)) {
    return res.status(400).json({ error: 'A valid username and email are required' });
  }

  // Login is case-sensitive, but someone who forgot their password may not remember the
  // capitalisation either - match loosely here (exact match preferred) so the request
  // reaches the developer instead of silently going nowhere.
  const target = historyDb.prepare(`
    SELECT id, username, role, is_active FROM users
    WHERE username = ? COLLATE NOCASE
    ORDER BY (username = ?) DESC LIMIT 1
  `).get(username, username);

  // Developers are excluded from this flow by design - handled with its own message
  // rather than pretending the request succeeded. Everything else responds identically
  // whether or not the username exists, so this endpoint cannot be used to probe
  // which usernames are registered.
  if (target && target.role === 'developer') {
    return res.status(400).json({ error: 'Developer accounts cannot be reset through this form. Contact another developer directly.' });
  }

  if (target && target.is_active) {
    // One open request per user: a repeat click refreshes it instead of stacking duplicates.
    const open = historyDb.prepare(`SELECT id FROM password_reset_requests WHERE username = ? AND status = 'pending'`).get(target.username);
    if (open) {
      historyDb.prepare(`UPDATE password_reset_requests SET email = ?, requested_at = ? WHERE id = ?`).run(email, Date.now(), open.id);
    } else {
      historyDb.prepare(`
        INSERT INTO password_reset_requests (username, email, requested_at, status)
        VALUES (?, ?, ?, 'pending')
      `).run(target.username, email, Date.now());
    }
    writeAudit({ user: null, action: 'PASSWORD_RESET_REQUESTED', value: { username: target.username, email }, ip: req.ip });
  }

  // Say who was really notified. Requests from engineers / operators / viewers reach developers AND admins;
  // an admin's own request reaches developers only. Everything else (unknown or deactivated usernames)
  // gets the wording for lower roles, so the only accounts this text singles out are active admins - and
  // developers, which the form already refuses by name.
  const notified = target && target.is_active && target.role === 'admin' ? 'A developer' : 'A developer or administrator';
  res.json({ success: true, message: `Request sent. ${notified} has been notified — please wait for a response.` });
});

// Developers see every request; admins see only requests from roles below admin (requests from other admins
// go to developers). Used for the badge in the dashboard header and the panel behind it. user_id lets the
// browser act on the exact account without a second lookup by name.
app.get('/auth/pending-resets', requirePermission('password_reset'), (req, res) => {
  const actor = req.session.user;
  const requests = historyDb.prepare(`
    SELECT r.id, u.id AS user_id, u.username, u.role, r.email, r.requested_at
    FROM password_reset_requests r
    JOIN users u ON u.username = r.username
    WHERE r.status = 'pending' AND u.is_active = 1
    ORDER BY r.requested_at ASC
  `).all().filter(r => canResetPasswordFor(actor, r));
  res.json({ requests, count: requests.length });
});

// Someone with reset authority over the requester decides the request is not genuine (or no longer needed):
// close it without touching the account. Audited like every other reset action.
app.post('/auth/pending-resets/:id/dismiss', requirePermission('password_reset'), (req, res) => {
  const actor = req.session.user;
  const row = historyDb.prepare(`SELECT id, username FROM password_reset_requests WHERE id = ? AND status = 'pending'`).get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Request not found or already handled' });
  // An admin may not touch a request from an admin or developer. A request whose account has since been
  // deleted has nobody to check against, so only a developer may clear it.
  const requester = historyDb.prepare(`SELECT id, role FROM users WHERE username = ?`).get(row.username);
  const allowed = requester ? canResetPasswordFor(actor, requester) : actor.role === 'developer';
  if (!allowed) return res.status(403).json({ error: 'You cannot handle this request' });
  historyDb.prepare(`UPDATE password_reset_requests SET status = 'resolved', resolved_by = ?, resolved_at = ? WHERE id = ?`)
    .run(`${actor.username} (dismissed)`, Date.now(), row.id);
  writeAudit({ user: actor, action: 'PASSWORD_RESET_DISMISSED', value: { requestId: row.id, username: row.username }, ip: req.ip });
  res.json({ success: true });
});

// Issues a one-time temporary password for the target user and resolves every pending reset request tied to
// that username. Developers can reset anyone (this is also how one developer resets another - the login form
// sends developers here); admins can reset engineers, operators and viewers, never admins or developers.
app.post('/api/users/:id/reset-password', requirePermission('password_reset'), async (req, res) => {
  const actor = req.session.user;
  const target = getUserById(req.params.id);
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (target.id === actor.id) return res.status(400).json({ error: 'Use My Account \u2192 Change Password for your own account' });
  if (!canResetPasswordFor(actor, target)) {
    return res.status(403).json({ error: actor.role === 'admin' ? 'Admins can only reset passwords for engineers, operators and viewers' : 'You cannot reset this user\u2019s password' });
  }
  if (!target.is_active) return res.status(400).json({ error: 'This account is deactivated. Reactivate it before resetting its password.' });

  const tempPassword = generateTempPassword();
  const hash = await bcrypt.hash(tempPassword, 12);

  historyDb.prepare(`UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?`).run(hash, target.id);
  historyDb.prepare(`
    UPDATE password_reset_requests SET status = 'resolved', resolved_by = ?, resolved_at = ?
    WHERE username = ? AND status = 'pending'
  `).run(actor.username, Date.now(), target.username);

  kickUserSockets(target.id, 'Password reset');
  writeAudit({ user: actor, action: 'PASSWORD_RESET_ISSUED', value: { targetId: target.id, username: target.username }, ip: req.ip });

  // The plaintext temp password is returned exactly once, to the developer/admin who
  // issued it, and is never stored or logged anywhere - so never let it be cached.
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, tempPassword, username: target.username });
});

// Self-service change password - available to every authenticated role,
// INCLUDING an account still flagged must_change_password (this is the
// one route such an account must be able to reach - it deliberately does
// not use requireAuth, which would block it for exactly the users who
// need it).
app.post('/auth/change-password', async (req, res) => {
  const sessionUser = syncSessionUser(req);
  if (!sessionUser) return res.status(401).json({ error: 'Authentication required' });
  const oldPassword = typeof req.body.oldPassword === 'string' ? req.body.oldPassword : '';
  const newPassword = typeof req.body.newPassword === 'string' ? req.body.newPassword : '';

  if (newPassword.length < 8) {
    return res.status(400).json({ error: 'New password must be at least 8 characters' });
  }
  if (Buffer.byteLength(newPassword, 'utf8') > 72) {
    return res.status(400).json({ error: 'New password is too long (72 characters maximum)' });
  }

  const row = historyDb.prepare(`SELECT id, password_hash FROM users WHERE id = ?`).get(sessionUser.id);
  if (!row || !(await bcrypt.compare(oldPassword, row.password_hash))) {
    return res.status(401).json({ error: 'Current password is incorrect' });
  }
  if (await bcrypt.compare(newPassword, row.password_hash)) {
    return res.status(400).json({ error: 'New password must be different from the current password' });
  }

  const hash = await bcrypt.hash(newPassword, 12);
  historyDb.prepare(`UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?`).run(hash, sessionUser.id);
  writeAudit({ user: sessionUser, action: 'PASSWORD_CHANGED', ip: req.ip });

  res.json({ success: true });
});

const insertEventStmt = historyDb.prepare(
  `INSERT INTO events (ts, tag, old_value, new_value, severity) VALUES (?, ?, ?, ?, ?)`
);
const insertTrendStmt = historyDb.prepare(
  `INSERT INTO trend (ts, tag, value) VALUES (?, ?, ?)`
);

// Tags whose transitions get written to the event log. Boolean/state
// tags only - analog values go through the deadband trend path instead,
// or every temperature wobble would spam the event log.
const EVENT_TAGS = new Set([
  'Alm_HighCwSupplyTemp', 'Alm_HighChwTemp', 'Alm_LowChwFlow', 'Alm_LowBasinLevel', 'BasinIntakeAuto', 'BasinIntakeValveOpen', 'BasinDrainOpen',
  // Basin protection: critical level (< 10 %, run-dry warning) and the latched run-dry trip (plant E-Stop)
  'Alm_CriticalBasinLevel', 'Alm_BasinRunDryTrip',
  // One event per physical pump (2 CHW + 2 CW). These replace the combined Alm_Pump1Fault / Alm_Pump2Fault
  // aliases, which hid which of the two pumps in a pair had failed (and would have double-logged every fault).
  'ChwP1_Fault', 'ChwP2_Fault', 'CwP1_Fault', 'CwP2_Fault',
  'CT1_FanFault', 'CT2_FanFault',
  'Ch1_Fault', 'Ch2_Fault',
  'Ch1_Run', 'Ch2_Run',
  'ChwP1_Run', 'ChwP2_Run', 'CwP1_Run', 'CwP2_Run',
  'CT1_FanRun', 'CT2_FanRun',
  'PlantEnable', 'EStop_Active', 'PlantStop',
  'ManualChillerSelect', 'ManualCh1_Select', 'ManualCh2_Select', 'OccupiedMode',
  'SeqState',
  // Chiller protection trips (FB_ChillerProtection) - edge-triggered so a
  // trip at 2:47am shows up as one clean event, not analog noise.
  'Ch1_HighDischargeTrip', 'Ch2_HighDischargeTrip',
  'Ch1_LowEvapTrip', 'Ch2_LowEvapTrip',
  'Ch1_OverloadTrip', 'Ch2_OverloadTrip',
  // Diagnostic-mode additions: Loaded flags (drive LoadTimer staging) and
  // the reset pulses themselves - seeing exactly when a reset was applied
  // relative to a trip firing is often the missing piece when a test
  // result looks wrong (e.g. "did I reset it mid-test without noticing?").
  'Ch1_Loaded', 'Ch2_Loaded',
  'Ch1_ProtectionReset', 'Ch2_ProtectionReset'
]);

// Presentation metadata for the History tab: friendly names, units and groups, so the browser does not have
// to hard-code the plant. Anything logged but missing here still works (it falls back to the raw tag name).
const TREND_META = {
  ChwSupplyTemp:     { label: 'CHW supply temp',        unit: '°C',  group: 'Temperatures' },
  ChwReturnTemp:     { label: 'CHW return temp',        unit: '°C',  group: 'Temperatures' },
  ChwDeltaT:         { label: 'CHW delta-T',             unit: '°C',  group: 'Temperatures' },
  TotalDemandPct:    { label: 'Total plant demand',      unit: '%',   group: 'Power & efficiency' },
  CwSupplyTemp:      { label: 'CW supply temp',         unit: '°C',  group: 'Temperatures' },
  CwReturnTemp:      { label: 'CW return temp',         unit: '°C',  group: 'Temperatures' },
  ChwFlowRate:       { label: 'CHW flow',               unit: 'L/s', group: 'Flow & pressure' },
  ChwDiffPressure:   { label: 'CHW differential pressure', unit: 'kPa', group: 'Flow & pressure' },
  TotalPlant_kW:     { label: 'Total plant power',      unit: 'kW',  group: 'Power & efficiency' },
  CoolingLoad_kW:    { label: 'Cooling load',           unit: 'kW',  group: 'Power & efficiency' },
  PlantCOP:          { label: 'Plant COP',              unit: 'COP', group: 'Power & efficiency' },
  Ch1_kW:            { label: 'Chiller 1 power',        unit: 'kW',  group: 'Chiller 1' },
  Ch1_CapacityPct:   { label: 'Chiller 1 capacity',     unit: '%',   group: 'Chiller 1' },
  Ch1_DischargeTemp: { label: 'Chiller 1 discharge temp', unit: '°C', group: 'Chiller 1' },
  Ch1_COP:           { label: 'Chiller 1 COP',          unit: 'COP', group: 'Chiller 1' },
  Ch2_kW:            { label: 'Chiller 2 power',        unit: 'kW',  group: 'Chiller 2' },
  Ch2_CapacityPct:   { label: 'Chiller 2 capacity',     unit: '%',   group: 'Chiller 2' },
  Ch2_DischargeTemp: { label: 'Chiller 2 discharge temp', unit: '°C', group: 'Chiller 2' },
  Ch2_COP:           { label: 'Chiller 2 COP',          unit: 'COP', group: 'Chiller 2' },
  ChwP1_Speed:       { label: 'CHW pump 1 speed',       unit: '%',   group: 'Pumps & towers' },
  CwP1_Speed:        { label: 'CW pump 1 speed',        unit: '%',   group: 'Pumps & towers' },
  CT1_FanSpeed:      { label: 'Tower fan 1 speed',      unit: '%',   group: 'Pumps & towers' },
  CT2_FanSpeed:      { label: 'Tower fan 2 speed',      unit: '%',   group: 'Pumps & towers' },
  CwBasinLevel_pct:  { label: 'CW basin level',         unit: '%',   group: 'Pumps & towers' }
};
// On/off style signals that can be drawn as status lanes under the trend (rebuilt from the event log).
const STATE_META = {
  PlantEnable:         { label: 'Plant enabled',       kind: 'run' },
  Ch1_Run:             { label: 'Chiller 1 running',   kind: 'run' },
  Ch2_Run:             { label: 'Chiller 2 running',   kind: 'run' },
  ChwP1_Run:           { label: 'CHW pump 1 running',  kind: 'run' },
  ChwP2_Run:           { label: 'CHW pump 2 running',  kind: 'run' },
  CwP1_Run:            { label: 'CW pump 1 running',   kind: 'run' },
  CwP2_Run:            { label: 'CW pump 2 running',   kind: 'run' },
  CT1_FanRun:          { label: 'Tower fan 1 running', kind: 'run' },
  CT2_FanRun:          { label: 'Tower fan 2 running', kind: 'run' },
  CT1_FanFault:        { label: 'Tower 1 fan fault',   kind: 'alarm' },
  CT2_FanFault:        { label: 'Tower 2 fan fault',   kind: 'alarm' },
  ManualChillerSelect: { label: 'Manual mode',         kind: 'mode' },
  OccupiedMode:        { label: 'Occupied mode',       kind: 'mode' },
  SeqState:            { label: 'Sequencer state',     kind: 'state' },
  Ch1_Fault:           { label: 'Chiller 1 fault',     kind: 'alarm' },
  Ch2_Fault:           { label: 'Chiller 2 fault',     kind: 'alarm' },
  Alm_HighChwTemp:     { label: 'High CHW temp alarm', kind: 'alarm' },
  Alm_HighCwSupplyTemp:{ label: 'High CW supply temp alarm', kind: 'alarm' },
  Alm_LowChwFlow:      { label: 'Low CHW flow alarm',  kind: 'alarm' },
  EStop_Active:        { label: 'E-stop active',       kind: 'alarm' },
  // One lane per physical pump (the combined Alm_Pump1Fault / Alm_Pump2Fault lanes hid which pump of a pair failed)
  ChwP1_Fault:         { label: 'CHW pump 1 fault',    kind: 'alarm' },
  ChwP2_Fault:         { label: 'CHW pump 2 fault',    kind: 'alarm' },
  CwP1_Fault:          { label: 'CW pump 1 fault',     kind: 'alarm' },
  CwP2_Fault:          { label: 'CW pump 2 fault',     kind: 'alarm' },
  Alm_LowBasinLevel:   { label: 'Basin low level (<20%)', kind: 'alarm' },
  BasinIntakeValveOpen:{ label: 'Basin makeup valve open', kind: 'run' },
  BasinDrainOpen:      { label: 'Basin drain valve open',  kind: 'run' },
  Alm_CriticalBasinLevel: { label: 'Basin critical level (<10%)', kind: 'alarm' },
  Alm_BasinRunDryTrip:    { label: 'Basin run-dry trip',          kind: 'alarm' }
};

// Alarm/fault tags are flagged 'alarm' severity; plain run/mode
// transitions are 'info'. Keeps the event log filterable by importance.
// 'Trip' is included alongside '_Fault' because FB_ChillerProtection's
// latched outputs are named Ch*_HighDischargeTrip / _LowEvapTrip /
// _OverloadTrip - without this clause they land in 'info' and disappear
// from the "Alarms only" filter that is meant to surface them.
function severityFor(tag) {
  return (tag.startsWith('Alm_') || tag.endsWith('Fault') || tag.endsWith('Trip') || tag === 'EStop_Active')
    ? 'alarm'
    : 'info';
}

// Analog tags tracked for trending, with a per-tag deadband: a new
// row is only written once the value has moved by at least this much
// since the last logged point for that tag (or DEADBAND_MAX_AGE_MS
// has elapsed with no write, so flat periods still leave a trail).
const TREND_TAGS = {
  ChwSupplyTemp: 0.2,
  ChwReturnTemp: 0.2,
  ChwDeltaT: 0.2,
  TotalDemandPct: 1.0,             // shared PI loop demand, split across the running chiller(s)
  CwSupplyTemp: 0.2,
  CwReturnTemp: 0.2,
  ChwFlowRate: 1.0,
  ChwDiffPressure: 2.0,
  TotalPlant_kW: 2.0,
  PlantCOP: 0.1,
  CoolingLoad_kW: 2.0,
  Ch1_kW: 2.0,
  Ch2_kW: 2.0,
  Ch1_COP: 0.1,
  Ch2_COP: 0.1,
  CT1_FanSpeed: 3.0,
  CT2_FanSpeed: 3.0,
  ChwP1_Speed: 3.0,
  CwP1_Speed: 3.0,
  CwBasinLevel_pct: 1.0,           // basin level: lets the History tab show a run-dry test (evaporation vs makeup)
  // Estimated discharge temps (FC_ProcessSimulator) and capacity% (FB_ChwTempControl)
  Ch1_DischargeTemp: 0.5,
  Ch2_DischargeTemp: 0.5,
  Ch1_CapacityPct: 2.0,
  Ch2_CapacityPct: 2.0
};
const DEADBAND_MAX_AGE_MS = 60_000; // write at least once a minute even if flat

// ============================================================
// DIAGNOSTIC LIVE FEED (in-memory, not persisted)
// ------------------------------------------------------------
// A fast, memory-only ring buffer of the last N tag changes, separate
// from the SQLite event/trend log above. The SQLite log is filtered
// (EVENT_TAGS edges only, TREND_TAGS deadbanded) because it's meant
// for long-term history a person browses later. This buffer is the
// opposite: every single tag change, unfiltered, kept only briefly,
// so the diagnostic panel can show "everything that just happened in
// the last few seconds" without waiting on a database round-trip.
// Tags a normal user never needs (e.g. Loop_PID_Integral ticking every
// scan) are exactly what a diagnostic session needs to see move live.
const DIAGNOSTIC_FEED_MAX = 300;
const diagnosticFeed = [];

function pushDiagnosticFeed(tag, value) {
  diagnosticFeed.push({ ts: Date.now(), tag, value });
  if (diagnosticFeed.length > DIAGNOSTIC_FEED_MAX) {
    diagnosticFeed.shift();
  }
}

// Latest known value of every tag, kept in memory for instant snapshot
// reads (the diagnostic panel's initial load and periodic full-refresh)
// without waiting for each tag's next OPC UA change event to arrive.
const latestValues = {};

const lastEventValue = {};   // tag -> last written value (for edge detection)
const lastTrendPoint = {};   // tag -> { value, ts } (for deadband + max-age)

function recordTagChange(tag, value) {
  // --- Event log: boolean/state edges ---
  if (EVENT_TAGS.has(tag)) {
    const prev = lastEventValue[tag];
    if (prev === undefined) {
      lastEventValue[tag] = value; // first sample after startup: baseline, don't log as an "event"
    } else if (prev !== value) {
      insertEventStmt.run(Date.now(), tag, JSON.stringify(prev), JSON.stringify(value), severityFor(tag));
      lastEventValue[tag] = value;
    }
  }

  // --- Trend log: deadband-filtered analog history ---
  if (Object.prototype.hasOwnProperty.call(TREND_TAGS, tag) && typeof value === 'number') {
    const deadband = TREND_TAGS[tag];
    const now = Date.now();
    const last = lastTrendPoint[tag];
    const moved = !last || Math.abs(value - last.value) >= deadband;
    const stale = !last || (now - last.ts) >= DEADBAND_MAX_AGE_MS;
    if (moved || stale) {
      insertTrendStmt.run(now, tag, value);
      lastTrendPoint[tag] = { value, ts: now };
    }
  }
}

// Configure OPC UA Server Endpoint
const OPC_URL = process.env.OPC_URL || 'opc.tcp://192.168.0.5:4840';

// Tag Definitions (Maps friendly names to DB_Chillerplant PLC tags)
const tagList = [
  'PlantEnable', 'EStop_Active', 'EStop_Reset', 'PlantStop',
  'ManualChillerSelect', 'ManualCh1_Select', 'ManualCh2_Select', 'OccupiedMode',
  'ChwSupply_SP', 'CwSupply_SP', 'DiffPress_SP', 'BuildingLoad_kW',
  'ChwSupplyTemp', 'ChwReturnTemp', 'ChwDeltaT', 'ChwFlowRate', 'ChwDiffPressure',
  'CwSupplyTemp', 'CwReturnTemp',
  'TotalPlant_kW', 'PlantCOP', 'CoolingLoad_kW', 'TotalPlant_kWh',
  'Ch1_Run', 'Ch1_Fault', 'Ch1_IsolValve', 'Ch1_kW', 'Ch1_COP',
  'Ch2_Run', 'Ch2_Fault', 'Ch2_IsolValve', 'Ch2_kW', 'Ch2_COP',
  'ChwP1_Run', 'ChwP1_Speed', 'ChwP2_Run',
  'CwP1_Run', 'CwP1_Speed', 'CwP2_Run',
  'CT1_FanRun', 'CT1_FanSpeed', 'CT2_FanRun', 'CT2_FanSpeed',
  'Alm_HighChwTemp', 'Alm_LowChwFlow', 'Alm_HighCwSupplyTemp',
  'Alm_Ch1Fault', 'Alm_Ch2Fault', 'Alm_Pump1Fault', 'Alm_Pump2Fault',
  // Chiller protection (FB_ChillerProtection) - discharge temp estimate,
  // individual trip bits, capacity%, and the reset command
  'Ch1_DischargeTemp', 'Ch1_HighDischargeTrip', 'Ch1_LowEvapTrip', 'Ch1_OverloadTrip',
  'Ch1_ProtectionReset', 'Ch1_CapacityPct',
  'Ch2_DischargeTemp', 'Ch2_HighDischargeTrip', 'Ch2_LowEvapTrip', 'Ch2_OverloadTrip',
  'Ch2_ProtectionReset', 'Ch2_CapacityPct',
  // Shared PI loop's total demand output, split across running
  // chiller(s) into Ch1_CapacityPct/Ch2_CapacityPct - see "CAPACITY /
  // POWER SPLIT" in Main OB1
  'TotalDemandPct',
  // Sequencer shutdown / lag-chiller de-stage countdowns, for dashboard display
  'ShutdownRemaining_S', 'UnloadRemaining_S', 'LoadRemaining_S',
  // Manual-mode idle auto-revert countdown (ManualIdleTimer in FB_ChillerSequencer)
  'ManualIdleRemaining_S',
  // Loaded flags - drive LoadTimer staging (State 3->4), live in DB_Chillerplant
  // like everything else in this list, but were missing before diagnostic mode
  // needed them surfaced.
  'Ch1_Loaded', 'Ch2_Loaded',
  // Pump / cooling-tower fault bits and outdoor wet-bulb. The Diagnostic tab
  // lists these rows, but they were never subscribed, so they sat on "--".
  // Any name that does not exist in the PLC is dropped at startup by
  // seedInitialValues() (BadNodeIdUnknown) and logged - it cannot break the
  // subscription for the other tags.
  'ChwP1_Fault', 'ChwP2_Fault', 'CwP1_Fault', 'CwP2_Fault', 'CT1_FanFault', 'CT2_FanFault',
  'OutdoorWetBulb',
  'CwBasinLevel_pct', 'Alm_LowBasinLevel', 'MakeupValveFault', 'EvapRateMultiplier',
  // Basin protection (FB_CoolingTowerBasin): critical level < 10 % and the latched run-dry trip -> plant E-Stop.
  // Both must exist in DB_Chillerplant; a missing one is dropped at startup like any unknown tag.
  'Alm_CriticalBasinLevel', 'Alm_BasinRunDryTrip',
  // Basin makeup intake (FB_CoolingTowerBasin): auto/manual mode, manual command, actual valve state
  'BasinIntakeAuto', 'BasinIntakeManualOpen', 'BasinIntakeValveOpen',
  // Basin drain valve command and drain rate (%/s) - must exist in DB_Chillerplant (Bool / Real)
  'BasinDrainOpen', 'BasinDrainRate_pctps',
  // Why the sequencer refused a START (0 none, 1 both tower fans faulted, 2 both chillers unavailable); held ~5 s - must exist in DB_Chillerplant (Int)
  'StartBlockReason',
  // Measured OB1 scan time from FB_CoolingTowerBasin (diagnostic). Must exist in DB_Chillerplant as Real.
  'ScanTime_s'
];

// ============================================================
// DIAGNOSTIC-MODE TAGS
// ------------------------------------------------------------
// These live inside instance DBs (FB_ChillerProtection_DB/_DB2 - one per
// chiller - and FB_ChwTempControl_DB, the single shared CHW loop PI), not
// DB_Chillerplant, so they need their
// own node-path template rather than the generic
// `"DB_Chillerplant"."<tag>"` pattern every tagList entry uses.
// Exposed only to the diagnostic panel - not part of the normal
// production tagList/dashboard, since these are internal
// implementation details (PID windup state, raw timer elapsed-time)
// that only matter when actively debugging trip timing, same category
// as SeqState's special-cased node path below.
//
// friendlyName -> { db: instance DB name, member: dotted path within it }
const DIAGNOSTIC_TAGS = {
  // PID internals (FB_ChwTempControl) - Integral is the one that caused
  // real confusion in testing: it does NOT reset just because the
  // setpoint changes, only when Enable goes false, so a "gradual ramp"
  // test can silently start from an already-saturated integral left
  // over from an earlier test and jump straight to 100% capacity.
  // One shared instance now drives total demand for both chillers (see
  // "CAPACITY / POWER SPLIT" in Main OB1) rather than a PID per chiller,
  // so these are loop-level, not Ch1-specific - FB_ChwTempControl_DB2
  // is no longer called and would show frozen, stale values if read.
  'Loop_PID_Error':    { db: 'FB_ChwTempControl_DB',  member: 'Error' },
  'Loop_PID_Integral': { db: 'FB_ChwTempControl_DB',  member: 'Integral' },
  'Loop_PID_Output':   { db: 'FB_ChwTempControl_DB',  member: 'Output' },

  // Protection timer elapsed-time (FB_ChillerProtection) - the raw .ET
  // member of each TON, so a trip's actual countdown is visible live
  // rather than inferred from watching the boolean trip flag flip.
  'Ch1_HighDischargeTimer_ET': { db: 'FB_ChillerProtection_DB',  member: 'HighDischargeTimer.ET' },
  'Ch1_LowEvapTimer_ET':       { db: 'FB_ChillerProtection_DB',  member: 'LowEvapTimer.ET' },
  'Ch1_OverloadTimer_ET':      { db: 'FB_ChillerProtection_DB',  member: 'OverloadTimer.ET' },
  'Ch2_HighDischargeTimer_ET': { db: 'FB_ChillerProtection_DB2', member: 'HighDischargeTimer.ET' },
  'Ch2_LowEvapTimer_ET':       { db: 'FB_ChillerProtection_DB2', member: 'LowEvapTimer.ET' },
  'Ch2_OverloadTimer_ET':      { db: 'FB_ChillerProtection_DB2', member: 'OverloadTimer.ET' },

  // Sequencer's own timers - useful for the same reason during State
  // 0-6 transition testing (LoadTimer/UnloadTimer/ShutdownDelay/
  // ManualIdleTimer elapsed time).
  'Seq_StartDelay_ET':    { db: 'FB_ChillerSequencer_DB', member: 'StartDelay.ET' },
  'Seq_LoadTimer_ET':     { db: 'FB_ChillerSequencer_DB', member: 'LoadTimer.ET' },
  'Seq_UnloadTimer_ET':   { db: 'FB_ChillerSequencer_DB', member: 'UnloadTimer.ET' },
  'Seq_ShutdownDelay_ET': { db: 'FB_ChillerSequencer_DB', member: 'ShutdownDelay.ET' },
  'Seq_ManualIdleTimer_ET': { db: 'FB_ChillerSequencer_DB', member: 'ManualIdleTimer.ET' }
};

let nodeMap = {};
let client = null;
let opcSession = null;

// Build a fresh client each connection attempt. Reusing one client instance
// across retries can leave it wedged in a bad internal state after a failed
// handshake (e.g. a security-policy mismatch), causing every subsequent
// retry to fail with "invalid internal state" regardless of the real cause.
function createClient() {
  return OPCUAClient.create({
    endpointMustExist: false,
    applicationName: "HVACChilledWaterSCADA",
    applicationUri: "urn:HVACChilledWaterSCADA",
    securityMode: MessageSecurityMode.None,
    securityPolicy: SecurityPolicy.None,
    warning: false
  });
}

// ------------------------------------------------------------
// INITIAL-VALUE SNAPSHOT
// ------------------------------------------------------------
// OPC UA monitored items only report CHANGES. A browser that connects
// while the plant is already running therefore never learns the value of
// any tag that is not currently moving (PlantEnable, pump/fan run bits,
// setpoints, sequencer state ...) - the dashboard looked frozen/half-empty
// until each of those tags happened to change. Two pieces fix that:
//   1. seedInitialValues() reads every tag once at startup, so
//      latestValues is complete before the first browser connects.
//   2. sendSnapshot() pushes that full state to each WebSocket client the
//      moment it connects (and again on request), before live changes.
async function seedInitialValues() {
  const tags = Object.keys(nodeMap);
  if (!tags.length) return;

  const results = await opcSession.read(
    tags.map(tag => ({ nodeId: nodeMap[tag], attributeId: AttributeIds.Value })),
    0
  );

  const dropped = [];
  results.forEach((dv, i) => {
    const tag = tags[i];
    const status = dv && dv.statusCode ? dv.statusCode : null;

    if (status && status.isGood() && dv.value && dv.value.value !== undefined && dv.value.value !== null) {
      latestValues[tag] = dv.value.value;
    } else if (status && (status.name === 'BadNodeIdUnknown' || status.name === 'BadNodeIdInvalid')) {
      // Tag simply does not exist in this PLC project - stop trying to monitor it.
      dropped.push(tag);
      delete nodeMap[tag];
    }
    // Any other Bad status (PLC in STOP, transient error): keep the tag
    // monitored; its value will arrive through the subscription.
  });

  console.log(`[SNAPSHOT] Seeded ${Object.keys(latestValues).length} tag values from the PLC.`);
  if (dropped.length) {
    console.warn(`[SNAPSHOT] ${dropped.length} tag(s) not found in the PLC and skipped: ${dropped.join(', ')}`);
  }
}

function sendSnapshot(socket) {
  if (socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({
    type: 'snapshot',
    payload: latestValues,          // every known tag -> current value
    tags: Object.keys(nodeMap),     // tags the gateway actually serves
    plcConnected: plcLinkUp         // false = values in the payload are last-known, not live
  }));
}

// ------------------------------------------------------------
// PLC LINK SUPERVISION
// ------------------------------------------------------------
// The browser's "Online" badge only proves browser <-> gateway. If the OPC UA
// connection to the PLC drops, the gateway used to keep serving the last
// values and the mimic looked alive. Two independent signals feed one flag:
//   1. node-opcua's own connection_lost / connection_reestablished events
//   2. a heartbeat read of the standard Server_ServerStatus_CurrentTime node
//      every 2 s. ANY answer (even a Bad status) proves the link is up; only
//      a timeout / thrown error counts as a failure, and two in a row drop it.
let plcLinkUp = false;
let heartbeatTimer = null;
let heartbeatFailures = 0;
const HEARTBEAT_MS = 2000;
const HEARTBEAT_TIMEOUT_MS = 3000;
const HEARTBEAT_FAILS_TO_DROP = 2;

function broadcastJson(obj) {
  const payload = JSON.stringify(obj);
  wss.clients.forEach(c => { if (c.readyState === WebSocket.OPEN) c.send(payload); });
}

function setPlcLink(up, reason) {
  if (plcLinkUp === up) return;
  plcLinkUp = up;
  console.log(`[PLC LINK] ${up ? 'UP' : 'DOWN'}${reason ? ' - ' + reason : ''}`);
  broadcastJson({ type: 'plc_status', connected: up, reason: reason || null, ts: Date.now() });
  if (up) wss.clients.forEach(sendSnapshot);   // values may have changed while the gateway was blind
}

function startPlcHeartbeat() {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatFailures = 0;
  heartbeatTimer = setInterval(async () => {
    const session = opcSession;
    if (!session) return;
    let timer;
    try {
      await Promise.race([
        session.read({ nodeId: 'ns=0;i=2258', attributeId: AttributeIds.Value }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('heartbeat timeout')), HEARTBEAT_TIMEOUT_MS); })
      ]);
      heartbeatFailures = 0;
      setPlcLink(true, 'heartbeat answered');
    } catch (e) {
      heartbeatFailures++;
      if (heartbeatFailures >= HEARTBEAT_FAILS_TO_DROP) setPlcLink(false, e.message);
    } finally {
      clearTimeout(timer);
    }
  }, HEARTBEAT_MS);
}

async function initOPCUA() {
  client = createClient();
  try {
    console.log("Attempting OPC UA connection to:", OPC_URL);
    await client.connect(OPC_URL);
    opcSession = await client.createSession();
    console.log("OPC UA Session established successfully.");

    // Resolve the namespace that actually hosts DB tag data.
    // On S7-1500 OPC UA servers this is the "simatic-s7-opcua" data namespace URI —
    // NOT the "urn:SIMATIC:PLC_x" application namespace, which is just the device's
    // own identity and holds no DB tags (confirmed via BadNodeIdUnknown testing).
    const namespaces = await opcSession.readNamespaceArray();
    console.log("---- OPC UA Namespace Array ----");
    namespaces.forEach((ns, i) => console.log(`  ns=${i}: ${ns}`));
    console.log("--------------------------------");

    let targetNs = namespaces.findIndex(ns => ns.includes('simatic-s7-opcua'));
    if (targetNs === -1) {
      console.warn("Could not find 'simatic-s7-opcua' namespace, falling back to ns=3");
      targetNs = 3;
    }
    console.log(`Using namespace index: ${targetNs} (${namespaces[targetNs] || 'UNKNOWN'})`);

    // Populate node maps with detected Namespace
    tagList.forEach(tag => {
      nodeMap[tag] = `ns=${targetNs};s="DB_Chillerplant"."${tag}"`;
    });

    // SeqState is a special case: it lives in the FB_ChillerSequencer_DB
    // instance DB (as .State), not in DB_Chillerplant like every other tag.
    nodeMap['SeqState'] = `ns=${targetNs};s="FB_ChillerSequencer_DB"."State"`;

    // Diagnostic-mode tags: PID internals and raw timer .ET values, each
    // living in their own instance DB (see DIAGNOSTIC_TAGS above for why).
    // Built the same way as every other node path, just with a per-tag DB
    // name and dotted member path instead of the fixed DB_Chillerplant
    // pattern the main tagList uses.
    Object.entries(DIAGNOSTIC_TAGS).forEach(([friendlyName, loc]) => {
      nodeMap[friendlyName] = `ns=${targetNs};s="${loc.db}"."${loc.member}"`;
    });

    // Sanity check: read one known tag back before trusting the namespace.
    // If this errors or returns Bad/undefined, targetNs is still wrong for this PLC.
    try {
      const testRead = await opcSession.read({ nodeId: nodeMap['PlantEnable'], attributeId: AttributeIds.Value });
      console.log(`Sanity check read of PlantEnable @ ${nodeMap['PlantEnable']} ->`, testRead.statusCode.name, testRead.value ? testRead.value.value : undefined);
      if (testRead.statusCode.name !== 'Good') {
        console.error("Sanity check did not return Good — writes/reads will likely fail. Check namespace array above and DB access settings (Optimized block access must be OFF).");
      }
    } catch (e) {
      console.error(`Sanity check read FAILED for ns=${targetNs}:`, e.message);
      console.error("This strongly suggests the namespace index is wrong. Check the array printed above and hardcode the correct index.");
    }

    // Read every tag once so latestValues is complete before any browser
    // connects (see INITIAL-VALUE SNAPSHOT above).
    try {
      await seedInitialValues();
    } catch (e) {
      console.error('[SNAPSHOT] Initial bulk read failed (live changes will still populate values):', e.message);
    }

    // Create Subscription
    const subscription = await opcSession.createSubscription2({
      requestedPublishingInterval: 500,
      requestedLifetimeCount: 100,
      requestedMaxKeepAliveCount: 10,
      publishingEnabled: true
    });

    // Fixed, ordered tag list. The 'changed' callback receives an INDEX into
    // this exact list, so it must not be re-derived from nodeMap later.
    const monitoredTags = Object.keys(nodeMap);
    const itemsToMonitor = monitoredTags.map(tag => ({
      nodeId: nodeMap[tag],
      attributeId: AttributeIds.Value
    }));

    const monitoredGroup = await subscription.monitorItems(
      itemsToMonitor,
      { samplingInterval: 250, discardOldest: true },
      1
    );

    // Link supervision (see PLC LINK SUPERVISION above)
    if (typeof client.on === 'function') {
      client.on('connection_lost', () => setPlcLink(false, 'OPC UA connection lost'));
      client.on('connection_reestablished', () => setPlcLink(true, 'OPC UA connection re-established'));
    }
    startPlcHeartbeat();
    setPlcLink(true, 'session established');

    monitoredGroup.on("changed", (monitoredItem, dataValue, index) => {
      const tagName = monitoredTags[index];
      if (tagName && dataValue && dataValue.value) {
        const val = dataValue.value.value;
        const payload = JSON.stringify({ [tagName]: val });
        wss.clients.forEach(c => {
          if (c.readyState === WebSocket.OPEN) c.send(payload);
        });

        latestValues[tagName] = val;
        pushDiagnosticFeed(tagName, val);

        try {
          recordTagChange(tagName, val);
        } catch (e) {
          // History logging must never take down the live data path.
          console.error(`[HISTORY] Failed to record ${tagName}:`, e.message);
        }
      }
    });

  } catch (err) {
    console.error("OPC UA Error / Retrying:", err.message);
    setPlcLink(false, err.message);
    setTimeout(initOPCUA, 5000);
  }
}

// Shared write helper used by both REST and WebSocket paths
// Operator setpoint limits. Keep identical to SP_LIMITS in index.html and the FC_SetpointLimits
// block in the PLC program. The gateway rejects out-of-range writes; the PLC clamps as a last resort.
const SETPOINT_LIMITS = {
  ChwSupply_SP: { min: 6, max: 15 },
  CwSupply_SP: { min: 20, max: 35 },
  BuildingLoad_kW: { min: 0, max: 200 },
  DiffPress_SP: { min: 50, max: 300 },
  OutdoorWetBulb: { min: -10, max: 40 },
  EvapRateMultiplier: { min: 0, max: 100 },
  BasinDrainRate_pctps: { min: 0, max: 25 }
};
const SETPOINT_LABELS = {
  ChwSupply_SP: 'CHW supply setpoint (°C)',
  CwSupply_SP: 'CW supply setpoint (°C)',
  BuildingLoad_kW: 'Building load (kW)',
  DiffPress_SP: 'Differential pressure setpoint (kPa)',
  OutdoorWetBulb: 'Wet bulb (°C)',
  EvapRateMultiplier: 'Evaporation rate multiplier (×)',
  BasinDrainRate_pctps: 'Basin drain rate (%/s)'
};

function checkWriteValue(tagName, value, dataType) {
  if (dataType === 'Boolean') return;
  const fail = msg => { const e = new Error(msg); e.statusCode = 400; e.limitViolation = true; return e; };
  if (typeof value !== 'number' || !Number.isFinite(value)) throw fail(`${tagName}: value must be a finite number`);
  const lim = SETPOINT_LIMITS[tagName];
  if (lim && (value < lim.min || value > lim.max)) {
    throw fail(`${SETPOINT_LABELS[tagName] || tagName} must be between ${lim.min} and ${lim.max}`);
  }
}

async function writeTag(tagName, value, dataType) {
  checkWriteValue(tagName, value, dataType);
  const nodeId = nodeMap[tagName];

  if (!opcSession || !nodeId) {
    throw new Error('OPC Session offline or Tag undefined');
  }

  const opcDataType = dataType === 'Boolean' ? DataType.Boolean : DataType.Float;

  const statusCode = await opcSession.write({
    nodeId: nodeId,
    attributeId: AttributeIds.Value,
    value: {
      value: {
        dataType: opcDataType,
        value: value
      }
    }
  });

  if (statusCode.isNotGood && statusCode.isNotGood()) {
    console.error(`[WRITE FAILED] ${tagName} -> ${value} :: nodeId=${nodeId} :: status=${statusCode.name}`);
    throw new Error(`Write returned bad status: ${statusCode.name}`);
  }

  console.log(`[WRITE SUCCESS] ${tagName} -> ${value} :: nodeId=${nodeId} :: status=${statusCode.name || statusCode}`);
}

// ============================================================
// HISTORY REST ENDPOINTS
// ============================================================

// Time window for a history query. Prefer ?range=<ms> ("the last N ms"): it is measured on THIS machine's clock,
// the same clock that stamped every event and trend row. The browser used to send its own "now", so a client PC
// whose clock ran a few minutes behind the gateway could not see the newest rows until its clock caught up.
// from/to (epoch ms) still work for anything that needs a fixed window.
function resolveHistoryWindow(query, defaultRangeMs) {
  const now = Date.now();
  if (query.range !== undefined) {
    const range = Number(query.range);
    if (!Number.isFinite(range) || range <= 0) return null;
    return { from: now - Math.min(range, 90 * 24 * 3600 * 1000), to: now, now };
  }
  const from = query.from ? Number(query.from) : now - defaultRangeMs;
  const to = query.to ? Number(query.to) : now;
  if (Number.isNaN(from) || Number.isNaN(to)) return null;
  return { from, to, now };
}

function parseTagList(value, max) {
  return String(value || '').split(',').map(t => t.trim()).filter(Boolean).slice(0, max);
}

// GET /history/events?range=<ms>|from=<ms>&to=<ms>&tag=<name>&tags=<a,b>&severity=<alarm|info>&limit=<n>&afterId=<id>
// Returns event-log rows (state/alarm transitions), newest first. afterId returns only rows newer than that id -
// the History tab polls with it every few seconds so new events appear almost immediately without re-sending
// the whole list. lastId is the newest id in the table, to use as the next afterId.
app.get('/history/events', requirePermission('history'), (req, res) => {
  try {
    const win = resolveHistoryWindow(req.query, 24 * 60 * 60 * 1000);
    if (!win) return res.status(400).json({ error: 'range must be a positive number of ms; from/to must be epoch milliseconds' });
    const limit = Math.min(Number(req.query.limit) || 500, 5000);

    let sql = `SELECT id, ts, tag, old_value, new_value, severity FROM events WHERE ts BETWEEN ? AND ?`;
    const params = [win.from, win.to];

    const tags = parseTagList(req.query.tags || req.query.tag, 50);
    if (tags.length) {
      sql += ` AND tag IN (${tags.map(() => '?').join(',')})`;
      params.push(...tags);
    }
    if (req.query.severity) {
      sql += ` AND severity = ?`;
      params.push(req.query.severity);
    }
    if (req.query.afterId !== undefined) {
      sql += ` AND id > ?`;
      params.push(Number(req.query.afterId) || 0);
    }

    sql += ` ORDER BY ts DESC, id DESC LIMIT ?`;
    params.push(limit);

    const rows = historyDb.prepare(sql).all(...params);
    const lastId = historyDb.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM events`).get().m;
    res.json({ from: win.from, to: win.to, now: win.now, count: rows.length, lastId, events: rows });
  } catch (err) {
    console.error('[HISTORY] /history/events error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /history/trend?tags=<a,b,c>&range=<ms>|from=<ms>&to=<ms>&maxPoints=<n>
// Logged analog history for up to 12 tags at once, oldest first, as compact [ts, value] pairs.
// The old version cut the result at LIMIT ... ORDER BY ts ASC, i.e. it kept the OLDEST rows - on a long range
// the newest part of the chart was silently missing (a 7-day range ended about two days after it started).
// Now, when a range holds more than maxPoints rows, the rows are averaged into equal time buckets across the
// WHOLE window, so the chart always spans the full range and always reaches "now".
app.get('/history/trend', requirePermission('history'), (req, res) => {
  try {
    const tags = parseTagList(req.query.tags || req.query.tag, 12);
    if (!tags.length) return res.status(400).json({ error: 'tags query param is required' });
    const unknown = tags.filter(t => !Object.prototype.hasOwnProperty.call(TREND_TAGS, t));
    if (unknown.length) return res.status(400).json({ error: `Not a trended tag: ${unknown.join(', ')}` });

    const win = resolveHistoryWindow(req.query, 60 * 60 * 1000);
    if (!win) return res.status(400).json({ error: 'range must be a positive number of ms; from/to must be epoch milliseconds' });
    const maxPoints = Math.min(Math.max(Number(req.query.maxPoints) || 800, 50), 5000);
    const bucketMs = Math.max(1, Math.ceil((win.to - win.from) / maxPoints));

    const countStmt = historyDb.prepare(`SELECT COUNT(*) AS n FROM trend WHERE tag = ? AND ts BETWEEN ? AND ?`);
    const rawStmt = historyDb.prepare(`SELECT ts, value FROM trend WHERE tag = ? AND ts BETWEEN ? AND ? ORDER BY ts ASC`);
    const bucketStmt = historyDb.prepare(`
      SELECT MIN(ts) AS ts, AVG(value) AS value FROM trend
      WHERE tag = ? AND ts BETWEEN ? AND ?
      GROUP BY CAST((ts - ?) / ? AS INTEGER) ORDER BY ts ASC`);
    // Values are only logged when they move, so a flat signal has no row inside the window. The last row BEFORE
    // the window is what it was holding at the start - carry it in so the line begins at the left edge.
    const priorStmt = historyDb.prepare(`SELECT value FROM trend WHERE tag = ? AND ts < ? ORDER BY ts DESC LIMIT 1`);

    const series = {};
    for (const tag of tags) {
      const n = countStmt.get(tag, win.from, win.to).n;
      const downsampled = n > maxPoints;
      const rows = downsampled ? bucketStmt.all(tag, win.from, win.to, win.from, bucketMs) : rawStmt.all(tag, win.from, win.to);
      const points = rows.map(r => [r.ts, r.value]);
      const prior = priorStmt.get(tag, win.from);
      if (prior && (!points.length || points[0][0] > win.from)) points.unshift([win.from, prior.value]);
      series[tag] = { count: n, downsampled, points };
    }
    res.json({ from: win.from, to: win.to, now: win.now, bucketMs, series });
  } catch (err) {
    console.error('[HISTORY] /history/trend error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /history/states?tags=<a,b>&range=<ms>|from=<ms>&to=<ms>
// On/off and state history for the status lanes, rebuilt from the event log: the value at the start of the window
// plus every change inside it.
app.get('/history/states', requirePermission('history'), (req, res) => {
  try {
    const tags = parseTagList(req.query.tags, 12);
    if (!tags.length) return res.status(400).json({ error: 'tags query param is required' });
    const unknown = tags.filter(t => !Object.prototype.hasOwnProperty.call(STATE_META, t));
    if (unknown.length) return res.status(400).json({ error: `Not a status signal: ${unknown.join(', ')}` });
    const win = resolveHistoryWindow(req.query, 60 * 60 * 1000);
    if (!win) return res.status(400).json({ error: 'range must be a positive number of ms; from/to must be epoch milliseconds' });

    const parse = v => { try { return JSON.parse(v); } catch (_) { return null; } };
    const inWin = historyDb.prepare(`SELECT ts, old_value, new_value FROM events WHERE tag = ? AND ts BETWEEN ? AND ? ORDER BY ts ASC, id ASC LIMIT 5000`);
    const before = historyDb.prepare(`SELECT new_value FROM events WHERE tag = ? AND ts < ? ORDER BY ts DESC, id DESC LIMIT 1`);

    const series = {};
    for (const tag of tags) {
      const changes = inWin.all(tag, win.from, win.to);
      const prev = before.get(tag, win.from);
      // Best knowledge of the value at the start of the window: the last change before it; failing that, what the
      // first change in the window replaced; failing that nothing ever changed while logging, so it is what it is now.
      let initial = null;
      if (prev) initial = parse(prev.new_value);
      else if (changes.length) initial = parse(changes[0].old_value);
      else if (latestValues[tag] !== undefined) initial = latestValues[tag];
      series[tag] = { initial, changes: changes.map(c => [c.ts, parse(c.new_value)]) };
    }
    res.json({ from: win.from, to: win.to, now: win.now, series });
  } catch (err) {
    console.error('[HISTORY] /history/states error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /history/tags - which tags are tracked, with names/units/groups, so the frontend builds its pickers from
// the server instead of hard-coding the plant. eventTags / trendTags keep their original shape.
app.get('/history/tags', requirePermission('history'), (req, res) => {
  res.json({
    eventTags: Array.from(EVENT_TAGS).sort(),
    trendTags: Object.keys(TREND_TAGS).sort(),
    trend: Object.keys(TREND_TAGS).map(tag => ({ tag, ...(TREND_META[tag] || { label: tag, unit: '', group: 'Other' }) })),
    states: Object.keys(STATE_META).map(tag => ({ tag, ...STATE_META[tag] }))
  });
});

// ============================================================
// DIAGNOSTIC MODE ENDPOINTS
// ============================================================

// GET /diagnostic/snapshot - every tracked tag's latest known value in
// one call (both the normal tagList and the DIAGNOSTIC_TAGS internals),
// for the diagnostic panel's initial load and periodic full-refresh.
app.get('/diagnostic/snapshot', requirePermission('diagnostic'), (req, res) => {
  res.json({
    ts: Date.now(),
    values: latestValues,
    diagnosticTagNames: Object.keys(DIAGNOSTIC_TAGS)
  });
});

// GET /diagnostic/feed?since=<ms> - the in-memory ring buffer of raw
// tag changes, optionally only those after a given timestamp (so the
// frontend can poll incrementally instead of re-fetching all 300 every
// time). Unfiltered - every tag, every change, unlike /history/events.
app.get('/diagnostic/feed', requirePermission('diagnostic'), (req, res) => {
  const since = req.query.since ? Number(req.query.since) : 0;
  const entries = since ? diagnosticFeed.filter(e => e.ts > since) : diagnosticFeed;
  res.json({ ts: Date.now(), entries });
});

// GET /diagnostic/copy-report - a single, clean, human-readable text
// block combining the current snapshot with the recent feed, formatted
// specifically to be pasted into a chat conversation for debugging help.
// This is the direct answer to "easily identifiable and copy paste to
// your chat" - one button, one block of text, no screenshots needed.
app.get('/diagnostic/copy-report', requirePermission('diagnostic'), (req, res) => {
  try {
    const now = Date.now();
    const lines = [];

    lines.push(`=== ChillerPlant Diagnostic Report ===`);
    lines.push(`Generated: ${new Date(now).toISOString()}`);
    lines.push('');

    // --- Current state, grouped the same way as the HVAC TEST watch table ---
    const groups = [
      { label: 'Master Controls', tags: ['PlantEnable', 'PlantStop', 'EStop_Active', 'EStop_Reset', 'ManualChillerSelect', 'ManualCh1_Select', 'ManualCh2_Select', 'ManualIdleRemaining_S'] },
      { label: 'Sequencer State', tags: ['SeqState', 'ShutdownRemaining_S', 'UnloadRemaining_S', 'LoadRemaining_S', 'Seq_StartDelay_ET', 'Seq_LoadTimer_ET', 'Seq_UnloadTimer_ET', 'Seq_ShutdownDelay_ET', 'Seq_ManualIdleTimer_ET'] },
      { label: 'Shared CHW Loop PID', tags: ['TotalDemandPct', 'Loop_PID_Error', 'Loop_PID_Integral', 'Loop_PID_Output'] },
      { label: 'Chiller 1', tags: ['Ch1_Run', 'Ch1_Loaded', 'Ch1_kW', 'Ch1_CapacityPct', 'Ch1_DischargeTemp', 'Ch1_Fault', 'Ch1_HighDischargeTrip', 'Ch1_LowEvapTrip', 'Ch1_OverloadTrip', 'Ch1_ProtectionReset', 'Ch1_HighDischargeTimer_ET', 'Ch1_LowEvapTimer_ET', 'Ch1_OverloadTimer_ET'] },
      { label: 'Chiller 2', tags: ['Ch2_Run', 'Ch2_Loaded', 'Ch2_kW', 'Ch2_CapacityPct', 'Ch2_DischargeTemp', 'Ch2_Fault', 'Ch2_HighDischargeTrip', 'Ch2_LowEvapTrip', 'Ch2_OverloadTrip', 'Ch2_ProtectionReset', 'Ch2_HighDischargeTimer_ET', 'Ch2_LowEvapTimer_ET', 'Ch2_OverloadTimer_ET'] },
      { label: 'Plant Physics', tags: ['ChwSupplyTemp', 'ChwSupply_SP', 'BuildingLoad_kW', 'ChwReturnTemp', 'ChwDeltaT', 'ChwFlowRate', 'CwSupplyTemp', 'CwSupply_SP', 'CwReturnTemp', 'OutdoorWetBulb', 'CoolingLoad_kW', 'TotalPlant_kW'] },
      { label: 'CW Basin', tags: ['CwBasinLevel_pct', 'EvapRateMultiplier', 'Alm_LowBasinLevel', 'Alm_CriticalBasinLevel', 'Alm_BasinRunDryTrip', 'MakeupValveFault', 'BasinIntakeAuto', 'BasinIntakeManualOpen', 'BasinIntakeValveOpen', 'BasinDrainOpen', 'BasinDrainRate_pctps'] }
    ];

    groups.forEach(g => {
      lines.push(`--- ${g.label} ---`);
      g.tags.forEach(tag => {
        const v = latestValues[tag];
        lines.push(`${tag}: ${v === undefined ? '(no data)' : JSON.stringify(v)}`);
      });
      lines.push('');
    });

    // --- Recent event history (last 2 minutes, from the persistent log) ---
    const recentEvents = historyDb.prepare(
      `SELECT ts, tag, old_value, new_value, severity FROM events WHERE ts > ? ORDER BY ts ASC`
    ).all(now - 2 * 60 * 1000);

    lines.push(`--- Recent Events (last 2 min) ---`);
    if (recentEvents.length === 0) {
      lines.push('(none)');
    } else {
      recentEvents.forEach(e => {
        const t = new Date(e.ts).toISOString().slice(11, 23); // HH:MM:SS.mmm
        lines.push(`[${t}] ${e.tag}: ${e.old_value} -> ${e.new_value} (${e.severity})`);
      });
    }
    lines.push('');

    // --- Raw diagnostic feed, last 30 seconds (unfiltered, every tag) ---
    const recentFeed = diagnosticFeed.filter(e => e.ts > now - 30 * 1000);
    lines.push(`--- Raw Diagnostic Feed (last 30s, unfiltered) ---`);
    if (recentFeed.length === 0) {
      lines.push('(none)');
    } else {
      recentFeed.forEach(e => {
        const t = new Date(e.ts).toISOString().slice(11, 23);
        lines.push(`[${t}] ${e.tag} = ${JSON.stringify(e.value)}`);
      });
    }

    res.type('text/plain').send(lines.join('\n'));
  } catch (err) {
    console.error('[DIAGNOSTIC] /diagnostic/copy-report error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Builds an in-memory .xlsx workbook (Events + Trend sheets) for the given
// filters. Kept separate from the route handler so it's easy to test or
// reuse (e.g. for a future scheduled/emailed export) independent of HTTP.
async function buildHistoryWorkbook({ from, to, eventSeverity, eventTag, trendTag, trendTags }) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'HVAC Chilled Water SCADA';
  workbook.created = new Date();

  // --- Events sheet ---
  const eventsSheet = workbook.addWorksheet('Events');
  eventsSheet.columns = [
    { header: 'Timestamp (UTC)', key: 'timestamp', width: 22 },
    { header: 'Severity', key: 'severity', width: 10 },
    { header: 'Tag', key: 'tag', width: 24 },
    { header: 'From', key: 'old_value', width: 12 },
    { header: 'To', key: 'new_value', width: 12 }
  ];
  eventsSheet.getRow(1).font = { bold: true };

  let evSql = `SELECT ts, tag, old_value, new_value, severity FROM events WHERE ts BETWEEN ? AND ?`;
  const evParams = [from, to];
  if (eventSeverity) { evSql += ` AND severity = ?`; evParams.push(eventSeverity); }
  if (eventTag) { evSql += ` AND tag = ?`; evParams.push(eventTag); }
  evSql += ` ORDER BY ts DESC`;
  const events = historyDb.prepare(evSql).all(...evParams);

  events.forEach(e => {
    eventsSheet.addRow({
      timestamp: new Date(e.ts),
      severity: e.severity,
      tag: e.tag,
      old_value: e.old_value,
      new_value: e.new_value
    });
  });
  eventsSheet.getColumn('timestamp').numFmt = 'yyyy-mm-dd hh:mm:ss';
  if (events.length) eventsSheet.autoFilter = { from: 'A1', to: 'E1' };

  // --- Trend sheet ---
  const trendSheet = workbook.addWorksheet('Trend');
  trendSheet.columns = [
    { header: 'Timestamp (UTC)', key: 'timestamp', width: 22 },
    { header: 'Tag', key: 'tag', width: 24 },
    { header: 'Value', key: 'value', width: 12 }
  ];
  trendSheet.getRow(1).font = { bold: true };

  let trSql = `SELECT ts, tag, value FROM trend WHERE ts BETWEEN ? AND ?`;
  const trParams = [from, to];
  const wantedTrend = (Array.isArray(trendTags) && trendTags.length) ? trendTags : (trendTag ? [trendTag] : []);
  if (wantedTrend.length) { trSql += ` AND tag IN (${wantedTrend.map(() => '?').join(',')})`; trParams.push(...wantedTrend); }
  trSql += ` ORDER BY tag ASC, ts ASC`;
  const trend = historyDb.prepare(trSql).all(...trParams);

  trend.forEach(p => {
    trendSheet.addRow({ timestamp: new Date(p.ts), tag: p.tag, value: p.value });
  });
  trendSheet.getColumn('timestamp').numFmt = 'yyyy-mm-dd hh:mm:ss';
  if (trend.length) trendSheet.autoFilter = { from: 'A1', to: 'C1' };

  return { workbook, eventCount: events.length, trendCount: trend.length };
}

// ============================================================
// LIVE PERSISTENT .XLSX FILE
// ------------------------------------------------------------
// SQLite (history.db) is the real source of truth - it's built for
// frequent writes. .xlsx is a zip of XML files, not a database, so
// rewriting it on every tag change would mean constant full-file
// rewrites: slow, and one crash mid-write corrupts the file. Instead
// this periodically rebuilds the full (unfiltered) workbook from
// history.db and writes it to LIVE_XLSX_PATH, so there's always a
// real Excel file on disk - openable any time, survives the app or
// the machine being closed - that lags "live" by at most one sync
// interval.
//
// Written via write-to-temp-then-rename so a crash or power loss
// mid-write can never leave a half-written/corrupt file at
// LIVE_XLSX_PATH - the rename is atomic, so the path always points
// at either the previous complete file or the new complete one.
// ============================================================

let lastLiveSyncError = null;

let liveSyncRunning = false;

async function syncLiveWorkbook() {
  if (liveSyncRunning) return;   // a slow rebuild must never overlap the next 30 s tick
  liveSyncRunning = true;
  const tmpPath = `${LIVE_XLSX_PATH}.tmp`;
  try {
    const now = Date.now();
    const { workbook, eventCount, trendCount } = await buildHistoryWorkbook({
      from: now - LIVE_XLSX_WINDOW_DAYS * DAY_MS,
      to: now,
      eventSeverity: null,
      eventTag: null,
      trendTag: null
    });

    await workbook.xlsx.writeFile(tmpPath);
    fs.renameSync(tmpPath, LIVE_XLSX_PATH); // atomic on the same filesystem

    lastLiveSyncError = null;
    console.log(`[LIVE XLSX] Synced ${eventCount} events, ${trendCount} trend points (last ${LIVE_XLSX_WINDOW_DAYS} d) -> ${LIVE_XLSX_PATH}`);
  } catch (err) {
    lastLiveSyncError = err.message;
    console.error('[LIVE XLSX] Sync failed:', err.message);
    // Best-effort cleanup of a partial temp file; ignore if it doesn't exist.
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
  } finally {
    liveSyncRunning = false;
  }
}

// Kick off an initial sync shortly after startup (so a freshly-started
// server doesn't leave a stale file on disk for a full interval), then
// keep syncing on the fixed interval for the life of the process.
setTimeout(syncLiveWorkbook, 5_000);
setInterval(syncLiveWorkbook, LIVE_XLSX_SYNC_INTERVAL_MS);

// GET /history/export.xlsx?from=<ms>&to=<ms>&severity=&eventTag=&trendTag=
// Streams a two-sheet workbook (Events, Trend) as a download. Filters mirror
// /history/events and /history/trend so the export matches what's on screen.
app.get('/history/export.xlsx', requirePermission('history'), async (req, res) => {
  try {
    const win = resolveHistoryWindow(req.query, 24 * 60 * 60 * 1000);
    if (!win) return res.status(400).json({ error: 'range must be a positive number of ms; from/to must be epoch milliseconds' });
    const { from, to } = win;

    const { workbook } = await buildHistoryWorkbook({
      from, to,
      eventSeverity: req.query.severity || null,
      eventTag: req.query.eventTag || null,
      trendTag: req.query.trendTag || null,
      trendTags: parseTagList(req.query.trendTags, 12)
    });

    const stamp = (ms) => new Date(ms).toISOString().slice(0, 10);
    const filename = `chiller-history_${stamp(from)}_to_${stamp(to)}.xlsx`;

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error('[HISTORY] /history/export.xlsx error:', err.message);
    // Headers may already be sent if the error happened mid-stream; guard against a double response.
    if (!res.headersSent) {
      res.status(500).json({ error: err.message });
    } else {
      res.end();
    }
  }
});

// GET /history/live-status - reports the persistent .xlsx file's path,
// last sync outcome, and how old its data is, so the frontend (or curl)
// can confirm the background sync is actually running.
app.get('/history/live-status', requireAuth, (req, res) => {
  let fileInfo = null;
  try {
    const stat = fs.statSync(LIVE_XLSX_PATH);
    fileInfo = { exists: true, sizeBytes: stat.size, lastModified: stat.mtime };
  } catch (_) {
    fileInfo = { exists: false };
  }
  res.json({
    path: LIVE_XLSX_PATH,
    syncIntervalMs: LIVE_XLSX_SYNC_INTERVAL_MS,
    lastSyncError: lastLiveSyncError,
    file: fileInfo
  });
});

// REST Control Endpoint
app.post('/write', requireAuth, async (req, res) => {
  const { tagName, value, dataType } = req.body;
  const user = req.session.user;

  try {
    if (!tagName || !canWriteTag(user.role, tagName)) {
      writeAudit({ user, action: 'WRITE_DENIED', tag: tagName || null, value, ip: req.ip });
      return res.status(403).json({ error: 'Access denied for this tag' });
    }

    await writeTag(tagName, value, dataType);
    writeAudit({ user, action: 'WRITE', tag: tagName, value, ip: req.ip });
    res.json({ success: true, tagName, value });
  } catch (err) {
    console.error(`[WRITE ERROR] ${tagName}:`, err.message);
    if (err.limitViolation) writeAudit({ user, action: 'WRITE_REJECTED', tag: tagName, value, ip: req.ip });
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// Authenticated WebSocket upgrade using the Express session cookie.
server.on('upgrade', (request, socket, head) => {
  sessionParser(request, {}, err => {
    const user = err ? null : syncSessionUser(request);
    if (!user) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    // Same rule as requireAuth: an account still on a temporary password gets nothing
    // (no live plant data, no tag writes) until it has chosen its own password.
    if (user.mustChangePassword) {
      socket.write('HTTP/1.1 428 Precondition Required\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!ROLE_PERMISSIONS[user.role]?.has('graphic')) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, ws => {
      wss.emit('connection', ws, request);
    });
  });
});

// WebSocket Inline Write Handler.
wss.on('connection', (socket, request) => {
  const sessionUser = request.session.user;
  socket.user = { id: sessionUser.id, username: sessionUser.username, role: sessionUser.role };
  socket.on('close', () => { if (presenceSeen.has(socket.user.id)) presenceSeen.set(socket.user.id, Date.now()); });

  // Full current state first, then live changes stream in on top of it.
  sendSnapshot(socket);

  socket.on('message', async raw => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (_) {
      socket.send(JSON.stringify({ type: 'error', error: 'Invalid JSON message' }));
      return;
    }

    // A socket can outlive a role change or deactivation; judge every command by the account as it is NOW.
    const live = getLiveUser(socket.user.id);
    if (!live || !live.is_active) {
      socket.close(4401, 'Account disabled');
      return;
    }
    if (live.must_change_password) {   // a reset was issued while this socket was open
      socket.close(4428, 'Password change required');
      return;
    }
    const user = { id: live.id, username: live.username, role: live.role };

    if (msg.type === 'sync') {   // client asked for a full refresh (e.g. tab became visible again)
      sendSnapshot(socket);
      return;
    }
    if (msg.type !== 'write') return;

    const tagName = msg.tagName || msg.tag;
    if (!tagName || !canWriteTag(user.role, tagName)) {
      writeAudit({
        user,
        action: 'WRITE_DENIED',
        tag: tagName || null,
        value: msg.value,
        ip: request.socket.remoteAddress
      });
      socket.send(JSON.stringify({ type: 'error', error: 'Access denied', tagName }));
      return;
    }

    try {
      await writeTag(tagName, msg.value, msg.dataType);
      writeAudit({
        user,
        action: 'WRITE',
        tag: tagName,
        value: msg.value,
        ip: request.socket.remoteAddress
      });
    } catch (err) {
      console.error(`[WS WRITE ERROR] ${tagName}:`, err.message);
      if (err.limitViolation) writeAudit({ user, action: 'WRITE_REJECTED', tag: tagName, value: msg.value, ip: request.socket.remoteAddress });
      socket.send(JSON.stringify({ type: 'error', error: err.message, tagName }));
    }
  });
});

server.listen(3000, () => {
  console.log('HVAC Chilled Water SCADA Gateway running on http://localhost:3000');
  initOPCUA();
});