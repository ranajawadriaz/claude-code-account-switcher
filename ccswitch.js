#!/usr/bin/env node
'use strict';
/**
 * ccswitch: keep Claude Code going across several Claude subscription accounts.
 *
 * Each account keeps its own sign-in in a private vault (~/.ccswitch/accounts.json).
 * When the account Claude Code is using reaches the 5-hour usage threshold, ccswitch puts the
 * sign-in of the account with the most 5-hour quota left into Claude Code's credentials file.
 * Running Claude Code sessions (CLI and VS Code extension) pick the new sign-in up by
 * themselves, as they do after a sign-in made in another terminal.
 *
 * ccswitch never contacts Anthropic and never uses the tokens itself. Usage figures come from
 * Claude Code (it keeps them in ~/.claude.json); signing an account in is done by Claude Code
 * ("claude auth login"); token refreshes are done by Claude Code. ccswitch only moves Claude
 * Code's own files. Nothing is ever signed out or revoked: Claude Code's own "Sign out" and
 * "Switch account" revoke the sign-in you leave, which is why they need a browser every time.
 *
 * Usage: node ccswitch.js help        (Node 18+, no dependencies)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

// ---------------------------------------------------------------- Claude Code's files
const HOME = os.homedir();
const ENV_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR ? path.resolve(process.env.CLAUDE_CONFIG_DIR) : null;
const CLAUDE_DIR = ENV_CONFIG_DIR || path.join(HOME, '.claude');
const CREDS_DIR = process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR
  ? path.resolve(process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR)
  : CLAUDE_DIR;
const CREDS_FILE = path.join(CREDS_DIR, '.credentials.json');
const REFRESH_LOCK = path.join(CREDS_DIR, '.oauth_refresh.lock'); // held by Claude Code while it refreshes
const GLOBAL_CONFIG = ENV_CONFIG_DIR ? path.join(ENV_CONFIG_DIR, '.claude.json') : path.join(HOME, '.claude.json');
const GLOBAL_CONFIG_LOCK = `${GLOBAL_CONFIG}.lock`;
const SETTINGS_FILE = path.join(CLAUDE_DIR, 'settings.json');

// ---------------------------------------------------------------- ccswitch's own files
const DATA_DIR = process.env.CCSWITCH_HOME ? path.resolve(process.env.CCSWITCH_HOME) : path.join(HOME, '.ccswitch');
const VAULT_FILE = path.join(DATA_DIR, 'accounts.json');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const LOG_FILE = path.join(DATA_DIR, 'ccswitch.log');
const OWN_LOCK = path.join(DATA_DIR, 'lock');
const PAUSE_FILE = path.join(DATA_DIR, 'paused'); // exists while automatic switching is off
const BACKUP_DIR = path.join(DATA_DIR, 'backup', 'original');
const SCRIPT_PATH = __filename;

const DEFAULT_CONFIG = {
  threshold: 90, // switch when the active account's 5-hour usage reaches this percent
  minGain: 5, // only switch to an account at least this many points below the threshold
  weeklyMax: 99, // never switch to an account whose 7-day usage is at or above this percent
  refreshMinutes: 5, // while you work, have Claude Code re-read its usage this often (0 = never)
  probeMinutes: 15, // before a switch, re-read another account's usage if its figure is older (0 = never)
  prepareAt: 80, // from this 5-hour %, read the other accounts' usage ahead of time
  notifications: true, // show a Windows/Linux desktop notification when ccswitch switches
};

const MIN_CHECK_GAP_MS = 5000; // hooks fire often; checking more than every 5 s gains nothing
const ACTIVE_GAP_CAP_MS = 3 * 60 * 1000; // a longer pause between hook events counts as idle time
const FAST_REFRESH_MS = 65 * 1000; // near the limit, fresh figures every ~minute (Claude Code writes at most once a minute)
const REFRESH_VERIFY_MS = 3 * 60 * 1000; // a refresh that left no new figure after this long counts as failed
const REFRESH_PAUSE_MS = 30 * 60 * 1000; // after 3 failed refreshes in a row, wait this long, then try again
const LOOKAHEAD_MIN = 1; // switch early if the current pace would pass the threshold within this many minutes
const REWAKES_PER_SESSION = 2; // automatic "continue" after a limit stop: at most this many per session per 10 minutes
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const BUSY = Symbol('busy');
const HOOK_EVENTS = [
  ['UserPromptSubmit', { timeout: 30 }],
  ['PostToolBatch', { async: true, timeout: 60 }],
  ['StopFailure', { asyncRewake: true, timeout: 120 }], // exit code 2 wakes Claude up to continue
];

// ---------------------------------------------------------------- small helpers
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const clone = (v) => (v === undefined || v === null ? null : JSON.parse(JSON.stringify(v)));
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const toNum = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const pct = (v) => (toNum(v) === null ? '?' : `${Math.round(v)}%`);

function log(message) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    try {
      if (fs.statSync(LOG_FILE).size > 512 * 1024) fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
    } catch {}
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} [${process.pid}] ${message}\n`);
  } catch {}
}

function parseJson(text) {
  return JSON.parse(String(text).replace(/^﻿/, ''));
}

function readJson(file, fallback) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw e;
  }
  return parseJson(text);
}

// Write to a temp file next to the target, then rename it over the target in one step.
function writeFileAtomic(file, text) {
  const tmp = path.join(
    path.dirname(file),
    `${path.basename(file)}.ccswitch-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      // Windows refuses the rename for a moment while another process has the file open.
      if (attempt >= 25 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) {
        try {
          fs.unlinkSync(tmp);
        } catch {}
        throw e;
      }
      sleepSync(40 + attempt * 20);
    }
  }
}

// A lock that works with the "proper-lockfile" locks Claude Code uses: a directory made with mkdir.
async function acquireLock(lockPath, { staleMs, waitMs }) {
  const deadline = Date.now() + waitMs;
  let takeovers = 0;
  for (;;) {
    try {
      fs.mkdirSync(lockPath);
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        try {
          fs.rmSync(lockPath, { recursive: true, force: true });
        } catch {}
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    let age;
    try {
      age = Date.now() - fs.statSync(lockPath).mtimeMs;
    } catch {
      await sleep(20); // released meanwhile
      continue;
    }
    if (age > staleMs && takeovers < 3) {
      takeovers++;
      log(`taking over the stale lock ${lockPath} (${Math.round(age / 1000)} s old)`);
      try {
        fs.rmSync(lockPath, { recursive: true, force: true });
      } catch {}
      continue;
    }
    if (Date.now() >= deadline) {
      const err = new Error(`${lockPath} is held by another process`);
      err.code = 'ELOCKED';
      throw err;
    }
    await sleep(100 + Math.floor(Math.random() * 150));
  }
}

async function withOwnLock(waitMs, fn) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  let release;
  try {
    release = await acquireLock(OWN_LOCK, { staleMs: 60000, waitMs });
  } catch (e) {
    if (e.code === 'ELOCKED') return BUSY;
    throw e;
  }
  try {
    return await fn();
  } finally {
    release();
  }
}

function fmtWhen(ms) {
  if (!toNum(ms)) return '-';
  const d = new Date(ms);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString()
    ? time
    : `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

function fmtEnds(ms) {
  if (!toNum(ms)) return '?';
  const left = ms - Date.now();
  if (left <= 0) return 'ENDED';
  return left < DAY ? `in ${Math.max(1, Math.round(left / HOUR))} h` : `in ${Math.floor(left / DAY)} days`;
}

function describeUsage(u) {
  if (!u) return 'usage not known yet';
  const reset = u.fiveHourResetsAt ? `, resets ${fmtWhen(u.fiveHourResetsAt)}` : '';
  return `5h ${pct(u.fiveHour)}${reset}; 7d ${pct(u.sevenDay)} (as of ${fmtWhen(u.fetchedAt)})`;
}

// ---------------------------------------------------------------- vault, state, config
function loadVault() {
  try {
    const v = readJson(VAULT_FILE, null) || { version: 1, accounts: {} };
    v.accounts = v.accounts || {};
    return v;
  } catch (e) {
    log(`${VAULT_FILE} is unreadable (${e.message}); using the backup copy`);
    const v = readJson(`${VAULT_FILE}.bak`, null);
    if (!v) throw e;
    v.accounts = v.accounts || {};
    return v;
  }
}

function saveVault(vault) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  try {
    fs.copyFileSync(VAULT_FILE, `${VAULT_FILE}.bak`);
  } catch {}
  writeFileAtomic(VAULT_FILE, `${JSON.stringify(vault, null, 2)}\n`);
}

function loadState() {
  let s = null;
  try {
    s = readJson(STATE_FILE, null);
  } catch {}
  s = s && typeof s === 'object' ? s : {};
  s.usage = s.usage || {};
  s.notices = Array.isArray(s.notices) ? s.notices : [];
  s.noticeKeys = s.noticeKeys || {};
  return s;
}

function saveState(state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  writeFileAtomic(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

function loadConfig() {
  let c = null;
  try {
    c = readJson(CONFIG_FILE, null);
    const missing = Object.keys(DEFAULT_CONFIG).filter((k) => !c || !(k in c));
    if (missing.length) {
      // Write the file with every option in it (keeping the user's values) so all can be edited.
      fs.mkdirSync(DATA_DIR, { recursive: true });
      writeFileAtomic(CONFIG_FILE, `${JSON.stringify({ ...DEFAULT_CONFIG, ...(c || {}) }, null, 2)}\n`);
    }
  } catch (e) {
    log(`${CONFIG_FILE} is unreadable (${e.message}); using the defaults`);
  }
  const cfg = { ...DEFAULT_CONFIG };
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (typeof DEFAULT_CONFIG[key] === 'boolean') {
      if (c && typeof c[key] === 'boolean') cfg[key] = c[key];
      continue;
    }
    const n = toNum(c && c[key]);
    if (n !== null) cfg[key] = n;
  }
  return cfg;
}

// A desktop notification, so a switch is seen even when the chat doesn't show hook messages.
function notifyDesktop(text) {
  try {
    if (process.env.CCSWITCH_INTERNAL || !loadConfig().notifications) return;
    const body = String(text).replace(/^ccswitch:\s*/, '').slice(0, 250);
    let child;
    if (process.platform === 'win32') {
      const q = (s) => s.replace(/'/g, "''");
      const ps =
        '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null; ' +
        '$t = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02); ' +
        "$x = $t.GetElementsByTagName('text'); " +
        "$null = $x.Item(0).AppendChild($t.CreateTextNode('ccswitch')); " +
        `$null = $x.Item(1).AppendChild($t.CreateTextNode('${q(body)}')); ` +
        "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($t))";
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
    } else if (process.platform === 'linux') {
      child = spawn('notify-send', ['ccswitch', body], { detached: true, stdio: 'ignore' });
    }
    if (child) {
      child.on('error', () => {});
      child.unref();
    }
  } catch {}
}

function addNotice(state, text, key) {
  const now = Date.now();
  for (const [k, at] of Object.entries(state.noticeKeys)) if (now - at > 7 * DAY) delete state.noticeKeys[k];
  if (key) {
    if (state.noticeKeys[key]) return;
    state.noticeKeys[key] = now;
  }
  state.notices.push({ at: now, text });
  state.notices = state.notices.slice(-5);
  log(`notice: ${text}`);
  notifyDesktop(text);
}

// One notice per usage window: reset times are compared to the nearest 10 minutes.
function resetKey(resetsAt) {
  return toNum(resetsAt) ? Math.round(resetsAt / (10 * 60 * 1000)) : `h${Math.floor(Date.now() / HOUR)}`;
}

function sortedAccounts(vault) {
  return Object.values(vault.accounts).sort((a, b) => String(a.addedAt).localeCompare(String(b.addedAt)));
}

function uniqueLabel(vault, wanted, selfUuid) {
  const base = String(wanted || 'account').trim().replace(/\s+/g, '-').slice(0, 24) || 'account';
  const taken = new Set(
    Object.values(vault.accounts)
      .filter((e) => e.accountUuid !== selfUuid)
      .map((e) => String(e.label).toLowerCase()),
  );
  let label = base;
  for (let i = 2; taken.has(label.toLowerCase()); i++) label = `${base}-${i}`;
  return label;
}

function newEntry(vault, uuid, oauth, profile, label) {
  const email = (profile && profile.emailAddress) || null;
  return {
    accountUuid: uuid,
    label: uniqueLabel(vault, label || (email ? email.split('@')[0] : `account-${uuid.slice(0, 4)}`), uuid),
    email,
    addedAt: new Date().toISOString(),
    claudeAiOauth: clone(oauth),
    oauthAccount: clone(profile),
    needsLogin: false,
    lastError: null,
  };
}

function resolveAccount(vault, id) {
  const list = sortedAccounts(vault);
  const s = String(id).trim().toLowerCase();
  if (/^\d+$/.test(s)) return list[Number(s) - 1] || null;
  return (
    list.find((e) => String(e.label).toLowerCase() === s) ||
    list.find((e) => String(e.email || '').toLowerCase() === s) ||
    list.find((e) => e.accountUuid.toLowerCase().startsWith(s)) ||
    list.find((e) => String(e.email || '').toLowerCase().startsWith(s)) ||
    null
  );
}

function loginEnd(entry) {
  return toNum(entry.claudeAiOauth && entry.claudeAiOauth.refreshTokenExpiresAt);
}

function loginEnded(entry, now = Date.now()) {
  const end = loginEnd(entry);
  return !!end && end <= now;
}

// ---------------------------------------------------------------- the sign-in Claude Code is using
function readClaudeCredentials() {
  let fd;
  try {
    fd = fs.openSync(CREDS_FILE, 'r');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  try {
    const mtimeMs = fs.fstatSync(fd).mtimeMs;
    const data = parseJson(fs.readFileSync(fd, 'utf8'));
    const o = data && typeof data === 'object' ? data.claudeAiOauth : null;
    return { data, mtimeMs, oauth: o && o.accessToken ? o : null };
  } finally {
    fs.closeSync(fd);
  }
}

function currentLogin() {
  const creds = readClaudeCredentials();
  const oauth = creds ? creds.oauth : null;
  let gc = null;
  try {
    gc = readJson(GLOBAL_CONFIG, null);
  } catch (e) {
    log(`cannot read ${GLOBAL_CONFIG}: ${e.message}`);
  }
  const profile = gc && gc.oauthAccount && typeof gc.oauthAccount === 'object' ? gc.oauthAccount : null;
  const profileUuid = profile ? profile.accountUuid || null : null;
  const uuid = oauth ? oauth.accountUuid || profileUuid : null;
  return { creds, oauth, uuid, gc, profileUuid, profile: profile && uuid && profileUuid === uuid ? profile : null };
}

// Brings the vault up to date with the account Claude Code is signed in with.
async function reconcile(vault) {
  const cur = currentLogin();
  if (!cur.oauth || !cur.uuid) return { cur, entry: null };
  let entry = vault.accounts[cur.uuid];
  let changed = false;
  if (!entry) {
    entry = vault.accounts[cur.uuid] = newEntry(vault, cur.uuid, cur.oauth, cur.profile);
    changed = true;
    log(`saved the signed-in account as "${entry.label}"`);
  } else {
    // Claude Code refreshes the active sign-in itself; keep the saved copy identical to it.
    if (!same(entry.claudeAiOauth, cur.oauth)) {
      entry.claudeAiOauth = clone(cur.oauth);
      entry.needsLogin = false;
      entry.lastError = null;
      changed = true;
    }
    if (cur.profile && !same(entry.oauthAccount, cur.profile)) {
      entry.oauthAccount = clone(cur.profile);
      entry.email = cur.profile.emailAddress || entry.email;
      changed = true;
    }
  }
  if (changed) saveVault(vault);
  // The profile in .claude.json names another account than the credentials do: put it right.
  if (cur.profileUuid && cur.profileUuid !== cur.uuid && entry.oauthAccount) {
    try {
      await writeProfile(entry);
      log(`set the profile in ${GLOBAL_CONFIG} back to "${entry.label}"`);
    } catch (e) {
      log(`could not fix the profile in ${GLOBAL_CONFIG}: ${e.message}`);
    }
  }
  return { cur, entry };
}

// ---------------------------------------------------------------- usage, as Claude Code reports it
function parseUsage(j, fetchedAt) {
  const windowOf = (w) =>
    w && typeof w === 'object'
      ? { pct: toNum(w.utilization_precise ?? w.utilization), resetsAt: (w.resets_at && Date.parse(w.resets_at)) || null }
      : null;
  const limits = Array.isArray(j.limits) ? j.limits : [];
  const limitOf = (kind) => {
    const l = limits.find((x) => x && x.kind === kind);
    return l ? { pct: toNum(l.percent_precise ?? l.percent), resetsAt: (l.resets_at && Date.parse(l.resets_at)) || null } : null;
  };
  let five = windowOf(j.five_hour);
  let seven = windowOf(j.seven_day);
  if (!five || five.pct === null) five = limitOf('session') || five;
  if (!seven || seven.pct === null) seven = limitOf('weekly_all') || seven;
  // Any of these at 100% blocks requests, whatever the 5-hour figure says.
  let maxPct = 0;
  for (const key of ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet']) {
    const w = windowOf(j[key]);
    if (w && w.pct !== null && w.pct > maxPct) maxPct = w.pct;
  }
  return {
    fiveHour: (five && five.pct) || 0,
    fiveHourResetsAt: (five && five.resetsAt) || null,
    sevenDay: (seven && seven.pct) || 0,
    sevenDayResetsAt: (seven && seven.resetsAt) || null,
    maxPct: Math.max(maxPct, (five && five.pct) || 0, (seven && seven.pct) || 0),
    fetchedAt: toNum(fetchedAt) || Date.now(),
  };
}

// Usage as it stands now: a window whose reset time has passed is back at 0%.
function effectiveUsage(u, now = Date.now()) {
  if (!u) return null;
  const e = { ...u };
  let reset = false;
  if (e.fiveHourResetsAt && e.fiveHourResetsAt <= now) {
    e.fiveHour = 0;
    e.fiveHourResetsAt = null;
    reset = true;
  }
  if (e.sevenDayResetsAt && e.sevenDayResetsAt <= now) {
    e.sevenDay = 0;
    e.sevenDayResetsAt = null;
    reset = true;
  }
  if (reset) e.maxPct = Math.max(e.fiveHour, e.sevenDay);
  return e;
}

// Claude Code keeps the usage of the account it is using in ~/.claude.json, but refreshes it only
// every half hour or so. Remember each figure per account (it is also how ccswitch knows the usage of
// accounts not in use), and learn how fast the active account's usage rises per minute of work
// (state.activeMs counts the working time since the last figure).
function absorbClaudeCodeUsage(state, cur) {
  const cu = cur && cur.gc && cur.gc.cachedUsageUtilization;
  if (!cu || typeof cu !== 'object' || !cu.accountUuid || !cu.utilization || typeof cu.utilization !== 'object') return;
  const fetchedAt = toNum(cu.fetchedAtMs);
  if (!fetchedAt) return;
  const prev = state.usage[cu.accountUuid];
  if (prev && prev.fetchedAt >= fetchedAt) return;
  const next = { ...parseUsage(cu.utilization, fetchedAt), source: 'claude-code', ratePerMin: null };
  const sameWindow =
    prev && prev.fiveHourResetsAt && next.fiveHourResetsAt && Math.abs(prev.fiveHourResetsAt - next.fiveHourResetsAt) < 45 * 60 * 1000;
  const isActive = cu.accountUuid === cur.uuid;
  if (sameWindow) {
    next.ratePerMin = toNum(prev.ratePerMin);
    const workedMin = (toNum(state.activeMs) || 0) / 60000;
    if (isActive && workedMin >= 3) {
      const rate = Math.max(0, (next.fiveHour - prev.fiveHour) / workedMin);
      next.ratePerMin = next.ratePerMin === null ? rate : (next.ratePerMin + rate) / 2;
    }
  }
  state.usage[cu.accountUuid] = next;
  if (isActive) state.activeMs = 0;
}

// The active account's usage now: its last figure plus what was probably used since, at the rate seen
// between Claude Code's figures. It can only make ccswitch switch earlier, never later.
function estimateActive(usage, state) {
  if (!usage) return null;
  const rate = toNum(usage.ratePerMin);
  const workedMin = (toNum(state.activeMs) || 0) / 60000;
  if (!rate || !workedMin) return usage.fiveHour;
  return Math.min(100, usage.fiveHour + rate * workedMin);
}

function pctWithEstimate(usage, estimate) {
  if (!usage) return '?';
  return estimate !== null && Math.round(estimate) > Math.round(usage.fiveHour)
    ? `${pct(usage.fiveHour)}, ~${Math.round(estimate)}% now`
    : pct(usage.fiveHour);
}

// Claude Code refreshes its usage figure only every half hour or so. While you work, have Claude Code
// itself fetch it more often: its own "/usage" command runs headless (claude -p "/usage") without
// asking the model and writes the fresh figure to ~/.claude.json. ccswitch only starts Claude Code;
// Claude Code does the request with its own sign-in. Runs in the background, never blocks a hook.
function maybeRefreshUsage(state, cur, cfg, estimate) {
  const slowMs = (toNum(cfg.refreshMinutes) || 0) * 60000;
  if (!slowMs || !cur || !cur.uuid || process.env.CCSWITCH_INTERNAL) return;
  // Near the limit one heavy reply can use several percent: refresh about every minute there.
  const everyMs = toNum(estimate) !== null && estimate >= cfg.prepareAt ? Math.min(FAST_REFRESH_MS, slowMs) : slowMs;
  const r = state.refresh && typeof state.refresh === 'object' ? state.refresh : (state.refresh = {});
  const now = Date.now();
  const { exe, shell } = findClaudeExe();
  if (shell || !fs.existsSync(exe)) return; // no Claude Code binary found
  // Older ccswitch versions turned refreshing off for good after failures (which happened right after a
  // Claude Code update). Start over then, and whenever Claude Code itself is a new version.
  if (r.disabled || (r.exe && r.exe !== exe)) {
    log(`usage refresh ${r.disabled ? 're-enabled' : 'restarted for a new Claude Code version'}: ${exe}`);
    delete r.disabled;
    delete r.verified;
    r.failures = 0;
    r.pausedUntil = 0;
    r.pending = false;
  }
  r.exe = exe;
  // Is the last run done? It is once Claude Code has written a newer figure (a run takes 10-20 s).
  if (r.pending) {
    const cu = cur.gc && cur.gc.cachedUsageUtilization;
    if (cu && toNum(cu.fetchedAtMs) >= r.startedAt - 60000) {
      r.pending = false;
      r.failures = 0;
    } else if (now - r.startedAt > REFRESH_VERIFY_MS) {
      r.pending = false;
      r.failures = (toNum(r.failures) || 0) + 1;
      log(`Claude Code's usage refresh left no new figure (${r.failures} in a row)`);
      if (r.failures >= 3) {
        // Don't keep starting runs that don't work, but never give up for good: try again later.
        r.failures = 0;
        r.pausedUntil = now + REFRESH_PAUSE_MS;
        log(`pausing usage refreshes until ${fmtWhen(r.pausedUntil)}; switching still works from Claude Code's own figures`);
      }
    } else {
      return; // still running
    }
  }
  if (r.pausedUntil && now < r.pausedUntil) return;
  const snap = state.usage[cur.uuid];
  if (snap && snap.source === 'claude-code' && now - snap.fetchedAt < everyMs) return; // fresh enough
  if (r.startedAt && now - r.startedAt < everyMs) return; // asked recently
  const env = claudeChildEnv(ENV_CONFIG_DIR);
  if (process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR) env.CLAUDE_SECURESTORAGE_CONFIG_DIR = process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const child = spawn(exe, ['-p', '/usage', '--no-session-persistence'], {
      env,
      cwd: DATA_DIR,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', (e) => log(`could not start Claude Code to refresh usage: ${e.message}`));
    child.unref();
    r.startedAt = now;
    r.pending = true;
    log('asked Claude Code to refresh its usage figures');
  } catch (e) {
    log(`could not start Claude Code to refresh usage: ${e.message}`);
  }
}

// Environment for a Claude Code run that ccswitch starts: none of the variables of the Claude Code
// session a hook runs in, the given config folder, and a marker that makes ccswitch hooks there idle.
function claudeChildEnv(configDir) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(CLAUDE|ANTHROPIC)/i.test(k)) env[k] = v;
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir;
  env.CCSWITCH_INTERNAL = '1';
  return env;
}

function runProcess(exe, args, { env, cwd, timeoutMs }) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    let timedOut = false;
    let child;
    try {
      child = spawn(exe, args, { env, cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: null, stdout: '', stderr: e.message, timedOut: false });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {}
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      if (out.length < 20000) out += d;
    });
    child.stderr.on('data', (d) => {
      if (err.length < 20000) err += d;
    });
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err, timedOut });
    };
    child.on('error', (e) => {
      err += e.message;
      finish(null);
    });
    child.on('close', (code) => finish(code));
  });
}

// Reads the usage of a saved account that is not in use, through Claude Code itself: Claude Code's
// own "/usage" runs in a throwaway config folder holding only that account's sign-in, so the account
// Claude Code is using is never touched. If Claude Code refreshes that sign-in on the way, the new
// tokens are copied back into the vault right after (the old refresh token stops working).
// Runs under the ccswitch lock, so no switch can install the same account meanwhile.
async function probeAccount(vault, state, entry, exe) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ccswitch-probe-'));
  try {
    const sent = clone(entry.claudeAiOauth);
    fs.writeFileSync(path.join(tmp, '.credentials.json'), JSON.stringify({ claudeAiOauth: sent }), { mode: 0o600 });
    const profile = clone(entry.oauthAccount) || {
      accountUuid: entry.accountUuid,
      emailAddress: entry.email || undefined,
      organizationUuid: sent ? sent.organizationUuid : undefined,
    };
    fs.writeFileSync(path.join(tmp, '.claude.json'), JSON.stringify({ oauthAccount: profile, hasCompletedOnboarding: true }, null, 2));
    const r = await runProcess(exe, ['-p', '/usage', '--no-session-persistence'], {
      env: claudeChildEnv(tmp),
      cwd: tmp,
      timeoutMs: 60000,
    });
    let after = null;
    try {
      after = readJson(path.join(tmp, '.credentials.json'), null);
    } catch {}
    const o = after && after.claudeAiOauth;
    if (o && o.refreshToken && !same(o, sent)) {
      entry.claudeAiOauth = clone(o);
      saveVault(vault);
      log(`Claude Code renewed the token of "${entry.label}" while reading its usage; saved`);
    }
    let gc = null;
    try {
      gc = readJson(path.join(tmp, '.claude.json'), null);
    } catch {}
    if (gc && gc.oauthAccount && gc.oauthAccount.accountUuid === entry.accountUuid && !same(gc.oauthAccount, entry.oauthAccount)) {
      entry.oauthAccount = clone(gc.oauthAccount);
      saveVault(vault);
    }
    const cu = gc && gc.cachedUsageUtilization;
    if (!cu || cu.accountUuid !== entry.accountUuid || !cu.utilization || typeof cu.utilization !== 'object') {
      const why = r.timedOut ? 'timed out' : `exit code ${r.code}`;
      throw new Error(`Claude Code gave no usage figures (${why}): ${String(r.stdout || r.stderr).trim().split('\n')[0].slice(0, 160)}`);
    }
    const u = { ...parseUsage(cu.utilization, cu.fetchedAtMs), source: 'claude-code-probe' };
    state.usage[entry.accountUuid] = u;
    return u;
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true }); // deleting the folder does not revoke the sign-in
    } catch {}
  }
}

// Has Claude Code re-read the usage of the account it is using, and waits until it is done ("status").
async function refreshActiveNow() {
  const { exe, shell } = findClaudeExe();
  if (shell || !fs.existsSync(exe)) return false;
  const env = claudeChildEnv(ENV_CONFIG_DIR);
  if (process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR) env.CLAUDE_SECURESTORAGE_CONFIG_DIR = process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const r = await runProcess(exe, ['-p', '/usage', '--no-session-persistence'], { env, cwd: DATA_DIR, timeoutMs: 60000 });
  if (r.code !== 0) log(`Claude Code could not refresh the current account's usage (${r.timedOut ? 'timed out' : `exit code ${r.code}`})`);
  return r.code === 0;
}

// Reads, in parallel, the usage of the given accounts whose figures are older than maxAgeMs.
async function probeAccounts(ctx, entries, maxAgeMs) {
  const now = Date.now();
  const activeUuid = ctx.cur ? ctx.cur.uuid : null;
  const todo = entries.filter((e) => {
    if (e.accountUuid === activeUuid || e.needsLogin || loginEnded(e, now)) return false;
    const u = ctx.state.usage[e.accountUuid];
    return !u || now - u.fetchedAt > maxAgeMs;
  });
  if (!todo.length) return 0;
  const { exe, shell } = findClaudeExe();
  if (shell || !fs.existsSync(exe)) return 0;
  await Promise.all(
    todo.map(async (e) => {
      try {
        const u = await probeAccount(ctx.vault, ctx.state, e, exe);
        log(`read the usage of "${e.label}" through Claude Code: 5h ${pct(u.fiveHour)}, 7d ${pct(u.sevenDay)}`);
      } catch (err) {
        log(`could not read the usage of "${e.label}": ${err.message}`);
      }
    }),
  );
  return todo.length;
}

// A turn just failed with a usage-limit error: the account is full until its window resets.
function markExhausted(state, uuid) {
  const now = Date.now();
  const prev = effectiveUsage(state.usage[uuid], now);
  const resetsAt = prev && prev.fiveHourResetsAt ? prev.fiveHourResetsAt : now + HOUR; // unknown: retry in an hour
  state.usage[uuid] = {
    fiveHour: 100,
    fiveHourResetsAt: resetsAt,
    sevenDay: prev ? prev.sevenDay : 0,
    sevenDayResetsAt: prev ? prev.sevenDayResetsAt : null,
    maxPct: 100,
    fetchedAt: now,
    source: 'limit-error',
  };
}

// ---------------------------------------------------------------- switching
function backupOriginals() {
  if (fs.existsSync(BACKUP_DIR)) return;
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  for (const file of [CREDS_FILE, GLOBAL_CONFIG]) {
    try {
      fs.copyFileSync(file, path.join(BACKUP_DIR, path.basename(file)));
    } catch {}
  }
  log(`copied the original ${CREDS_FILE} and ${GLOBAL_CONFIG} to ${BACKUP_DIR}`);
}

// Puts the account's profile into .claude.json; Claude Code and the extension show it from there.
async function writeProfile(entry) {
  const profile = clone(entry.oauthAccount) || {
    accountUuid: entry.accountUuid,
    emailAddress: entry.email || undefined,
    organizationUuid: entry.claudeAiOauth ? entry.claudeAiOauth.organizationUuid : undefined,
  };
  const release = await acquireLock(GLOBAL_CONFIG_LOCK, { staleMs: 10000, waitMs: 10000 });
  try {
    let text = null;
    try {
      text = fs.readFileSync(GLOBAL_CONFIG, 'utf8');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const gc = text ? parseJson(text) : {};
    if (same(gc.oauthAccount, profile)) return;
    gc.oauthAccount = profile;
    writeFileAtomic(GLOBAL_CONFIG, JSON.stringify(gc, null, 2) + (text && text.endsWith('\n') ? '\n' : ''));
  } finally {
    release();
  }
}

// Writes the account's sign-in into Claude Code. Returns the uuid of the account signed in before.
async function installLogin(vault, target, cur) {
  let fromUuid = null;
  // Claude Code holds this lock while it refreshes a token, so the two can't overlap.
  const release = await acquireLock(REFRESH_LOCK, { staleMs: 60000, waitMs: 15000 });
  try {
    for (let attempt = 1; ; attempt++) {
      const before = readClaudeCredentials();
      const outgoing = before ? before.oauth : null;
      fromUuid = outgoing ? outgoing.accountUuid || (cur && cur.profileUuid) || null : null;
      if (outgoing && fromUuid && fromUuid !== target.accountUuid) {
        // Keep the outgoing account's newest tokens: Claude Code may have refreshed them.
        const dep = vault.accounts[fromUuid];
        if (!dep) {
          const profile = cur && cur.profileUuid === fromUuid && cur.gc ? cur.gc.oauthAccount : null;
          vault.accounts[fromUuid] = newEntry(vault, fromUuid, outgoing, profile);
        } else if (!same(dep.claudeAiOauth, outgoing)) {
          dep.claudeAiOauth = clone(outgoing);
        }
        saveVault(vault);
      }
      const data = before && before.data && typeof before.data === 'object' ? before.data : {};
      const next = Object.assign({}, data, { claudeAiOauth: clone(target.claudeAiOauth) }); // keeps mcpOAuth etc.
      let mtimeNow = null;
      try {
        mtimeNow = fs.statSync(CREDS_FILE).mtimeMs;
      } catch {}
      if (before && mtimeNow !== before.mtimeMs) {
        if (attempt < 4) continue; // Claude Code wrote it meanwhile; read it again
        throw new Error('Claude Code kept changing its credentials file; try again');
      }
      writeFileAtomic(CREDS_FILE, JSON.stringify(next));
      break;
    }
  } finally {
    release();
  }
  await writeProfile(target);
  return fromUuid;
}

async function switchTo(ctx, target, info = {}) {
  const cur = currentLogin();
  if (cur.uuid === target.accountUuid) return { already: true, to: target };
  if (loginEnded(target)) {
    throw new Error(`the saved sign-in of "${target.label}" has ended; renew it with: ccswitch login --email ${target.email || '<address>'}`);
  }
  backupOriginals();
  const fromUuid = await installLogin(ctx.vault, target, cur);
  const from = fromUuid ? ctx.vault.accounts[fromUuid] || null : null;
  const st = ctx.state;
  const toUsage = effectiveUsage(st.usage[target.accountUuid]);
  st.activeUuid = target.accountUuid;
  st.activeMs = 0; // working time is counted per account
  st.lastActivePct = toUsage ? toUsage.fiveHour : null;
  st.lastSwitch = { at: Date.now(), from: fromUuid, to: target.accountUuid, reason: info.reason || 'manual' };
  const fromText = `${from ? `"${from.label}"` : 'the previous account'}${info.fromUsage ? ` (5h ${pctWithEstimate(info.fromUsage, info.fromEstimate ?? null)})` : ''}`;
  const toText = `"${target.label}"${toUsage ? ` (5h ${pct(toUsage.fiveHour)})` : ''}`;
  const text = `ccswitch: switched Claude account ${fromText} -> ${toText}${info.suffix || ''}`;
  if (info.notify !== false) addNotice(st, text);
  log(`${text} [${info.reason || 'manual'}]`);
  return { from, to: target, text };
}

function addAccountNotices(vault, state) {
  const now = Date.now();
  for (const e of Object.values(vault.accounts)) {
    const renew = `ccswitch login --email ${e.email || '<address>'}`;
    const end = loginEnd(e);
    if (e.needsLogin || (end && end <= now)) {
      addNotice(state, `ccswitch: "${e.label}" can't be used until it is signed in again: ${renew}`, `needslogin:${e.accountUuid}:${Math.floor(now / DAY)}`);
    } else if (end && end - now < 3 * DAY) {
      addNotice(state, `ccswitch: the saved sign-in of "${e.label}" ends ${fmtWhen(end)}; renew it with: ${renew}`, `ending:${e.accountUuid}:${end}`);
    }
  }
}

// The automatic decision. Runs under the ccswitch lock and reads only local files.
async function checkCore(ctx, opts) {
  const { vault, state, cfg } = ctx;
  const threshold = toNum(opts.threshold) ?? cfg.threshold;
  const notice = opts.dryRun ? () => {} : (text, key) => addNotice(state, text, key);
  const { cur, entry: active } = await reconcile(vault);
  ctx.cur = cur;
  if (active && state.activeUuid && state.activeUuid !== active.accountUuid) state.activeMs = 0; // switched elsewhere
  absorbClaudeCodeUsage(state, cur);
  state.activeUuid = active ? active.accountUuid : null;
  if (!active) return { action: 'none', why: 'Claude Code is not signed in with a Claude subscription' };

  if (opts.limitHit || opts.authFailed) {
    // Several windows can stop at the same moment on the account that just ran out. If ccswitch has
    // already switched for one of them, the others' stop belongs to the old account: don't blame the
    // new one, just let those windows continue too.
    const ls = state.lastSwitch;
    const sinceSwitch = ls && ls.to === active.accountUuid ? Date.now() - ls.at : Infinity;
    const fig = state.usage[active.accountUuid];
    const newOneHasRoom = fig && fig.source !== 'limit-error' && ls && fig.fetchedAt >= ls.at && fig.fiveHour < 100;
    if (sinceSwitch < 20000 || (sinceSwitch < 120000 && newOneHasRoom)) {
      return { action: 'already-switched', active, to: active, usage: effectiveUsage(fig), threshold };
    }
  }
  if (opts.limitHit) markExhausted(state, active.accountUuid);
  if (opts.authFailed) {
    active.needsLogin = true;
    active.lastError = 'Claude Code could not sign in with it';
    saveVault(vault);
  }
  const usage = effectiveUsage(state.usage[active.accountUuid]);
  const estimate = estimateActive(usage, state);
  if (usage) state.lastActivePct = estimate;
  if (opts.fromHook && !opts.dryRun) maybeRefreshUsage(state, cur, cfg, estimate);
  // Usage can race: switch early if the current pace would pass the threshold before the next fresh figure.
  const rate = usage ? toNum(usage.ratePerMin) || 0 : 0;
  const projected = usage ? Math.min(100, estimate + rate * LOOKAHEAD_MIN) : null;
  const trigger =
    !!opts.authFailed || (!!usage && (projected >= threshold || usage.sevenDay >= 100 || usage.maxPct >= 100));
  const probeMs = (toNum(cfg.probeMinutes) || 0) * 60000;
  const others = () => {
    const t = Date.now();
    return sortedAccounts(vault).filter((e) => e.accountUuid !== active.accountUuid && !e.needsLogin && !loginEnded(e, t));
  };
  if (!trigger) {
    // Getting close: read the other accounts' usage now, so the switch can go straight to the right one.
    if (probeMs && opts.allowSlow && !opts.dryRun && usage && projected >= cfg.prepareAt) await probeAccounts(ctx, others(), probeMs);
    return { action: 'none', active, usage, estimate, rate, threshold };
  }
  // Never guess: read the real usage of any account whose figures are missing or old.
  if (probeMs) await probeAccounts(ctx, others(), probeMs);

  const now = Date.now();
  const candidates = others().map((entry) => ({ entry, usage: effectiveUsage(state.usage[entry.accountUuid], now) }));
  if (!candidates.length) {
    const why = `"${active.label}" is ${opts.authFailed ? 'signed out' : `at ${pct(usage && usage.fiveHour)} of its 5-hour limit`} and there is no other account to switch to (add one with: ccswitch login --email <address>)`;
    notice(`ccswitch: ${why}`, `noother:${active.accountUuid}:${resetKey(usage && usage.fiveHourResetsAt)}`);
    return { action: 'none', active, usage, threshold, why };
  }
  // An account ccswitch has no figures for yet counts as unused.
  const used = (c) => (c.usage ? c.usage.fiveHour : 0);
  const eligible = candidates
    .filter((c) => !c.usage || (c.usage.fiveHour < threshold - cfg.minGain && c.usage.sevenDay < cfg.weeklyMax && c.usage.maxPct < 100))
    .sort((a, b) => used(a) - used(b) || (a.usage ? 0 : 1) - (b.usage ? 0 : 1) || (a.usage ? a.usage.sevenDay : 0) - (b.usage ? b.usage.sevenDay : 0));
  if (!eligible.length) {
    const resets = [{ entry: active, usage }, ...candidates]
      .filter((c) => c.usage && c.usage.fiveHourResetsAt)
      .sort((a, b) => a.usage.fiveHourResetsAt - b.usage.fiveHourResetsAt);
    const first = resets[0];
    const why = `every account is close to its limit${first ? `; the first 5-hour reset is "${first.entry.label}" at ${fmtWhen(first.usage.fiveHourResetsAt)}` : ''}`;
    notice(`ccswitch: ${why}`, `allfull:${resetKey(first && first.usage.fiveHourResetsAt)}`);
    return { action: 'none', active, usage, threshold, why, candidates };
  }
  const best = eligible[0];
  if (opts.dryRun) return { action: 'would-switch', active, usage, estimate, threshold, to: best.entry, candidates };
  try {
    const res = await switchTo(ctx, best.entry, {
      reason: opts.reason,
      fromUsage: usage,
      fromEstimate: estimate,
      suffix: opts.limitHit || opts.authFailed ? ' - Claude carries on by itself (if it doesn\'t, send "continue")' : '',
    });
    return { action: 'switched', active, usage, estimate, threshold, to: best.entry, candidates, text: res.text };
  } catch (e) {
    log(`could not switch to "${best.entry.label}": ${e.message}`);
    if (e.code === 'ELOCKED') state.lastCheckAt = 0; // Claude Code is busy refreshing; try at the next hook
    return { action: 'none', active, usage, estimate, threshold, why: `switching failed (${e.message})`, candidates };
  }
}

function isDue(state, now = Date.now()) {
  try {
    const c = readClaudeCredentials();
    const uuid = c && c.oauth ? c.oauth.accountUuid : null;
    if (uuid && uuid !== state.activeUuid) return true; // someone switched; look at the new account
  } catch {}
  return !state.lastCheckAt || now - state.lastCheckAt >= MIN_CHECK_GAP_MS;
}

async function runCheck(opts) {
  const cfg = loadConfig();
  return withOwnLock(opts.lockWaitMs || 0, async () => {
    const ctx = { vault: loadVault(), state: loadState(), cfg, cur: null };
    if (!opts.force && !isDue(ctx.state)) return { action: 'skip' };
    const prevCheckAt = toNum(ctx.state.lastCheckAt);
    ctx.state.lastCheckAt = Date.now();
    // Hooks fire only while Claude Code works, so the time between them (capped) is working time.
    if (opts.fromHook && prevCheckAt) {
      const gap = Math.min(Math.max(0, ctx.state.lastCheckAt - prevCheckAt), ACTIVE_GAP_CAP_MS);
      ctx.state.activeMs = (toNum(ctx.state.activeMs) || 0) + gap;
    }
    try {
      return await checkCore(ctx, opts);
    } finally {
      if (!opts.dryRun) addAccountNotices(ctx.vault, ctx.state);
      saveState(ctx.state);
    }
  });
}

async function takeNotices() {
  if (!loadState().notices.length) return null;
  const text = await withOwnLock(3000, async () => {
    const state = loadState();
    if (!state.notices.length) return null;
    const joined = state.notices.map((n) => n.text).join('\n');
    state.notices = [];
    saveState(state);
    return joined;
  });
  return text === BUSY ? null : text;
}

// ---------------------------------------------------------------- commands
function readStdin(timeoutMs) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    let data = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(data);
    };
    const timer = setTimeout(finish, timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
  });
}

// Called by the Claude Code hooks. Never fails the hook: problems only go to the log.
async function cmdHook() {
  let input = {};
  try {
    const text = await readStdin(2000);
    if (text.trim()) input = parseJson(text);
  } catch {}
  const event = String(input.hook_event_name || '');
  if (process.env.CCSWITCH_INTERNAL) return 0; // inside the headless Claude Code run ccswitch started itself
  if (fs.existsSync(PAUSE_FILE)) return 0; // "ccswitch off": the current account keeps going until its limit
  let message = null;
  let exitCode = 0;
  try {
    if (event === 'StopFailure') {
      const error = String(input.error || '');
      let r = null;
      if (error === 'rate_limit' || error === 'billing_error') {
        r = await runCheck({ force: true, fromHook: true, limitHit: true, reason: `a turn failed with ${error}`, lockWaitMs: 20000 });
      } else if (error === 'authentication_failed') {
        r = await runCheck({ force: true, fromHook: true, authFailed: true, reason: 'Claude Code could not sign in', lockWaitMs: 20000 });
      }
      // The reply stopped, but another account has room now: wake Claude up to carry on. The hook is an
      // asyncRewake hook, so exit code 2 makes Claude Code show this text to Claude and start a new turn.
      if (r && r !== BUSY && (r.action === 'switched' || r.action === 'already-switched') && (await allowRewake(input.session_id))) {
        const why = error === 'authentication_failed' ? 'could no longer sign in' : 'reached its usage limit';
        const from = r.action === 'switched' ? `The Claude account "${r.active.label}"` : 'The previous Claude account';
        process.stderr.write(
          `ccswitch: ${from} ${why}, so Claude Code now uses "${r.to.label}". Continue the task you were working on from where it stopped.\n`,
        );
        log(`woke Claude up to continue on "${r.to.label}" (session ${String(input.session_id || '?').slice(0, 8)})`);
        exitCode = 2;
      }
    } else if (isDue(loadState())) {
      // PostToolBatch hooks run in the background, so only they may take time to read other accounts ahead.
      await runCheck({ fromHook: true, allowSlow: event === 'PostToolBatch', reason: event || 'hook', lockWaitMs: 0 });
    }
    if (event === 'UserPromptSubmit' || (event === 'StopFailure' && exitCode === 0)) message = await takeNotices();
  } catch (e) {
    log(`hook ${event || '(no event)'} failed: ${e && e.stack ? e.stack : e}`);
  }
  if (message) process.stdout.write(`${JSON.stringify({ systemMessage: message, suppressOutput: true })}\n`);
  return exitCode;
}

// Automatic "continue" is limited per chat, so a chat can't loop when every account is full.
async function allowRewake(sessionId) {
  const key = String(sessionId || 'unknown');
  const r = await withOwnLock(5000, async () => {
    const st = loadState();
    const now = Date.now();
    const all = st.rewakes && typeof st.rewakes === 'object' && !Array.isArray(st.rewakes) ? st.rewakes : {};
    for (const k of Object.keys(all)) {
      all[k] = (Array.isArray(all[k]) ? all[k] : []).filter((t) => now - t < 10 * 60000);
      if (!all[k].length) delete all[k];
    }
    const list = all[key] || [];
    const ok = list.length < REWAKES_PER_SESSION;
    if (ok) all[key] = [...list, now];
    st.rewakes = all;
    saveState(st);
    return ok;
  });
  return r === true;
}

function printTable(head, rows) {
  const all = [head, ...rows];
  const widths = head.map((_, i) => Math.max(...all.map((r) => String(r[i]).length)));
  for (const r of all) console.log(r.map((c, i) => String(c).padEnd(widths[i])).join('  ').trimEnd());
}

function isOurHook(h) {
  return !!h && [h.command, ...(Array.isArray(h.args) ? h.args : [])].some((p) => /ccswitch\.js/i.test(String(p || '')));
}

function hooksInstalled() {
  try {
    const s = readJson(SETTINGS_FILE, null);
    return !!(s && s.hooks) && HOOK_EVENTS.every(([event]) => (s.hooks[event] || []).some((g) => (g.hooks || []).some(isOurHook)));
  } catch {
    return false;
  }
}

function automaticSwitchingText() {
  if (!hooksInstalled()) return 'Automatic switching is not set up. Set it up with: ccswitch install';
  if (fs.existsSync(PAUSE_FILE)) return 'Automatic switching is OFF: the current account is used until its limit. Turn it on with: ccswitch on';
  return 'Automatic switching is ON. Turn it off with: ccswitch off';
}

async function cmdStatus(opts = {}) {
  const cfg = loadConfig();
  const r = await withOwnLock(90000, async () => {
    const vault = loadVault();
    const state = loadState();
    const { cur } = await reconcile(vault);
    absorbClaudeCodeUsage(state, cur);
    if (!opts.quick) {
      const ctx = { vault, state, cfg, cur };
      const staleMs = 5 * 60000;
      const stale = sortedAccounts(vault).filter(
        (e) => e.accountUuid !== cur.uuid && !e.needsLogin && !loginEnded(e) && (!state.usage[e.accountUuid] || Date.now() - state.usage[e.accountUuid].fetchedAt > staleMs),
      );
      // The account in use: its figure comes from Claude Code's own file; have Claude Code re-read it if old.
      const a = cur.uuid ? state.usage[cur.uuid] : null;
      const activeStale = !!cur.uuid && (!a || a.source !== 'claude-code' || Date.now() - a.fetchedAt > 2 * 60000);
      const n = stale.length + (activeStale ? 1 : 0);
      if (n) console.log(`Asking Claude Code for the usage of ${n} account(s)... (skip with --quick)\n`);
      await Promise.all([probeAccounts(ctx, stale, staleMs), activeStale ? refreshActiveNow() : null]);
      if (activeStale) absorbClaudeCodeUsage(state, currentLogin());
    }
    saveState(state);
    return { vault, state, activeUuid: cur.uuid };
  });
  if (r === BUSY) throw new Error('ccswitch is busy in another process; try again in a few seconds');
  const list = sortedAccounts(r.vault);
  if (!list.length) {
    console.log('No accounts saved yet. Run "ccswitch add" to save the account Claude Code is signed in with.');
    return;
  }
  printTable(
    ['', '#', 'ACCOUNT', 'EMAIL', '5H USED', '5H RESETS', '7D USED', '7D RESETS', 'AS OF', 'SIGN-IN ENDS', 'NOTE'],
    list.map((e, i) => {
      const u = effectiveUsage(r.state.usage[e.accountUuid]);
      const isActive = e.accountUuid === r.activeUuid;
      let note = '';
      if (e.needsLogin || loginEnded(e)) note = `sign it in again: ccswitch login --email ${e.email || '<address>'}`;
      else if (!u) note = 'no figures yet (not used since it was added)';
      return [
        isActive ? '*' : '',
        String(i + 1),
        e.label,
        e.email || '?',
        u ? (isActive ? pctWithEstimate(u, estimateActive(u, r.state)) : pct(u.fiveHour)) : '-',
        u ? fmtWhen(u.fiveHourResetsAt) : '',
        u ? pct(u.sevenDay) : '-',
        u ? fmtWhen(u.sevenDayResetsAt) : '',
        u ? fmtWhen(u.fetchedAt) : '',
        fmtEnds(loginEnd(e)),
        note,
      ];
    }),
  );
  console.log('\n* = the account Claude Code is using. Figures come from Claude Code itself; for the other accounts they are');
  console.log('    the last known ones (a window that has reset counts as 0%).');
  console.log(`Switches at ${cfg.threshold}% of the 5-hour limit (settings: ${CONFIG_FILE}).`);
  const rf = r.state.refresh || {};
  if (rf.pausedUntil && Date.now() < rf.pausedUntil) {
    console.log(`Background usage refresh is paused until ${fmtWhen(rf.pausedUntil)} after failed attempts (see ${LOG_FILE}).`);
  }
  console.log(automaticSwitchingText());
}

async function cmdAdd(opts) {
  const r = await withOwnLock(30000, async () => {
    const vault = loadVault();
    const { entry } = await reconcile(vault);
    if (!entry) throw new Error('Claude Code is not signed in with a Claude subscription right now');
    if (opts.label) {
      entry.label = uniqueLabel(vault, opts.label, entry.accountUuid);
      saveVault(vault);
    }
    return entry;
  });
  if (r === BUSY) throw new Error('ccswitch is busy in another process; try again in a few seconds');
  console.log(`Saved "${r.label}" (${r.email || r.accountUuid}). Add your other accounts with: ccswitch login --email <address>`);
}

function findClaudeExe() {
  if (process.env.CCSWITCH_CLAUDE_EXE) return { exe: process.env.CCSWITCH_CLAUDE_EXE, shell: false };
  const found = [];
  for (const editor of ['.vscode', '.vscode-insiders', '.cursor', '.windsurf']) {
    const dir = path.join(HOME, editor, 'extensions');
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const m = /^anthropic\.claude-code-(\d+)\.(\d+)\.(\d+)/.exec(name);
      if (!m) continue;
      const exe = path.join(dir, name, 'resources', 'native-binary', process.platform === 'win32' ? 'claude.exe' : 'claude');
      if (fs.existsSync(exe)) found.push({ exe, v: [Number(m[1]), Number(m[2]), Number(m[3])] });
    }
  }
  found.sort((a, b) => b.v[0] - a.v[0] || b.v[1] - a.v[1] || b.v[2] - a.v[2]);
  if (found.length) return { exe: found[0].exe, shell: false };
  // Claude Code CLI from the native installer
  const native = path.join(HOME, '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  if (fs.existsSync(native)) return { exe: native, shell: false };
  return { exe: 'claude', shell: process.platform === 'win32' }; // e.g. installed with npm (claude.cmd)
}

// Signs an account in with Claude Code inside a throwaway config folder, so the sign-in Claude
// Code is using stays untouched (a normal sign-in would revoke it).
async function cmdLogin(opts) {
  const { exe, shell } = findClaudeExe();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ccswitch-login-'));
  try {
    const env = {};
    for (const [k, v] of Object.entries(process.env)) if (!/^(CLAUDE|ANTHROPIC)/i.test(k)) env[k] = v;
    env.CLAUDE_CONFIG_DIR = tmp;
    const args = ['auth', 'login', '--claudeai'];
    if (opts.email) args.push('--email', opts.email);
    console.log(`Signing in${opts.email ? ` ${opts.email}` : ''} with ${exe}`);
    console.log('Your browser opens the Claude sign-in page. Sign in with the account you want to add.');
    console.log('If it signs you in as the wrong account, open the link printed below in a private window.\n');
    const code = await new Promise((resolve, reject) => {
      const child = spawn(exe, args, { env, stdio: 'inherit', shell });
      child.on('error', reject);
      child.on('exit', (c) => resolve(c));
    });
    if (code !== 0) throw new Error(`the sign-in did not finish (claude auth login exited with code ${code})`);
    const creds = readJson(path.join(tmp, '.credentials.json'), null);
    const gc = readJson(path.join(tmp, '.claude.json'), null) || {};
    const oauth = creds && creds.claudeAiOauth;
    if (!oauth || !oauth.refreshToken) throw new Error('the sign-in finished, but no Claude subscription sign-in was saved');
    const uuid = oauth.accountUuid || (gc.oauthAccount && gc.oauthAccount.accountUuid);
    if (!uuid) throw new Error('could not tell which account signed in');
    const profile = gc.oauthAccount && gc.oauthAccount.accountUuid === uuid ? gc.oauthAccount : null;
    const r = await withOwnLock(60000, async () => {
      const vault = loadVault();
      let entry = vault.accounts[uuid];
      const isNew = !entry;
      if (entry) {
        entry.claudeAiOauth = clone(oauth);
        if (profile) {
          entry.oauthAccount = clone(profile);
          entry.email = profile.emailAddress || entry.email;
        }
        entry.needsLogin = false;
        entry.lastError = null;
        if (opts.label) entry.label = uniqueLabel(vault, opts.label, uuid);
      } else {
        entry = vault.accounts[uuid] = newEntry(vault, uuid, oauth, profile, opts.label);
      }
      saveVault(vault);
      // Claude Code is using this very account: give it the new sign-in too.
      const cur = currentLogin();
      let installed = false;
      if (cur.uuid === uuid) {
        backupOriginals();
        await installLogin(vault, entry, cur);
        installed = true;
      }
      return { entry, isNew, installed };
    });
    if (r === BUSY) throw new Error('ccswitch is busy in another process; run the login again');
    console.log(`\n${r.isNew ? 'Added' : 'Renewed the sign-in of'} "${r.entry.label}" (${r.entry.email || uuid}).${r.installed ? ' Claude Code now uses this new sign-in.' : ''}`);
    console.log('See all accounts with: ccswitch status');
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true }); // deleting the folder does not revoke the sign-in
    } catch {}
  }
}

async function cmdSwitch(id) {
  if (!id) throw new Error('say which account: ccswitch switch <number|label|email> (see: ccswitch status)');
  const cfg = loadConfig();
  const r = await withOwnLock(30000, async () => {
    const ctx = { vault: loadVault(), state: loadState(), cfg, cur: null };
    const { cur } = await reconcile(ctx.vault);
    ctx.cur = cur;
    absorbClaudeCodeUsage(ctx.state, cur);
    const target = resolveAccount(ctx.vault, id);
    if (!target) throw new Error(`no saved account matches "${id}" (see: ccswitch status)`);
    if (target.needsLogin) throw new Error(`"${target.label}" must be signed in again first: ccswitch login --email ${target.email || '<address>'}`);
    const res = await switchTo(ctx, target, { reason: 'manual', notify: false });
    saveState(ctx.state);
    return res;
  });
  if (r === BUSY) throw new Error('ccswitch is busy in another process; try again in a few seconds');
  if (r.already) {
    console.log(`Claude Code is already using "${r.to.label}".`);
    return;
  }
  console.log(`Switched Claude Code from ${r.from ? `"${r.from.label}"` : 'the previous account'} to "${r.to.label}".`);
  await sleep(1500);
  if (currentLogin().uuid !== r.to.accountUuid) {
    console.log('Warning: Claude Code wrote the previous account back (it was refreshing a token at that moment). Run the command again.');
  }
}

async function cmdCheck(opts) {
  const r = await runCheck({ force: true, dryRun: !!opts.dryRun, threshold: opts.threshold, reason: 'ccswitch check', lockWaitMs: 30000 });
  if (r === BUSY) throw new Error('ccswitch is busy in another process; try again in a few seconds');
  if (r.active) {
    let est = r.usage && toNum(r.estimate) !== null && Math.round(r.estimate) > Math.round(r.usage.fiveHour) ? `; estimated now ~${Math.round(r.estimate)}%` : '';
    if (toNum(r.rate)) est += `; rising ~${r.rate.toFixed(1)}%/min`;
    console.log(`Active: "${r.active.label}": ${describeUsage(r.usage)}${est}; switches at ${r.threshold}%`);
  }
  for (const c of r.candidates || []) console.log(`  "${c.entry.label}": ${describeUsage(c.usage)}`);
  if (r.action === 'switched') console.log(`Switched to "${r.to.label}".`);
  else if (r.action === 'would-switch') console.log(`Would switch to "${r.to.label}" (dry run: nothing was changed).`);
  else console.log(r.why ? `No switch: ${r.why}.` : 'No switch needed.');
}

async function cmdRemove(id) {
  if (!id) throw new Error('say which account: ccswitch remove <number|label|email>');
  const r = await withOwnLock(30000, async () => {
    const vault = loadVault();
    const e = resolveAccount(vault, id);
    if (!e) throw new Error(`no saved account matches "${id}"`);
    if (currentLogin().uuid === e.accountUuid) throw new Error(`"${e.label}" is the account Claude Code is using; switch to another one first`);
    delete vault.accounts[e.accountUuid];
    saveVault(vault);
    const state = loadState();
    delete state.usage[e.accountUuid];
    saveState(state);
    return e;
  });
  if (r === BUSY) throw new Error('ccswitch is busy in another process; try again in a few seconds');
  console.log(`Removed "${r.label}". Its sign-in was not revoked; ccswitch just stops using it.`);
}

async function cmdRename(id, wanted) {
  if (!id || !wanted) throw new Error('usage: ccswitch rename <number|label|email> <new-label>');
  const r = await withOwnLock(30000, async () => {
    const vault = loadVault();
    const e = resolveAccount(vault, id);
    if (!e) throw new Error(`no saved account matches "${id}" (see: ccswitch status)`);
    const old = e.label;
    e.label = uniqueLabel(vault, wanted, e.accountUuid);
    saveVault(vault);
    return { old, label: e.label };
  });
  if (r === BUSY) throw new Error('ccswitch is busy in another process; try again in a few seconds');
  console.log(`Renamed "${r.old}" to "${r.label}".`);
}

function cmdOnOff(on) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (on) fs.rmSync(PAUSE_FILE, { force: true });
  else fs.writeFileSync(PAUSE_FILE, `automatic switching turned off at ${new Date().toISOString()}\n`);
  log(`automatic switching turned ${on ? 'on' : 'off'}`);
  console.log(automaticSwitchingText());
}

function withoutOurHooks(groups) {
  if (!Array.isArray(groups)) return [];
  return groups
    .map((g) => ({ ...g, hooks: (Array.isArray(g.hooks) ? g.hooks : []).filter((h) => !isOurHook(h)) }))
    .filter((g) => g.hooks.length);
}

function cmdInstall() {
  const settings = readJson(SETTINGS_FILE, null) || {};
  if (fs.existsSync(SETTINGS_FILE)) fs.copyFileSync(SETTINGS_FILE, `${SETTINGS_FILE}.ccswitch-backup`);
  const hooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
  // A Volta "image" path changes when Node is upgraded; plain "node" survives that.
  const node = /[\\/]volta[\\/]tools[\\/]image[\\/]/i.test(process.execPath) ? 'node' : process.execPath.replace(/\\/g, '/');
  const script = SCRIPT_PATH.replace(/\\/g, '/');
  for (const [event, extra] of HOOK_EVENTS) {
    const groups = withoutOurHooks(hooks[event]);
    groups.push({ hooks: [{ type: 'command', command: node, args: [script, 'hook'], ...extra }] });
    hooks[event] = groups;
  }
  settings.hooks = hooks;
  fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
  writeFileAtomic(SETTINGS_FILE, `${JSON.stringify(settings, null, 2)}\n`);
  console.log(`Hooks added to ${SETTINGS_FILE}`);
  console.log('They apply to Claude Code sessions started from now on (reload the VS Code window to cover open ones).');
  console.log(automaticSwitchingText());
}

function cmdUninstall() {
  const settings = readJson(SETTINGS_FILE, null);
  if (!settings || !settings.hooks) {
    console.log('No ccswitch hooks are installed.');
    return;
  }
  fs.copyFileSync(SETTINGS_FILE, `${SETTINGS_FILE}.ccswitch-backup`);
  for (const event of Object.keys(settings.hooks)) {
    const groups = withoutOurHooks(settings.hooks[event]);
    if (groups.length) settings.hooks[event] = groups;
    else delete settings.hooks[event];
  }
  if (!Object.keys(settings.hooks).length) delete settings.hooks;
  writeFileAtomic(SETTINGS_FILE, `${JSON.stringify(settings, null, 2)}\n`);
  console.log(`ccswitch hooks removed from ${SETTINGS_FILE}`);
}

const HELP = `ccswitch: switch Claude Code between your Claude accounts automatically.

  ccswitch status [--quick]            every account's 5-hour and 7-day usage (--quick: no fresh read)
  ccswitch add [--label NAME]          save the account Claude Code is signed in with now
  ccswitch login [--email ADDRESS] [--label NAME]
                                       add (or renew) another account: one browser sign-in
  ccswitch switch <number|label|email> switch Claude Code to that account now
  ccswitch check [--dry-run] [--threshold N]
                                       switch now if the active account is over the threshold
  ccswitch off | on                    stop / resume automatic switching (when off, the
                                       current account is used until its limit)
  ccswitch install | uninstall         add / remove the Claude Code hooks (once)
  ccswitch rename <account> <new-label>
                                       change the name ccswitch shows for an account
  ccswitch remove <number|label|email> forget a saved account

Never use the extension's "Sign out" or "Switch account": they revoke the account you leave.
Settings: ${CONFIG_FILE}
Log:      ${LOG_FILE}`;

function parseArgs(argv) {
  const opts = {};
  const args = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const m = /^--(label|email|threshold)(?:=(.*))?$/.exec(a);
    if (m) opts[m[1]] = m[2] !== undefined ? m[2] : argv[++i];
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--quick') opts.quick = true;
    else args.push(a);
  }
  if (opts.threshold !== undefined && toNum(opts.threshold) === null) throw new Error('--threshold needs a number');
  if (opts.threshold !== undefined) opts.threshold = toNum(opts.threshold);
  return { opts, args };
}

async function main() {
  const [command = 'help', ...rest] = process.argv.slice(2);
  if (command === 'hook') {
    let code = 0;
    try {
      code = (await cmdHook()) || 0;
    } catch (e) {
      log(`hook failed: ${e && e.stack ? e.stack : e}`);
    }
    // Let Node end on its own rather than calling process.exit(): an exit while a handle is
    // closing can crash Node on Windows (libuv assertion), which Claude Code reports as a failed hook.
    process.stdin.destroy();
    process.exitCode = code;
    return undefined;
  }
  const { opts, args } = parseArgs(rest);
  switch (command) {
    case 'status':
    case 'ls':
      return cmdStatus(opts);
    case 'test-notification':
      notifyDesktop('ccswitch: test notification - desktop notifications work');
      console.log('Sent a test notification. If none appears, check Windows notification settings (Focus assist / Do not disturb).');
      return undefined;
    case 'add':
    case 'import':
      return cmdAdd(opts);
    case 'login':
      return cmdLogin(opts);
    case 'switch':
    case 'use':
      return cmdSwitch(args[0]);
    case 'check':
      return cmdCheck(opts);
    case 'on':
    case 'resume':
      return cmdOnOff(true);
    case 'off':
    case 'pause':
      return cmdOnOff(false);
    case 'install':
      return cmdInstall();
    case 'uninstall':
      return cmdUninstall();
    case 'remove':
    case 'rm':
      return cmdRemove(args[0]);
    case 'rename':
      return cmdRename(args[0], args[1]);
    case 'help':
    case '--help':
    case '-h':
      console.log(HELP);
      return undefined;
    default:
      throw new Error(`unknown command "${command}" (see: ccswitch help)`);
  }
}

main().catch((e) => {
  console.error(`ccswitch: ${e && e.message ? e.message : e}`);
  log(`${process.argv.slice(2).join(' ')} failed: ${e && e.stack ? e.stack : e}`);
  process.exitCode = 1;
});
