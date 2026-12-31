import { constants, mkdirSync, lstatSync, openSync, closeSync, fstatSync, readFileSync,
  writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

const root = fileURLToPath(new URL('.', import.meta.url));
export const configPath = join(root, 'config.json');
export const dataPath = join(root, 'data', 'channels');

export class ChannelError extends Error {}

function entryPath(rootPath, name) {
  if (typeof name !== 'string' || !/^[\w.-]+$/.test(name) || name === '.' || name === '..' || basename(name) !== name) {
    throw new ChannelError('invalid_data_filename');
  }
  return join(rootPath, name);
}

export function privateStore(rootPath = dataPath) {
  function checkDir(create) {
    if (create) mkdirSync(rootPath, { recursive: true, mode: 0o700 });
    const info = lstatSync(rootPath);
    if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) {
      throw new ChannelError('unsafe_data_directory');
    }
  }

  function openPrivate(path, flags) {
    const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600) {
      closeSync(fd);
      throw new ChannelError('unsafe_data_file');
    }
    return fd;
  }

  return {
    path: (name) => entryPath(rootPath, name),
    read(name) {
      try {
        checkDir(false);
        const fd = openPrivate(entryPath(rootPath, name), constants.O_RDONLY);
        try {
          return JSON.parse(readFileSync(fd, 'utf8'));
        } finally {
          closeSync(fd);
        }
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    },
    write(name, data) {
      checkDir(true);
      const temp = join(rootPath, `.tmp-${randomUUID()}`);
      const fd = openPrivate(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
      try {
        try {
          writeFileSync(fd, Buffer.isBuffer(data) ? data : JSON.stringify(data) + '\n');
        } finally {
          closeSync(fd);
        }
        renameSync(temp, entryPath(rootPath, name));
      } catch (error) {
        unlinkSync(temp);
        throw error;
      }
    },
    remove(name) {
      try {
        checkDir(false);
        unlinkSync(entryPath(rootPath, name));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    },
    append(name, records) {
      if (!records.length) return;
      checkDir(true);
      const fd = openPrivate(entryPath(rootPath, name), constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY);
      try {
        writeFileSync(fd, records.map((record) => JSON.stringify(record) + '\n').join(''));
      } finally {
        closeSync(fd);
      }
    },
    writeMedia(channel, extension, data) {
      if (!/^\.[a-z0-9]{1,5}$/.test(extension)) throw new ChannelError('invalid_media_extension');
      checkDir(true);
      const mediaRoot = join(rootPath, 'media');
      try { mkdirSync(mediaRoot, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      const mediaInfo = lstatSync(mediaRoot);
      if (!mediaInfo.isDirectory() || mediaInfo.uid !== process.getuid() || (mediaInfo.mode & 0o777) !== 0o700) {
        throw new ChannelError('unsafe_media_directory');
      }
      const name = `${channel}-${Date.now()}-${randomUUID()}${extension}`;
      const fd = openPrivate(join(mediaRoot, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
      try { writeFileSync(fd, data); } finally { closeSync(fd); }
      return join(mediaRoot, name);
    },
  };
}

export async function requestJson(url, { body, headers, timeout = 15_000 } = {}) {
  try {
    const response = await fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      signal: AbortSignal.timeout(timeout),
      redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ChannelError(`http_${response.status}`);
    }
    const payload = await response.json();
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new ChannelError('invalid_response');
    }
    return payload;
  } catch (error) {
    if (error instanceof ChannelError) throw error;
    if (error.name === 'TimeoutError') throw new ChannelError('request_timeout');
    if (error instanceof SyntaxError) throw new ChannelError('invalid_response');
    if (['ENOTFOUND', 'EAI_AGAIN', 'EPERM', 'EACCES'].includes(error.cause?.code)) {
      throw new ChannelError('network_unavailable');
    }
    throw new ChannelError('request_failed');
  }
}

export function trustedUrl(raw, protocol, domain) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ChannelError('invalid_platform_url');
  }
  if (url.protocol !== protocol || url.username || url['pass' + 'word'] || url.port ||
      !(url.hostname === domain || url.hostname.endsWith(`.${domain}`))) {
    throw new ChannelError('invalid_platform_url');
  }
  return url;
}

export function hasSendPermission(feature, confirmed, readPolicy = () => JSON.parse(readFileSync(configPath, 'utf8'))) {
  return confirmed === true && ['proactiveMessage', 'share'].includes(feature) &&
    readPolicy()?.outbound?.[feature] === true;
}

export function requireSendPermission(feature, confirmed, readPolicy) {
  if (!hasSendPermission(feature, confirmed, readPolicy)) {
    throw new ChannelError('outbound_blocked');
  }
}

export function enforceSendRate(store, channel, target, { now = Date.now(), limit = 5, windowMs = 60_000 } = {}) {
  const name = `${channel}-send-rate.json`;
  const state = store.read(name) ?? {};
  const recent = (Array.isArray(state[target]) ? state[target] : []).filter((value) => value > now - windowMs);
  if (recent.length >= limit) throw new ChannelError('outbound_rate_limited');
  recent.push(now);
  state[target] = recent;
  store.write(name, state);
}

export function timestamp(value) {
  const date = new Date(value ?? Date.now());
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString();
}

export function printResult(channel, status, fields = {}) {
  console.log(JSON.stringify({ channel, status, ...fields }));
}

export function platformError(error) {
  return error instanceof ChannelError ? error.message : 'local_state_error';
}

export async function readHidden(prompt, timeout = 300_000) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new ChannelError('interactive_terminal_required');
  process.stderr.write(prompt);
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const terminal = createInterface({ input: process.stdin, output: muted, terminal: true, historySize: 0 });
  const cancel = new AbortController();
  terminal.once('close', () => cancel.abort());
  terminal.once('SIGINT', () => cancel.abort());
  try {
    return (await terminal.question('', { signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(timeout)]) })).trim();
  } catch {
    throw new ChannelError('input_cancelled');
  } finally {
    terminal.close();
    process.stderr.write('\n');
  }
}
