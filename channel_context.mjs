import { basename } from 'node:path';
import { ChannelError, timestamp } from './channel_common.mjs';

export const CONTEXT_LIMIT = 12;
export const CONTEXT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function shouldQuote({ mode = 'auto', targetMessageId, messages = [], explicit = false } = {}) {
  if (!['auto', 'always', 'never'].includes(mode)) throw new ChannelError('invalid_quote_mode');
  if (mode === 'always') return true;
  if (mode === 'never') return false;
  if (explicit) return true;
  if (!targetMessageId) return false;
  const targetIndex = messages.findIndex((entry) => entry.messageId === targetMessageId);
  if (targetIndex < 0) return true;
  return messages.slice(targetIndex + 1).length > 0;
}

export function updateContext(store, channel, record, { now = Date.now(), limit = CONTEXT_LIMIT } = {}) {
  const name = `${channel}-context.json`;
  const contexts = store.read(name) ?? {};
  const sender = record.sender;
  if (typeof sender !== 'string' || !sender) return [];
  const prior = Array.isArray(contexts[sender]?.messages) ? contexts[sender].messages : [];
  const cutoff = now - CONTEXT_TTL_MS;
  const fresh = prior.filter((entry) => Date.parse(entry.time) >= cutoff);
  const nextEntry = {
    time: timestamp(record.time),
    ...(record.messageId ? { messageId: record.messageId } : {}),
    ...(record.text ? { text: record.text } : {}),
    ...(record.kind ? { kind: record.kind } : {}),
    ...(record.imagePath ? { imagePath: record.imagePath } : {}),
    ...(record.voicePath ? { voicePath: record.voicePath } : {}),
    ...(record.transcript ? { transcript: record.transcript } : {}),
  };
  const messages = [...fresh, nextEntry].slice(-limit);
  contexts[sender] = {
    updatedAt: timestamp(now),
    ...(record.contextToken ? { contextToken: record.contextToken } : contexts[sender]?.contextToken
      ? { contextToken: contexts[sender].contextToken } : {}),
    messages,
  };
  for (const [key, value] of Object.entries(contexts)) {
    if (Date.parse(value.updatedAt) < cutoff) delete contexts[key];
  }
  store.write(name, contexts);
  return messages;
}

export function contextSummary(store, channel, sender, limit = CONTEXT_LIMIT) {
  const context = (store.read(`${channel}-context.json`) ?? {})[sender];
  if (!context) return { channel, messageCount: 0, messages: [] };
  const messages = (context.messages ?? []).slice(-Math.max(1, Math.min(limit, CONTEXT_LIMIT))).map((entry) => ({
    time: entry.time,
    ...(entry.messageId ? { messageId: entry.messageId } : {}),
    ...(entry.text ? { text: entry.text.slice(0, 500) } : {}),
    ...(entry.transcript ? { transcript: entry.transcript.slice(0, 500) } : {}),
    ...(entry.kind ? { kind: entry.kind } : {}),
    ...(entry.imagePath ? { imageFile: basename(entry.imagePath) } : {}),
    ...(entry.voicePath ? { voiceFile: basename(entry.voicePath) } : {}),
  }));
  return { channel, messageCount: messages.length, messages };
}

export function publicContextMessages(messages = []) {
  return messages.map((entry) => ({
    time: entry.time,
    ...(entry.messageId ? { messageId: entry.messageId } : {}),
    ...(entry.text ? { text: entry.text.slice(0, 500) } : {}),
    ...(entry.transcript ? { transcript: entry.transcript.slice(0, 500) } : {}),
    ...(entry.kind ? { kind: entry.kind } : {}),
    ...(entry.imagePath ? { imageFile: basename(entry.imagePath) } : {}),
    ...(entry.voicePath ? { voiceFile: basename(entry.voicePath) } : {}),
  }));
}
