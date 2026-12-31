import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { readFileSync, lstatSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { downloadBytes, imageExtension, mediaFailure } from './channel_media.mjs';
import { contextSummary, shouldQuote, updateContext } from './channel_context.mjs';
import {
  ChannelError, platformError, printResult, privateStore, readHidden, requestJson,
  enforceSendRate, requireSendPermission, timestamp, trustedUrl,
} from './channel_common.mjs';

const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
const API = 'https://api.sgroup.qq.com';
const CREDENTIALS = 'qq.json';
const storeDefault = privateStore();
const MEDIA_FILE_TYPES = { image: 1, video: 2, voice: 3, file: 4 };
const MAX_SINGLE_UPLOAD_BYTES = 20 * 1024 * 1024;

export function qqTargetPath(to) {
  if (typeof to !== 'string' || !to) throw new ChannelError('missing_target');
  let value = to.trim();
  while (/^(?:qqbot|user):/i.test(value)) value = value.replace(/^(?:qqbot|user):/i, '');
  if (value.startsWith('group:')) {
    const id = value.slice('group:'.length);
    if (!id) throw new ChannelError('missing_target');
    return { scope: 'group', id, path: `${API}/v2/groups/${encodeURIComponent(id)}` };
  }
  const id = value.startsWith('c2c:') ? value.slice('c2c:'.length) : value;
  if (!id) throw new ChannelError('missing_target');
  return { scope: 'c2c', id, path: `${API}/v2/users/${encodeURIComponent(id)}` };
}

export function qqMediaKind(filePath, explicit) {
  if (explicit) {
    if (!Object.hasOwn(MEDIA_FILE_TYPES, explicit)) throw new ChannelError('unsupported_media_kind');
    return explicit;
  }
  const suffix = extname(filePath).toLowerCase();
  if (['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp'].includes(suffix)) return 'image';
  if (['.mp4', '.mov', '.m4v'].includes(suffix)) return 'video';
  if (['.wav', '.silk', '.mp3', '.amr'].includes(suffix)) return 'voice';
  return 'file';
}

export function buildQQMediaUploadBody(bytes, kind, fileName) {
  if (!Object.hasOwn(MEDIA_FILE_TYPES, kind)) throw new ChannelError('unsupported_media_kind');
  return {
    file_type: MEDIA_FILE_TYPES[kind],
    srv_send_msg: false,
    file_data: bytes.toString('base64'),
    ...(kind === 'file' && fileName ? { file_name: fileName } : {}),
  };
}

export function buildQQMediaMessageBody(fileInfo, { text, messageId, msgSeq } = {}) {
  return {
    msg_type: 7,
    media: { file_info: fileInfo },
    msg_seq: msgSeq ?? (messageId ? 1 : Math.floor(Math.random() * 100000) + 1),
    ...(text ? { content: text } : {}),
    ...(messageId ? { msg_id: messageId } : {}),
  };
}

export function readCredentials(store = storeDefault, env = process.env) {
  const appId = env.QQBOT_APP_ID;
  const appSecret = env.QQBOT_APP_SECRET;
  if (appId && appSecret) return { appId, appSecret };
  const saved = store.read(CREDENTIALS);
  if (!saved) return null;
  if (typeof saved.appId !== 'string' || !saved.appId ||
      typeof saved.appSecret !== 'string' || !saved.appSecret) throw new ChannelError('invalid_credentials');
  return { appId: saved.appId, appSecret: saved.appSecret };
}

async function fetchToken(credentials, request) {
  const result = await request(TOKEN_URL, { body: { appId: credentials.appId, clientSecret: credentials.appSecret } });
  if (typeof result.access_token !== 'string' || !result.access_token) throw new ChannelError('token_rejected');
  return result.access_token;
}

function wsUrl(raw) {
  const url = trustedUrl(raw, 'wss:', 'qq.com');
  if (url.pathname !== '/websocket' || url.search || url.hash) throw new ChannelError('invalid_platform_url');
  return url.href;
}

export async function verifyCredentials(credentials, { request = requestJson, WebSocketImpl = globalThis.WebSocket } = {}) {
  if (!credentials) return { status: 'missing_credentials' };
  try {
    const token = await fetchToken(credentials, request);
    const gateway = await request(`${API}/gateway/bot`, { headers: { Authorization: `QQBot ${token}` } });
    if (typeof gateway.url !== 'string' || !Number.isInteger(gateway.shards) || gateway.shards < 1) {
      throw new ChannelError('invalid_gateway_response');
    }
    if (typeof WebSocketImpl !== 'function') throw new ChannelError('websocket_unavailable');
    await identifyOnce(gateway.url, token, gateway.shards, WebSocketImpl, 10_000);
    return { status: 'online' };
  } catch (error) {
    return { status: 'error', detail: platformError(error) };
  }
}

function identifyOnce(url, token, shards, WebSocketImpl, timeout) {
  return new Promise((resolve, reject) => {
    let done = false;
    const socket = new WebSocketImpl(wsUrl(url));
    const timer = setTimeout(() => finish(new ChannelError('gateway_timeout')), timeout);
    function finish(error) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.close(); } catch {}
      if (error) reject(error); else resolve();
    }
    socket.addEventListener('open', () => socket.send(JSON.stringify({ op: 2, d: {
      token: `QQBot ${token}`, intents: 1 << 25, shard: [0, shards],
    } })));
    socket.addEventListener('message', (event) => {
      let frame;
      try { frame = JSON.parse(String(event.data)); } catch { return finish(new ChannelError('invalid_gateway_frame')); }
      if (frame.op === 0 && frame.t === 'READY') finish();
      else if (frame.op === 9) finish(new ChannelError('gateway_invalid_session'));
      else if (frame.op === 10 && Number.isFinite(frame.d?.heartbeat_interval)) {
        socket.send(JSON.stringify({ op: 1, d: null }));
      }
    });
    socket.addEventListener('error', () => finish(new ChannelError('gateway_connection_failed')));
    socket.addEventListener('close', () => { if (!done) finish(new ChannelError('gateway_closed_before_ready')); });
  });
}

export async function qqMessageRecord(message, sender, { store, fetchMedia = fetch } = {}) {
  const text = typeof message.content === 'string' ? message.content : '';
  const attachments = Array.isArray(message.attachments) ? message.attachments : [];
  const kinds = [];
  const imagePaths = [];
  const voicePaths = [];
  const videoPaths = [];
  const filePaths = [];
  const transcripts = [];
  const attachmentErrors = [];
  for (const attachment of attachments) {
    const contentType = typeof attachment?.content_type === 'string' ? attachment.content_type : '';
    const kind = contentType.startsWith('image/') ? 'image'
      : contentType.startsWith('audio/') || attachment?.voice_wav_url ? 'voice'
        : contentType.startsWith('video/') ? 'video' : 'file';
    if (!kinds.includes(kind)) kinds.push(kind);
    if (kind === 'voice') {
      if (typeof attachment?.asr_refer_text === 'string' && attachment.asr_refer_text) transcripts.push(attachment.asr_refer_text);
      const voiceUrl = attachment?.voice_wav_url || attachment?.url;
      if (voiceUrl) {
        try {
          const bytes = await downloadBytes(voiceUrl, fetchMedia);
          voicePaths.push(store.writeMedia('qq', attachment?.voice_wav_url ? '.wav' : contentType.endsWith('/silk') ? '.silk' : '.audio', bytes));
        } catch (error) { attachmentErrors.push(mediaFailure(error)); }
      }
      continue;
    }
    if (kind === 'file' || kind === 'video') {
      if (attachment?.url) {
        try {
          const bytes = await downloadBytes(attachment.url, fetchMedia);
          const saved = store.writeMedia('qq', kind === 'video' ? '.mp4' : '.file', bytes);
          (kind === 'video' ? videoPaths : filePaths).push(saved);
        } catch (error) { attachmentErrors.push(mediaFailure(error)); }
      }
      continue;
    }
    if (kind !== 'image') continue;
    try {
      const bytes = await downloadBytes(attachment?.url, fetchMedia);
      imagePaths.push(store.writeMedia('qq', imageExtension(contentType), bytes));
    } catch (error) {
      attachmentErrors.push(mediaFailure(error));
    }
  }
  if (!text && !kinds.length) return null;
  return {
    time: timestamp(message.timestamp), sender,
    ...(text ? { text } : {}),
    ...(/^\/(状态|帮助|help)(?:\s|$)/i.test(text.trim()) ? { localCommand: text.trim().split(/\s+/, 1)[0] } : {}),
    ...(kinds.length ? { kind: kinds.includes('image') ? 'image' : kinds[0] } : {}),
    ...(kinds.length > 1 ? { kinds } : {}),
    ...(message.id ? { messageId: message.id } : {}),
    ...(imagePaths.length ? { imagePath: imagePaths[0] } : {}),
    ...(imagePaths.length > 1 ? { imagePaths } : {}),
    ...(voicePaths.length ? { voicePath: voicePaths[0] } : {}),
    ...(videoPaths.length ? { videoPath: videoPaths[0] } : {}),
    ...(filePaths.length ? { filePath: filePaths[0] } : {}),
    ...(transcripts.length ? { transcript: transcripts.join('\n') } : {}),
    ...(message.message_scene?.ext?.some((entry) => String(entry).startsWith('ref_msg_idx='))
      ? { quotedMessageId: message.message_scene.ext.find((entry) => String(entry).startsWith('ref_msg_idx=')).slice('ref_msg_idx='.length) } : {}),
    ...(message.group_id ? { groupId: message.group_id } : {}),
    ...(attachmentErrors.length ? { attachmentError: attachmentErrors[0] } : {}),
  };
}

export function createQQClient({ store = privateStore(), request = requestJson, readPolicy, input = readHidden,
  output = printResult, WebSocketImpl = globalThis.WebSocket, fetchMedia = fetch } = {}) {
  function credentials() { return readCredentials(store); }

  async function saveCredentials() {
    const appId = await input('输入 QQ AppID（不回显）：');
    const appSecret = await input('输入 QQ AppSecret（不回显）：');
    if (!appId || !appSecret) throw new ChannelError('missing_credentials');
    store.write(CREDENTIALS, { appId, appSecret });
    output('qq', 'credentials_saved');
  }

  async function status() {
    return { channel: 'qq', ...await verifyCredentials(credentials(), { request, WebSocketImpl }) };
  }

  async function monitor({ once = false } = {}) {
    const auth = credentials();
    if (!auth) throw new ChannelError('missing_credentials');
    let delay = 1000;
    for (;;) {
      try {
        const token = await fetchToken(auth, request);
        const gateway = await request(`${API}/gateway/bot`, { headers: { Authorization: `QQBot ${token}` } });
        let pending = Promise.resolve();
        await new Promise((resolve, reject) => {
          const socket = new WebSocketImpl(wsUrl(gateway.url));
          let heartbeat;
          let ready = false;
          let finished = false;
          let messageCount = 0;
          let pollTimer;
          const finish = (error) => {
            if (finished) return;
            finished = true;
            clearInterval(heartbeat);
            clearTimeout(pollTimer);
            try { socket.close(); } catch {}
            if (error) reject(error); else resolve();
          };
          socket.addEventListener('open', () => {});
          socket.addEventListener('message', (event) => {
            let frame;
            try { frame = JSON.parse(String(event.data)); } catch { return finish(new ChannelError('invalid_gateway_frame')); }
            if (frame.op === 10 && Number.isFinite(frame.d?.heartbeat_interval)) {
              socket.send(JSON.stringify({ op: 2, d: { token: `QQBot ${token}`, intents: 1 << 25,
                shard: [0, gateway.shards] } }));
              heartbeat = setInterval(() => socket.send(JSON.stringify({ op: 1, d: null })), frame.d.heartbeat_interval);
            } else if (frame.op === 1) {
              socket.send(JSON.stringify({ op: 1, d: null }));
            } else if (frame.op === 0 && frame.t === 'READY') {
              ready = true;
              delay = 1000;
              if (once) pollTimer = setTimeout(() => finish(), 30_000);
          } else if (frame.op === 0 && ['C2C_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE'].includes(frame.t)) {
              const message = frame.d ?? {};
            const sender = message.author?.user_openid || message.author?.id;
              if (typeof sender === 'string' && sender) {
                messageCount += 1;
                pending = pending.then(async () => {
                  const record = await qqMessageRecord(message, sender, { store, fetchMedia });
                  if (record) {
                    record.contextMessages = updateContext(store, 'qq', record);
                    store.append('qq-messages.jsonl', [record]);
                  }
                }).catch(() => {});
              }
            } else if (frame.op === 9) finish(new ChannelError('gateway_invalid_session'));
          });
          socket.addEventListener('error', () => finish(new ChannelError('gateway_connection_failed')));
          socket.addEventListener('close', () => { if (!finished) finish(ready ? null : new ChannelError('gateway_closed_before_ready')); });
        });
        await pending;
        if (once) return output('qq', 'online', { newMessages: messageCount });
      } catch (error) {
        if (once) throw error;
      }
      await sleep(delay);
      delay = Math.min(30_000, delay * 2);
    }
  }

  async function uploadMediaFile(token, target, mediaPath, kind) {
    const info = lstatSync(mediaPath);
    if (!info.isFile() || info.isSymbolicLink()) throw new ChannelError('unsafe_media_file');
    if (info.size > MAX_SINGLE_UPLOAD_BYTES) throw new ChannelError('media_too_large');
    const body = buildQQMediaUploadBody(readFileSync(mediaPath), kind, basename(mediaPath));
    const uploaded = await request(`${target.path}/files`, { headers: { Authorization: `QQBot ${token}` },
      body, timeout: 120_000 });
    if (typeof uploaded.file_info !== 'string' || !uploaded.file_info) {
      throw new ChannelError('upload_response_missing_file_info');
    }
    return uploaded.file_info;
  }

  async function send({ confirmed, to, text, mediaPath, mediaKind, messageId, feature = 'proactiveMessage',
    quote = 'auto', explicitQuote = false }) {
    if (!['proactiveMessage', 'share'].includes(feature)) throw new ChannelError('invalid_send_feature');
    requireSendPermission(feature, confirmed, readPolicy);
    if (!to || (!text && !mediaPath)) throw new ChannelError('missing_target_or_content');
    const auth = credentials();
    if (!auth) throw new ChannelError('missing_credentials');
    const target = qqTargetPath(to);
    const token = await fetchToken(auth, request);
    const timeline = store.read('qq-context.json')?.[to]?.messages ?? [];
    const quoted = shouldQuote({ mode: quote, targetMessageId: messageId, messages: timeline,
      explicit: explicitQuote || Boolean(messageId) });
    enforceSendRate(store, 'qq', to);
    if (mediaPath) {
      const kind = qqMediaKind(mediaPath, mediaKind);
      const fileInfo = await uploadMediaFile(token, target, mediaPath, kind);
      const body = buildQQMediaMessageBody(fileInfo, { text,
        messageId: quoted && messageId ? messageId : undefined });
      await request(`${target.path}/messages`, { headers: { Authorization: `QQBot ${token}` }, body });
    } else {
      await request(`${target.path}/messages`, { headers: { Authorization: `QQBot ${token}` },
        body: { content: text, msg_type: 0, ...(quoted && messageId ? { msg_id: messageId } : {}),
          msg_seq: quoted && messageId ? 1 : Math.floor(Math.random() * 100000) + 1 } });
    }
    output('qq', 'sent');
  }

  function context({ to, limit }) {
    if (!to) throw new ChannelError('missing_target');
    return contextSummary(store, 'qq', to, limit);
  }

  return { saveCredentials, status, monitor, send, context };
}

async function main([command, ...args]) {
  const client = createQQClient();
  const { values } = parseArgs({ args, options: { once: { type: 'boolean' }, 'confirm-user-request': { type: 'boolean' },
    to: { type: 'string' }, text: { type: 'string' }, 'message-id': { type: 'string' }, quote: { type: 'string' },
    'media-path': { type: 'string' }, 'media-kind': { type: 'string' }, feature: { type: 'string' },
    'explicit-quote': { type: 'boolean' }, limit: { type: 'string' } } });
  if (command === 'qq-credentials' && args.length === 0) return client.saveCredentials();
  if (command === 'qq-status' && args.length === 0) return console.log(JSON.stringify(await client.status()));
  if (command === 'qq-monitor') return client.monitor({ once: values.once });
  if (command === 'qq-context') return console.log(JSON.stringify(client.context({ to: values.to, limit: Number(values.limit) || 12 })));
  if (command === 'qq-send') return client.send({ confirmed: values['confirm-user-request'], to: values.to,
    text: values.text, mediaPath: values['media-path'], mediaKind: values['media-kind'],
    messageId: values['message-id'], quote: values.quote ?? 'auto', explicitQuote: values['explicit-quote'],
    feature: values.feature ?? 'proactiveMessage' });
  throw new ChannelError('invalid_command_or_options');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(process.argv.slice(2)); }
  catch (error) { console.error(`ERROR: ${platformError(error)}`); process.exitCode = 2; }
}
