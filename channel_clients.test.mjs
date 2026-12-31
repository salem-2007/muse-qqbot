import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv } from 'node:crypto';
import { enforceSendRate } from './channel_common.mjs';
import { buildQQMediaMessageBody, buildQQMediaUploadBody, createQQClient, qqMediaKind, qqMessageRecord,
  qqTargetPath, verifyCredentials } from './qq_client.mjs';
import { createWeixinClient, weixinMessageRecord } from './weixin_client.mjs';
import { contextSummary, shouldQuote, updateContext } from './channel_context.mjs';
import { weixinUploadMetadata } from './channel_media.mjs';

function memoryStore() {
  const values = new Map();
  const media = [];
  return {
    read: (name) => values.get(name) ?? null,
    write: (name, value) => values.set(name, value),
    remove: (name) => values.delete(name),
    append: (name, records) => values.set(name, [...(values.get(name) ?? []), ...records]),
    path: (name) => `/private/${name}`,
    writeMedia: (channel, extension, data) => {
      media.push({ channel, extension, data });
      return `/private/media/${channel}-1-2${extension}`;
    },
    media,
  };
}

function encryptImage(plaintext, key) {
  const cipher = createCipheriv('aes-128-ecb', key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

function imageResponse(bytes) {
  return { ok: true, status: 200, arrayBuffer: async () => bytes };
}

test('QQ reports missing credentials without network access', async () => {
  let requests = 0;
  const result = await verifyCredentials(null, { request: async () => { requests += 1; } });
  assert.deepEqual(result, { status: 'missing_credentials' });
  assert.equal(requests, 0);
});

test('QQ online status requires token, gateway and READY handshake', async () => {
  const calls = [];
  class FakeWebSocket {
    constructor(url) {
      assert.equal(url, 'wss://api.sgroup.qq.com/websocket');
      this.listeners = {};
      queueMicrotask(() => this.listeners.open?.());
    }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    send(frame) {
      const value = JSON.parse(frame);
      if (value.op === 2) queueMicrotask(() => this.listeners.message?.({ data: JSON.stringify({ op: 0, t: 'READY' }) }));
    }
    close() {}
  }
  const result = await verifyCredentials({ appId: 'local-id', appSecret: 'local-secret' }, {
    WebSocketImpl: FakeWebSocket,
    request: async (url, options) => {
      calls.push({ url, options });
      return url.includes('getAppAccessToken') ? { access_token: 'test-token' } :
        { url: 'wss://api.sgroup.qq.com/websocket', shards: 1 };
    },
  });
  assert.deepEqual(result, { status: 'online' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.body.clientSecret, 'local-secret');
  assert.equal(calls[1].options.headers.Authorization, 'QQBot test-token');
});

test('QQ sender blocks absent confirmation and closed policy before network access', async () => {
  let requests = 0;
  const client = createQQClient({ store: memoryStore(), request: async () => { requests += 1; },
    readPolicy: () => ({ outbound: { proactiveMessage: false } }) });
  await assert.rejects(client.send({ confirmed: true, to: 'user', text: 'hello', messageId: 'real-id' }), /outbound_blocked/);
  await assert.rejects(client.send({ confirmed: false, to: 'user', text: 'hello', messageId: 'real-id' }), /outbound_blocked/);
  assert.equal(requests, 0);
});

test('QQ sends only with both gates and uses caller-provided inbound message ID', async () => {
  const requests = [];
  const store = memoryStore();
  store.write('qq.json', { appId: 'local-id', appSecret: 'local-secret' });
  const client = createQQClient({ store, request: async (url, options) => {
    requests.push({ url, options });
    return url.includes('getAppAccessToken') ? { access_token: 'test-token' } : {};
  }, readPolicy: () => ({ outbound: { proactiveMessage: true } }), output: () => {} });
  await client.send({ confirmed: true, to: 'user/openid', text: 'message', messageId: 'inbound-id' });
  assert.equal(requests[1].url, 'https://api.sgroup.qq.com/v2/users/user%2Fopenid/messages');
  assert.deepEqual(requests[1].options.body, { content: 'message', msg_type: 0, msg_id: 'inbound-id', msg_seq: 1 });
});

test('QQ media protocol builds C2C and group upload/message requests for all supported kinds', () => {
  assert.equal(qqTargetPath('qqbot:c2c:open-id').path, 'https://api.sgroup.qq.com/v2/users/open-id');
  assert.equal(qqTargetPath('user:c2c:open-id').path, 'https://api.sgroup.qq.com/v2/users/open-id');
  assert.equal(qqTargetPath('qqbot:group:group-id').path, 'https://api.sgroup.qq.com/v2/groups/group-id');
  assert.equal(qqTargetPath('open-id').path, 'https://api.sgroup.qq.com/v2/users/open-id');
  for (const [kind, fileType] of [['image', 1], ['video', 2], ['voice', 3], ['file', 4]]) {
    const upload = buildQQMediaUploadBody(Buffer.from('payload'), kind, 'sample.bin');
    assert.equal(upload.file_type, fileType);
    assert.equal(upload.srv_send_msg, false);
    assert.equal(Buffer.from(upload.file_data, 'base64').toString(), 'payload');
    const message = buildQQMediaMessageBody('opaque-file-info', { text: 'caption', messageId: 'inbound-real' });
    assert.deepEqual(message, { msg_type: 7, media: { file_info: 'opaque-file-info' },
      msg_seq: 1, content: 'caption', msg_id: 'inbound-real' });
  }
  assert.equal(qqMediaKind('/tmp/a.png'), 'image');
  assert.equal(qqMediaKind('/tmp/a.mp4'), 'video');
  assert.equal(qqMediaKind('/tmp/a.wav'), 'voice');
  assert.equal(qqMediaKind('/tmp/a.bin'), 'file');
});

test('QQ media send uploads before msg_type 7 send and uses target-scoped paths', async () => {
  const store = memoryStore();
  store.write('qq.json', { appId: 'local-id', appSecret: 'local-secret' });
  const calls = [];
  const client = createQQClient({ store, request: async (url, options) => {
    calls.push({ url, options });
    if (url.includes('getAppAccessToken')) return { access_token: 'test-token' };
    if (url.endsWith('/files')) return { file_info: 'uploaded-reference' };
    return {};
  }, readPolicy: () => ({ outbound: { proactiveMessage: true } }), output: () => {} });
  await client.send({ confirmed: true, to: 'qqbot:group:group-id', text: 'caption',
    mediaPath: new URL('./package.json', import.meta.url).pathname, mediaKind: 'file' });
  assert.equal(calls[1].url, 'https://api.sgroup.qq.com/v2/groups/group-id/files');
  assert.equal(calls[1].options.body.file_type, 4);
  assert.equal(calls[1].options.body.srv_send_msg, false);
  assert.equal(calls[2].url, 'https://api.sgroup.qq.com/v2/groups/group-id/messages');
  assert.deepEqual(calls[2].options.body, { msg_type: 7, media: { file_info: 'uploaded-reference' },
    msg_seq: calls[2].options.body.msg_seq, content: 'caption' });
  await client.send({ confirmed: true, to: 'qqbot:c2c:open-id',
    mediaPath: new URL('./package.json', import.meta.url).pathname, mediaKind: 'voice' });
  assert.equal(calls[4].url, 'https://api.sgroup.qq.com/v2/users/open-id/files');
  assert.equal(calls[4].options.body.file_type, 3);
  assert.equal(calls[5].options.body.msg_type, 7);
});

test('Weixin sender blocks default policy before credential or network access', async () => {
  let requests = 0;
  const client = createWeixinClient({ store: memoryStore(), request: async () => { requests += 1; },
    readPolicy: () => ({ outbound: { proactiveMessage: false } }) });
  await assert.rejects(client.send({ confirmed: true, to: 'user', text: 'hello' }), /outbound_blocked/);
  await assert.rejects(client.send({ confirmed: false, to: 'user', text: 'hello' }), /outbound_blocked/);
  assert.equal(requests, 0);
});

test('Weixin image item downloads, decrypts and is recorded with kind image', async () => {
  const store = memoryStore();
  const key = Buffer.from('0123456789abcdef');
  const plaintext = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x10, 0x20, 0x30]);
  const encrypted = encryptImage(plaintext, key);
  const urls = [];
  const record = await weixinMessageRecord({
    create_time_ms: 1_700_000_000_000,
    item_list: [{ type: 2, image_item: { media: { encrypt_query_param: 'abc123', aes_key: key.toString('base64') } } }],
  }, 'sender-id', { store, fetchMedia: async (url) => { urls.push(url); return imageResponse(encrypted); } });
  assert.deepEqual(urls, ['https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=abc123']);
  assert.equal(record.kind, 'image');
  assert.equal(record.imagePath, '/private/media/weixin-1-2.jpg');
  assert.equal(store.media.length, 1);
  assert.equal(store.media[0].extension, '.jpg');
  assert.deepEqual(store.media[0].data, plaintext);
});

test('Weixin image supports hex aeskey, full_url and base64 hex aes_key', async () => {
  const store = memoryStore();
  const key = Buffer.from('fedcba9876543210');
  const plaintext = Buffer.from('image-bytes');
  const encrypted = encryptImage(plaintext, key);
  let requested;
  await weixinMessageRecord({
    item_list: [{ type: 2, image_item: { aeskey: key.toString('hex'),
      media: { full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=xyz' } } }],
  }, 'sender-id', { store, fetchMedia: async (url) => { requested = url; return imageResponse(encrypted); } });
  assert.equal(requested, 'https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=xyz');
  assert.deepEqual(store.media[0].data, plaintext);

  const hexEncoded = Buffer.from(key.toString('hex')).toString('base64');
  await weixinMessageRecord({
    item_list: [{ type: 2, image_item: { media: { encrypt_query_param: 'q', aes_key: hexEncoded } } }],
  }, 'sender-id', { store, fetchMedia: async () => imageResponse(encryptImage(plaintext, key)) });
  assert.deepEqual(store.media[1].data, plaintext);
});

test('Weixin image failure is recorded, not dropped', async () => {
  const store = memoryStore();
  const record = await weixinMessageRecord({
    item_list: [{ type: 2, image_item: { media: { encrypt_query_param: 'p', aes_key: 'short' } } }],
  }, 'sender-id', { store, fetchMedia: async () => { throw new Error('offline'); } });
  assert.equal(record.kind, 'image');
  assert.equal(record.imageError, 'download_failed');
  assert.equal(store.media.length, 0);
  assert.equal(record.text, undefined);
});

test('Weixin keeps text with image and records other attachment kinds', async () => {
  const store = memoryStore();
  const key = Buffer.from('0123456789abcdef');
  const record = await weixinMessageRecord({
    item_list: [
      { type: 1, text_item: { text: 'look' } },
      { type: 2, image_item: { media: { encrypt_query_param: 'p', aes_key: key.toString('base64') } } },
      { type: 3, voice_item: {} },
      { type: 4, file_item: {} },
      { type: 5, video_item: {} },
    ],
  }, 'sender-id', { store, fetchMedia: async () => imageResponse(encryptImage(Buffer.from('jpeg'), key)) });
  assert.equal(record.text, 'look');
  assert.equal(record.kind, 'image');
  assert.deepEqual(record.kinds, ['image', 'voice', 'file', 'video']);
  assert.ok(record.imagePath);
});

test('QQ image attachment normalizes protocol-relative URL and stores media', async () => {
  const store = memoryStore();
  const urls = [];
  const record = await qqMessageRecord({
    id: 'message-1', timestamp: '2026-12-31T00:00:00Z', content: '',
    attachments: [{ content_type: 'image/png', url: '//gchat.qpic.cn/download?x=1' }],
  }, 'openid', { store, fetchMedia: async (url) => { urls.push(url); return imageResponse(Buffer.from([1, 2, 3])); } });
  assert.deepEqual(urls, ['https://gchat.qpic.cn/download?x=1']);
  assert.equal(record.kind, 'image');
  assert.equal(record.messageId, 'message-1');
  assert.equal(store.media[0].extension, '.png');
  assert.equal(store.media[0].channel, 'qq');
  assert.equal(record.imagePath, '/private/media/qq-1-2.png');
});

test('QQ rejects non-HTTPS attachment URLs and records the failure', async () => {
  const store = memoryStore();
  let downloads = 0;
  const record = await qqMessageRecord({
    id: 'message-2', content: '', attachments: [{ content_type: 'image/jpeg', url: 'http://example.com/a.jpg' }],
  }, 'openid', { store, fetchMedia: async () => { downloads += 1; return imageResponse(Buffer.from('x')); } });
  assert.equal(downloads, 0);
  assert.equal(store.media.length, 0);
  assert.equal(record.kind, 'image');
  assert.equal(record.attachmentError, 'https_required');
});

test('QQ voice and file attachments download and record their kinds', async () => {
  const store = memoryStore();
  let downloads = 0;
  const record = await qqMessageRecord({
    content: 'voice note',
    attachments: [{ content_type: 'audio/silk', url: 'https://example.com/a.silk', voice_wav_url: 'https://example.com/a.wav' },
      { content_type: 'application/pdf', filename: 'a.pdf', url: 'https://example.com/a.pdf' }],
  }, 'openid', { store, fetchMedia: async () => { downloads += 1; return imageResponse(Buffer.from('x')); } });
  assert.equal(downloads, 2);
  assert.equal(record.text, 'voice note');
  assert.equal(record.kind, 'voice');
  assert.deepEqual(record.kinds, ['voice', 'file']);
});

test('quote auto omits the latest message and quotes after intervening messages', () => {
  const messages = [{ messageId: 'one' }, { messageId: 'two' }];
  assert.equal(shouldQuote({ mode: 'auto', targetMessageId: 'two', messages }), false);
  assert.equal(shouldQuote({ mode: 'auto', targetMessageId: 'one', messages }), true);
  assert.equal(shouldQuote({ mode: 'auto', targetMessageId: 'two', messages, explicit: true }), true);
  assert.equal(shouldQuote({ mode: 'always', messages }), true);
  assert.equal(shouldQuote({ mode: 'never', targetMessageId: 'one', messages, explicit: true }), false);
  assert.throws(() => shouldQuote({ mode: 'all' }), /invalid_quote_mode/);
});

test('context persists recent text/media, prunes to limit, and exposes no context token', () => {
  const store = memoryStore();
  updateContext(store, 'qq', { sender: 'local-key', messageId: 'm1', text: 'hello', contextToken: 'secret-token' }, { now: 1_800_000_000_000, limit: 2 });
  updateContext(store, 'qq', { sender: 'local-key', messageId: 'm2', kind: 'image', imagePath: '/private/image' }, { now: 1_800_000_001_000, limit: 2 });
  updateContext(store, 'qq', { sender: 'local-key', messageId: 'm3', transcript: 'voice words', voicePath: '/private/voice' }, { now: 1_800_000_002_000, limit: 2 });
  const summary = contextSummary(store, 'qq', 'local-key');
  assert.equal(summary.messageCount, 2);
  assert.equal(summary.messages[0].kind, 'image');
  assert.equal(summary.messages[1].transcript, 'voice words');
  assert.equal(JSON.stringify(summary).includes('secret-token'), false);
  assert.equal(JSON.stringify(summary).includes('/private/'), false);
});

test('outbound rate limit allows five messages per minute and rejects the sixth', () => {
  const store = memoryStore();
  for (let index = 0; index < 5; index += 1) enforceSendRate(store, 'qq', 'target', { now: 1000 + index });
  assert.throws(() => enforceSendRate(store, 'qq', 'target', { now: 2000 }), /outbound_rate_limited/);
  assert.doesNotThrow(() => enforceSendRate(store, 'qq', 'another-target', { now: 2000 }));
});

test('Weixin voice uses platform transcript and saves downloaded SILK when decoder is unavailable', async () => {
  const store = memoryStore();
  const record = await weixinMessageRecord({ item_list: [{ type: 3, voice_item: {
    text: 'recognized by platform', encode_type: 6,
    media: { encrypt_query_param: 'voice', aes_key: Buffer.from('0123456789abcdef').toString('base64') },
  } }] }, 'sender', { store, fetchMedia: async () => imageResponse(encryptImage(Buffer.from('silk-audio'), Buffer.from('0123456789abcdef'))) });
  assert.equal(record.transcript, 'recognized by platform');
  assert.equal(record.kind, 'voice');
  assert.ok(record.voicePath);
});

test('QQ voice downloads WAV and retains platform ASR text', async () => {
  const store = memoryStore();
  const record = await qqMessageRecord({ id: 'voice-id', content: '', attachments: [{
    content_type: 'audio/silk', voice_wav_url: 'https://cdn.qq.com/voice.wav', asr_refer_text: 'heard words',
  }] }, 'sender', { store, fetchMedia: async () => imageResponse(Buffer.from('wav')) });
  assert.equal(record.transcript, 'heard words');
  assert.ok(record.voicePath.endsWith('.wav'));
});

test('Weixin voice upload metadata and outbound voice item use encrypted Silk protocol fields', async () => {
  const bytes = Buffer.from('silk-data');
  const key = Buffer.from('0123456789abcdef');
  const plan = weixinUploadMetadata(bytes, 'target', 4, key, 'file-key');
  assert.equal(plan.media_type, 4);
  assert.equal(plan.filekey, 'file-key');
  assert.equal(plan.rawsize, bytes.length);
  assert.equal(plan.filesize % 16, 0);
  assert.equal(plan.aeskey, key.toString('hex'));
});

test('Weixin image/video/file upload metadata and item request shapes follow upstream protocol', async () => {
  const store = memoryStore();
  const key = Buffer.from('0123456789abcdef');
  store.write('weixin.json', { token: 'token', accountId: 'account',
    baseUrl: 'https://ilinkai.weixin.qq.com', savedAt: 'version' });
  store.write('weixin-poll.json', { credentialVersion: 'version', contexts: { target: 'context' } });
  const apiCalls = [];
  const uploads = [];
  const client = createWeixinClient({ store, readPolicy: () => ({ outbound: { proactiveMessage: true } }),
    request: async (url, options) => {
      apiCalls.push({ url, options });
      if (url.endsWith('/getuploadurl')) return { upload_param: 'upload-param' };
      return {};
    },
    fetchUpload: async (_url, options) => {
      uploads.push(options);
      return { ok: true, headers: { get: () => 'download-param' } };
    }, output: () => {} });
  for (const [mediaKind, mediaType, mediaPath, expectedType] of [
    ['image', 1, '/tmp/photo.png', 2], ['video', 2, '/tmp/clip.mp4', 5], ['file', 3, '/tmp/doc.pdf', 4],
  ]) {
    const { writeFileSync, unlinkSync } = await import('node:fs');
    writeFileSync(mediaPath, Buffer.from('media-bytes'));
    try {
      await client.send({ confirmed: true, to: 'target', mediaPath, mediaKind });
    } finally { unlinkSync(mediaPath); }
    const uploadCall = apiCalls.filter((call) => call.url.endsWith('/getuploadurl')).at(-1);
    assert.equal(uploadCall.options.body.media_type, mediaType);
    assert.equal(uploadCall.options.body.to_user_id, 'target');
    assert.equal(uploads.at(-1).body.length % 16, 0);
    const message = apiCalls.filter((call) => call.url.endsWith('/sendmessage')).at(-1);
    assert.equal(message.options.body.msg.item_list[0].type, expectedType);
    assert.equal(message.options.body.msg.item_list[0][mediaKind === 'image' ? 'image_item' :
      mediaKind === 'video' ? 'video_item' : 'file_item'].media.encrypt_query_param, 'download-param');
  }
  assert.equal(uploads.length, 3);
});

test('Weixin explicit message target emits ref_msg while ordinary continuous reply does not', async () => {
  const store = memoryStore();
  store.write('weixin.json', { token: 'token', accountId: 'account', baseUrl: 'https://ilinkai.weixin.qq.com', savedAt: 'v1' });
  store.write('weixin-poll.json', { credentialVersion: 'v1', contexts: { target: 'ctx' } });
  store.write('weixin-context.json', { target: { messages: [{ messageId: 'latest', text: 'hello' }] } });
  const bodies = [];
  const client = createWeixinClient({ store, request: async (_url, options) => { bodies.push(options.body); return {}; },
    readPolicy: () => ({ outbound: { proactiveMessage: true } }), output: () => {} });
  await client.send({ confirmed: true, to: 'target', text: 'answer' });
  assert.equal(bodies[0].msg.item_list.some((item) => item.ref_msg), false);
  await client.send({ confirmed: true, to: 'target', text: 'specific', messageId: 'latest' });
  assert.deepEqual(bodies[1].msg.item_list[0], { type: 1, ref_msg: { svr_id: 'latest' } });
});
