(() => {
  'use strict';

  class WorkQueue {
    constructor(concurrency = 2, reservedUrgent = 0) {
      this.concurrency = Number.isFinite(concurrency) ? Math.max(1, Math.floor(concurrency)) : 2;
      this.reservedUrgent = Number.isFinite(reservedUrgent)
        ? Math.max(0, Math.min(this.concurrency, Math.floor(reservedUrgent))) : 0;
      this.pending = new Map();
      this.queued = [];
      this.running = 0;
      this.runningBackground = 0;
      this.disposed = false;
    }

    add(key, task, urgent = false) {
      if (this.disposed) return Promise.resolve(null);
      const existing = this.pending.get(key);
      if (existing) {
        if (urgent) {
          existing.urgent = true;
          const index = this.queued.indexOf(existing);
          if (index >= 0) this.queued.unshift(...this.queued.splice(index, 1));
          this.drain();
        }
        return existing.promise;
      }
      if (this.pending.size >= 256) {
        let index = this.queued.length - 1;
        while (index >= 0 && this.queued[index].urgent) index--;
        if (!urgent || index < 0) return Promise.resolve(null);
        const evicted = this.queued.splice(index, 1)[0];
        this.pending.delete(evicted.key);
        evicted.resolve(null);
      }
      const job = {key, task, urgent: Boolean(urgent)};
      job.promise = new Promise(resolve => { job.resolve = resolve; });
      this.pending.set(key, job);
      if (urgent) this.queued.unshift(job);
      else this.queued.push(job);
      this.drain();
      return job.promise;
    }

    drain() {
      while (!this.disposed && this.running < this.concurrency && this.queued.length) {
        const index = this.queued.findIndex(job => job.urgent
          || this.runningBackground < this.concurrency - this.reservedUrgent);
        if (index < 0) break;
        const job = this.queued.splice(index, 1)[0];
        job.startedUrgent = job.urgent;
        this.running++;
        if (!job.startedUrgent) this.runningBackground++;
        Promise.resolve().then(() => this.disposed ? null : job.task()).then(
          result => this.finish(job, result),
          () => this.finish(job, null)
        );
      }
    }

    finish(job, result) {
      this.running--;
      if (!job.startedUrgent) this.runningBackground--;
      this.pending.delete(job.key);
      job.resolve(this.disposed ? null : result);
      this.drain();
    }

    dispose() {
      this.disposed = true;
      for (const job of this.pending.values()) job.resolve(null);
      this.queued.length = 0;
      this.pending.clear();
    }
  }

  const remember = (map, key, value, limit) => {
    map.delete(key);
    map.set(key, value);
    while (map.size > limit) map.delete(map.keys().next().value);
    return value;
  };

  const touch = (map, key) => map.has(key) ? remember(map, key, map.get(key), map.size) : null;
  const positive = value => Number.isFinite(value) && value > 0;
  const versioned = (url, revision) => {
    const hashIndex = url.indexOf('#');
    const hash = hashIndex < 0 ? '' : url.slice(hashIndex);
    const base = hashIndex < 0 ? url : url.slice(0, hashIndex);
    const queryIndex = base.indexOf('?');
    const params = new URLSearchParams(queryIndex < 0 ? '' : base.slice(queryIndex + 1));
    params.set('v', revision);
    return (queryIndex < 0 ? base : base.slice(0, queryIndex)) + '?' + params.toString() + hash;
  };
  const geometry = sheet => sheet && Number.isInteger(sheet.width) && sheet.width > 0 && sheet.width <= 240
    && Number.isInteger(sheet.height) && sheet.height > 0 && sheet.height <= 136
    && Number.isInteger(sheet.columns) && sheet.columns > 0 && sheet.columns <= 10
    && Number.isInteger(sheet.frames) && sheet.frames > 0 && sheet.frames <= 240
    && positive(sheet.interval);

  const abortable = (promise, signal) => new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(new Error('Aborted')); };
    const cleanup = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, {once: true});
    Promise.resolve(promise).then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    if (signal.aborted) abort();
  });

  const pause = signal => new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(new Error('Aborted')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, 500);
    signal.addEventListener('abort', abort, {once: true});
    if (signal.aborted) abort();
  });

  class PreviewCache {
    constructor(maxImages = 32) {
      this.queue = new WorkQueue(4, 2);
      this.maxImages = Number.isInteger(maxImages) && maxImages > 0 ? maxImages : 32;
      this.metadata = new Map();
      this.images = new Map();
      this.loading = new Map();
      this.failed = new Map();
      this.controllers = new Set();
      this.disposed = false;
    }

    key(file) {
      if (!file || typeof file.snapshot !== 'string' || typeof file.path !== 'string') return null;
      return '/api/scrub/' + encodeURIComponent(file.snapshot) + '/' + file.path.split('/').map(encodeURIComponent).join('/')
        + '?v=' + encodeURIComponent(file.revision || '');
    }

    prepare(file, urgent = false) {
      const key = this.key(file);
      if (this.disposed || key === null || this.failed.has(key)) return Promise.resolve(null);
      const cached = touch(this.metadata, key);
      if (cached) return Promise.resolve(cached);
      return this.queue.add(key, () => this.fetchMetadata(key, file.revision || ''), urgent);
    }

    async fetchMetadata(key, revision) {
      if (this.disposed) return null;
      const controller = new AbortController();
      this.controllers.add(controller);
      const timer = setTimeout(() => controller.abort(), 90000);
      // Only the server saying no is remembered; a timeout or dropped
      // connection is tried again the next time this minute is wanted.
      let definitive = true;
      try {
        while (!this.disposed && !controller.signal.aborted) {
          const response = await abortable(fetch(key, {signal: controller.signal}), controller.signal);
          if (!response.ok) { definitive = response.status < 500; break; }
          const data = await abortable(response.json(), controller.signal);
          if (this.disposed || controller.signal.aborted) return null;
          if (response.status === 200 && data && data.state === 'ready') {
            if (!geometry(data) || !positive(data.duration) || data.duration > 120
                || typeof data.url !== 'string' || !data.url.trim()) break;
            return remember(this.metadata, key, {...data, url: versioned(data.url, revision)}, 256);
          }
          if (!data || (data.state !== 'queued' && data.state !== 'loading')) break;
          await pause(controller.signal);
        }
        if (controller.signal.aborted) definitive = false;
      } catch { definitive = false; }
      finally {
        clearTimeout(timer);
        this.controllers.delete(controller);
      }
      if (!this.disposed && definitive) remember(this.failed, key, true, 256);
      return null;
    }

    request(file, urgent = false) {
      const key = this.key(file);
      if (this.disposed || key === null || this.failed.has(key)) return Promise.resolve(null);
      const cached = this.read(file);
      if (cached) return Promise.resolve(cached);
      const prepared = this.prepare(file, urgent);
      const existing = this.loading.get(key);
      if (existing) return existing;
      if (this.loading.size >= 256) return Promise.resolve(null);
      const promise = prepared.then(metadata => {
        if (!metadata || this.disposed) return null;
        return this.loadImage(key, metadata);
      }).catch(() => null).finally(() => { this.loading.delete(key); });
      this.loading.set(key, promise);
      return promise;
    }

    loadImage(key, metadata) {
      return new Promise(resolve => {
        if (this.disposed) { resolve(null); return; }
        const controller = new AbortController();
        this.controllers.add(controller);
        let image;
        let settled = false;
        const timer = setTimeout(() => controller.abort(), 90000);
        const finish = success => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          controller.signal.removeEventListener('abort', abort);
          this.controllers.delete(controller);
          if (image) { image.onload = null; image.onerror = null; }
          if (success && !this.disposed && !controller.signal.aborted) {
            resolve(remember(this.images, key, {...metadata, image}, this.maxImages));
          } else {
            if (image) { try { image.src = ''; } catch {} }
            if (!this.disposed) remember(this.failed, key, true, 256);
            resolve(null);
          }
        };
        const abort = () => finish(false);
        controller.signal.addEventListener('abort', abort, {once: true});
        try {
          image = new Image();
          image.onerror = () => finish(false);
          const decodable = typeof image.decode === 'function';
          image.onload = () => { if (!decodable) finish(true); };
          image.src = metadata.url;
          if (decodable) Promise.resolve(image.decode()).then(() => finish(true), () => finish(false));
        } catch { finish(false); }
      });
    }

    read(file) {
      return this.disposed ? null : touch(this.images, this.key(file));
    }

    isPrepared(file) {
      return !this.disposed && this.metadata.has(this.key(file));
    }

    dispose() {
      this.disposed = true;
      this.queue.dispose();
      for (const controller of this.controllers) controller.abort();
      this.controllers.clear();
      this.metadata.clear();
      this.images.clear();
      this.loading.clear();
      this.failed.clear();
    }
  }

  function locate(offsets, duration, seconds) {
    if (!Array.isArray(offsets) || !offsets.length || offsets.some((offset, index) =>
      !Number.isFinite(offset) || offset < 0 || (index > 0 && offset < offsets[index - 1]))) return null;
    const maximum = Math.max(0, Number.isFinite(duration) ? duration - 0.1 : 0);
    seconds = Math.max(0, Math.min(maximum, typeof seconds === 'number' && !Number.isNaN(seconds) ? seconds : 0));
    let index = offsets.length - 1;
    while (index >= 0 && offsets[index] > seconds) index--;
    return index < 0 ? null : {index, offset: seconds - offsets[index], seconds};
  }

  function frame(sheet, offset) {
    if (!geometry(sheet)) return null;
    const seconds = typeof offset === 'number' && !Number.isNaN(offset) ? offset : 0;
    const index = Math.max(0, Math.min(sheet.frames - 1, Math.floor(seconds / sheet.interval)));
    return {x: (index % sheet.columns) * sheet.width, y: Math.floor(index / sheet.columns) * sheet.height,
      width: sheet.width, height: sheet.height};
  }

  window.GloveboxScrub = {WorkQueue, PreviewCache, locate, frame};
})();
