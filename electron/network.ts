import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Agent, fetch as undiciFetch } from 'undici';
import { httpsUrl } from './security';

export const USER_AGENT = 'AlimLauncher/1.1.1 (github.com/alimon05000/alim-launcher)';

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

export interface NetworkOptions {
  attempts?: number;
  headerTimeoutMs?: number;
  stallTimeoutMs?: number;
  retryDelayMs?: number;
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
let testFetchOverride: FetchLike | undefined;

export function setFetchOverrideForTest(fn?: FetchLike) {
  testFetchOverride = fn;
}

function getElectronFetch(): FetchLike | null {
  if (testFetchOverride || !process.versions.electron) return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron');
    if (electron?.app?.isReady?.() && typeof electron?.net?.fetch === 'function') {
      return (url: string, init?: RequestInit) => electron.net.fetch(url, init);
    }
  } catch {
    /* Not in Electron main process */
  }
  return null;
}

async function sleep(ms: number, signal?: AbortSignal) {
  if (ms <= 0) return;
  if (signal?.aborted) throw new Error('Загрузка отменена');
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Загрузка отменена'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function safeRename(src: string, dest: string) {
  for (let i = 0; i < 6; i++) {
    try {
      await fs.rename(src, dest);
      return;
    } catch (e: any) {
      if (e?.code === 'EXDEV') {
        await fs.copyFile(src, dest);
        await fs.rm(src, { force: true }).catch(() => {});
        return;
      }
      if (!RENAME_RETRY_CODES.has(e?.code) || i === 5) throw e;
      await sleep(100 * (i + 1));
    }
  }
}

class HttpError extends Error {
  constructor(public status: number, message: string, public retryAfterMs = 0) {
    super(message);
  }
}

class RetryableDownloadError extends Error {}

function retryAfterMs(res: Response) {
  const raw = res.headers.get('retry-after');
  if (!raw) return 0;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs > 0) return Math.min(secs * 1000, 10000);
  const ts = Date.parse(raw);
  if (!Number.isNaN(ts)) return Math.max(0, Math.min(ts - Date.now(), 10000));
  return 0;
}

function formatError(err: any, url: string) {
  if (err instanceof HttpError) return err.message;
  const host = (() => {
    try { return new URL(url).hostname; } catch { return url; }
  })();
  const msg = String(err?.message || err || '');
  const code = err?.cause?.code || err?.code || '';
  if (msg === 'Загрузка отменена') return msg;
  if (/timeout|timed out|stalled|aborted/i.test(msg) || /TIMEOUT/i.test(code)) {
    return `Сервер ${host} не отвечает (таймаут соединения). Проверьте интернет или VPN и повторите.`;
  }
  if (/fetch failed|terminated|ECONNRESET|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|UND_ERR|ERR_/i.test(msg + ' ' + code)) {
    return `Сетевая ошибка при подключении к ${host}. Проверьте интернет или VPN и повторите.`;
  }
  return msg || `Ошибка сети (${host})`;
}

async function rawFetch(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  preferElectron: boolean,
  redirect: RequestRedirect = 'follow'
): Promise<{ res: Response; close: () => Promise<void> }> {
  const init: RequestInit = { headers, signal, redirect };
  if (testFetchOverride) {
    return { res: await testFetchOverride(url, init), close: async () => {} };
  }
  const electronFetch = preferElectron && redirect === 'follow' ? getElectronFetch() : null;
  if (electronFetch) {
    return { res: await electronFetch(url, { ...init, cache: 'no-store' }), close: async () => {} };
  }
  const agent = new Agent({
    connections: 4,
    pipelining: 1,
    keepAliveTimeout: 1000,
    connectTimeout: 15000,
    headersTimeout: 25000,
    bodyTimeout: 30000
  });
  try {
    const res = (await undiciFetch(url, {
      headers,
      signal,
      redirect,
      dispatcher: agent
    })) as unknown as Response;
    return { res, close: () => agent.close().catch(() => {}) };
  } catch (e) {
    await agent.close().catch(() => {});
    throw e;
  }
}

async function fetchPayload<T>(
  url: string,
  parse: (res: Response) => Promise<T>,
  signal?: AbortSignal,
  options: NetworkOptions = {}
): Promise<T> {
  const safeUrl = httpsUrl(url);
  const attempts = options.attempts ?? 4;
  const headerTimeoutMs = options.headerTimeoutMs ?? 20000;
  const baseDelay = options.retryDelayMs ?? 600;
  let lastError: any;

  for (let attempt = 0; attempt < attempts; attempt++) {
    if (signal?.aborted) throw new Error('Загрузка отменена');
    // Primary: Electron Chromium net.fetch (respects Windows proxy/VPN/HTTP2/HTTP3).
    // On retries alternate with fresh unpooled undici Agent in case system proxy/stack stalls.
    const preferElectron = attempt % 2 === 0;
    const attemptCtrl = new AbortController();
    const onUserAbort = () => attemptCtrl.abort(signal?.reason);
    signal?.addEventListener('abort', onUserAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      attemptCtrl.abort();
    }, headerTimeoutMs);

    let close = async () => {};
    try {
      const conn = await rawFetch(
        safeUrl,
        { 'User-Agent': USER_AGENT, Accept: 'application/json, text/plain, */*' },
        attemptCtrl.signal,
        preferElectron
      );
      close = conn.close;
      const res = conn.res;
      if (!res.ok) {
        const waitMs = retryAfterMs(res);
        await res.body?.cancel().catch(() => {});
        const host = new URL(safeUrl).hostname;
        const textMsg = res.status === 429
          ? `Слишком много запросов к ${host} (HTTP 429). Повторите через несколько секунд.`
          : `Сервис ${host}: HTTP ${res.status}`;
        const err = new HttpError(res.status, textMsg, waitMs);
        if (!RETRYABLE_STATUS.has(res.status) || attempt === attempts - 1) throw err;
        lastError = err;
        await sleep(waitMs || baseDelay * (attempt + 1), signal);
        continue;
      }
      const data = await parse(res);
      return data;
    } catch (e: any) {
      if (signal?.aborted) throw new Error('Загрузка отменена');
      if (e instanceof HttpError && !RETRYABLE_STATUS.has(e.status)) throw e;
      lastError = timedOut ? new RetryableDownloadError('timeout') : e;
      if (attempt === attempts - 1) throw new Error(formatError(lastError, safeUrl));
      const delay = e instanceof HttpError && e.retryAfterMs ? e.retryAfterMs : baseDelay * Math.pow(2, attempt);
      await sleep(Math.min(delay, 6000), signal);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onUserAbort);
      await close();
    }
  }
  throw new Error(formatError(lastError, safeUrl));
}

export async function json<T = any>(url: string, signal?: AbortSignal, options?: NetworkOptions): Promise<T> {
  return fetchPayload<T>(url, (res) => res.json() as Promise<T>, signal, options);
}

export async function text(url: string, signal?: AbortSignal, options?: NetworkOptions): Promise<string> {
  return fetchPayload<string>(url, (res) => res.text(), signal, options);
}

async function resolveAllowedUrl(
  initialUrl: string,
  allowedHosts: string[],
  signal?: AbortSignal,
  timeoutMs = 20000
): Promise<string> {
  let current = httpsUrl(initialUrl);
  for (let hop = 0; hop < 6; hop++) {
    if (signal?.aborted) throw new Error('Загрузка отменена');
    const u = new URL(current);
    if (u.protocol !== 'https:' || !allowedHosts.includes(u.hostname)) {
      throw new Error('Автор перенёс загрузку на неподдерживаемый адрес. Используйте импорт ZIP.');
    }
    const ctrl = new AbortController();
    const onUserAbort = () => ctrl.abort(signal?.reason);
    signal?.addEventListener('abort', onUserAbort, { once: true });
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let close = async () => {};
    try {
      const conn = await rawFetch(current, { 'User-Agent': USER_AGENT }, ctrl.signal, false, 'manual');
      close = conn.close;
      const res = conn.res;
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const next = res.headers.get('location');
        await res.body?.cancel().catch(() => {});
        if (!next) throw new Error('Ошибка перенаправления');
        current = httpsUrl(new URL(next, current).href);
        continue;
      }
      await res.body?.cancel().catch(() => {});
      if (!res.ok) throw new HttpError(res.status, `Сайт автора недоступен: HTTP ${res.status}`, retryAfterMs(res));
      return current;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onUserAbort);
      await close();
    }
  }
  throw new Error('Слишком много перенаправлений при загрузке');
}

export async function download(
  url: string,
  dest: string,
  hash?: { algorithm: string; value: string },
  signal?: AbortSignal,
  limit = 0,
  progress?: (n: number, total: number) => void,
  options: NetworkOptions & { maxBytes?: number; allowedHosts?: string[] } = {}
) {
  let targetUrl = httpsUrl(url);
  const attempts = options.attempts ?? 5;
  const headerTimeoutMs = options.headerTimeoutMs ?? 20000;
  const stallTimeoutMs = options.stallTimeoutMs ?? 20000;
  const baseDelay = options.retryDelayMs ?? 700;
  const maxBytes = options.maxBytes ?? 0;

  await fs.mkdir(path.dirname(dest), { recursive: true });
  const temp = dest + '.part';
  let handle = await fs.open(temp, 'w');
  let digest = hash ? createHash(hash.algorithm) : undefined;
  let count = 0;
  let totalSize = 0;
  let lastProgressAt = 0;
  let lastError: any;

  const resetPartial = async () => {
    await handle.truncate(0);
    count = 0;
    totalSize = 0;
    digest = hash ? createHash(hash.algorithm) : undefined;
  };

  try {
    if (options.allowedHosts) {
      let resolved = '';
      for (let i = 0; i < 3; i++) {
        try {
          resolved = await resolveAllowedUrl(targetUrl, options.allowedHosts, signal, headerTimeoutMs);
          break;
        } catch (e: any) {
          if (signal?.aborted) throw new Error('Загрузка отменена');
          if (e instanceof HttpError && !RETRYABLE_STATUS.has(e.status)) throw e;
          if (/неподдерживаемый адрес|перенаправлен/i.test(String(e?.message))) throw e;
          if (i === 2) throw new Error(formatError(e, targetUrl));
          await sleep(baseDelay * (i + 1), signal);
        }
      }
      targetUrl = resolved;
    }

    for (let attempt = 0; attempt < attempts; attempt++) {
      if (signal?.aborted) throw new Error('Загрузка отменена');
      const preferElectron = attempt % 2 === 0;
      const attemptCtrl = new AbortController();
      const onUserAbort = () => attemptCtrl.abort(signal?.reason);
      signal?.addEventListener('abort', onUserAbort, { once: true });

      let timedOut = false;
      let headerTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
        timedOut = true;
        attemptCtrl.abort();
      }, headerTimeoutMs);
      let stallTimer: ReturnType<typeof setTimeout> | undefined;
      let close = async () => {};
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

      try {
        const headers: Record<string, string> = { 'User-Agent': USER_AGENT };
        const wantRange = count > 0 && attempt < attempts - 1;
        if (wantRange) headers.Range = `bytes=${count}-`;

        const conn = await rawFetch(targetUrl, headers, attemptCtrl.signal, preferElectron);
        close = conn.close;
        clearTimeout(headerTimer);
        headerTimer = undefined;

        const res = conn.res;
        if (options.allowedHosts && res.url) {
          const finalHost = new URL(res.url).hostname;
          if (!options.allowedHosts.includes(finalHost)) {
            await res.body?.cancel().catch(() => {});
            throw new Error('Автор перенёс загрузку на неподдерживаемый адрес. Используйте импорт ZIP.');
          }
        }

        if (res.status === 416 && wantRange) {
          await res.body?.cancel().catch(() => {});
          await resetPartial();
          continue;
        }

        if (!res.ok || !res.body) {
          const waitMs = retryAfterMs(res);
          await res.body?.cancel().catch(() => {});
          const err = new HttpError(res.status, `Ошибка загрузки: HTTP ${res.status}`, waitMs);
          if (!RETRYABLE_STATUS.has(res.status) || attempt === attempts - 1) throw err;
          lastError = err;
          await sleep(waitMs || baseDelay * (attempt + 1), signal);
          continue;
        }

        let resuming = false;
        if (res.status === 206 && wantRange) {
          const cr = res.headers.get('content-range') || '';
          const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(cr);
          if (match && Number(match[1]) === count) {
            resuming = true;
            if (match[3] !== '*') totalSize = Number(match[3]) || totalSize;
          }
        }

        if (!resuming) {
          if (count > 0) await resetPartial();
          totalSize = Number(res.headers.get('content-length')) || 0;
        }

        if (maxBytes && totalSize > maxBytes) {
          await res.body.cancel().catch(() => {});
          throw new Error(`Файл превышает допустимый размер (${Math.round(maxBytes / 1024 ** 2)} МБ)`);
        }

        reader = res.body.getReader();
        const attemptStart = Date.now();
        let attemptBytes = 0;

        while (true) {
          if (signal?.aborted) throw new Error('Загрузка отменена');
          let stalled = false;
          stallTimer = setTimeout(() => {
            stalled = true;
            timedOut = true;
            attemptCtrl.abort();
            reader?.cancel().catch(() => {});
          }, stallTimeoutMs);

          let chunkResult: ReadableStreamReadResult<Uint8Array>;
          try {
            chunkResult = await reader.read();
          } finally {
            clearTimeout(stallTimer);
            stallTimer = undefined;
          }

          if (stalled) throw new RetryableDownloadError('stalled');
          if (chunkResult.done) break;
          const chunk = chunkResult.value;
          if (!chunk || !chunk.length) continue;

          if (signal?.aborted) throw new Error('Загрузка отменена');
          if (maxBytes && count + chunk.length > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(`Файл превышает допустимый размер (${Math.round(maxBytes / 1024 ** 2)} МБ)`);
          }

          await handle.write(chunk, 0, chunk.length, count);
          digest?.update(chunk);
          count += chunk.length;
          attemptBytes += chunk.length;

          const now = Date.now();
          if (progress && (now - lastProgressAt >= 100 || (totalSize > 0 && count >= totalSize))) {
            lastProgressAt = now;
            progress(count, totalSize);
          }

          if (limit > 0) {
            const delay = (attemptBytes / (limit * 1024 * 1024)) * 1000 - (Date.now() - attemptStart);
            if (delay > 0) await sleep(Math.min(delay, 1000), signal);
          }
        }

        if (totalSize > 0 && count < totalSize) {
          throw new RetryableDownloadError('terminated');
        }

        if (hash && digest) {
          const actual = digest.digest('hex').toLowerCase();
          if (actual !== hash.value.toLowerCase()) {
            await resetPartial();
            if (attempt < attempts - 1) {
              lastError = new Error('Контрольная сумма не совпала. Повторите загрузку.');
              await sleep(baseDelay * (attempt + 1), signal);
              continue;
            }
            throw new Error('Контрольная сумма не совпала. Повторите загрузку.');
          }
        }

        if (progress) progress(count, totalSize || count);
        await handle.close();
        handle = undefined as any;
        await safeRename(temp, dest);
        return;
      } catch (e: any) {
        if (reader) await reader.cancel().catch(() => {});
        if (signal?.aborted) throw new Error('Загрузка отменена');
        if (e instanceof HttpError && !RETRYABLE_STATUS.has(e.status)) throw e;
        if (/превышает допустимый размер|неподдерживаемый адрес|Контрольная сумма не совпала/.test(String(e?.message))) {
          throw e;
        }
        lastError = timedOut ? new RetryableDownloadError('timeout') : e;
        if (attempt === attempts - 1) throw new Error(formatError(lastError, targetUrl));
        const delay = e instanceof HttpError && e.retryAfterMs ? e.retryAfterMs : baseDelay * Math.pow(2, attempt);
        await sleep(Math.min(delay, 6000), signal);
      } finally {
        if (headerTimer) clearTimeout(headerTimer);
        if (stallTimer) clearTimeout(stallTimer);
        signal?.removeEventListener('abort', onUserAbort);
        await close();
      }
    }
    throw new Error(formatError(lastError, targetUrl));
  } catch (e) {
    if (handle) await handle.close().catch(() => {});
    await fs.rm(temp, { force: true }).catch(() => {});
    throw e;
  }
}
