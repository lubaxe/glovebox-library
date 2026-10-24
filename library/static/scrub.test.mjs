import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

const source = readFileSync(new URL('./scrub.js', import.meta.url), 'utf8');
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((accept, fail) => { resolve = accept; reject = fail; });
  return {promise, resolve, reject};
};
const flush = async () => { for (let step = 0; step < 30; step++) await Promise.resolve(); };
const plain = value => JSON.parse(JSON.stringify(value));
const file = path => ({snapshot: 'drive name', path});
const ready = overrides => ({state: 'ready', url: '/sheet.jpg', width: 240, height: 136,
  columns: 10, frames: 23, interval: 0.5, duration: 11.5, ...overrides});
const response = (data, status = 200) => ({ok: status >= 200 && status < 300, status, json: async () => data});

function harness(options = {}) {
  let clock = 0;
  let nextTimer = 0;
  const timers = new Map();
  const images = [];
  const fetches = [];
  class FakeImage {
    constructor() { this.wait = deferred(); images.push(this); }
    decode() { return this.wait.promise; }
  }
  const sandbox = vm.createContext({window: {}, AbortController, URLSearchParams, Image: options.Image || FakeImage,
    fetch: (url, init) => { fetches.push({url, ...init}); return options.fetch ? options.fetch(url, init) : Promise.resolve(response(ready())); },
    setTimeout: (callback, delay) => { const id = ++nextTimer; timers.set(id, {callback, at: clock + delay}); return id; },
    clearTimeout: id => timers.delete(id)});
  vm.runInContext(source, sandbox);
  const tick = async milliseconds => {
    const end = clock + milliseconds;
    while (true) {
      const next = [...timers].filter(([, timer]) => timer.at <= end).sort((first, second) => first[1].at - second[1].at)[0];
      if (!next) break;
      clock = next[1].at;
      timers.delete(next[0]);
      next[1].callback();
      await flush();
    }
    clock = end;
    await flush();
  };
  return {...sandbox.window.GloveboxScrub, images, fetches, timers, tick};
}

test('queue deduplicates pending jobs and promotes urgent queued work', async () => {
  const {WorkQueue} = harness();
  const queue = new WorkQueue(1);
  const gate = deferred();
  const order = [];
  const first = queue.add('first', () => gate.promise);
  const second = queue.add('second', () => { order.push('second'); return 2; });
  const third = queue.add('third', () => { order.push('third'); return 3; });
  assert.equal(queue.add('third', () => assert.fail('duplicate'), true), third);
  gate.resolve(1);
  assert.deepEqual(await Promise.all([first, second, third]), [1, 2, 3]);
  assert.deepEqual(order, ['third', 'second']);
  assert.equal(queue.pending.size, 0);
  assert.equal(await queue.add('first', () => 4), 4);
});

test('queue caps pending at 256, catches failures, and flushes disposal', async () => {
  const {WorkQueue} = harness();
  const queue = new WorkQueue(2);
  const gate = deferred();
  let started = 0;
  const jobs = Array.from({length: 256}, (_, index) => queue.add(index, () => { started++; return gate.promise; }));
  await flush();
  assert.equal(started, 2);
  assert.equal(queue.pending.size, 256);
  assert.equal(await queue.add('overflow', () => assert.fail('overflow')), null);
  queue.dispose();
  assert.ok((await Promise.all(jobs)).every(value => value === null));
  assert.equal(await queue.add('disposed', () => assert.fail('disposed')), null);
  gate.reject(new Error('late failure'));
  await flush();
  assert.equal(started, 2);
  const failures = new WorkQueue();
  assert.equal(await failures.add('throw', () => { throw new Error('sync'); }), null);
  assert.equal(await failures.add('reject', () => Promise.reject(new Error('async'))), null);
  assert.equal(failures.pending.size, 0);
});

test('urgent admission evicts the last queued background job at the pending bound', async () => {
  const {WorkQueue} = harness();
  const queue = new WorkQueue(2, 1);
  const gate = deferred();
  const started = [];
  const jobs = Array.from({length: 256}, (_, index) => queue.add(index, () => {
    started.push(index);
    return gate.promise;
  }));
  await flush();
  const urgent = queue.add('urgent', () => { started.push('urgent'); return gate.promise; }, true);
  assert.equal(await jobs[255], null);
  assert.equal(queue.pending.size, 256);
  assert.equal(queue.pending.has(255), false);
  await flush();
  assert.deepEqual(started, [0, 'urgent']);
  assert.equal(queue.runningBackground, 1);
  assert.equal(queue.running, 2);
  assert.equal(queue.add('urgent', () => assert.fail('duplicate'), true), urgent);
  queue.dispose();
  await Promise.all([...jobs, urgent]);
  gate.resolve(); await flush();
  assert.equal(queue.runningBackground, 0);
  assert.equal(queue.running, 0);
});

test('urgent admission never evicts running or queued urgent jobs', async () => {
  const {WorkQueue} = harness();
  const queue = new WorkQueue(2);
  const gate = deferred();
  const background = queue.add('running-background', () => gate.promise);
  const jobs = Array.from({length: 255}, (_, index) => queue.add(index, () => gate.promise, true));
  assert.equal(await queue.add('overflow', () => assert.fail('overflow'), true), null);
  assert.equal(queue.pending.has('running-background'), true);
  assert.equal(queue.pending.size, 256);
  queue.dispose();
  await Promise.all([background, ...jobs]);
  gate.resolve(); await flush();
  assert.equal(queue.running, 0);
  assert.equal(queue.runningBackground, 0);
});

test('a promoted queued job uses the reserved slot while background remains blocked', async () => {
  const {WorkQueue} = harness();
  const queue = new WorkQueue(2, 1);
  const backgroundGate = deferred();
  const urgentGate = deferred();
  const started = [];
  const first = queue.add('first', () => { started.push('first'); return backgroundGate.promise; });
  const second = queue.add('second', () => { started.push('second'); return 2; });
  const third = queue.add('third', () => { started.push('third'); return urgentGate.promise; });
  await flush();
  assert.deepEqual(started, ['first']);
  assert.equal(queue.add('third', () => assert.fail('duplicate'), true), third);
  await flush();
  assert.deepEqual(started, ['first', 'third']);
  assert.equal(queue.runningBackground, 1);
  urgentGate.resolve(3); assert.equal(await third, 3);
  await flush();
  assert.deepEqual(started, ['first', 'third']);
  backgroundGate.resolve(1);
  assert.deepEqual(await Promise.all([first, second]), [1, 2]);
  assert.equal(queue.running, 0);
  assert.equal(queue.runningBackground, 0);
});

test('promoting an active background job does not change its start accounting', async () => {
  const {WorkQueue} = harness();
  const queue = new WorkQueue(2, 1);
  const gate = deferred();
  let executions = 0;
  const active = queue.add('active', () => { executions++; return gate.promise; });
  await flush();
  assert.equal(queue.add('active', () => assert.fail('duplicate'), true), active);
  assert.equal(queue.runningBackground, 1);
  assert.equal(queue.pending.get('active').startedUrgent, false);
  const queued = queue.add('queued', () => assert.fail('disposed background'));
  const urgent = queue.add('urgent', () => gate.promise, true);
  await flush();
  queue.dispose(); queue.dispose();
  assert.deepEqual(await Promise.all([active, queued, urgent]), [null, null, null]);
  gate.reject(new Error('late rejection')); await flush();
  assert.equal(executions, 1);
  assert.equal(queue.running, 0);
  assert.equal(queue.runningBackground, 0);
});

test('locate clamps recording time and chooses the last clip at boundaries', () => {
  const {locate} = harness();
  assert.deepEqual(plain(locate([0, 60, 120], 180, 60)), {index: 1, offset: 0, seconds: 60});
  assert.deepEqual(plain(locate([0, 60, 60], 120, 60)), {index: 2, offset: 0, seconds: 60});
  assert.equal(locate([0, 60, 120], 180, Infinity).seconds, 179.9);
  assert.equal(locate([0], 0.05, 9).seconds, 0);
  assert.equal(locate([0], 10, -Infinity).seconds, 0);
  assert.equal(locate([0], 10, NaN).seconds, 0);
  assert.equal(locate([], 10, 1), null);
  assert.equal(locate([NaN], 10, 1), null);
  assert.equal(locate([3, 2], 10, 4), null);
});

test('frame selects previous actual frame and never crops past the final partial row', () => {
  const {frame} = harness();
  assert.deepEqual(plain(frame(ready(), 0.49)), {x: 0, y: 0, width: 240, height: 136});
  assert.deepEqual(plain(frame(ready(), 5)), {x: 0, y: 136, width: 240, height: 136});
  assert.deepEqual(plain(frame(ready(), Infinity)), {x: 480, y: 272, width: 240, height: 136});
  assert.equal(frame(ready(), -10).x, 0);
  assert.equal(frame(ready({frames: 0}), 0), null);
});

test('prepare polls at 500ms, encodes path segments, and never creates an Image', async () => {
  let calls = 0;
  const env = harness({fetch: async () => response(++calls === 1 ? {state: 'queued'} : calls === 2 ? {state: 'loading'} : ready(), calls < 3 ? 202 : 200)});
  const cache = new env.PreviewCache();
  const target = file('a b/c#d.mp4');
  const pending = cache.prepare(target);
  assert.equal(cache.prepare(target, true), pending);
  await flush();
  assert.equal(calls, 1);
  await env.tick(499);
  assert.equal(calls, 1);
  await env.tick(1);
  assert.equal(calls, 2);
  await env.tick(500);
  assert.equal((await pending).frames, 23);
  assert.equal(env.fetches[0].url, '/api/scrub/drive%20name/a%20b/c%23d.mp4?v=');
  assert.equal(cache.isPrepared(target), true);
  assert.equal(cache.read(target), null);
  assert.equal(env.images.length, 0);
  assert.equal(env.timers.size, 0);
  cache.dispose();
});

test('foreground prepare promotes metadata ahead of the background backlog', async () => {
  const gate = deferred();
  const env = harness({fetch: () => gate.promise});
  const cache = new env.PreviewCache();
  cache.prepare(file('first')); cache.prepare(file('second'));
  cache.prepare(file('background')); cache.prepare(file('foreground'));
  cache.request(file('foreground'), true);
  await flush();
  assert.equal(env.fetches.length, 3);
  assert.ok(env.fetches[0].url.endsWith('/first?v='));
  assert.ok(env.fetches[1].url.endsWith('/second?v='));
  assert.ok(env.fetches[2].url.endsWith('/foreground?v='));
  gate.resolve(response(ready()));
  await flush();
  assert.ok(env.fetches[3].url.endsWith('/background?v='));
  cache.dispose();
});

test('request deduplicates image decode and uses an eight-image LRU without retained promises', async () => {
  const env = harness();
  const cache = new env.PreviewCache();
  const first = cache.request(file('0'));
  assert.equal(cache.request(file('0'), true), first);
  await flush();
  assert.equal(env.images.length, 1);
  env.images[0].wait.resolve();
  assert.equal((await first).image, env.images[0]);
  for (let index = 1; index < 8; index++) {
    const pending = cache.request(file(String(index)));
    await flush();
    env.images.at(-1).wait.resolve();
    await pending;
  }
  cache.read(file('0'));
  const ninth = cache.request(file('8'));
  await flush(); env.images.at(-1).wait.resolve(); await ninth;
  assert.equal(cache.images.size, 8);
  assert.equal(cache.read(file('1')), null);
  assert.ok(cache.read(file('0')));
  assert.equal(cache.loading.size, 0);
  const reload = cache.request(file('1'));
  await flush();
  assert.equal(env.fetches.length, 9);
  assert.equal(env.images.length, 10);
  env.images.at(-1).wait.resolve(); await reload;
  cache.dispose();
});

test('request supports onload-only images and catches failed decode without retry storms', async () => {
  const images = [];
  const env = harness({Image: class { constructor() { images.push(this); } }});
  const cache = new env.PreviewCache();
  const pending = cache.request(file('onload'));
  await flush(); images[0].onload();
  assert.equal((await pending).image, images[0]);
  const broken = cache.request(file('broken'));
  await flush(); images[1].onerror();
  assert.equal(await broken, null);
  assert.equal(await cache.request(file('broken')), null);
  assert.equal(images.length, 2);
  cache.dispose();
  const decoding = harness();
  const other = new decoding.PreviewCache();
  const bad = other.request(file('decode'));
  await flush(); decoding.images[0].wait.reject(new Error('bad jpeg'));
  assert.equal(await bad, null);
  other.dispose();
});

test('invalid backend metadata and unavailable responses are suppressed with bounded failed keys', async () => {
  const invalid = [{frames: 241}, {frames: 0}, {frames: 2.5}, {columns: 11}, {width: 241}, {height: 137},
    {interval: 0}, {interval: Infinity}, {duration: 121}, {url: ''}];
  for (const values of invalid) {
    const env = harness({fetch: async () => response(ready(values))});
    const cache = new env.PreviewCache();
    assert.equal(await cache.request(file('bad')), null);
    assert.equal(await cache.prepare(file('bad')), null);
    assert.equal(env.fetches.length, 1);
    assert.equal(env.images.length, 0);
    cache.dispose();
  }
  const env = harness({fetch: async () => response({state: 'unavailable'}, 404)});
  const cache = new env.PreviewCache();
  for (let index = 0; index < 260; index++) assert.equal(await cache.prepare(file(String(index))), null);
  assert.equal(cache.failed.size, 256);
  cache.dispose();
});

test('metadata LRU is bounded and retains backend actual frame counts', async () => {
  const env = harness();
  const cache = new env.PreviewCache();
  for (let index = 0; index < 257; index++) assert.equal((await cache.prepare(file(String(index)))).frames, 23);
  assert.equal(cache.metadata.size, 256);
  assert.equal(cache.isPrepared(file('0')), false);
  assert.equal(env.images.length, 0);
  cache.dispose();
});

test('revision keys isolate changed uploads and image query parameters preserve fragments', async () => {
  const env = harness({fetch: async () => response(ready({url: '/sheet.jpg?token=a%26b&v=old#preview'}))});
  const cache = new env.PreviewCache();
  const original = {...file('same'), revision: '123-456 &new'};
  const changed = {...original, revision: '124-789'};
  const metadata = await cache.prepare(original);
  assert.ok(env.fetches[0].url.endsWith('?v=123-456%20%26new'));
  const parsed = new URL(metadata.url, 'https://example.test');
  assert.equal(parsed.searchParams.get('v'), original.revision);
  assert.equal(parsed.searchParams.get('token'), 'a&b');
  assert.equal(parsed.searchParams.getAll('v').length, 1);
  assert.equal(parsed.hash, '#preview');
  assert.equal(cache.isPrepared(changed), false);
  const pending = cache.request(changed);
  await flush();
  assert.equal(env.fetches.length, 2);
  assert.equal(new URL(env.images[0].src, 'https://example.test').searchParams.get('v'), changed.revision);
  env.images[0].wait.resolve(); await pending;
  assert.equal(cache.read(original), null);
  assert.ok(cache.read(changed));
  cache.dispose();
});

test('dispose cancels fetches, polls, queued work and images without late cache insertion', async () => {
  const gate = deferred();
  const env = harness({fetch: () => gate.promise});
  const cache = new env.PreviewCache();
  const pending = cache.request(file('fetch'));
  await flush(); cache.dispose();
  assert.equal(await pending, null);
  assert.equal(env.fetches[0].signal.aborted, true);
  gate.resolve(response(ready())); await flush();
  assert.equal(cache.metadata.size, 0);
  assert.equal(env.timers.size, 0);
  assert.equal(await cache.request(file('new')), null);
  const polling = harness({fetch: async () => response({state: 'loading'}, 202)});
  const pollCache = new polling.PreviewCache();
  const poll = pollCache.prepare(file('poll'));
  await flush(); pollCache.dispose();
  assert.equal(await poll, null);
  assert.equal(polling.timers.size, 0);
  const imaging = harness();
  const imageCache = new imaging.PreviewCache();
  const image = imageCache.request(file('image'));
  await flush(); imageCache.dispose();
  assert.equal(await image, null);
  imaging.images[0].wait.resolve(); await flush();
  assert.equal(imageCache.images.size, 0);
  assert.equal(imaging.images[0].src, '');
  assert.equal(imaging.timers.size, 0);
});

test('metadata and image waits stop at 90 seconds, including a fetch that ignores abort', async () => {
  const env = harness({fetch: () => new Promise(() => {})});
  const cache = new env.PreviewCache();
  const pending = cache.prepare(file('hung'));
  await flush(); await env.tick(90000);
  assert.equal(await pending, null);
  assert.equal(env.fetches[0].signal.aborted, true);
  assert.equal(cache.failed.size, 0);
  cache.prepare(file('hung'));
  await flush();
  assert.equal(env.fetches.length, 2);
  cache.dispose();
  const polling = harness({fetch: async () => response({state: 'queued'}, 202)});
  const pollCache = new polling.PreviewCache();
  const poll = pollCache.prepare(file('queued'));
  await flush(); await polling.tick(90000);
  assert.equal(await poll, null);
  assert.equal(polling.fetches.length, 180);
  assert.equal(polling.timers.size, 0);
  assert.equal(pollCache.failed.size, 0);
  pollCache.dispose();
  const imaging = harness();
  const imageCache = new imaging.PreviewCache();
  const image = imageCache.request(file('hung-image'));
  await flush(); await imaging.tick(90000);
  assert.equal(await image, null);
  assert.equal(imaging.timers.size, 0);
  imageCache.dispose();
});
