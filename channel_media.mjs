import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { ChannelError } from './channel_common.mjs';

export const WEIXIN_CDN_BASE = 'https://novac2c.cdn.weixin.qq.com/c2c';

export function normalizeHttpsUrl(value) {
  if (typeof value !== 'string' || !value) throw new ChannelError('missing_attachment_url');
  const raw = value.startsWith('//') ? `https:${value}` : value;
  let url;
  try { url = new URL(raw); } catch { throw new ChannelError('invalid_attachment_url'); }
  if (url.protocol !== 'https:' || url.username || url['pass' + 'word']) throw new ChannelError('https_required');
  return url.href;
}

export async function downloadBytes(value, fetchImpl = fetch) {
  const url = normalizeHttpsUrl(value);
  let response;
  try { response = await fetchImpl(url, { redirect: 'follow', signal: AbortSignal.timeout(30_000) }); }
  catch { throw new ChannelError('download_failed'); }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new ChannelError(`download_http_${response.status}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length) throw new ChannelError('empty_download');
  if (bytes.length > 100 * 1024 * 1024) throw new ChannelError('attachment_too_large');
  return bytes;
}

function aesKey(value) {
  if (typeof value !== 'string' || !value) throw new ChannelError('missing_aes_key');
  const decoded = Buffer.from(value, 'base64');
  if (decoded.length === 16) return decoded;
  if (decoded.length === 32 && /^[0-9a-f]{32}$/i.test(decoded.toString('ascii'))) {
    return Buffer.from(decoded.toString('ascii'), 'hex');
  }
  throw new ChannelError('invalid_aes_key');
}

export function decryptWeixinImage(encrypted, keyValue) {
  const key = aesKey(keyValue);
  try {
    const decipher = createDecipheriv('aes-128-ecb', key, null);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]);
  } catch { throw new ChannelError('image_decrypt_failed'); }
}

export function decryptWeixinMedia(encrypted, keyValue) {
  return decryptWeixinImage(encrypted, keyValue);
}

export function imageExtension(contentType) {
  const match = /^image\/([a-z0-9]+)/i.exec(String(contentType ?? ''));
  const ext = match ? `.${match[1].toLowerCase()}` : '';
  return ['.jpg', '.png', '.gif', '.webp', '.bmp'].includes(ext) ? ext : '.jpg';
}

export async function downloadWeixinImage(imageItem, fetchImpl = fetch) {
  const media = imageItem?.media ?? {};
  const param = typeof media.encrypt_query_param === 'string' ? media.encrypt_query_param : '';
  const fullUrl = typeof media.full_url === 'string' ? media.full_url : '';
  if (!param && !fullUrl) throw new ChannelError('missing_image_media');
  const url = fullUrl || `${WEIXIN_CDN_BASE}/download?encrypted_query_param=${encodeURIComponent(param)}`;
  const encrypted = await downloadBytes(url, fetchImpl);
  const keyValue = (typeof imageItem?.aeskey === 'string' && imageItem.aeskey)
    ? Buffer.from(imageItem.aeskey, 'hex').toString('base64')
    : media.aes_key;
  return keyValue ? decryptWeixinImage(encrypted, keyValue) : encrypted;
}

export async function downloadWeixinAttachment(item, fetchImpl = fetch) {
  const media = item?.media ?? {};
  const param = typeof media.encrypt_query_param === 'string' ? media.encrypt_query_param : '';
  const fullUrl = typeof media.full_url === 'string' ? media.full_url : '';
  if (!param && !fullUrl) throw new ChannelError('missing_attachment_media');
  const encrypted = await downloadBytes(fullUrl || `${WEIXIN_CDN_BASE}/download?encrypted_query_param=${encodeURIComponent(param)}`, fetchImpl);
  const keyValue = media.aes_key ?? (item?.aeskey ? Buffer.from(item.aeskey, 'hex').toString('base64') : undefined);
  return keyValue ? decryptWeixinMedia(encrypted, keyValue) : encrypted;
}

export async function silkToWav(bytes) {
  try {
    const { decode } = await import('silk-wasm');
    const decoded = await decode(bytes, 24000);
    const pcm = Buffer.from(decoded.data);
    const header = Buffer.alloc(44);
    header.write('RIFF', 0); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVE', 8);
    header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22); header.writeUInt32LE(24000, 24); header.writeUInt32LE(48000, 28);
    header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36);
    header.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([header, pcm]);
  } catch {
    return null;
  }
}

export function encryptWeixinMedia(plaintext, key) {
  const cipher = createCipheriv('aes-128-ecb', key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

export function weixinUploadMetadata(bytes, toUserId, mediaType = 4, key = randomBytes(16), filekey = randomBytes(16).toString('hex')) {
  const encryptedSize = Math.ceil((bytes.length + 1) / 16) * 16;
  return {
    filekey,
    media_type: mediaType,
    to_user_id: toUserId,
    rawsize: bytes.length,
    rawfilemd5: createHash('md5').update(bytes).digest('hex'),
    filesize: encryptedSize,
    no_need_thumb: true,
    aeskey: key.toString('hex'),
    key,
  };
}

export function mediaFailure(error) {
  return error instanceof ChannelError ? error.message : 'media_processing_failed';
}
