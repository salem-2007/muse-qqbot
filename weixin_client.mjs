import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, lstatSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { renderQrPng } from './qr_png.mjs';
import { downloadWeixinAttachment, downloadWeixinImage, encryptWeixinMedia, mediaFailure,
  silkToWav, weixinUploadMetadata } from './channel_media.mjs';
import { contextSummary, shouldQuote, updateContext } from './channel_context.mjs';
import {
  ChannelError, platformError, printResult, privateStore, readHidden, requestJson,
  enforceSendRate, requireSendPermission, timestamp, trustedUrl,
} from './channel_common.mjs';

const API = 'https://ilinkai.weixin.qq.com';
const baseInfo = { channel_version: '2.4.10', bot_agent: 'MuseChannel/2.0' };
const activeFile = 'weixin-login.json';
const credentialsFile = 'weixin.json';
const pollFile = 'weixin-poll.json';

export async function weixinMessageRecord(message, sender, { store, fetchMedia = fetch } = {}) {
  const items = Array.isArray(message.item_list) ? message.item_list : [];
  const text = items
    .filter((item) => item?.type === 1 && typeof item.text_item?.text === 'string')
    .map((item) => item.text_item.text).join('\n');
  const kinds = [];
  const imagePaths = [];
  const videoPaths = [];
  const filePaths = [];
  const attachmentErrors = [];
  let imageError;
  let voicePath;
  let transcript;
  let quotedMessageId;
  for (const item of items) {
    if (item?.type === 2) {
      if (!kinds.includes('image')) kinds.push('image');
      try {
        const bytes = await downloadWeixinImage(item.image_item, fetchMedia);
        imagePaths.push(store.writeMedia('weixin', '.jpg', bytes));
      } catch (error) {
        imageError ??= mediaFailure(error);
      }
    } else if (item?.type === 3) {
      if (!kinds.includes('voice')) kinds.push('voice');
      if (typeof item.voice_item?.text === 'string' && item.voice_item.text) transcript = item.voice_item.text;
      try {
        const bytes = await downloadWeixinAttachment(item.voice_item, fetchMedia);
        const wav = item.voice_item?.encode_type === 6 ? await silkToWav(bytes) : null;
        voicePath = store.writeMedia('weixin', wav ? '.wav' : item.voice_item?.encode_type === 6 ? '.silk' : '.audio', wav ?? bytes);
      } catch (error) {
        attachmentErrors.push(mediaFailure(error));
      }
    } else if (item?.type === 4) {
      if (!kinds.includes('file')) kinds.push('file');
      try {
        const bytes = await downloadWeixinAttachment(item.file_item, fetchMedia);
        filePaths.push(store.writeMedia('weixin', '.file', bytes));
      } catch (error) { attachmentErrors.push(mediaFailure(error)); }
    } else if (item?.type === 5) {
      if (!kinds.includes('video')) kinds.push('video');
      try {
        const bytes = await downloadWeixinAttachment(item.video_item, fetchMedia);
        videoPaths.push(store.writeMedia('weixin', '.mp4', bytes));
      } catch (error) { attachmentErrors.push(mediaFailure(error)); }
    } else if (item?.ref_msg) {
      quotedMessageId = item.ref_msg.svr_id ?? item.ref_msg.message_item?.msg_id;
    }
  }
  if (!text && !kinds.length) return null;
  return {
    time: timestamp(message.create_time_ms), sender,
    ...(message.message_id ? { messageId: String(message.message_id) } : {}),
    ...(text ? { text } : {}),
    ...(/^\/(状态|帮助|help)(?:\s|$)/i.test(text.trim()) ? { localCommand: text.trim().split(/\s+/, 1)[0] } : {}),
    ...(kinds.length ? { kind: kinds.includes('image') ? 'image' : kinds[0] } : {}),
    ...(kinds.length > 1 ? { kinds } : {}),
    ...(imagePaths.length ? { imagePath: imagePaths[0] } : {}),
    ...(imagePaths.length > 1 ? { imagePaths } : {}),
    ...(videoPaths.length ? { videoPath: videoPaths[0] } : {}),
    ...(filePaths.length ? { filePath: filePaths[0] } : {}),
    ...(voicePath ? { voicePath } : {}),
    ...(transcript ? { transcript } : {}),
    ...(quotedMessageId ? { quotedMessageId: String(quotedMessageId) } : {}),
    ...(message.context_token ? { contextToken: message.context_token } : {}),
    ...(attachmentErrors.length ? { attachmentError: attachmentErrors[0] } : {}),
    ...(imageError ? { imageError } : {}),
  };
}

export function buildWeixinVoiceItem(uploaded, playtime = 0) {
  return { type: 3, voice_item: { media: { encrypt_query_param: uploaded.downloadParam,
    aes_key: Buffer.from(uploaded.aeskey).toString('base64'), encrypt_type: 1 },
  encode_type: 6, sample_rate: 24000, playtime } };
}

export function buildWeixinMediaItem(kind, uploaded, fileName, bytes) {
  const media = { encrypt_query_param: uploaded.downloadParam,
    aes_key: Buffer.from(uploaded.aeskey).toString('base64'), encrypt_type: 1 };
  if (kind === 'image') return { type: 2, image_item: { media, mid_size: uploaded.filesize } };
  if (kind === 'video') return { type: 5, video_item: { media, video_size: uploaded.filesize } };
  if (kind === 'file') return { type: 4, file_item: { media, file_name: fileName, len: String(bytes) } };
  throw new ChannelError('unsupported_media_kind');
}

function headers(token, post) {
  return {
    'iLink-App-Id': 'bot',
    'iLink-App-ClientVersion': String((2 << 16) | (4 << 8) | 10),
    ...(post ? {
      AuthorizationType: 'ilink_bot_token',
      'X-WECHAT-UIN': Buffer.from(String(randomBytes(4).readUInt32BE(0))).toString('base64'),
    } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

function baseUrl(value = API) {
  const url = trustedUrl(value, 'https:', 'weixin.qq.com');
  if (url.pathname !== '/' || url.search || url.hash) throw new ChannelError('invalid_platform_url');
  return url.origin;
}

function checkResult(payload) {
  if ([payload.ret, payload.errcode].includes(-14)) throw new ChannelError('expired');
  if ([payload.ret, payload.errcode].some((code) => code !== undefined && code !== 0)) {
    throw new ChannelError('platform_rejected_request');
  }
}

export function createWeixinClient({ store = privateStore(), request = requestJson, readPolicy,
  render = renderQrPng, input = readHidden, output = printResult, fetchMedia = fetch, fetchUpload = fetch } = {}) {
  function api(endpoint, { base = API, token, body, timeout } = {}) {
    return request(`${base}/ilink/bot/${endpoint}`, { body, timeout, headers: headers(token, body !== undefined) });
  }

  function credentials() {
    const value = store.read(credentialsFile);
    if (!value) return null;
    if (typeof value.token !== 'string' || !value.token || typeof value.accountId !== 'string' || !value.accountId) {
      throw new ChannelError('invalid_credentials');
    }
    return { ...value, baseUrl: baseUrl(value.baseUrl) };
  }

  function clearLogin(login) {
    store.remove(activeFile);
    store.remove(login.qrName);
  }

  async function login({ qrOnly = false, resume = false } = {}) {
    let active = store.read(activeFile);
    if (!resume) {
      const payload = await api('get_bot_qrcode?bot_type=3', { body: { local_token_list: [] } });
      if (typeof payload.qrcode !== 'string' || !payload.qrcode ||
          typeof payload.qrcode_img_content !== 'string' || !payload.qrcode_img_content) {
        throw new ChannelError('invalid_qr_response');
      }
      let png;
      try {
        png = render(payload.qrcode_img_content);
      } catch {
        throw new ChannelError('qr_render_failed');
      }
      if (active) clearLogin(active);
      active = { qrcode: payload.qrcode, qrName: `weixin-qr-${randomUUID()}.png`,
        expiresAt: Date.now() + 300_000, base: API };
      store.write(active.qrName, png);
      store.write(activeFile, active);
      output('weixin', 'awaiting_scan', { qrPath: store.path(active.qrName), expiresAt: timestamp(active.expiresAt),
        clientTtlSeconds: 300 });
      if (qrOnly) return;
    }
    if (!active) throw new ChannelError('no_active_login');
    let verifyCode;
    while (Date.now() < active.expiresAt) {
      const query = new URLSearchParams({ qrcode: active.qrcode });
      if (verifyCode) query.set('verify_code', verifyCode);
      let result;
      try {
        result = await api(`get_qrcode_status?${query}`, { base: baseUrl(active.base),
          timeout: Math.min(35_000, active.expiresAt - Date.now()) });
      } catch (error) {
        if (!['request_timeout', 'http_524'].includes(error.message)) throw error;
        await sleep(1000);
        continue;
      }
      switch (result.status) {
        case 'confirmed': {
          if (typeof result.bot_token !== 'string' || !result.bot_token ||
              typeof result.ilink_bot_id !== 'string' || !result.ilink_bot_id) {
            throw new ChannelError('invalid_login_response');
          }
          store.write(credentialsFile, { token: result.bot_token, accountId: result.ilink_bot_id,
            userId: typeof result.ilink_user_id === 'string' ? result.ilink_user_id : '',
            baseUrl: baseUrl(result.baseurl || active.base), savedAt: timestamp() });
          store.remove(pollFile);
          clearLogin(active);
          output('weixin', 'confirmed');
          return;
        }
        case 'scaned_but_redirect': {
          const host = result.redirect_host;
          if (typeof host !== 'string' || !/^[a-z0-9.-]+$/i.test(host)) {
            throw new ChannelError('invalid_platform_url');
          }
          active.base = baseUrl(`https://${host}`);
          store.write(activeFile, active);
          break;
        }
        case 'need_verifycode':
          verifyCode = await input('输入手机微信显示的数字（不回显）：', Math.max(1, active.expiresAt - Date.now()));
          if (!/^\d{4,8}$/.test(verifyCode)) throw new ChannelError('invalid_verify_code');
          continue;
        case 'expired':
        case 'verify_code_blocked':
        case 'binded_redirect':
          clearLogin(active);
          output('weixin', result.status);
          return;
        case 'scaned':
          verifyCode = undefined;
          break;
        case 'wait':
          break;
        default:
          throw new ChannelError('invalid_login_status');
      }
      await sleep(1000);
    }
    clearLogin(active);
    output('weixin', 'expired');
  }

  async function status() {
    let configured = false;
    try {
      const auth = credentials();
      configured = Boolean(auth);
      if (!auth) return { status: 'not_logged_in', credentialConfigured: false };
      if (!auth.userId) return { status: 'credential_present', credentialConfigured: true,
        detail: 'health_probe_unavailable_without_ilink_user_id' };
      const result = await api('getconfig', { base: auth.baseUrl, token: auth.token, timeout: 8000,
        body: { ilink_user_id: auth.userId, base_info: baseInfo } });
      checkResult(result);
      if (result.ret !== 0 && result.errcode !== 0 && typeof result.typing_ticket !== 'string') {
        throw new ChannelError('invalid_health_response');
      }
      return { status: 'online', credentialConfigured: true };
    } catch (error) {
      const detail = platformError(error);
      return { status: ['expired', 'http_401'].includes(detail) ? 'expired' : 'error',
        credentialConfigured: configured, detail };
    }
  }

  async function monitor({ once = false } = {}) {
    const auth = credentials();
    if (!auth) throw new ChannelError('not_logged_in');
    let saved = store.read(pollFile);
    if (saved?.credentialVersion !== auth.savedAt) saved = null;
    let cursor = saved?.cursor ?? '';
    const contexts = saved?.contexts ?? {};
    let timeout = 40_000;
    let failures = 0;
    do {
      let result;
      try {
        result = await api('getupdates', { base: auth.baseUrl, token: auth.token, timeout,
          body: { get_updates_buf: cursor, base_info: baseInfo } });
        checkResult(result);
        failures = 0;
      } catch (error) {
        if (error.message === 'expired') throw error;
        if (error.message === 'request_timeout' || error.message === 'http_524') {
          if (once) return output('weixin', 'poll_timeout', { newMessages: 0 });
          await sleep(1000);
          continue;
        }
        if (once || ++failures >= 3) throw error;
        await sleep(2000);
        continue;
      }
      const messages = [];
      for (const message of Array.isArray(result.msgs) ? result.msgs : []) {
        if (message?.message_type !== 1 || message.group_id || typeof message.from_user_id !== 'string' ||
            !message.from_user_id) continue;
        const sender = message.from_user_id;
        if (typeof message.context_token === 'string' && message.context_token) {
          delete contexts[sender];
          Object.defineProperty(contexts, sender, { value: message.context_token, enumerable: true, configurable: true });
        }
        const record = await weixinMessageRecord(message, sender, { store, fetchMedia });
        if (record) {
          record.contextMessages = updateContext(store, 'weixin', record);
          delete record.contextToken;
          messages.push(record);
        }
      }
      store.append('weixin-messages.jsonl', messages);
      if (typeof result.get_updates_buf === 'string' && result.get_updates_buf) cursor = result.get_updates_buf;
      store.write(pollFile, { cursor, credentialVersion: auth.savedAt,
        contexts: Object.fromEntries(Object.entries(contexts).slice(-1000)) });
      if (once) return output('weixin', 'online', { newMessages: messages.length });
      if (Number.isFinite(result.longpolling_timeout_ms) && result.longpolling_timeout_ms > 0) {
        timeout = Math.max(5000, Math.min(65_000, result.longpolling_timeout_ms + 5000));
      }
      if (!messages.length) await sleep(1000);
    } while (!once);
  }

  async function uploadMedia(bytes, to, auth, mediaType) {
    const metadata = weixinUploadMetadata(bytes, to, mediaType);
    const response = await api('getuploadurl', { base: auth.baseUrl, token: auth.token, body: {
      filekey: metadata.filekey, media_type: metadata.media_type, to_user_id: to, rawsize: metadata.rawsize,
      rawfilemd5: metadata.rawfilemd5, filesize: metadata.filesize, no_need_thumb: true, aeskey: metadata.aeskey,
      base_info: baseInfo,
    } });
    if (!response.upload_full_url && !response.upload_param) throw new ChannelError('upload_url_missing');
    const uploadUrl = response.upload_full_url || `https://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=${encodeURIComponent(response.upload_param)}&filekey=${encodeURIComponent(metadata.filekey)}`;
    const trusted = trustedUrl(uploadUrl, 'https:', 'qq.com');
    const uploaded = await fetchUpload(trusted.href, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' },
      body: encryptWeixinMedia(bytes, metadata.key), redirect: 'error', signal: AbortSignal.timeout(30_000) });
    if (!uploaded.ok) throw new ChannelError(`upload_http_${uploaded.status}`);
    const downloadParam = uploaded.headers?.get?.('x-encrypted-param');
    if (!downloadParam) throw new ChannelError('upload_response_missing_param');
    return { downloadParam, aeskey: metadata.aeskey, filesize: metadata.filesize };
  }

  async function send({ confirmed, to, text, voicePath, mediaPath, mediaKind, feature = 'proactiveMessage',
    quote = 'auto', messageId, explicitQuote = false }) {
    if (!['proactiveMessage', 'share'].includes(feature)) throw new ChannelError('invalid_send_feature');
    requireSendPermission(feature, confirmed, readPolicy);
    if (!to || (!text && !voicePath && !mediaPath)) throw new ChannelError('missing_target_or_content');
    const auth = credentials();
    if (!auth) throw new ChannelError('not_logged_in');
    const saved = store.read(pollFile);
    const context = saved?.credentialVersion === auth.savedAt && Object.hasOwn(saved.contexts ?? {}, to)
      ? saved.contexts[to] : undefined;
    if (!context) throw new ChannelError('receive_a_message_from_target_first');
    const timeline = store.read('weixin-context.json')?.[to]?.messages ?? [];
    const useQuote = shouldQuote({ mode: quote, targetMessageId: messageId, messages: timeline,
      explicit: explicitQuote || Boolean(messageId) });
    enforceSendRate(store, 'weixin', to);
    let outboundItem;
    if (voicePath) {
      const info = lstatSync(voicePath);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 20 * 1024 * 1024) throw new ChannelError('unsafe_voice_file');
      if (!voicePath.toLowerCase().endsWith('.silk')) throw new ChannelError('weixin_voice_requires_silk');
      outboundItem = buildWeixinVoiceItem(await uploadMedia(readFileSync(voicePath), to, auth, 4));
    } else if (mediaPath) {
      const info = lstatSync(mediaPath);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 100 * 1024 * 1024) throw new ChannelError('unsafe_media_file');
      const suffix = extname(mediaPath).toLowerCase();
      const kind = mediaKind ?? ([ '.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp' ].includes(suffix) ? 'image' :
        ['.mp4', '.mov', '.m4v'].includes(suffix) ? 'video' : 'file');
      if (!['image', 'video', 'file'].includes(kind)) throw new ChannelError('unsupported_media_kind');
      const mediaType = kind === 'image' ? 1 : kind === 'video' ? 2 : 3;
      const bytes = readFileSync(mediaPath);
      outboundItem = buildWeixinMediaItem(kind, await uploadMedia(bytes, to, auth, mediaType), basename(mediaPath), bytes.length);
    }
    const result = await api('sendmessage', { base: auth.baseUrl, token: auth.token, body: {
      msg: { from_user_id: '', to_user_id: to, client_id: `muse-${randomUUID()}`, message_type: 2,
        message_state: 2, item_list: [...(useQuote && messageId ? [{ type: 1, ref_msg: { svr_id: String(messageId) } }] : []),
          ...(text ? [{ type: 1, text_item: { text } }] : []), ...(outboundItem ? [outboundItem] : [])], context_token: context },
      base_info: baseInfo,
    } });
    checkResult(result);
    output('weixin', 'sent');
  }

  function context({ to, limit }) {
    if (!to) throw new ChannelError('missing_target');
    return contextSummary(store, 'weixin', to, limit);
  }

  return { login, status, monitor, send, context };
}

async function main([command, ...args]) {
  const client = createWeixinClient();
  const { values } = parseArgs({ args, options: { 'qr-only': { type: 'boolean' }, resume: { type: 'boolean' },
    once: { type: 'boolean' }, 'confirm-user-request': { type: 'boolean' }, to: { type: 'string' },
    text: { type: 'string' }, quote: { type: 'string' }, 'message-id': { type: 'string' }, 'media-path': { type: 'string' },
    'media-kind': { type: 'string' }, feature: { type: 'string' },
    'explicit-quote': { type: 'boolean' }, 'voice-path': { type: 'string' }, limit: { type: 'string' } } });
  if (command === 'weixin-login' && !(values['qr-only'] && values.resume)) {
    return client.login({ qrOnly: values['qr-only'], resume: values.resume });
  }
  if (command === 'weixin-status') return console.log(JSON.stringify({ channel: 'weixin', ...await client.status() }));
  if (command === 'weixin-monitor') return client.monitor({ once: values.once });
  if (command === 'weixin-context') return console.log(JSON.stringify(client.context({ to: values.to, limit: Number(values.limit) || 12 })));
  if (command === 'weixin-send') return client.send({ confirmed: values['confirm-user-request'], ...values,
    voicePath: values['voice-path'], mediaPath: values['media-path'], mediaKind: values['media-kind'],
    feature: values.feature ?? 'proactiveMessage' });
  throw new ChannelError('invalid_command_or_options');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`ERROR: ${platformError(error)}`);
    process.exitCode = 2;
  }
}
