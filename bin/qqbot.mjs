#!/usr/bin/env node
/**
 * qqbot.mjs — Muse adapter for the Tencent official QQ Bot Open Platform.
 *
 * Adapted from the official lobster (OpenClaw) plugin:
 *   tencent-connect/openclaw-qqbot v2.0.4, MIT
 *   (Copyright (c) 2026 sliverp, Copyright (c) 2026 Tencent Connect)
 *   https://github.com/tencent-connect/openclaw-qqbot
 *
 * What was kept from that plugin (transport layer only, re-implemented
 * here in original code — nothing was copied wholesale):
 *   - Transport underneath: @tencent-connect/qqbot-nodejs 1.0.6
 *     (QQBot, WebSocket gateway default, token via
 *     POST https://bots.qq.com/app/getAppAccessToken).
 *   - Target parsing: `qqbot:c2c:<openid>` / `qqbot:group:<groupid>` ->
 *     SDK ReplyTarget { scope, targetId } (src/outbound/target.ts).
 *   - Middleware order (subset): errorHandler -> messageFilter ->
 *     accessPolicy -> mentionGate -> contentSanitizer -> rateLimiter ->
 *     typingIndicator (src/gateway/middleware-setup.ts).
 *   - Group defaults: requireMention true, group history not kept here.
 *   - API base default https://api.sgroup.qq.com, overridable with
 *     QQBOT_BASE_URL (src/gateway/qqbot-gateway.ts baseBotOptions).
 *   - Text chunk limit 5000 (src/channel.ts TEXT_CHUNK_LIMIT).
 *
 * What changed — the agent loop is Muse, not OpenClaw:
 *   - No OpenClaw gateway, config, runtime adapters, or agent dispatch.
 *     Inbound messages are written as JSON lines to messages.jsonl
 *     (same shape as the Telegram adapter) and Muse replies by
 *     calling this CLI's `send` command.
 *   - No OpenClaw slash commands (/bot-upgrade, /bot-logs, /bot-streaming,
 *     /bot-clear-storage, /bot-pairing). /search is a Muse-side web
 *     search, surfaced as an action — never answered from here.
 *   - No command-execution approval via QQ inline buttons. OpenClaw's
 *     approval-handler (approve:ID:allow-once|allow-always|deny) is
 *     dropped: Muse approvals happen in Muse chat. A button tap is
 *     only logged and surfaced as `approval_button_ignored`.
 *   - No STT/TTS, no voice transcription service. Inbound media
 *     IS downloaded now (see "Inbound media download" below):
 *     on arrival, `listen` starts a download of each attachment
 *     immediately (while the rkey is fresh) into `downloads/`,
 *     with 120s timeout and 3 attempts; the logged line in
 *     `messages.jsonl` is patched in place with `local_path` /
 *     `download_error` / `download_status`. The `download` command
 *     re-runs the same downloader for any logged message. No
 *     session persistence, no ref-index store, no history buffer,
 *     no concurrency-guard merge, no envelope/body assembly —
 *     those exist to build OpenClaw's agent prompt; Muse reads
 *     messages.jsonl instead.
 *   - Allowlist is private by default (empty allowlist = nobody),
 *     like the Telegram adapter — unlike the lobster plugin, whose
 *     default allowFrom is ["*"]. Owner commands: /sid for anyone,
 *     /allow /revoke /allowed owner-only.
 *
 * Credentials: ONLY from environment QQBOT_APP_ID / QQBOT_APP_SECRET
 * (or a single QQBOT_TOKEN env var in the lobster binding form
 * "AppID:AppSecret", split in memory and never written anywhere),
 * OR obtained once via the official QR flow (`login` command, same
 * @tencent-connect/qqbot-connector 1.2.0 the lobster plugin uses).
 * With `login --persist` (explicit user approval, 2026-12-08) the
 * QR-obtained credentials are also written to `.env` in this
 * directory (chmod 600, never printed or logged) so `me` / `send` /
 * `listen` can auto-load them and the bot stays online. Without
 * --persist, QR-obtained credentials are held in memory only for
 * that process and are gone when it exits.
 * The SDK has no getMe, so `me` is a token + GET /gateway check.
 *
 * IP whitelist (current state, verified 2026-12-08): the platform
 * whitelist is EMPTY, and per the official docs an empty whitelist
 * means all source IPs are allowed — that is why `me` passed on
 * this VM despite its rotating egress IP. If IPs are ever added
 * back, the rotating egress will break API calls again; do not
 * re-add any IP.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  QQBot,
  MediaFileType,
  errorHandler,
  messageFilter,
  contentSanitizer,
  mentionGate,
  rateLimiter,
  typingIndicator,
  accessPolicy,
} from '@tencent-connect/qqbot-nodejs';
import { TokenManager, ApiClient } from '@tencent-connect/qqbot-nodejs/protocol';
import { startQrConnect } from '@tencent-connect/qqbot-connector';
import QRCode from 'qrcode';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONN_DIR = path.resolve(__dirname, '..');
const STATE_PATH = path.join(CONN_DIR, 'state.json');
const MESSAGES_LOG_PATH = path.join(CONN_DIR, 'messages.jsonl');
const DOWNLOADS_DIR = path.join(CONN_DIR, 'downloads');
const DOWNLOAD_TIMEOUT_MS = 120_000;
const DOWNLOAD_MAX_BYTES = 100 * 1024 * 1024; // 100 MB per attachment
const DOWNLOAD_ATTEMPTS = 3;
const DOWNLOAD_BACKOFF_MS = [1000, 2000]; // between attempts 1->2, 2->3
const QR_PATH = path.join(CONN_DIR, 'qr.png');
const ENV_PATH = path.join(CONN_DIR, '.env');
const SDK_PKG = JSON.parse(fs.readFileSync(
  path.join(CONN_DIR, 'node_modules', '@tencent-connect', 'qqbot-nodejs', 'package.json'), 'utf-8'));
const SDK_VERSION = SDK_PKG.version;

const BASE_URL = (process.env.QQBOT_BASE_URL || 'https://api.sgroup.qq.com').replace(/\/+$/, '');
const TOKEN_BASE_URL = (process.env.QQBOT_TOKEN_BASE_URL || 'https://bots.qq.com').replace(/\/+$/, '');
const TEXT_CHUNK_LIMIT = 5000;
const DEFAULT_SUMMARY_CONFIG = {
  enabled: true, time: '07:00', timezone: 'Asia/Shanghai', hours: 24,
  target: null,
  prompt: '用简体中文总结过去24小时的 QQ 消息，分要点，标出来源聊天和重要链接，不要编造没有的消息。',
};

// ---------------------------------------------------------------- state

function defaultState() {
  return {
    allowed_openids: [],
    owner_openid: null,
    group_policy: 'open',
    group_allow_from: [],
    require_mention: true,
    summary_config: { ...DEFAULT_SUMMARY_CONFIG },
  };
}

function loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf-8'));
    return { ...defaultState(), ...raw };
  } catch { return defaultState(); }
}

function saveState(state) {
  // Re-read before saving: a long listen may have changed the file
  // (e.g. /allow handled in another process). Never wipe fresh state.
  let fresh = defaultState();
  try { fresh = { ...defaultState(), ...JSON.parse(fs.readFileSync(STATE_PATH, 'utf-8')) }; } catch { /* keep default */ }
  const merged = { ...fresh, ...state };
  fs.writeFileSync(STATE_PATH, JSON.stringify(merged, null, 2) + '\n', 'utf-8');
  return merged;
}

function out(obj) { console.log(JSON.stringify(obj, null, 0)); }
function fail(message) { out({ ok: false, error: message }); return 1; }
function redactError(err) {
  const msg = err instanceof Error ? err.message : String(err);
  // Never let a credential leak through an error string.
  return msg.replace(/QQBOT_APP_SECRET=[^\s]*/g, 'QQBOT_APP_SECRET=[redacted]')
    .replace(/clientSecret[^,}]*/g, 'clientSecret=[redacted]');
}

// ---------------------------------------------------------------- creds

// Persisted credentials (only ever written by `login --persist`, with
// the user's explicit approval). Auto-loaded only when the same
// variables are not already set in the environment, so env always wins.
function loadDotEnv() {
  if (process.env.QQBOT_APP_ID && process.env.QQBOT_APP_SECRET) return;
  let raw;
  try { raw = fs.readFileSync(ENV_PATH, 'utf-8'); } catch { return; }
  for (const line of raw.split('\n')) {
    const m = line.match(/^\s*(QQBOT_APP_ID|QQBOT_APP_SECRET|QQBOT_TOKEN)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const value = m[2].replace(/^['"]|['"]$/g, '').trim();
    if (value && !process.env[m[1]]) process.env[m[1]] = value;
  }
}

// Write credentials to .env, chmod 600. Called ONLY from `login
// --persist`. The secret is never printed, logged, or included in
// any JSON output — only the file path and a boolean are reported.
function saveCredsToEnv(creds) {
  const body = `QQBOT_APP_ID=${creds.appId}\nQQBOT_APP_SECRET=${creds.appSecret}\n`;
  fs.writeFileSync(ENV_PATH, body, { encoding: 'utf-8', mode: 0o600 });
  fs.chmodSync(ENV_PATH, 0o600);
  return ENV_PATH;
}

function getCreds() {
  loadDotEnv();
  let appId = (process.env.QQBOT_APP_ID || '').trim();
  let appSecret = (process.env.QQBOT_APP_SECRET || '').trim();
  if ((!appId || !appSecret) && process.env.QQBOT_TOKEN) {
    // Lobster binding form "AppID:AppSecret", env only, split in memory.
    const idx = process.env.QQBOT_TOKEN.indexOf(':');
    if (idx > 0) { appId = process.env.QQBOT_TOKEN.slice(0, idx); appSecret = process.env.QQBOT_TOKEN.slice(idx + 1); }
  }
  if (!appId || !appSecret) return null;
  return { appId, appSecret };
}

function requireCreds() {
  const creds = getCreds();
  if (!creds) throw new Error('missing QQBOT_APP_ID / QQBOT_APP_SECRET (or QQBOT_TOKEN as "AppID:AppSecret")');
  return creds;
}

// ---------------------------------------------------------------- targets

const OPENID_HEX_RE = /^[0-9a-fA-F]{32}$/;
const OPENID_UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Parse `qqbot:c2c:<openid>` / `qqbot:group:<id>` / bare openid -> ReplyTarget. */
function parseTarget(to) {
  if (!to || typeof to !== 'string') throw new Error('empty --to target');
  const id = to.replace(/^qqbot:/i, '');
  if (id.toLowerCase().startsWith('c2c:')) return { scope: 'c2c', targetId: id.slice(4) };
  if (id.toLowerCase().startsWith('group:')) return { scope: 'group', targetId: id.slice(6) };
  if (OPENID_HEX_RE.test(id) || OPENID_UUID_RE.test(id)) return { scope: 'c2c', targetId: id };
  throw new Error(`unparseable QQ target: ${to} (use qqbot:c2c:<openid> or qqbot:group:<groupid>)`);
}

function targetString(target) {
  return `qqbot:${target.scope}:${target.targetId}`;
}

function chunkText(text, limit = TEXT_CHUNK_LIMIT) {
  if (text.length <= limit) return [text];
  const chunks = [];
  let current = '';
  for (const line of text.split('\n')) {
    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length > limit && current) { chunks.push(current); current = line; }
    else current = candidate;
  }
  if (current) chunks.push(current);
  return chunks.length ? chunks : [text];
}

// ---------------------------------------------------------------- bot

function makeBot(creds, { sendOnly = false } = {}) {
  return new QQBot({
    appId: creds.appId,
    appSecret: creds.appSecret,
    accountId: 'default',
    markdownSupport: true,
    baseUrl: BASE_URL,
    tokenBaseUrl: TOKEN_BASE_URL,
    userAgent: `Muse-QQBot/1.0 (Node/${process.versions.node}; adapted from openclaw-qqbot 2.0.4)`,
    tokenPrefetch: sendOnly ? 'async' : 'sync',
  });
}

function logMessage(entry) {
  const line = JSON.stringify({ ts: Math.floor(Date.now() / 1000), ...entry });
  fs.appendFileSync(MESSAGES_LOG_PATH, line + '\n', 'utf-8');
  return entry;
}

// ---------------------------------------------------------------- inbound media download
//
// Diagnosis (2026-12-08, verified): an inbound image URL is
// https://multimedia.nt.qq.com.cn/download?appid=1406&fileid=...&rkey=...&spec=0.
// The host completes the TLS handshake via this VM's egress proxy
// and then takes ~92s before the first byte (earlier 15s/20s curl
// attempts timed out at HTTP 000, 0 bytes — the host is slow, not
// dead). Speed benchmark 2026-12-08 on the same live URL (219,840
// bytes): Node fetch, curl --http1.1, curl Range 0-1023, and fetch
// with Referer/Accept-Encoding/keep-alive ALL had TTFB ~91.8s and
// total ~92.5s; spec=1 / spec=100 returned 400 (after ~91.9s);
// curl --noproxy failed outright (>130s, no connect — the egress
// proxy is required). So no method is faster from this VM: the
// ~92s is a server-side first-byte delay, not protocol/headers/
// thumbnail. This downloader therefore keeps 120s timeout /
// 3 attempts, starts IMMEDIATELY on arrival (while the rkey is
// fresh) instead of minutes later, and reports the failure
// honestly instead of pretending the image was seen. A download
// may still be slow here; a China fixed-IP host / proxy would
// likely be much faster (see CONNECTOR.md "Inbound media download").
//
// The full attachment URL (with rkey) is stored in messages.jsonl
// because the `download` command needs it to re-download. It is
// NEVER printed to the console / watch.log: every console copy of
// an entry goes through publicEntry(), which truncates the URL.

function truncateAttachmentUrl(url) {
  if (!url || typeof url !== 'string') return url ?? null;
  try {
    const u = new URL(url);
    const fileid = u.searchParams.get('fileid');
    const appid = u.searchParams.get('appid');
    return `${u.origin}${u.pathname}?appid=${appid ?? ''}&fileid=${fileid ? `${fileid.slice(0, 12)}…` : ''}&rkey=[redacted]`;
  } catch { return '[unparseable url]'; }
}

function publicAttachment(a) {
  return {
    ...a,
    url: truncateAttachmentUrl(a.url),
    voice_wav_url: truncateAttachmentUrl(a.voice_wav_url),
  };
}

function publicEntry(entry) {
  return {
    ...entry,
    attachments: (entry.attachments ?? []).map(publicAttachment),
  };
}

function sanitizeFileComponent(s) {
  return String(s ?? '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'attachment';
}

function attachmentFileName(att, index) {
  const raw = att.filename ? path.basename(String(att.filename)) : '';
  const safe = sanitizeFileComponent(raw);
  if (safe && safe !== 'attachment') return safe;
  const extByType = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp', 'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'video/mp4': '.mp4' };
  return `attachment_${index}${extByType[att.content_type] || '.bin'}`;
}

function attachmentDestPath(messageId, att, index) {
  return path.join(DOWNLOADS_DIR, `${sanitizeFileComponent(messageId)}_${attachmentFileName(att, index)}`);
}

const DOWNLOAD_UA = `Muse-QQBot/1.0 (Node/${process.versions.node}; adapted from openclaw-qqbot 2.0.4)`;

/** One fetch attempt. Throws on timeout / HTTP error / oversize. Never includes the URL in the error. */
async function fetchAttachmentOnce(url) {
  const started = Date.now();
  let resp;
  try {
    resp = await fetch(url, {
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      headers: { 'User-Agent': DOWNLOAD_UA, Accept: 'image/*,*/*' },
      redirect: 'follow',
    });
  } catch (e) {
    const name = e?.name || '';
    if (name === 'TimeoutError' || name === 'AbortError') throw new Error(`timeout after ${DOWNLOAD_TIMEOUT_MS / 1000}s (no HTTP response from ${new URL(url).host})`);
    throw new Error(`fetch failed: ${redactError(e)}`);
  }
  if (!resp.ok) throw new Error(`HTTP ${resp.status} from ${new URL(url).host}`);
  const len = Number(resp.headers.get('content-length') || 0);
  if (len > DOWNLOAD_MAX_BYTES) throw new Error(`attachment larger than ${DOWNLOAD_MAX_BYTES / 1024 / 1024}MB (${len} bytes)`);
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length > DOWNLOAD_MAX_BYTES) throw new Error(`attachment larger than ${DOWNLOAD_MAX_BYTES / 1024 / 1024}MB (${buf.length} bytes)`);
  return { buf, elapsedMs: Date.now() - started };
}

/**
 * Download one attachment URL to destPath: 120s per attempt,
 * 3 attempts with backoff. Returns { ok, local_path, bytes,
 * elapsed_ms, attempts } or { ok: false, error, elapsed_ms, attempts }.
 * Error strings never contain the full URL (rkey).
 */
async function downloadAttachment(url, destPath) {
  const started = Date.now();
  let lastError = 'unknown error';
  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt++) {
    try {
      const { buf, elapsedMs } = await fetchAttachmentOnce(url);
      fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
      fs.writeFileSync(destPath, buf);
      return { ok: true, local_path: destPath, bytes: buf.length, elapsed_ms: Date.now() - started, fetch_ms: elapsedMs, attempts: attempt };
    } catch (e) {
      lastError = redactError(e);
      if (attempt < DOWNLOAD_ATTEMPTS) await new Promise((r) => setTimeout(r, DOWNLOAD_BACKOFF_MS[attempt - 1] ?? 2000));
    }
  }
  return { ok: false, error: lastError, elapsed_ms: Date.now() - started, attempts: DOWNLOAD_ATTEMPTS };
}

/**
 * Patch one logged line in messages.jsonl (matched by message_id)
 * with an updater function. Synchronous read+rewrite, so it cannot
 * interleave with the synchronous appends from logMessage().
 */
function patchLogLine(messageId, updater) {
  let lines;
  try { lines = fs.readFileSync(MESSAGES_LOG_PATH, 'utf-8').split('\n'); } catch { return false; }
  let changed = false;
  const outLines = lines.map((line) => {
    if (!line.trim()) return line;
    let obj;
    try { obj = JSON.parse(line); } catch { return line; }
    if (obj.message_id !== messageId) return line;
    updater(obj);
    changed = true;
    return JSON.stringify(obj);
  });
  if (!changed) return false;
  const tmp = `${MESSAGES_LOG_PATH}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, outLines.join('\n'), 'utf-8');
  fs.renameSync(tmp, MESSAGES_LOG_PATH);
  return true;
}

/**
 * Start downloading a logged message's attachments immediately
 * (fire-and-forget from the listen handler, so a hanging host
 * cannot stall the reply pipeline for 120s x 3). The logged line
 * is patched in place when each download finishes, with
 * attachments[i].local_path / download_error / download_status /
 * download_elapsed_ms, and a console event is emitted with the
 * (truncated) URL only.
 */
function enrichAttachmentsInBackground(entry) {
  const atts = entry.attachments ?? [];
  atts.forEach((att, index) => {
    const url = att.url || att.voice_wav_url;
    if (!url) return;
    const dest = attachmentDestPath(entry.message_id, att, index);
    downloadAttachment(url, dest).then((res) => {
      patchLogLine(entry.message_id, (obj) => {
        const a = obj.attachments?.[index];
        if (!a) return;
        if (res.ok) {
          a.local_path = res.local_path;
          a.download_status = 'ok';
          a.download_bytes = res.bytes;
        } else {
          a.download_error = res.error;
          a.download_status = 'failed';
        }
        a.download_elapsed_ms = res.elapsed_ms;
        a.download_attempts = res.attempts;
      });
      out({
        event: 'attachment_download', message_id: entry.message_id, index,
        status: res.ok ? 'ok' : 'failed',
        local_path: res.ok ? res.local_path : undefined,
        error: res.ok ? undefined : res.error,
        elapsed_ms: res.elapsed_ms, attempts: res.attempts,
        url: truncateAttachmentUrl(url),
      });
    }).catch((e) => {
      out({ event: 'attachment_download', message_id: entry.message_id, index, status: 'failed', error: redactError(e), url: truncateAttachmentUrl(url) });
    });
  });
}


// ---------------------------------------------------------------- commands

async function cmdDoctor() {
  loadDotEnv();
  const creds = getCreds();
  const state = loadState();
  const checks = {
    node: { ok: true, version: process.version },
    sdk: { ok: SDK_VERSION === '1.0.6', version: SDK_VERSION, package: '@tencent-connect/qqbot-nodejs' },
    credentials: { ok: Boolean(creds), present: Boolean(creds), app_id_present: Boolean(creds?.appId) },
    persisted_credentials: { ok: true, exists: fs.existsSync(ENV_PATH), file: ENV_PATH },
    state: { ok: fs.existsSync(STATE_PATH), allowed_openids: (state.allowed_openids || []).length, owner_openid: state.owner_openid ?? null },
    messages_log: { ok: fs.existsSync(MESSAGES_LOG_PATH) },
  };
  const ok = Object.values(checks).every((c) => c.ok);
  out({ ok, checks });
  return ok ? 0 : 1;
}

/** Verify credentials (token + GET /gateway). Returns a result object; never prints. */
async function checkMe(creds) {
  // The SDK has no getMe. Verify the credentials the way the SDK itself
  // does: fetch an access token, then GET /gateway for the WS address.
  try {
    const tm = new TokenManager({ baseUrl: TOKEN_BASE_URL });
    const token = await tm.getAccessToken(creds.appId, creds.appSecret);
    const status = tm.getStatus(creds.appId);
    const api = new ApiClient({ baseUrl: BASE_URL });
    const gw = await api.request(token, 'GET', '/gateway');
    const url = new URL(gw.url);
    return {
      ok: true, app_id: creds.appId,
      token: { status: status.status, expires_at: status.expiresAt },
      gateway: { host: url.host, protocol: url.protocol },
      base_url: BASE_URL, token_base_url: TOKEN_BASE_URL, sdk_version: SDK_VERSION,
      note: 'SDK 1.0.6 has no getMe; identity is proven by a valid token + gateway, not by a bot profile call.',
    };
  } catch (e) { return { ok: false, error: `me failed: ${redactError(e)}` }; }
}

async function cmdMe(credsOverride) {
  let creds;
  try { creds = credsOverride || requireCreds(); } catch (e) { return fail(redactError(e)); }
  const res = await checkMe(creds);
  if (!res.ok) return fail(res.error);
  out(res);
  return 0;
}

async function cmdSend(args) {
  let creds;
  try { creds = requireCreds(); } catch (e) { return fail(redactError(e)); }
  let target;
  try { target = parseTarget(args.to); } catch (e) { return fail(redactError(e)); }
  if (!args.text) return fail('--text is required');
  const bot = makeBot(creds, { sendOnly: true });
  const results = [];
  try {
    for (const chunk of chunkText(args.text)) {
      const res = await bot.sendText(args.replyTo ? { ...target, msgId: args.replyTo } : target, chunk);
      results.push({ ok: true, message_id: res.id, target: targetString(target) });
    }
  } catch (e) { return fail(`send failed: ${redactError(e)}`); }
  out(results.length === 1 ? results[0] : { ok: true, results });
  return 0;
}

const MEDIA_KIND_TO_FILE_TYPE = { image: MediaFileType.IMAGE, voice: MediaFileType.VOICE, video: MediaFileType.VIDEO, file: MediaFileType.FILE };

async function cmdSendFile(args) {
  let creds;
  try { creds = requireCreds(); } catch (e) { return fail(redactError(e)); }
  let target;
  try { target = parseTarget(args.to); } catch (e) { return fail(redactError(e)); }
  const kind = (args.kind || 'image').toLowerCase();
  if (!MEDIA_KIND_TO_FILE_TYPE[kind]) return fail(`unknown --kind ${args.kind}, use image|voice|video|file`);
  if (!args.file || !fs.existsSync(args.file)) return fail(`file not found: ${args.file}`);
  const bot = makeBot(creds, { sendOnly: true });
  try {
    const res = await bot.sendMedia({
      target: args.replyTo ? { ...target, msgId: args.replyTo } : target,
      fileType: MEDIA_KIND_TO_FILE_TYPE[kind],
      localPath: path.resolve(args.file),
      fileName: args.fileName || path.basename(args.file),
      content: args.caption || undefined,
    });
    out({ ok: true, message_id: res.message?.id ?? null, target: targetString(target), kind });
    return 0;
  } catch (e) { return fail(`send-file failed: ${redactError(e)}`); }
}

function cmdAllow(args) {
  const state = loadState();
  const allowed = [...(state.allowed_openids || [])];
  if (!allowed.includes(args.openid)) allowed.push(args.openid);
  state.allowed_openids = allowed;
  if (!state.owner_openid) state.owner_openid = args.openid;
  saveState(state);
  out({ ok: true, allowed_openids: allowed, owner_openid: state.owner_openid });
  return 0;
}

function cmdRevoke(args) {
  const state = loadState();
  state.allowed_openids = (state.allowed_openids || []).filter((id) => id !== args.openid);
  if (state.owner_openid === args.openid) state.owner_openid = state.allowed_openids[0] ?? null;
  saveState(state);
  out({ ok: true, allowed_openids: state.allowed_openids, owner_openid: state.owner_openid });
  return 0;
}

function cmdAllowed() {
  const state = loadState();
  out({ ok: true, allowed_openids: state.allowed_openids || [], owner_openid: state.owner_openid ?? null });
  return 0;
}

function cmdDownload(args) {
  const messageId = args.messageId || args.message_id;
  if (!messageId) return fail('--message-id is required');
  const index = args.index === undefined ? 0 : Number(args.index);
  if (!Number.isInteger(index) || index < 0) return fail('--index must be a non-negative integer');
  let entry = null;
  try {
    for (const line of fs.readFileSync(MESSAGES_LOG_PATH, 'utf-8').split('\n')) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj.message_id === messageId) { entry = obj; break; }
    }
  } catch { return fail(`no messages log found at ${MESSAGES_LOG_PATH}`); }
  if (!entry) return fail(`message not found: ${messageId}`);
  const att = (entry.attachments ?? [])[index];
  if (!att) return fail(`message ${messageId} has no attachment at index ${index}`);
  const url = att.url || att.voice_wav_url;
  if (!url) return fail(`attachment ${index} of message ${messageId} has no download URL`);
  const dest = attachmentDestPath(messageId, att, index);
  return downloadAttachment(url, dest).then((res) => {
    if (res.ok) {
      patchLogLine(messageId, (obj) => {
        const a = obj.attachments?.[index];
        if (!a) return;
        a.local_path = res.local_path;
        a.download_status = 'ok';
        a.download_bytes = res.bytes;
        a.download_elapsed_ms = res.elapsed_ms;
        a.download_attempts = res.attempts;
      });
      out({ ok: true, message_id: messageId, index, local_path: res.local_path, bytes: res.bytes, elapsed_ms: res.elapsed_ms, attempts: res.attempts, content_type: att.content_type ?? null, filename: att.filename ?? null });
      return 0;
    }
    patchLogLine(messageId, (obj) => {
      const a = obj.attachments?.[index];
      if (!a) return;
      a.download_error = res.error;
      a.download_status = 'failed';
      a.download_elapsed_ms = res.elapsed_ms;
      a.download_attempts = res.attempts;
    });
    return fail(`download failed: ${res.error} (attempts: ${res.attempts}, elapsed_ms: ${res.elapsed_ms})`);
  });
}

function loadMessages(hours) {
  const cutoff = Math.floor(Date.now() / 1000) - hours * 3600;
  try {
    return fs.readFileSync(MESSAGES_LOG_PATH, 'utf-8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((e) => e && e.ts >= cutoff);
  } catch { return []; }
}

function cmdSummaryData(args) {
  const hours = args.hours || 24;
  const messages = loadMessages(hours);
  // Summary output must not carry the full attachment URLs (rkey).
  out({ ok: true, hours, count: messages.length, messages: messages.map(publicEntry) });
  return 0;
}

// ---------------------------------------------------------------- listen

function isAllowed(state, scope, senderId, groupOpenid) {
  const allowed = state.allowed_openids || [];
  if (scope === 'group') {
    if (state.group_policy === 'disabled') return false;
    if (state.group_policy === 'allowlist') {
      const list = (state.group_allow_from || []).map(String);
      if (!list.length) return false;
      return list.includes('*') || list.includes(String(groupOpenid));
    }
    return true; // group_policy open: any group, sender gating happens via c2c allowlist only for /allow commands
  }
  return allowed.includes('*') || allowed.includes(String(senderId));
}

async function cmdListen(args, credsOverride) {
  let creds;
  try { creds = credsOverride || requireCreds(); } catch (e) { return fail(redactError(e)); }
  const seconds = Number(args.seconds || 0);
  const bot = makeBot(creds);
  const startedAt = Date.now();
  let received = 0, visible = 0, blocked = 0, searchRequests = 0;

  // Middleware chain adapted from the lobster plugin's middleware-setup.ts.
  // Dropped vs lobster: policyInjector + dynamicAccessControl (replaced by
  // the SDK's declarative accessPolicy + a live re-check in the handler),
  // historyBuffer, concurrencyGuard, quoteRef, attachmentProcessor (STT),
  // envelopeFormatter — all of those build OpenClaw's agent prompt.
  bot.use(errorHandler());
  bot.use(messageFilter({ skipSelfEcho: false }));
  // c2c is deliberately 'open' at SDK level: /sid must work for a
  // stranger (they need their openid to ask the owner for /allow),
  // and the handler below enforces the allowlist and logs blocks.
  // The lobster plugin does the same thing in its own access control
  // (empty allowFrom passes through); the difference here is that
  // the enforcement point is the handler, not the middleware.
  bot.use(accessPolicy({
    c2c: { mode: 'open' },
    group: (() => { const s = loadState(); if (s.group_policy === 'disabled') return { mode: 'disabled' }; if (s.group_policy === 'allowlist') return { mode: 'allowlist', allow: s.group_allow_from || [] }; return { mode: 'open' }; })(),
    onBlock: () => { blocked += 1; },
  }));
  bot.use(mentionGate());
  bot.use(contentSanitizer());
  bot.use(rateLimiter());
  bot.use(typingIndicator());

  const sendReply = async (target, text) => {
    try { await bot.sendText(target, text); return true; } catch { return false; }
  };

  bot.on('ready', () => out({ event: 'ready', base_url: BASE_URL }));
  bot.on('resumed', () => out({ event: 'resumed' }));
  bot.on('error', (err) => out({ event: 'error', error: redactError(err) }));

  bot.on('interaction', async (_ctx, event) => {
    // Lobster resolves OpenClaw approval buttons (approve:ID:decision)
    // and config queries here. Muse approvals happen in Muse chat, so
    // the adapter only acknowledges and surfaces the tap.
    try { await bot.acknowledgeInteraction(event.id); } catch { /* ignore */ }
    const data = event.data?.resolved?.button_data ?? event.data?.button_data ?? null;
    out({ event: 'interaction', action: 'approval_button_ignored', button_data: typeof data === 'string' && data.startsWith('approve:') ? data : null, note: 'Muse approvals happen in Muse chat, not via QQ buttons.' });
  });

  bot.on('message', async (ctx, msg) => {
    received += 1;
    const state = loadState(); // re-read every message: /allow takes effect live
    const scope = msg.replyTarget.scope; // 'c2c' | 'group'
    const groupOpenid = scope === 'group' ? msg.replyTarget.targetId : undefined;
    const senderId = msg.author?.id ?? msg.senderId;
    const senderName = msg.author?.name ?? msg.senderName;
    const wasMentioned = ctx.state?.mention?.wasMentioned ?? false;
    const text = (msg.content ?? '').trim();

    const entry = {
      message_id: msg.messageId,
      kind: msg.kind,
      scope,
      target: targetString(msg.replyTarget),
      group_openid: groupOpenid ?? null,
      user_openid: scope === 'c2c' ? senderId : null,
      from_openid: senderId,
      from_name: senderName ?? null,
      was_mentioned: wasMentioned,
      text: msg.content ?? '',
      attachments: (msg.attachments ?? []).map((a) => ({
        content_type: a.content_type, url: a.url ?? null, filename: a.filename ?? null,
        voice_wav_url: a.voice_wav_url ?? null, asr_refer_text: a.asr_refer_text ?? null,
      })),
    };

    // Group @mention gating (lobster default requireMention=true).
    if (scope === 'group' && state.require_mention !== false && !wasMentioned) {
      out({ ...publicEntry(entry), text: '[skipped: group message without @bot]', skipped: 'not_mentioned' });
      return;
    }

    // Auth commands — handled here, never passed on as normal messages.
    if (text.startsWith('/')) {
      const parts = text.split(/\s+/);
      const cmd = parts[0].split('@')[0].toLowerCase();
      if (cmd === '/sid') {
        await sendReply(msg.replyTarget, `你的用户 openid 是：${senderId}\n当前聊天是：${targetString(msg.replyTarget)}\n把 openid 发给管理员，管理员用 /allow <openid> 授权后才能使用。`);
        logMessage({ ...entry, text: '/sid', handled: 'auth' });
        return;
      }
      if (cmd === '/allow' || cmd === '/revoke' || cmd === '/allowed') {
        const owner = state.owner_openid;
        const isOwner = owner && (senderId === owner || (scope === 'c2c' && senderId === owner));
        if (!isOwner) { logMessage({ ...entry, text: cmd, handled: 'auth-blocked' }); return; }
        if (cmd === '/allowed') {
          await sendReply(msg.replyTarget, `已授权的 openid：\n${(state.allowed_openids || []).join('\n') || '（无）'}`);
        } else if (parts.length < 2) {
          await sendReply(msg.replyTarget, `用法：${cmd} <openid>`);
        } else if (cmd === '/allow') {
          cmdAllow({ openid: parts[1] });
          await sendReply(msg.replyTarget, `已授权 ${parts[1]}，现在可以使用 bot 了。`);
        } else {
          cmdRevoke({ openid: parts[1] });
          await sendReply(msg.replyTarget, `已取消授权 ${parts[1]}。`);
        }
        logMessage({ ...entry, text: cmd, handled: 'auth' });
        return;
      }
      if (cmd === '/start' || cmd === '/help') {
        if (!isAllowed(state, scope, senderId, groupOpenid)) {
          await sendReply(msg.replyTarget, '这是私人 bot，请先发 /sid 获取你的 openid，发给管理员授权后才能使用。');
          logMessage({ ...entry, text: cmd, handled: 'auth' });
          return;
        }
        if (cmd === '/start') {
          await sendReply(msg.replyTarget, '你好呀，我是绘里酱，有什么想聊的或者想让我帮忙的都可以直接说哦~');
        } else {
          await sendReply(msg.replyTarget, '我是绘里酱，你的私人助手~\n指令：\n/sid 查看你的用户 ID\n/search <关键词> 帮你上网搜\n/help 查看这个列表\n私聊直接说话就行，群里 @ 我也能回。发图给我也看得懂，下图要等一分多钟哦。');
        }
        logMessage({ ...entry, text: cmd, handled: 'auth' });
        return;
      }
      if (cmd === '/search') {
        const query = text.slice('/search'.length).trim() || null;
        searchRequests += 1;
        const rec = { ...entry, action: query ? 'search_web' : 'search_usage', query };
        logMessage(rec);
        out(publicEntry(rec));
        visible += 1;
        return;
      }
    }

    if (!isAllowed(state, scope, senderId, groupOpenid)) {
      blocked += 1;
      logMessage({ ...entry, text: '[blocked: not authorized]', attachments: [] });
      out({ ...publicEntry(entry), text: '[blocked: not authorized]', attachments: [], allowed: false });
      return;
    }

    visible += 1;
    // Inbound media: start the download RIGHT NOW, while the rkey
    // is fresh. The log line goes out first (marked pending), the
    // download runs in the background so a hanging host cannot
    // stall replies, and enrichAttachmentsInBackground() patches
    // the same line in messages.jsonl with local_path /
    // download_error when it finishes.
    const logged = { ...entry, allowed: true };
    for (const a of logged.attachments ?? []) {
      if (a.url || a.voice_wav_url) a.download_status = 'pending';
    }
    logMessage(logged);
    out({ ...publicEntry(logged), allowed: true });
    enrichAttachmentsInBackground(logged);
  });

  let stopTimer = null;
  const finish = async (reason) => {
    try { await bot.stop(); } catch { /* ignore */ }
    out({ ok: true, finished: reason, seconds_elapsed: Math.round((Date.now() - startedAt) / 1000), received, visible, blocked, search_requests: searchRequests });
    process.exit(0);
  };
  process.on('SIGINT', () => finish('interrupted'));
  process.on('SIGTERM', () => finish('terminated'));
  if (seconds > 0) stopTimer = setTimeout(() => finish('timeout'), seconds * 1000);

  try {
    await bot.start();
  } catch (e) {
    if (stopTimer) clearTimeout(stopTimer);
    return fail(`listen failed: ${redactError(e)}`);
  }
  // bot.start() resolves only on stop; the summary is printed by finish().
  return 0;
}

// ---------------------------------------------------------------- login (official QR connect)

// Save the QR the connector hands back as a PNG at QR_PATH.
// onQrDisplayed gives either a data URL (decode it) or the https
// connect page URL (render a QR code for it). Nothing credential-like
// is written: the URL only carries a one-time bind task id.
async function saveQrPng(url) {
  if (typeof url === 'string' && url.startsWith('data:image/')) {
    const m = url.match(/^data:image\/[a-zA-Z]+;base64,([A-Za-z0-9+/=]+)$/);
    if (!m) throw new Error('unparseable QR data URL');
    fs.writeFileSync(QR_PATH, Buffer.from(m[1], 'base64'));
    return QR_PATH;
  }
  if (typeof url !== 'string' || !url.startsWith('https://')) throw new Error(`unexpected QR value: ${typeof url}`);
  await QRCode.toFile(QR_PATH, url, { width: 512, margin: 2, errorCorrectionLevel: 'M' });
  return QR_PATH;
}

/** Add an openid to the allowlist without printing anything. First one becomes owner. */
function addOwnerOpenid(openid) {
  const state = loadState();
  const allowed = [...(state.allowed_openids || [])];
  if (!allowed.includes(openid)) allowed.push(openid);
  state.allowed_openids = allowed;
  if (!state.owner_openid) state.owner_openid = openid;
  saveState(state);
  return state;
}

/**
 * Official QR-code connect, same SDK the lobster plugin uses
 * (@tencent-connect/qqbot-connector 1.2.0, startQrConnect with
 * onQrDisplayed / onSuccess / onFailure, source 'muse').
 * Flow: print QR -> wait for the phone-QQ scan -> credentials arrive
 * in memory only -> run the `me` check with them -> optionally keep
 * listening in the same process. With --persist (explicit user
 * approval), the credentials are ALSO written to `.env` (chmod 600)
 * so later `me` / `send` / `listen` runs can auto-load them and the
 * bot stays online. Without --persist the AppSecret is never printed,
 * never written to state.json / messages.jsonl / any file, and is
 * gone when the process exits.
 */
async function cmdLogin(args) {
  const listenSeconds = args.listenSeconds === undefined ? 0 : Number(args.listenSeconds);
  const timeoutSeconds = args.timeoutSeconds === undefined ? 180 : Number(args.timeoutSeconds);
  const persist = args.persist === true || args.persist === 'true';
  if (!Number.isFinite(listenSeconds) || listenSeconds < 0) return fail('--listen-seconds must be a non-negative number of seconds');
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) return fail('--timeout-seconds must be a positive number of seconds');

  const creds = await new Promise((resolve, reject) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      dispose();
      reject(new Error(`login timed out after ${timeoutSeconds}s: QR was not scanned`));
    }, timeoutSeconds * 1000);
    const dispose = startQrConnect(
      {
        onQrDisplayed: (url) => {
          saveQrPng(url).then(() => {
            out({ ok: true, event: 'qr_displayed', qr_file: QR_PATH, qr_url: url, instruction: '请使用手机 QQ 扫描二维码完成绑定' });
          }).catch((e) => {
            out({ ok: false, event: 'qr_displayed', error: `could not save QR image: ${redactError(e)}`, instruction: '请使用手机 QQ 扫描二维码完成绑定' });
          });
        },
        onQrExpired: () => out({ ok: true, event: 'qr_expired', note: '二维码已过期，正在刷新…' }),
        onSuccess: (list) => {
          clearTimeout(timer);
          if (!list || list.length === 0) { reject(new Error('QR scan succeeded but no credentials were returned')); return; }
          resolve(list[0]);
        },
        onFailure: (err) => {
          clearTimeout(timer);
          reject(timedOut ? new Error(`login timed out after ${timeoutSeconds}s: QR was not scanned`) : err);
        },
      },
      { displayQrCodeToConsole: true, source: 'muse' },
    );
  }).catch((e) => ({ __loginError: e }));

  if (creds.__loginError) return fail(`login failed: ${redactError(creds.__loginError)}`);

  // Credentials are in memory only from here on. Verify them with me.
  const me = await checkMe({ appId: creds.appId, appSecret: creds.appSecret });
  if (!me.ok) {
    const ipBlocked = /接口访问源IP不在白名单/.test(me.error || '');
    return fail(ipBlocked
      ? `${me.error} — 扫码只拿到了凭据，API 调用仍被 QQ 的 IP 白名单拦下。2026-12-08 白名单是空的（空 = 全部放行）才通过；如果白名单里又加了 IP，本机轮换的出口 IP 下次还会变，请先把白名单清空再试。`
      : me.error);
  }

  // Like lobster's finalize: the scanning user's openid becomes the owner.
  let ownerSet = false;
  if (creds.userOpenid) {
    const state = addOwnerOpenid(creds.userOpenid);
    ownerSet = state.owner_openid === creds.userOpenid;
  }
  // Persist only with the explicit --persist flag, and only after
  // the credentials have passed the `me` check above.
  let persisted = false;
  let envFile = null;
  if (persist) {
    envFile = saveCredsToEnv({ appId: creds.appId, appSecret: creds.appSecret });
    persisted = true;
  }
  out({
    ok: true, event: 'login_success', app_id: creds.appId,
    user_openid: creds.userOpenid ?? null, owner_set: ownerSet,
    me: { token_status: me.token?.status ?? null, gateway_host: me.gateway?.host ?? null },
    persisted, env_file: envFile,
    note: persisted
      ? 'Credentials saved to .env (chmod 600) for persistent use. AppSecret is never printed or logged.'
      : 'AppSecret is held in memory only for this process and is never printed or written to any file.',
  });

  if (listenSeconds > 0) {
    // Continue in the SAME process with the in-memory credentials,
    // so the secret never needs to be persisted or re-entered.
    return await cmdListen({ seconds: listenSeconds }, { appId: creds.appId, appSecret: creds.appSecret });
  }
  return 0;
}

// ---------------------------------------------------------------- main

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { args[key] = next; i += 1; }
      else args[key] = true;
    } else args._.push(a);
  }
  return args;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  // Normalise common flag spellings.
  if (args.to === undefined && args.target) args.to = args.target;
  if (args.openid === undefined && args.chatId) args.openid = args.chatId;
  if (args.hours !== undefined) args.hours = Number(args.hours);
  if (args.seconds !== undefined) args.seconds = Number(args.seconds);
  if (args.listenSeconds !== undefined) args.listenSeconds = Number(args.listenSeconds);
  if (args.timeoutSeconds !== undefined) args.timeoutSeconds = Number(args.timeoutSeconds);
  try {
    switch (cmd) {
      case 'doctor': return await cmdDoctor();
      case 'me': return await cmdMe();
      case 'login':
        if (args.help) {
          out({ ok: true, usage: 'qqbot.mjs login [--listen-seconds N] [--timeout-seconds 180] [--persist]', note: 'Official QR connect: scan with mobile QQ. Credentials stay in memory only for this process unless --persist is given, which saves them to .env (chmod 600) so the bot stays online. With --listen-seconds N, keeps listening after a successful login.' });
          return 0;
        }
        return await cmdLogin(args);
      case 'send': return await cmdSend(args);
      case 'send-file': case 'send-media': return await cmdSendFile(args);
      case 'download':
        if (args.help) {
          out({ ok: true, usage: 'qqbot.mjs download --message-id <id> [--index 0]', note: 'Re-downloads an attachment logged in messages.jsonl with the same 120s / 3-attempt downloader as listen. Prints local_path on success.' });
          return 0;
        }
        return await cmdDownload(args);
      case 'listen': return await cmdListen(args);
      case 'allow': if (!args.openid) return fail('--openid is required'); return cmdAllow(args);
      case 'revoke': if (!args.openid) return fail('--openid is required'); return cmdRevoke(args);
      case 'allowed': return cmdAllowed();
      case 'summary-data': return cmdSummaryData(args);
      default:
        out({ ok: false, error: `unknown command: ${cmd}`, usage: 'qqbot.mjs <doctor|me|login|send|send-file|download|listen|allow|revoke|allowed|summary-data>' });
        return 1;
    }
  } catch (e) {
    return fail(redactError(e));
  }
}

process.exitCode = await main();
