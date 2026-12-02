import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { download, json, setFetchOverrideForTest } from '../electron/network';
import { Store } from '../electron/store';
import { Game } from '../electron/game';
import { Content } from '../electron/content';

test('json retries transient network and 503 errors then succeeds', async () => {
  let calls = 0;
  setFetchOverrideForTest(async () => {
    calls++;
    if (calls === 1) throw new TypeError('fetch failed');
    if (calls === 2) return new Response('busy', { status: 503 });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  try {
    const data = await json<{ ok: boolean }>('https://api.modrinth.com/v2/test', undefined, { retryDelayMs: 10 });
    assert.equal(data.ok, true);
    assert.equal(calls, 3);
  } finally {
    setFetchOverrideForTest(undefined);
  }
});

test('download recovers from stalled stream and resumes via HTTP Range', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'alim-net-'));
  const dest = path.join(dir, 'mod.jar');
  const full = Buffer.concat([Buffer.from('FIRST_HALF_'), Buffer.from('SECOND_HALF_PAYLOAD')]);
  const sha512 = createHash('sha512').update(full).digest('hex');
  const seenRanges: (string | null)[] = [];
  let calls = 0;

  setFetchOverrideForTest(async (_url, init) => {
    calls++;
    const range = (init?.headers as Record<string, string> | undefined)?.Range ?? null;
    seenRanges.push(range);
    if (calls === 1) {
      // Send first half, then stall forever until watchdog aborts/cancels.
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(full.subarray(0, 11)));
        }
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-length': String(full.length), 'accept-ranges': 'bytes' }
      });
    }
    assert.equal(range, 'bytes=11-');
    const rest = full.subarray(11);
    return new Response(rest, {
      status: 206,
      headers: {
        'content-length': String(rest.length),
        'content-range': `bytes 11-${full.length - 1}/${full.length}`
      }
    });
  });

  try {
    await download('https://cdn.modrinth.com/data/test/mod.jar', dest, { algorithm: 'sha512', value: sha512 }, undefined, 0, undefined, {
      stallTimeoutMs: 60,
      retryDelayMs: 10,
      attempts: 3
    });
    const saved = await fs.readFile(dest);
    assert.deepEqual(saved, full);
    assert.deepEqual(seenRanges, [null, 'bytes=11-']);
  } finally {
    setFetchOverrideForTest(undefined);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('download stops immediately when user cancels', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'alim-cancel-'));
  const dest = path.join(dir, 'cancel.jar');
  const ctrl = new AbortController();
  let calls = 0;

  setFetchOverrideForTest(async (_url, init) => {
    calls++;
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')));
    });
  });

  try {
    setTimeout(() => ctrl.abort(), 30);
    await assert.rejects(
      download('https://cdn.modrinth.com/data/test/cancel.jar', dest, undefined, ctrl.signal, 0, undefined, { retryDelayMs: 10 }),
      /Загрузка отменена/
    );
    assert.equal(calls, 1);
  } finally {
    setFetchOverrideForTest(undefined);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Content recovers from corrupted content.json and expands Quilt + allVersions search', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'alim-content-'));
  const store = new Store(dir);
  await store.load();
  const profile = await store.add({ name: 'QuiltTest', minecraft: '1.20.1', loader: 'Quilt', loaderVersion: '0.20.0' });
  const game = new Game(store);
  const content = new Content(game);

  const profileDir = game.folder(profile);
  await fs.mkdir(profileDir, { recursive: true });
  await fs.writeFile(path.join(profileDir, 'content.json'), '{broken json', 'utf8');
  const recovered = await content.index(profile);
  assert.deepEqual(recovered, []);

  const urls: string[] = [];
  setFetchOverrideForTest(async (url) => {
    urls.push(url);
    return new Response(JSON.stringify({ hits: [], total_hits: 0 }), { status: 200 });
  });

  try {
    await content.search(profile.id, 'mods', '', 0, { tag: 'adventure' });
    await content.search(profile.id, 'shaderpacks', '', 0, { allVersions: true });
    assert.match(decodeURIComponent(urls[0]), /categories:quilt","categories:fabric/);
    assert.match(decodeURIComponent(urls[0]), /categories:adventure/);
    assert.match(urls[0], /limit=36/);
    assert.match(urls[0], /index=downloads/);
    assert.doesNotMatch(decodeURIComponent(urls[1]), /versions:1\.20\.1/);
  } finally {
    setFetchOverrideForTest(undefined);
    await fs.rm(dir, { recursive: true, force: true });
  }
});
