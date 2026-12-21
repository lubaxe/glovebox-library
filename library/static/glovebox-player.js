// Adapted from Glovebox main 874183f, GPL-3.0; see NOTICE.md.
// Upgraded with unified cinema viewer, auto-hiding chrome, hover sprite preview,
// proportional multi-camera sync, and zero-stutter canvas/compositor optimizations.
'use strict';

// ---------- helpers ----------

const $ = (sel, root = document) => root.querySelector(sel);

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'style') node.style.cssText = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

// The car records local time without a zone, e.g. "2026-10-15T00:39:00".
function carTime(s) {
  const [d, t] = s.split('T');
  const [y, mo, da] = d.split('-').map(Number);
  const [h, mi, se] = t.split(':').map(Number);
  return new Date(y, mo - 1, da, h, mi, se);
}
function fmtDay(d) {
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
}
const fmtTime = (d) => d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const fmtClock = (d) => d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
function fmtDuration(seconds) {
  const total = Math.max(0, Math.round(seconds || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}
function gb(bytes) {
  if (bytes < 2 ** 30) return `${Math.max(1, Math.round(bytes / 2 ** 20))} MB`;
  return `${(bytes / 2 ** 30).toFixed(bytes < 10 * 2 ** 30 ? 1 : 0)} GB`;
}
function inTime(date) {
  const s = Math.max(0, Math.round((date - Date.now()) / 1000));
  if (s < 60) return `in ${s} s`;
  return `in ${Math.round(s / 60)} min`;
}

const CAMERA_ORDER = ['front', 'back', 'left_repeater', 'right_repeater', 'left_pillar', 'right_pillar'];
const CAMERA_NAMES = {
  front: 'Front', back: 'Rear', left_repeater: 'Left repeater', right_repeater: 'Right repeater',
  left_pillar: 'Left pillar', right_pillar: 'Right pillar',
};
function sortCameras(set) {
  const known = CAMERA_ORDER.filter((c) => set.has(c));
  const rest = [...set].filter((c) => !CAMERA_ORDER.includes(c)).sort();
  return known.concat(rest);
}

// Stops a video's download and frees its decoder.
function unload(v) {
  v.pause();
  if (!v.getAttribute('src')) return;
  v.removeAttribute('src');
  v.load();
}
const telemetryURL = (file) => '/api/telemetry/' + encodeURIComponent(file.snapshot) + '/' + file.path.split('/').map(encodeURIComponent).join('/') + '?v=' + encodeURIComponent(file.revision || '');

const clipBytes = clips => clips.reduce((n, c) => n + Object.values(c.cameras).reduce((m, f) => m + f.size, 0), 0);
function mediaURL(file, download) { return file.url + (download ? '?download=1' : '?layout=3'); }

const isIOS = typeof navigator !== 'undefined' && (
  /iP(hone|ad|od)/.test(navigator.userAgent || '') ||
  (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1)
);

const player = {
  clips: [],
  i: 0,
  cams: [],
  videos: {},
  spares: {},
  gridProxyVideo: null,
  master: null,
  playing: false,
  speed: 1,
  quality: 'auto',
  scrubbing: false,
  seekTarget: null,
  seekListeners: [],
  chromeHidden: false,
  chromeTimer: null,
  hudVisible: true,
  lastFillPct: -1,

  open(name, pageTitle, clips, start, title, sub, backTo, zipURL) {
    const view = $('#player-tpl').content.firstElementChild.cloneNode(true);
    page(name, pageTitle, view);
    this.view = view;
    this.clips = clips;
    this.i = start;
    this.previewCache = new window.GloveboxScrub.PreviewCache();
    this.previewRequests = new Set();
    this.telemetryQueue = new window.GloveboxScrub.WorkQueue(2, 1);
    this.telemetryWarmController = new AbortController();
    this.scrubCanvases = {};
    this.scrubContexts = {};
    this.thumbnailCanvases = {};
    this.thumbnailContexts = {};
    this.lastCamThumbDraw = {};
    this.scrubRaf = null;
    this.hoverRaf = null;
    this.prepareTimers = [];
    this.hlsInstances = {};
    this.hlsMode = false;
    this.hlsInitialized = false;
    this.clipIn = 0;
    this.clipOut = 30;
    this.pointerScrubbing = false;
    this.scrubRelease = null;
    this.chromeHidden = false;
    this.lastFillPct = -1;
    $('.viewer-stage').append(el('div', { id: 'scrub-status', class: 'scrub-status', role: 'status' }));
    $('#back').href = backTo;
    $('#player-title').textContent = title;
    $('#player-sub').replaceChildren(...sub);
    this.zipURL = zipURL;
    this.speedUnit = 'mph';
    this.hudVisible = true;
    this.quality = 'auto';
    try {
      this.speedUnit = localStorage.getItem('glovebox-speed-unit') === 'kmh' ? 'kmh' : 'mph';
      this.hudVisible = localStorage.getItem('glovebox-hud-visible') !== '0';
      const savedQ = localStorage.getItem('glovebox-quality');
      if (savedQ === 'mobile' || savedQ === 'original' || savedQ === 'auto') this.quality = savedQ;
    } catch { /* Optional preference. */ }
    this.applyHudVisibility();

    // Archive adaptation: keep the six camera positions stable even for
    // incomplete uploads. Never borrow footage from another minute.
    this.cams = CAMERA_ORDER.slice();
    this.videos = {};
    this.spares = {};
    this.gridProxyVideo = null;
    this.prepared = null;

    // Detect HLS support BEFORE creating DOM <video> nodes so we skip allocating
    // 6 unused spare <video> elements in HLS mode (saves WebKit memory on iOS).
    const probeEl = el('video');
    const hasNativeHls = typeof probeEl?.canPlayType === 'function' && Boolean(probeEl.canPlayType('application/vnd.apple.mpegurl'));
    const hasHlsJs = typeof window !== 'undefined' && typeof window.Hls === 'function' && window.Hls.isSupported();
    const firstSnap = Object.values(clips[0]?.cameras || {})[0]?.snapshot;
    const uniformCameras = clips.length > 0 && this.cams.every((cam) => {
      const present = clips.filter((c) => Boolean(c.cameras[cam])).length;
      return present === 0 || present === clips.length;
    });
    this.hlsMode = Boolean((hasNativeHls || hasHlsJs) && firstSnap && uniformCameras);
    this.hlsNative = hasNativeHls;
    this.hlsSnapshot = firstSnap || null;

    $('#cams').style.setProperty('--camera-columns', Math.min(3, this.cams.length));
    $('#cams').style.setProperty('--camera-rows', Math.ceil(this.cams.length / 3));
    $('#cams').style.setProperty('--camera-mobile-columns', Math.min(2, this.cams.length));
    $('#cams').style.setProperty('--camera-mobile-rows', Math.ceil(this.cams.length / 2));

    const video = (cam) => {
      const v = el('video', { muted: true, playsinline: true, preload: 'auto' });
      v.muted = true;
      v.setAttribute('webkit-playsinline', '');
      v.addEventListener('timeupdate', () => this.onTime(v));
      v.addEventListener('ended', () => this.onEnded(v));
      v.addEventListener('loadedmetadata', () => { v.playbackRate = this.speed; });
      v.addEventListener('loadeddata', () => (this.videos[cam] === v || (cam === 'grid' && this.gridProxyVideo === v)) && this.drawThumbnails(true));
      v.addEventListener('seeked', () => {
        if (this.videos[cam] !== v && !(cam === 'grid' && this.gridProxyVideo === v)) return;
        this.finishCameraSeek(v);
        this.drawThumbnails(true);
      });
      v.addEventListener('error', () => this.recover(cam, v));
      return v;
    };

    const camBoxes = this.cams.map((cam) => {
      this.videos[cam] = video(cam);
      this.scrubCanvases[cam] = el('canvas', { class: 'scrub-frame', width: '240', height: '136', hidden: true, 'aria-hidden': 'true' });
      const children = [this.videos[cam]];
      if (!this.hlsMode) {
        this.spares[cam] = video(cam);
        this.spares[cam].classList.add('spare');
        children.push(this.spares[cam]);
      }
      children.push(this.scrubCanvases[cam], el('span', { class: 'label' }, CAMERA_NAMES[cam] || cam));
      return el('div', { class: 'cam', 'data-cam': cam, onclick: () => this.onStageCamClick(cam) }, ...children);
    });
    if (this.hlsMode) {
      this.gridProxyVideo = video('grid');
      camBoxes.push(el('div', {
        class: 'cam grid-proxy-cam', 'data-cam': 'grid',
        onclick: (event) => this.onGridProxyClick(event),
      }, this.gridProxyVideo));
    }
    $('#cams').replaceChildren(...camBoxes);
    this.buildCameraRail();

    // Auto-hide chrome when playing and pointer is idle
    const wake = () => this.wakeChrome();
    view.addEventListener('pointermove', wake, { passive: true });
    view.addEventListener('pointerdown', wake, { passive: true });
    view.addEventListener('touchstart', wake, { passive: true });

    $('#viewer-hud-toggle')?.addEventListener('click', () => this.toggleHud());
    $('#viewer-clip-toggle')?.addEventListener('click', () => this.toggleClipPanel());
    $('#viewer-clip-close')?.addEventListener('click', () => this.toggleClipPanel(false));
    $('#clip-set-in')?.addEventListener('click', () => this.setClipIn(this.position()));
    $('#clip-set-out')?.addEventListener('click', () => this.setClipOut(this.position()));
    $('#clip-download-btn')?.addEventListener('click', () => this.downloadClip());
    $('#viewer-info').addEventListener('click', () => this.toggleDetails());
    $('#viewer-details-close')?.addEventListener('click', () => this.toggleDetails(false));
    $('#hud-unit').addEventListener('click', () => {
      this.speedUnit = this.speedUnit === 'mph' ? 'kmh' : 'mph';
      try { localStorage.setItem('glovebox-speed-unit', this.speedUnit); } catch { /* Optional preference. */ }
      this.renderTelemetry(this.master?.currentTime || 0);
    });

    const fullscreen = $('#viewer-fullscreen');
    fullscreen.hidden = !document.fullscreenEnabled;
    fullscreen.addEventListener('click', () => this.toggleFullscreen());
    view.addEventListener('fullscreenchange', () => {
      fullscreen.setAttribute('aria-label', document.fullscreenElement ? 'Exit fullscreen (F)' : 'Enter fullscreen (F)');
    });

    $('#clip-strip').replaceChildren(...clips.map((c, k) =>
      el('button', { type: 'button', onclick: () => this.load(k, this.playing) }, fmtTime(carTime(c.start)))));

    $('#play').addEventListener('click', () => (this.playing ? this.pause() : this.play()));
    $('#prev').addEventListener('click', () => this.i > 0 && this.load(this.i - 1, this.playing));
    $('#next').addEventListener('click', () => this.i + 1 < this.clips.length && this.load(this.i + 1, this.playing));
    $('#skip-back')?.addEventListener('click', () => this.seek(this.position() - 5));
    $('#skip-fwd')?.addEventListener('click', () => this.seek(this.position() + 5));
    $('#speed').value = String(this.speed);
    $('#speed').addEventListener('change', (e) => {
      this.speed = Number(e.target.value);
      for (const v of [...Object.values(this.videos), ...Object.values(this.spares), ...(this.gridProxyVideo ? [this.gridProxyVideo] : [])]) {
        v.playbackRate = this.speed;
      }
    });
    const qualityEl = $('#quality');
    if (qualityEl) {
      qualityEl.value = this.quality;
      qualityEl.addEventListener('change', (e) => this.setQuality(e.target.value));
    }

    if (this.hlsMode) {
      let cursor = 0;
      this.offsets = clips.map((c) => {
        const startAt = cursor;
        const sample = c.cameras.front || Object.values(c.cameras)[0];
        const dur = (sample && Number.isFinite(sample.duration) && sample.duration > 0) ? sample.duration : 60;
        cursor += dur;
        return startAt;
      });
      this.duration = cursor;
    } else {
      const first = carTime(clips[0].start).getTime();
      this.offsets = clips.map((c) => (carTime(c.start).getTime() - first) / 1000);
      this.duration = this.offsets[this.offsets.length - 1] + 60;
    }
    this.clipIn = 0;
    this.clipOut = Math.min(this.duration, 30);
    const totalEl = $('#clock-total');
    if (totalEl) totalEl.textContent = fmtDuration(this.duration);

    // Minute boundary ticks on the timeline
    const ticks = $('#scrub-ticks');
    if (ticks && clips.length > 1 && this.duration > 0) {
      const nodes = [];
      for (let k = 1; k < clips.length; k++) {
        const pct = (this.offsets[k] / this.duration) * 100;
        if (pct > 0 && pct < 100) nodes.push(el('span', { class: 'scrub-tick', style: `left:${pct.toFixed(3)}%` }));
      }
      ticks.replaceChildren(...nodes);
    }

    const scrub = $('#scrub');
    scrub.setAttribute('aria-label', 'Recording position');
    scrub.title = 'Drag to scrub through the recording';
    scrub.max = this.duration;
    scrub.value = this.offsets[start];
    this.updateScrubVisual(this.offsets[start]);

    // Do NOT call setPointerCapture on <input type="range">: Safari on macOS
    // intercepts native range drag events and can drop pointerup/change, leaving
    // scrubbing stuck. Track active drags via window-level release listeners.
    const releaseScrub = () => {
      if (!this.pointerScrubbing && !this.scrubbing) return;
      this.pointerScrubbing = false;
      this.detachScrubRelease();
      this.finishScrub();
    };
    scrub.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      this.pointerScrubbing = true;
      this.attachScrubRelease(releaseScrub);
      this.beginScrub();
    });
    scrub.addEventListener('input', () => {
      const target = Number(scrub.value);
      if (!this.pointerScrubbing && !this.scrubbing) {
        // Click-to-seek on Safari (where input can fire after pointerup) or
        // keyboard range adjustment: seek directly without entering stuck scrub state.
        this.seek(target);
        return;
      }
      this.beginScrub();
      this.scrubPosition = target;
      this.updateScrubVisual(target);
      if (typeof requestAnimationFrame === 'function') {
        if (!this.scrubRaf) {
          this.scrubRaf = requestAnimationFrame(() => {
            this.scrubRaf = null;
            if (this.scrubbing) this.previewScrub(this.scrubPosition);
          });
        }
      } else {
        this.previewScrub(target);
      }
    });
    for (const event of ['change', 'pointerup', 'pointercancel', 'blur']) {
      scrub.addEventListener(event, releaseScrub);
    }

    // Hover timeline tooltip with live cached sprite preview
    const scrubWrap = $('#scrub-wrap');
    if (scrubWrap) {
      let lastHoverEvent = null;
      scrubWrap.addEventListener('pointermove', (e) => {
        lastHoverEvent = e;
        if (typeof requestAnimationFrame === 'function') {
          if (!this.hoverRaf) {
            this.hoverRaf = requestAnimationFrame(() => {
              this.hoverRaf = null;
              if (lastHoverEvent) this.updateHoverTooltip(lastHoverEvent);
            });
          }
        } else {
          this.updateHoverTooltip(e);
        }
      });
      scrubWrap.addEventListener('pointerleave', () => {
        lastHoverEvent = null;
        if (this.hoverRaf) { cancelAnimationFrame(this.hoverRaf); this.hoverRaf = null; }
        const tip = $('#scrub-tooltip');
        if (tip) tip.hidden = true;
      });
    }

    this.load(start, false);
    this.warmPlayback();
  },

  onStageCamClick(cam) {
    if (this.selectedCamera === 'grid') {
      this.focus(cam);
    } else if (this.chromeHidden) {
      this.wakeChrome();
    } else {
      this.playing ? this.pause() : this.play();
    }
  },

  wakeChrome() {
    clearTimeout(this.chromeTimer);
    if (this.chromeHidden) {
      this.chromeHidden = false;
      this.view?.classList?.remove('chrome-hidden');
      this.drawThumbnails(true);
    }
    this.scheduleChromeHide();
  },

  scheduleChromeHide() {
    clearTimeout(this.chromeTimer);
    const detailsOpen = $('#viewer-details') && !$('#viewer-details').hidden;
    const clipOpen = $('#viewer-clip-panel') && !$('#viewer-clip-panel').hidden;
    if (!this.playing || this.scrubbing || detailsOpen || clipOpen) return;
    this.chromeTimer = setTimeout(() => {
      const stillOpen = ($('#viewer-details') && !$('#viewer-details').hidden)
        || ($('#viewer-clip-panel') && !$('#viewer-clip-panel').hidden);
      if (!this.playing || this.scrubbing || stillOpen) return;
      this.chromeHidden = true;
      this.view?.classList?.add('chrome-hidden');
    }, 2500);
  },

  toggleClipPanel(force) {
    const panel = $('#viewer-clip-panel');
    if (!panel) return;
    const nextOpen = typeof force === 'boolean' ? force : panel.hidden;
    panel.hidden = !nextOpen;
    $('#viewer-clip-toggle')?.setAttribute('aria-expanded', String(nextOpen));
    const rangeBar = $('#scrub-clip-range');
    if (nextOpen) {
      if ($('#viewer-details') && !$('#viewer-details').hidden) this.toggleDetails(false);
      const pos = this.position();
      this.clipIn = Math.max(0, pos - 15);
      this.clipOut = Math.min(this.duration, Math.max(this.clipIn + 5, pos + 15));
      if (this.clipOut - this.clipIn < 1 && this.duration > 1) {
        this.clipIn = Math.max(0, this.duration - 15);
        this.clipOut = this.duration;
      }
      const modeSel = $('#clip-camera-mode');
      if (modeSel) modeSel.value = this.selectedCamera === 'grid' ? 'grid' : 'current';
      const status = $('#clip-export-status');
      if (status) status.textContent = '';
      this.updateClipRangeUI();
      if (rangeBar) rangeBar.hidden = false;
      this.wakeChrome();
    } else {
      if (rangeBar) rangeBar.hidden = true;
      this.scheduleChromeHide();
    }
  },

  setClipIn(seconds) {
    this.clipIn = Math.max(0, Math.min(seconds, Math.max(0, this.duration - 0.5)));
    if (this.clipOut <= this.clipIn + 0.5) this.clipOut = Math.min(this.duration, this.clipIn + 15);
    if (this.clipOut - this.clipIn > 600) this.clipOut = this.clipIn + 600;
    this.updateClipRangeUI();
  },

  setClipOut(seconds) {
    this.clipOut = Math.max(0.5, Math.min(seconds, this.duration));
    if (this.clipIn >= this.clipOut - 0.5) this.clipIn = Math.max(0, this.clipOut - 15);
    if (this.clipOut - this.clipIn > 600) this.clipIn = this.clipOut - 600;
    this.updateClipRangeUI();
  },

  updateClipRangeUI() {
    const inEl = $('#clip-in-time');
    const outEl = $('#clip-out-time');
    const durEl = $('#clip-duration-label');
    const rangeBar = $('#scrub-clip-range');
    if (inEl) inEl.textContent = fmtDuration(this.clipIn);
    if (outEl) outEl.textContent = fmtDuration(this.clipOut);
    const span = Math.max(0, this.clipOut - this.clipIn);
    if (durEl) durEl.textContent = `${fmtDuration(span)} clip`;
    if (rangeBar && this.duration > 0) {
      const leftPct = (this.clipIn / this.duration) * 100;
      const widthPct = Math.max(0.5, (span / this.duration) * 100);
      rangeBar.style.left = leftPct.toFixed(2) + '%';
      rangeBar.style.width = Math.min(100 - leftPct, widthPct).toFixed(2) + '%';
    }
  },

  async downloadClip() {
    const btn = $('#clip-download-btn');
    const status = $('#clip-export-status');
    const modeSel = $('#clip-camera-mode');
    const eventId = this.hlsSnapshot || Object.values(this.clips[0]?.cameras || {})[0]?.snapshot;
    if (!eventId) return;
    const mode = modeSel?.value === 'grid' ? 'grid' : (this.selectedCamera === 'grid' ? 'front' : this.selectedCamera);
    const includeHud = $('#clip-include-hud') ? $('#clip-include-hud').checked : true;
    const unit = this.speedUnit === 'kmh' ? 'kmh' : 'mph';
    const start = Math.max(0, this.clipIn);
    const end = Math.min(this.duration, this.clipOut);
    if (end - start < 0.5) {
      if (status) status.textContent = 'Select at least 0.5 seconds.';
      return;
    }
    const url = `/api/events/${encodeURIComponent(eventId)}/export?start=${start.toFixed(3)}&end=${end.toFixed(3)}&camera=${encodeURIComponent(mode)}&hud=${includeHud ? '1' : '0'}&unit=${unit}`;
    if (btn) btn.disabled = true;
    if (status) status.textContent = (mode === 'grid' || includeHud) ? 'Rendering clip with telemetry bar…' : 'Preparing lossless MP4 clip…';
    try {
      const response = await fetch(url);
      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw Error(err.error || `Export failed (${response.status})`);
      }
      const blob = await response.blob();
      const cd = response.headers.get('Content-Disposition') || '';
      const nameMatch = cd.match(/filename="([^"]+)"/);
      const filename = nameMatch ? nameMatch[1] : `glovebox-${mode}-clip.mp4`;
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = filename;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
      if (status) status.textContent = `Downloaded ${filename}`;
    } catch (error) {
      if (status) status.textContent = error.message || 'Export failed';
    } finally {
      if (btn) btn.disabled = false;
    }
  },

  toggleHud() {
    this.hudVisible = !this.hudVisible;
    try { localStorage.setItem('glovebox-hud-visible', this.hudVisible ? '1' : '0'); } catch {}
    this.applyHudVisibility();
  },

  applyHudVisibility() {
    this.view?.classList?.toggle('hud-hidden', !this.hudVisible);
    const btn = $('#viewer-hud-toggle');
    if (btn) btn.setAttribute('aria-pressed', String(this.hudVisible));
  },

  toggleDetails(force) {
    const details = $('#viewer-details');
    if (!details) return;
    const nextOpen = typeof force === 'boolean' ? force : details.hidden;
    details.hidden = !nextOpen;
    $('#viewer-info')?.setAttribute('aria-expanded', String(nextOpen));
    if (nextOpen) {
      this.wakeChrome();
      this.renderTelemetry(this.master?.currentTime || 0);
    } else {
      this.scheduleChromeHide();
    }
  },

  async toggleFullscreen() {
    if (!this.view || !document.fullscreenEnabled) return;
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await this.view.requestFullscreen();
    } catch {
      const fullscreen = $('#viewer-fullscreen');
      if (fullscreen) fullscreen.title = 'Fullscreen is unavailable in this browser';
    }
  },

  updateScrubVisual(seconds) {
    const fill = $('#scrub-fill');
    if (!fill?.style || !this.duration) return;
    const pct = Math.max(0, Math.min(100, (seconds / this.duration) * 100));
    if (Math.abs(pct - this.lastFillPct) >= 0.05) {
      this.lastFillPct = pct;
      fill.style.width = pct.toFixed(2) + '%';
    }
  },

  updateHoverTooltip(event) {
    const wrap = $('#scrub-wrap');
    const tip = $('#scrub-tooltip');
    const timeLabel = $('#scrub-tooltip-time');
    const tipCanvas = $('#scrub-tooltip-canvas');
    if (!wrap || !tip || !timeLabel || !this.clips.length || !this.duration) return;
    const rect = wrap.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const seconds = ratio * this.duration;
    const loc = window.GloveboxScrub.locate(this.offsets, this.duration, seconds);
    if (!loc) return;
    const clip = this.clips[loc.index];
    const date = new Date(carTime(clip.start).getTime() + loc.offset * 1000);
    timeLabel.textContent = fmtClock(date);
    const clampedPct = Math.max(8, Math.min(92, ratio * 100));
    tip.style.left = clampedPct.toFixed(2) + '%';
    tip.hidden = false;
    if (tipCanvas && this.previewCache) {
      const cam = this.selectedCamera === 'grid' ? 'front' : this.selectedCamera;
      const file = clip.cameras[cam] || clip.cameras.front || Object.values(clip.cameras)[0];
      const sheet = file ? this.previewCache.read(file) : null;
      if (sheet) {
        const crop = window.GloveboxScrub.frame(sheet, loc.offset);
        if (tipCanvas.width !== crop.width) tipCanvas.width = crop.width;
        if (tipCanvas.height !== crop.height) tipCanvas.height = crop.height;
        tipCanvas.getContext('2d').drawImage(sheet.image, crop.x, crop.y, crop.width, crop.height, 0, 0, crop.width, crop.height);
        tipCanvas.hidden = false;
      } else {
        tipCanvas.hidden = true;
      }
    }
  },

  onGridProxyClick(event) {
    const v = this.gridProxyVideo;
    if (!v) return;
    const rect = v.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    // Map click inside the letterboxed 3x2 composite video (aspect ~1920/832 = 2.308) to the clicked camera.
    const videoAspect = (v.videoWidth && v.videoHeight) ? (v.videoWidth / v.videoHeight) : (3 * 480) / (2 * 312);
    const boxAspect = rect.width / rect.height;
    let drawW = rect.width, drawH = rect.height, offX = 0, offY = 0;
    if (boxAspect > videoAspect) {
      drawW = rect.height * videoAspect;
      offX = (rect.width - drawW) / 2;
    } else {
      drawH = rect.width / videoAspect;
      offY = (rect.height - drawH) / 2;
    }
    const relX = (event.clientX - rect.left - offX) / drawW;
    const relY = (event.clientY - rect.top - offY) / drawH;
    if (relX < 0 || relX >= 1 || relY < 0 || relY >= 1) return;
    const col = Math.min(2, Math.floor(relX * 3));
    const row = Math.min(1, Math.floor(relY * 2));
    const cam = this.cams[row * 3 + col];
    if (cam) this.focus(cam);
  },

  effectiveCameraQuality() {
    if (this.quality === 'mobile') return 'mobile';
    return 'original';
  },

  effectiveGridQuality() {
    return this.quality === 'mobile' || isIOS ? 'mobile' : 'hd';
  },

  useGridProxy() {
    // Only proxy 3x2 grid into a single H.264 stream on iOS (limited concurrent
    // hardware decoders) or when the user explicitly selects Mobile (Fast).
    // Desktop Auto stays lossless Original for instant startup with zero CPU transcoding.
    return Boolean(
      this.hlsMode && this.gridProxyVideo && this.selectedCamera === 'grid' &&
      (this.quality === 'mobile' || (this.quality === 'auto' && isIOS))
    );
  },

  setQuality(next) {
    if (next !== 'auto' && next !== 'mobile' && next !== 'original') return;
    this.quality = next;
    try { localStorage.setItem('glovebox-quality', next); } catch { /* Optional preference. */ }
    if (!this.clips.length || !this.hlsMode) return;
    // Tear down active HLS attachments so focus() re-attaches with the new profile at the same timestamp.
    const at = this.position();
    const wasPlaying = this.playing;
    const cam = this.selectedCamera;
    this.detachAllHls();
    this.hlsInitialized = true;
    for (const v of [...Object.values(this.videos), ...(this.gridProxyVideo ? [this.gridProxyVideo] : [])]) unload(v);
    this.focus(cam, at, wasPlaying);
  },

  hlsURL(cam) {
    if (!this.hlsSnapshot) return null;
    if (cam === 'grid') {
      const gq = this.effectiveGridQuality();
      return `/api/hls-grid/${encodeURIComponent(this.hlsSnapshot)}/index.m3u8?quality=${encodeURIComponent(gq)}`;
    }
    const q = this.effectiveCameraQuality();
    const qParam = q !== 'original' ? `?quality=${encodeURIComponent(q)}` : '';
    return `/api/hls/${encodeURIComponent(this.hlsSnapshot)}/${encodeURIComponent(cam)}/index.m3u8${qParam}`;
  },

  attachHls(cam, video, seekTo = null, autoplay = false) {
    this.detachHls(cam);
    const url = this.hlsURL(cam);
    if (!url || !video) return;
    video.preload = 'auto';
    video.playbackRate = this.speed;
    video.dataset.hlsSrc = url;
    const onReady = () => {
      video.playbackRate = this.speed;
      if (seekTo !== null && Number.isFinite(seekTo) && Math.abs(video.currentTime - seekTo) > 0.15) {
        video.currentTime = seekTo;
      }
      const wanted = cam === 'grid' ? this.useGridProxy() : (!this.useGridProxy() && this.neededCameras().includes(cam));
      if (autoplay && this.playing && wanted) {
        video.play().catch(() => {});
      }
    };
    if (this.hlsNative) {
      video.src = url;
      if (video.readyState >= 1) onReady();
      else video.addEventListener('loadedmetadata', onReady, { once: true });
    } else if (typeof window !== 'undefined' && typeof window.Hls === 'function' && window.Hls.isSupported()) {
      const hls = new window.Hls({
        maxBufferLength: 15,
        maxMaxBufferLength: 30,
        backBufferLength: 8,
        manifestLoadingTimeOut: 20000,
        fragLoadingTimeOut: 45000,
        enableWorker: true,
      });
      this.hlsInstances[cam] = hls;
      hls.loadSource(url);
      hls.attachMedia(video);
      hls.on(window.Hls.Events.MANIFEST_PARSED, onReady);
      hls.on(window.Hls.Events.ERROR, (_evt, data) => {
        if (!data?.fatal) return;
        if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad();
        else if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
      });
    }
  },

  detachHls(cam) {
    const hls = this.hlsInstances?.[cam];
    if (hls) {
      try { hls.destroy(); } catch {}
      delete this.hlsInstances[cam];
    }
    const v = cam === 'grid' ? this.gridProxyVideo : this.videos?.[cam];
    if (v) delete v.dataset.hlsSrc;
  },

  detachAllHls() {
    for (const cam of Object.keys(this.hlsInstances || {})) this.detachHls(cam);
    this.hlsInstances = {};
    this.hlsInitialized = false;
  },

  syncMinuteIndex(index) {
    if (index === this.i || index < 0 || index >= this.clips.length) return;
    this.i = index;
    const clip = this.clips[index];
    for (const [k, b] of [...($('#clip-strip')?.children || [])].entries()) b.classList.toggle('current', k === index);
    const downloads = $('#downloads');
    if (downloads) {
      downloads.replaceChildren(...this.cams.filter((c) => clip.cameras[c]).map((c) =>
        el('a', { href: mediaURL(clip.cameras[c], true) }, icon('download'), CAMERA_NAMES[c] || c)),
        this.zipURL ? el('a', { href: this.zipURL, download: '' }, icon('download'), `Everything (${gb(clipBytes(this.clips))} zip)`) : '');
    }
    this.updateCameraDownload();
    this.loadTelemetry(clip);
    if (this.clips[index + 1]) this.prefetchTelemetry(this.clips[index + 1]);
    if ($('#prev')) $('#prev').disabled = index === 0;
    if ($('#next')) $('#next').disabled = index + 1 >= this.clips.length;
  },

  load(i, autoplay, keepPreview = false) {
    if (this.hlsMode && this.hlsInitialized) {
      const target = this.offsets[i] || 0;
      this.seek(target);
      if (autoplay && !this.playing) this.play();
      return;
    }
    this.cancelSeek();
    if (!keepPreview) this.clearScrubPreview();
    this.pause(false);
    this.stopFrameUpdates();
    const swap = this.prepared === i;
    this.clearPrepareTimers();
    this.prepared = null;
    this.i = i;
    this.clockSecond = null;
    this.lastSample = undefined;
    const clip = this.clips[i];
    const needed = new Set(this.neededCameras(clip));
    this.master = null;
    if (this.hlsMode) {
      this.hlsInitialized = true;
      const startSec = this.offsets[i] || 0;
      const useProxy = this.useGridProxy();
      $('#cams')?.classList?.toggle('grid-proxy', useProxy);
      if (useProxy) {
        for (const cam of this.cams) {
          this.detachHls(cam);
          unload(this.videos[cam]);
          this.videos[cam].parentElement.classList.toggle('missing', !clip.cameras[cam]);
        }
        this.attachHls('grid', this.gridProxyVideo, startSec > 0 ? startSec : null, autoplay);
      } else {
        if (this.gridProxyVideo) { this.detachHls('grid'); unload(this.gridProxyVideo); }
        for (const cam of this.cams) {
          const v = this.videos[cam];
          const box = v.parentElement;
          const file = clip.cameras[cam];
          const want = needed.has(cam) && file;
          if (want) this.attachHls(cam, v, startSec > 0 ? startSec : null, autoplay);
          else { this.detachHls(cam); unload(v); }
          if (this.spares[cam]) unload(this.spares[cam]);
          box.classList.toggle('missing', !file);
        }
      }
    } else {
      for (const cam of this.cams) {
        const old = this.videos[cam];
        const box = old.parentElement;
        const file = clip.cameras[cam];
        const want = needed.has(cam) && file;
        if (swap && want && this.spares[cam].getAttribute('src')) {
          const next = this.spares[cam];
          next.classList.remove('spare', 'swapping-out');
          old.pause();
          // Keep the old last frame visible underneath until the new minute has
          // actually decoded its first frame so minute transitions never flash black.
          old.classList.remove('spare');
          old.classList.add('swapping-out');
          next.playbackRate = this.speed;
          this.videos[cam] = next;
          this.spares[cam] = old;
          const retireOld = () => {
            if (this.spares[cam] !== old) return;
            old.classList.remove('swapping-out');
            old.classList.add('spare');
            unload(old);
          };
          if (next.readyState >= 2) {
            retireOld();
          } else {
            const timer = setTimeout(retireOld, 1500);
            const done = () => { clearTimeout(timer); retireOld(); };
            next.addEventListener('loadeddata', done, { once: true });
            next.addEventListener('playing', done, { once: true });
          }
        } else {
          old.pause();
          old.classList.remove('swapping-out');
          if (want) old.src = mediaURL(file);
          else unload(old);
          this.spares[cam].classList.remove('swapping-out');
          this.spares[cam].classList.add('spare');
          unload(this.spares[cam]);
        }
        box.classList.toggle('missing', !file);
      }
    }
    this.pickMaster();
    for (const [k, b] of [...$('#clip-strip').children].entries()) b.classList.toggle('current', k === i);
    $('#downloads').replaceChildren(...this.cams.filter((c) => clip.cameras[c]).map((c) =>
      el('a', { href: mediaURL(clip.cameras[c], true) }, icon('download'), CAMERA_NAMES[c] || c)),
      this.zipURL ? el('a', { href: this.zipURL, download: '' }, icon('download'), `Everything (${gb(clipBytes(this.clips))} zip)`) : '');
    this.updateClock(0);
    this.updateScrubVisual(this.offsets[i] || 0);
    this.updateCameraDownload();
    this.drawThumbnails(true);
    this.startFrameUpdates();
    this.loadTelemetry(clip);
    this.watchCameras();
    $('#prev').disabled = i === 0;
    $('#next').disabled = i + 1 >= this.clips.length;
    if (autoplay) this.play();
    this.warmPlayback();
  },

  setPlayIcon(name) {
    const b = $('#play');
    if (b) { b.replaceChildren(icon(name)); b.setAttribute('aria-label', name === 'pause' ? 'Pause' : 'Play'); }
  },

  neededCameras(clip = this.clips[this.i]) {
    if (!clip) return [];
    if (this.selectedCamera === 'grid') return this.cams.filter((c) => clip.cameras[c]);
    if (this.selectedCamera && clip.cameras[this.selectedCamera]) return [this.selectedCamera];
    const fallback = this.cams.find((c) => clip.cameras[c]);
    return fallback ? [fallback] : [];
  },

  active() {
    if (this.useGridProxy()) {
      return (this.gridProxyVideo && (this.gridProxyVideo.getAttribute('src') || this.gridProxyVideo.dataset?.hlsSrc))
        ? [this.gridProxyVideo] : [];
    }
    const needed = this.neededCameras();
    const loaded = needed.map((c) => this.videos[c]).filter((v) => v && (v.getAttribute('src') || v.dataset?.hlsSrc));
    const main = this.videos[this.selectedCamera];
    return loaded.includes(main) ? [main, ...loaded.filter((v) => v !== main)] : loaded;
  },

  pickMaster() {
    const active = this.active();
    this.master = active[0] || null;
    for (const v of Object.values(this.videos)) v.preload = active.includes(v) ? 'auto' : 'metadata';
  },

  play() {
    this.playing = true;
    this.setPlayIcon('pause');
    this.scheduleChromeHide();
    const active = this.active();
    const allVideos = [...Object.values(this.videos), ...(this.gridProxyVideo ? [this.gridProxyVideo] : [])];
    for (const v of allVideos) if (!active.includes(v)) v.pause();
    for (const v of active) {
      v.playbackRate = this.speed;
      v.play().catch((e) => {
        if (v === this.master && e.name !== 'AbortError') {
          this.playing = false;
          this.setPlayIcon('play');
          this.wakeChrome();
          $('#viewer-time').textContent = `Can't play here: ${e.message || e.name}`;
        }
      });
    }
  },

  pause(warm = true) {
    this.playing = false;
    this.pendingPlay = false;
    clearTimeout(this.seekPlayTimer);
    this.setPlayIcon('play');
    this.wakeChrome();
    for (const v of [...Object.values(this.videos), ...(this.gridProxyVideo ? [this.gridProxyVideo] : [])]) v.pause();
    if (warm) this.warmPlayback();
  },

  stop() {
    clearTimeout(this.chromeTimer);
    clearTimeout(this.seekPlayTimer);
    this.clearPrepareTimers();
    this.detachAllHls();
    this.pendingPlay = false;
    this.detachScrubRelease();
    this.pointerScrubbing = false;
    if (this.scrubRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.scrubRaf);
    if (this.hoverRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.hoverRaf);
    this.scrubRaf = null;
    this.hoverRaf = null;
    this.previewCache?.dispose();
    clearTimeout(this.cameraWatch);
    this.telemetryWarmController?.abort();
    this.telemetryQueue?.dispose();
    this.scrubPosition = null;
    this.cancelSeek();
    this.scrubbing = false;
    this.resumeAfterScrub = false;
    this.stopFrameUpdates();
    this.telemetryController?.abort();
    this.telemetrySamples = [];
    this.playing = false;
    for (const v of [...Object.values(this.videos), ...Object.values(this.spares || {}), ...(this.gridProxyVideo ? [this.gridProxyVideo] : [])]) unload(v);
    this.videos = {};
    this.spares = {};
    this.gridProxyVideo = null;
    this.prepared = null;
    this.clips = [];
    this.view = null;
  },

  // Keeps the other cameras locked to the master using quantized proportional
  // playbackRate adjustments (0.96–1.04x) with hysteresis so Safari/AVFoundation
  // doesn't re-time hardware decoders on every timeupdate tick.
  onTime(v) {
    if (v !== this.master || this.seekTarget !== null || this.scrubbing) return;
    for (const other of this.active()) {
      if (other === v || other.readyState < 2 || other.seeking) continue;
      const drift = other.currentTime - v.currentTime;
      const abs = Math.abs(drift);
      if (this.hlsNative && !v.paused) {
        // iOS/macOS AVPlayer stalls on frequent fractional playbackRate tweaks over HLS;
        // only hard-resync if drift grows noticeably large.
        if (abs > 0.45) other.currentTime = v.currentTime;
        if (other.playbackRate !== this.speed) other.playbackRate = this.speed;
        continue;
      }
      if (v.paused || abs > 0.8) {
        if (abs > 0.1) other.currentTime = v.currentTime;
        if (other.playbackRate !== this.speed) other.playbackRate = this.speed;
      } else if (abs > 0.06 || (other.playbackRate !== this.speed && abs > 0.025)) {
        const raw = Math.max(-0.08, Math.min(0.08, -drift * 0.4));
        const step = Math.round(raw / 0.02) * 0.02 || (drift > 0 ? -0.02 : 0.02);
        const target = Number((this.speed * (1 + step)).toFixed(3));
        if (Math.abs(other.playbackRate - target) > 0.005) other.playbackRate = target;
      } else if (other.playbackRate !== this.speed) {
        other.playbackRate = this.speed;
      }
    }
    if (this.hlsMode) {
      const pos = v.currentTime;
      const loc = window.GloveboxScrub.locate(this.offsets, this.duration, pos);
      if (loc && loc.index !== this.i) this.syncMinuteIndex(loc.index);
      if (!this.scrubbing) {
        $('#scrub').value = pos;
        this.updateScrubVisual(pos);
      }
      if (!this.frameVideo || performance.now() - (this.lastFrameAt || 0) > 500) {
        this.updateClock(loc ? loc.offset : 0, loc ? loc.index : this.i);
      }
      return;
    }
    const lead = Math.min(48, Math.max(20, 14 * this.speed));
    if (v.duration - v.currentTime < lead) this.prepareNext();
    const pos = this.offsets[this.i] + v.currentTime;
    if (!this.scrubbing) {
      $('#scrub').value = pos;
      this.updateScrubVisual(pos);
    }
    if (!this.frameVideo || performance.now() - (this.lastFrameAt || 0) > 500) this.updateClock(v.currentTime);
  },

  onEnded(v) {
    if (v !== this.master || this.scrubbing || this.seekTarget !== null) return;
    if (this.hlsMode) { this.pause(); return; }
    if (this.i + 1 < this.clips.length) this.load(this.i + 1, true);
    else this.pause();
  },

  clearPrepareTimers() {
    for (const id of this.prepareTimers || []) clearTimeout(id);
    this.prepareTimers = [];
  },

  prepareNext() {
    const k = this.i + 1;
    if (this.prepared === k || k >= this.clips.length) return;
    this.clearPrepareTimers();
    this.prepared = k;
    const clip = this.clips[k];
    const needed = new Set(this.neededCameras(clip));
    // Stagger spare camera preloading one at a time so 6 simultaneous HTTP
    // requests and VideoToolbox decoder allocations never cause a hiccup/skip
    // when preloading starts.
    const staggerMs = Math.max(350, Math.round(1200 / (this.speed || 1)));
    let slot = 0;
    for (const cam of this.cams) {
      const v = this.spares[cam], file = clip.cameras[cam];
      if (needed.has(cam) && file) {
        const delay = slot++ * staggerMs;
        const start = () => {
          if (this.prepared !== k || this.clips[k] !== clip || this.spares[cam] !== v) return;
          v.preload = 'auto';
          v.src = mediaURL(file);
        };
        if (delay === 0) start();
        else this.prepareTimers.push(setTimeout(start, delay));
      } else {
        unload(v);
      }
    }
    this.prefetchTelemetry(clip);
  },

  recover(cam, v) {
    const src = v.getAttribute('src');
    if (this.videos[cam] !== v || !v.error || !src) return;
    if (v.dataset.retried !== src) { v.dataset.retried = src; v.dataset.retries = '0'; }
    const retries = Number(v.dataset.retries) || 0;
    if (retries >= 3) return;
    v.dataset.retries = String(retries + 1);
    const at = v.currentTime;
    setTimeout(() => {
      if (this.videos[cam] === v && v.getAttribute('src') === src) this.reloadCamera(v, at);
    }, 500 * (retries + 1));
  },

  reloadCamera(v, at) {
    v.src = v.getAttribute('src');
    v.addEventListener('loadedmetadata', () => {
      v.currentTime = this.master && this.master !== v ? this.master.currentTime : at;
      if (this.playing && this.active().includes(v)) v.play().catch(() => {});
    }, { once: true });
  },

  watchCameras() {
    clearTimeout(this.cameraWatch);
    this.cameraWatch = setTimeout(() => {
      for (const v of this.active()) {
        const src = v.getAttribute('src');
        if (!src || v.readyState >= 2 || v.error || v.dataset.stalled === src) continue;
        v.dataset.stalled = src;
        this.reloadCamera(v, v.currentTime);
      }
    }, 8000);
  },

  discardPrepared() {
    this.clearPrepareTimers();
    this.prepared = null;
    for (const v of Object.values(this.spares)) unload(v);
  },

  position() {
    if (this.hlsMode) {
      return (this.scrubbing ? this.scrubPosition : null) ?? this.seekTarget ?? (this.master?.currentTime || 0);
    }
    return (this.scrubbing ? this.scrubPosition : null) ?? this.seekTarget ?? ((this.offsets?.[this.i] || 0) + (this.master?.currentTime || 0));
  },

  beginScrub() {
    if (this.scrubbing) return;
    this.resumeAfterScrub = this.playing || this.pendingPlay;
    this.pendingPlay = false;
    this.scrubPosition = this.position();
    this.cancelSeek();
    this.scrubbing = true;
    this.view?.classList?.add('is-scrubbing');
    this.pause();
    this.discardPrepared();
    this.previewScrub(this.scrubPosition);
  },

  attachScrubRelease(handler) {
    this.detachScrubRelease();
    this.scrubRelease = handler;
    for (const event of ['pointerup', 'pointercancel', 'mouseup', 'blur']) {
      window.addEventListener(event, handler, true);
    }
  },

  detachScrubRelease() {
    if (!this.scrubRelease) return;
    for (const event of ['pointerup', 'pointercancel', 'mouseup', 'blur']) {
      window.removeEventListener(event, this.scrubRelease, true);
    }
    this.scrubRelease = null;
  },

  finishScrub() {
    this.pointerScrubbing = false;
    this.detachScrubRelease();
    if (!this.scrubbing) return;
    if (this.scrubRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.scrubRaf);
      this.scrubRaf = null;
    }
    this.scrubbing = false;
    this.view?.classList?.remove('is-scrubbing');
    this.scrubPosition = null;
    const resume = this.resumeAfterScrub;
    this.resumeAfterScrub = false;
    this.pendingPlay = resume;
    this.seek(Number($('#scrub').value));
    if (!this.previewTargets?.size) {
      this.clearScrubPreview();
      if (this.pendingPlay) {
        this.pendingPlay = false;
        this.play();
      }
    } else {
      this.setScrubStatus('Loading full-quality frame...');
      if (this.pendingPlay) {
        clearTimeout(this.seekPlayTimer);
        this.seekPlayTimer = setTimeout(() => {
          if (!this.pendingPlay || this.scrubbing) return;
          this.pendingPlay = false;
          this.play();
        }, 700);
      }
    }
  },

  cancelSeek() {
    clearTimeout(this.seekPlayTimer);
    for (const [video, listener] of this.seekListeners) video.removeEventListener('loadedmetadata', listener);
    this.seekListeners = [];
    this.seekTarget = null;
    this.previewTargets?.clear();
  },

  setScrubStatus(message) {
    const status = $('#scrub-status');
    if (status) status.textContent = message;
  },

  clearScrubPreview() {
    for (const canvas of Object.values(this.scrubCanvases || {})) canvas.hidden = true;
    this.setScrubStatus('');
  },

  finishCameraSeek(video) {
    const target = this.previewTargets?.get(video);
    if (!target || video.seeking || Math.abs(video.currentTime - target.offset) >= 0.15) return;
    this.previewTargets.delete(video);
    if (target.camera === 'grid') {
      if (!this.scrubbing) for (const c of Object.values(this.scrubCanvases || {})) c.hidden = true;
    } else {
      const canvas = this.scrubCanvases?.[target.camera];
      if (canvas && !this.scrubbing) canvas.hidden = true;
    }
    if (video === this.master) {
      this.seekTarget = null;
      if (this.hlsMode) {
        const loc = window.GloveboxScrub.locate(this.offsets, this.duration, video.currentTime);
        this.updateClock(loc ? loc.offset : 0, loc ? loc.index : this.i);
      } else {
        this.updateClock(video.currentTime);
      }
    }
    if (!this.previewTargets.size && !this.scrubbing) {
      this.setScrubStatus('');
      if (this.pendingPlay) {
        clearTimeout(this.seekPlayTimer);
        this.pendingPlay = false;
        this.play();
      }
    }
  },

  scrubPlaceholder(canvas, message) {
    canvas.width = 240;
    canvas.height = 136;
    const context = canvas.getContext('2d');
    context.fillStyle = '#0d1118';
    context.fillRect(0, 0, 240, 136);
    context.fillStyle = '#98a6bc';
    context.font = '12px sans-serif';
    context.textAlign = 'center';
    context.fillText(message, 120, 68);
    canvas.hidden = false;
  },

  previewScrub(seconds) {
    const location = window.GloveboxScrub.locate(this.offsets, this.duration, seconds);
    if (!location || !this.scrubbing) return;
    this.scrubPosition = location.seconds;
    this.updateScrubVisual(location.seconds);
    const clip = this.clips[location.index];
    this.updateClock(location.offset, location.index);
    const cameras = this.selectedCamera === 'grid' ? this.cams : [this.selectedCamera];
    let ready = 0;
    let available = 0;
    for (const camera of cameras) {
      const file = clip.cameras[camera];
      const canvas = this.scrubCanvases[camera];
      if (!canvas) continue;
      if (!file) {
        this.scrubPlaceholder(canvas, 'Camera not recorded');
        continue;
      }
      available++;
      const sheet = this.previewCache.read(file);
      if (sheet) {
        const crop = window.GloveboxScrub.frame(sheet, location.offset);
        if (canvas.width !== crop.width) canvas.width = crop.width;
        if (canvas.height !== crop.height) canvas.height = crop.height;
        const context = (this.scrubContexts ||= {})[camera] || (this.scrubContexts[camera] = canvas.getContext('2d'));
        context.drawImage(sheet.image, crop.x, crop.y, crop.width, crop.height, 0, 0, crop.width, crop.height);
        canvas.hidden = false;
        ready++;
      } else {
        this.scrubPlaceholder(canvas, 'Preparing scrub preview...');
        const key = telemetryURL(file);
        if (!this.previewRequests.has(key)) {
          this.previewRequests.add(key);
          const cache = this.previewCache;
          cache.request(file, true).then(result => {
            if (cache !== this.previewCache) return;
            this.previewRequests.delete(key);
            if (!this.scrubbing) return;
            if (result) this.previewScrub(this.scrubPosition);
            else if (window.GloveboxScrub.locate(this.offsets, this.duration, this.scrubPosition)?.index === location.index) {
              this.scrubPlaceholder(canvas, 'Preview unavailable');
              this.setScrubStatus('Scrub preview unavailable; release to seek full-quality video');
            }
          });
        }
      }
    }
    this.setScrubStatus(ready === available && available ? 'Fast preview · release for full quality' : available ? 'Preparing this minute\'s scrub preview...' : 'No camera file at this position');
    const controller = this.telemetryWarmController;
    const file = clip.cameras.front || Object.values(clip.cameras)[0];
    if (file && !this.telemetryForClip(clip)) {
      this.requestTelemetry(file, true).then(() => {
        if (controller !== this.telemetryWarmController || !this.scrubbing) return;
        const current = window.GloveboxScrub.locate(this.offsets, this.duration, this.scrubPosition);
        if (current?.index === location.index) this.updateClock(current.offset, current.index);
      });
    }
  },

  warmPlayback() {
    if (!this.previewCache || !this.clips.length) return;
    // In 6-camera raw grid playback, keep all 6 browser HTTP/1.1 connections
    // dedicated to the 6 video streams. Single-stream grid proxy only uses 1.
    if (this.playing && this.selectedCamera === 'grid' && !this.useGridProxy()) return;
    const cache = this.previewCache;
    const camera = this.selectedCamera === 'grid' ? 'front' : this.selectedCamera;
    const windowIndices = [this.i, this.i + 1, this.i - 1, this.i + 2]
      .filter((idx, pos, arr) => idx >= 0 && idx < this.clips.length && arr.indexOf(idx) === pos);
    for (const idx of windowIndices) {
      const clip = this.clips[idx];
      const file = clip.cameras[camera] || (this.selectedCamera === 'grid' ? Object.values(clip.cameras)[0] : null);
      if (file) cache.request(file, idx === this.i);
      if (idx === this.i || idx === this.i + 1) this.prefetchTelemetry(clip);
    }
    const current = this.clips[this.i];
    const files = this.selectedCamera === 'grid' ? Object.values(current.cameras) : [current.cameras[camera]].filter(Boolean);
    if (files.some(file => !cache.isPrepared(file)) && !this.scrubbing) this.setScrubStatus('Preparing fast scrub previews...');
    for (const file of files) {
      cache.request(file, true).then(result => {
        if (cache !== this.previewCache || this.scrubbing || this.previewTargets?.size || this.clips[this.i] !== current) return;
        this.setScrubStatus(result ? '' : 'Scrub preview unavailable for this minute');
      });
    }
    // In single-camera view, prioritize the current minute's sprites for inactive cameras
    // ahead of future minutes so every bottom-rail thumbnail populates right away.
    if (this.selectedCamera !== 'grid') {
      for (const cam of this.cams) {
        if (cam === camera) continue;
        const file = current.cameras[cam];
        if (!file || cache.read(file)) continue;
        cache.request(file, true).then(sheet => {
          if (sheet && cache === this.previewCache && this.clips[this.i] === current && !this.chromeHidden) {
            this.drawThumbnail(cam);
          }
        });
      }
    }
  },

  seek(seconds) {
    if (!this.clips.length || !Number.isFinite(seconds)) return;
    this.cancelSeek();
    seconds = Math.max(0, Math.min(seconds, this.duration - 0.1));
    let k = 0;
    while (k + 1 < this.clips.length && this.offsets[k + 1] <= seconds) k++;
    const playing = this.playing;
    if (this.hlsMode) {
      this.syncMinuteIndex(k);
    } else if (k !== this.i) {
      this.load(k, false, true);
    }
    this.seekTarget = seconds;
    const offset = seconds - this.offsets[k];
    const mediaTarget = this.hlsMode ? seconds : offset;
    $('#scrub').value = seconds;
    this.updateScrubVisual(seconds);
    this.updateClock(offset, k);
    const videos = this.active();
    this.previewTargets ||= new Map();
    for (const video of videos) {
      const camera = video === this.gridProxyVideo ? 'grid' : this.cams.find(camera => this.videos[camera] === video);
      this.previewTargets.set(video, { camera, offset: mediaTarget });
    }
    for (const camera of this.cams) {
      if (!this.clips[k].cameras[camera] && this.scrubCanvases?.[camera]) this.scrubCanvases[camera].hidden = true;
    }
    for (const video of videos) {
      const apply = () => {
        const end = Number.isFinite(video.duration) ? Math.max(0, video.duration - 0.1) : mediaTarget;
        const target = Math.min(mediaTarget, end);
        this.previewTargets.get(video).offset = target;
        if (video === this.master) {
          this.seekTarget = this.hlsMode ? target : (this.offsets[k] + target);
          if (!this.scrubbing) {
            $('#scrub').value = this.seekTarget;
            this.updateScrubVisual(this.seekTarget);
          }
          if (this.hlsMode) {
            const loc = window.GloveboxScrub.locate(this.offsets, this.duration, target);
            this.updateClock(loc ? loc.offset : 0, loc ? loc.index : k);
          } else {
            this.updateClock(target);
          }
        }
        video.currentTime = target;
        this.finishCameraSeek(video);
      };
      if (video.readyState >= 1) apply();
      else {
        video.addEventListener('loadedmetadata', apply, { once: true });
        this.seekListeners.push([video, apply]);
      }
    }
    if (playing && !this.scrubbing) this.play();
    this.watchCameras();
  },

  updateClock(offset, index = this.i) {
    const clip = this.clips[index];
    if (clip) {
      const date = new Date(carTime(clip.start).getTime() + offset * 1000);
      const second = Math.floor(date.getTime() / 1000);
      if (this.clockSecond !== second) {
        this.clockSecond = second;
        $('#clock').textContent = fmtClock(date);
        $('#viewer-time').textContent = date.toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
        $('#viewer-time').dateTime = date.toISOString();
      }
      $('#scrub').setAttribute('aria-valuetext', fmtClock(date));
      if (this.scrubbing) {
        const recorded = this.telemetryForClip(clip);
        this.renderTelemetry(offset, recorded?.samples || [], recorded ? '' : 'Preparing recorded telemetry...');
      } else {
        this.renderTelemetry(offset);
        this.drawThumbnails();
      }
    }
  },

  startFrameUpdates() {
    const video = this.master;
    if (!video?.requestVideoFrameCallback) return;
    this.frameVideo = video;
    const draw = (_now, frame) => {
      if (this.frameVideo !== video || !this.clips.length) return;
      this.lastFrameAt = performance.now();
      if (!this.scrubbing && this.seekTarget === null) {
        if (this.hlsMode) {
          const loc = window.GloveboxScrub.locate(this.offsets, this.duration, frame.mediaTime);
          if (loc && loc.index !== this.i) this.syncMinuteIndex(loc.index);
          this.updateClock(loc ? loc.offset : 0, loc ? loc.index : this.i);
          this.updateScrubVisual(frame.mediaTime);
        } else {
          this.updateClock(frame.mediaTime);
          this.updateScrubVisual((this.offsets[this.i] || 0) + frame.mediaTime);
        }
      }
      this.frameRequest = video.requestVideoFrameCallback(draw);
    };
    this.frameRequest = video.requestVideoFrameCallback(draw);
  },

  stopFrameUpdates() {
    if (this.frameVideo && this.frameRequest != null) this.frameVideo.cancelVideoFrameCallback(this.frameRequest);
    this.frameVideo = null;
    this.frameRequest = null;
  },

  buildCameraRail() {
    this.thumbnailCanvases = {};
    this.thumbnailContexts = {};
    const choice = (id, label, shortcut) => {
      // 240x135 keeps GPU->canvas copy overhead 4x lighter than 480x270 while staying razor sharp at 124x70 CSS px.
      const canvas = el('canvas', { width: '240', height: '135', 'aria-hidden': 'true' });
      this.thumbnailCanvases[id] = canvas;
      this.thumbnailContexts[id] = canvas.getContext('2d');
      return el('button', {
        type: 'button', class: 'camera-choice', 'data-camera': id,
        'aria-label': `${label} (${shortcut})`, 'aria-pressed': 'false',
        onclick: () => this.focus(id),
      }, canvas, el('kbd', {}, shortcut), el('span', {}, label));
    };
    $('#camera-rail').replaceChildren(
      choice('grid', 'Grid', 'G'),
      ...this.cams.map((cam, idx) => choice(cam, CAMERA_NAMES[cam] || cam, String(idx + 1)))
    );
    this.focus(this.clips[0]?.cameras.front ? 'front' : Object.keys(this.clips[0]?.cameras || {})[0]);
    this.lastThumbnailDraw = 0;
  },

  drawThumbnails(force = false) {
    if (!force && (this.chromeHidden || this.scrubbing || document.hidden)) return;
    const now = performance.now();
    if (!force && now - this.lastThumbnailDraw < 1000) return;
    this.lastThumbnailDraw = now;
    for (const cam of this.cams) this.drawThumbnail(cam);
  },

  drawThumbnail(cam) {
    const canvas = this.thumbnailCanvases?.[cam], video = this.videos[cam];
    if (!canvas) return;
    const mosaic = this.thumbnailCanvases.grid;
    const grid = this.thumbnailContexts?.grid || mosaic?.getContext('2d');
    const context = this.thumbnailContexts?.[cam] || canvas.getContext('2d');
    const index = this.cams.indexOf(cam);
    const columns = Math.min(3, this.cams.length), rows = Math.ceil(this.cams.length / columns);
    const tile = mosaic ? [index % columns * mosaic.width / columns, Math.floor(index / columns) * mosaic.height / rows, mosaic.width / columns, mosaic.height / rows] : null;
    try {
      // Prefer the cached scrub sprite so we never trigger GPU IOSurface
      // readbacks (drawImage(video)) on actively playing hardware-decoded
      // <video> elements, which causes black-frame flicker on Safari macOS.
      const file = this.clips[this.i]?.cameras?.[cam];
      const sheet = file && this.previewCache?.read(file);
      if (sheet) {
        const localOffset = this.hlsMode
          ? Math.max(0, (this.master?.currentTime || 0) - (this.offsets[this.i] || 0))
          : (this.master?.currentTime || 0);
        const crop = window.GloveboxScrub.frame(sheet, localOffset);
        if (crop) {
          context.drawImage(sheet.image, crop.x, crop.y, crop.width, crop.height, 0, 0, canvas.width, canvas.height);
          if (grid && tile) grid.drawImage(sheet.image, crop.x, crop.y, crop.width, crop.height, ...tile);
          return;
        }
      }
      if (!this.playing && video && video.readyState >= 2 && video.getAttribute('src')) {
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        if (grid && tile) grid.drawImage(video, ...tile);
        return;
      }
      if (this.playing) return;
      throw Error('no frame');
    } catch {
      context.clearRect(0, 0, canvas.width, canvas.height);
      if (grid && tile) grid.clearRect(...tile);
    }
  },

  cacheTelemetry(url, result) {
    this.telemetryCache ||= new Map();
    this.telemetryCache.set(url, result);
    while (this.telemetryCache.size > 12) this.telemetryCache.delete(this.telemetryCache.keys().next().value);
  },

  requestTelemetry(file, urgent = false) {
    this.telemetryCache ||= new Map();
    const url = telemetryURL(file);
    const cached = this.telemetryCache.get(url);
    if (cached) {
      this.telemetryCache.delete(url);
      this.telemetryCache.set(url, cached);
      return Promise.resolve(cached);
    }
    const controller = this.telemetryWarmController;
    if (!controller || controller.signal.aborted) return Promise.resolve(null);
    return this.telemetryQueue.add(url, async () => {
      try {
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) return null;
        const result = await response.json();
        if (!result || (result.samples != null && !Array.isArray(result.samples)) || controller.signal.aborted || controller !== this.telemetryWarmController) return null;
        result.samples ||= [];
        this.cacheTelemetry(url, result);
        return result;
      } catch { return null; }
    }, urgent);
  },

  telemetryForClip(clip) {
    let empty = null;
    for (const camera of ['front', ...this.cams.filter(camera => camera !== 'front')]) {
      const file = clip.cameras[camera];
      const result = file && this.telemetryCache?.get(telemetryURL(file));
      if (result?.samples?.length) return result;
      if (result) empty = result;
    }
    return empty;
  },

  prefetchTelemetry(clip) {
    const file = clip.cameras.front || Object.values(clip.cameras)[0];
    if (file) return this.requestTelemetry(file);
  },

  async loadTelemetry(clip) {
    this.telemetryController?.abort();
    const controller = new AbortController();
    this.telemetryController = controller;
    this.telemetrySamples = [];
    this.telemetryState = 'Reading recorded telemetry…';
    this.renderTelemetry(0);
    this.telemetryCache ||= new Map();
    for (const camera of ['front', ...this.cams.filter(c => c !== 'front')]) {
      const file = clip.cameras[camera];
      if (!file) continue;
      try {
        const result = await this.requestTelemetry(file, true);
        if (controller.signal.aborted || this.clips[this.i] !== clip) return;
        if (result?.samples?.length) {
          this.telemetrySamples = result.samples;
          this.telemetryState = '';
          if (this.scrubbing) this.previewScrub(this.scrubPosition);
          else this.renderTelemetry(this.master?.currentTime || 0);
          return;
        }
      } catch (error) { if (controller.signal.aborted) return; }
    }
    if (!controller.signal.aborted && this.clips[this.i] === clip) {
      this.telemetryState = 'No telemetry recorded in this clip';
      if (this.scrubbing) this.previewScrub(this.scrubPosition);
      else this.renderTelemetry(this.master?.currentTime || 0);
    }
  },

  renderTelemetry(offset, samples = this.telemetrySamples || [], state = this.telemetryState) {
    if (!$('#viewer-telemetry')) return;
    const sample = window.GloveboxTelemetry.at(samples, offset);
    const shown = [sample, this.speedUnit, state];
    if ($('#viewer-details').hidden && this.lastSample !== undefined && shown.every((v, k) => v === this.lastSample[k])) return;
    this.lastSample = shown;
    $('#hud-status').textContent = sample ? '' : state || 'No telemetry for this moment';
    $('#viewer-telemetry').classList.toggle('unavailable', !sample);
    $('#hud-speed').textContent = sample ? window.GloveboxTelemetry.speed(sample.speed_mps, this.speedUnit) : '—';
    $('#hud-gear').textContent = sample ? ['P', 'D', 'R', 'N'][sample.gear] || '?' : '—';
    $('#hud-unit').textContent = this.speedUnit === 'kmh' ? 'km/h' : 'MPH';
    $('#hud-unit').setAttribute('aria-label', 'Speed in ' + (this.speedUnit === 'kmh' ? 'km/h' : 'MPH') + '; switch to ' + (this.speedUnit === 'kmh' ? 'MPH' : 'km/h'));
    const assist = sample ? ['', 'Self Driving', 'Autosteer', 'Traffic-Aware Cruise'][sample.autopilot] ?? 'Unknown' : '';
    $('#hud-assist').textContent = assist;
    $('#hud-assist').hidden = !assist;
    $('#hud-wheel').style.transform = 'rotate(' + (sample?.steering_deg || 0) + 'deg)';
    $('#hud-left').classList.toggle('active', !!sample?.left);
    $('#hud-right').classList.toggle('active', !!sample?.right);
    $('#hud-brake').classList.toggle('active', !!sample?.brake);
    $('#hud-throttle').classList.toggle('active', (sample?.accelerator || 0) > 0.01);
    $('#hud-throttle').style.setProperty('--pedal', (Math.max(0, Math.min(1, sample?.accelerator || 0)) * 100) + '%');
    $('#hud-steering').classList.toggle('assisted', !!sample && sample.autopilot > 0);
    $('#hud-throttle').title = sample ? 'Recorded accelerator pedal: ' + (sample.accelerator * 100).toFixed(1) + '% (not motor power)' : 'No recorded accelerator data';
    if (!$('#viewer-details').hidden) {
      const rows = sample ? [
        ['Speed', window.GloveboxTelemetry.speed(sample.speed_mps, this.speedUnit) + (this.speedUnit === 'kmh' ? ' km/h' : ' mph')],
        ['Gear', ['Park', 'Drive', 'Reverse', 'Neutral'][sample.gear] || 'Unknown'],
        ['Steering wheel', sample.steering_deg.toFixed(1) + '°'],
        ['Accelerator', (sample.accelerator * 100).toFixed(1) + '%'],
        ['Brake', sample.brake ? 'Applied' : 'Released'],
        ['Turn signals', [sample.left ? 'Left' : '', sample.right ? 'Right' : ''].filter(Boolean).join(' + ') || 'Off'],
        ['Driving assistance', ['None', 'Self-driving', 'Autosteer', 'Traffic-aware cruise'][sample.autopilot] || 'Unknown'],
        ['Latitude / longitude', sample.latitude.toFixed(6) + ', ' + sample.longitude.toFixed(6)],
        ['Heading', sample.heading.toFixed(1) + '°'],
        ['Acceleration X / Y / Z', [sample.accel_x, sample.accel_y, sample.accel_z].map(n => n.toFixed(2)).join(' / ') + ' m/s²'],
        ['Frame / schema', sample.frame + ' / v' + sample.version],
      ] : [['Telemetry', state || 'No recorded sample at this moment']];
      $('#telemetry-details').replaceChildren(...rows.flatMap(([key, value]) => [el('dt', {}, key), el('dd', {}, value)]));
    }
  },

  updateCameraDownload() {
    const camera = this.selectedCamera === 'grid' ? (this.cams.includes('front') ? 'front' : this.cams[0]) : this.selectedCamera;
    const file = this.clips[this.i]?.cameras[camera];
    const link = $('#viewer-download');
    if (!link) return;
    if (file) { link.href = mediaURL(file, true); link.setAttribute('download', ''); }
    else { link.removeAttribute('href'); link.removeAttribute('download'); }
    link.setAttribute('aria-disabled', String(!file));
    link.setAttribute('aria-label', 'Download ' + (CAMERA_NAMES[camera] || camera) + ' camera');
    link.title = file ? 'Download ' + (CAMERA_NAMES[camera] || camera) + ' camera' : 'Camera was not recorded in this minute';
  },

  focus(camera, seekOverride = null, playOverride = null) {
    if (camera !== 'grid' && !this.cams.includes(camera)) return;
    this.selectedCamera = camera;
    const useProxy = this.useGridProxy();
    this.warmPlayback();
    this.view?.classList?.toggle('is-grid', camera === 'grid');
    $('#cams').classList.toggle('viewer-grid', camera === 'grid' && !useProxy);
    $('#cams').classList.toggle('grid-proxy', useProxy);
    for (const box of $('#cams').children) box.classList.toggle('main', box.dataset.cam === camera);
    for (const button of $('#camera-rail').children) button.setAttribute('aria-pressed', String(button.dataset.camera === camera));
    const badge = $('#viewer-camera-badge');
    if (badge) badge.textContent = camera === 'grid' ? (useProxy ? 'All 6 (Smooth)' : 'All 6 cameras') : (CAMERA_NAMES[camera] || camera);
    this.updateCameraDownload();
    if (!this.master && seekOverride === null) return;
    const at = seekOverride !== null ? seekOverride : (this.master?.currentTime || 0);
    const shouldPlay = playOverride !== null ? playOverride : this.playing;
    const clip = this.clips[this.i];
    const needed = new Set(this.neededCameras(clip));
    this.stopFrameUpdates();
    this.discardPrepared();
    if (useProxy) {
      for (const cam of this.cams) {
        this.detachHls(cam);
        unload(this.videos[cam]);
      }
      if (!this.gridProxyVideo.dataset?.hlsSrc) {
        this.attachHls('grid', this.gridProxyVideo, at, shouldPlay);
      } else if (Math.abs(this.gridProxyVideo.currentTime - at) > 0.25) {
        this.gridProxyVideo.currentTime = at;
      }
    } else {
      if (this.gridProxyVideo) {
        this.detachHls('grid');
        unload(this.gridProxyVideo);
      }
      for (const cam of this.cams) {
        const v = this.videos[cam];
        const file = clip?.cameras?.[cam];
        if (needed.has(cam) && file) {
          if (this.hlsMode) {
            if (!v.dataset?.hlsSrc) {
              this.attachHls(cam, v, at, shouldPlay);
            } else if (Math.abs(v.currentTime - at) > 0.25) {
              v.currentTime = at;
            }
          } else if (!v.getAttribute('src')) {
            v.preload = 'auto';
            v.src = mediaURL(file);
            v.playbackRate = this.speed;
            v.addEventListener('loadedmetadata', () => {
              if (this.clips[this.i] !== clip || !this.neededCameras(clip).includes(cam)) return;
              const target = this.master && this.master !== v ? this.master.currentTime : at;
              if (Math.abs(v.currentTime - target) > 0.15) v.currentTime = target;
              if (this.playing) v.play().catch(() => {});
            }, { once: true });
          } else if (Math.abs(v.currentTime - at) > 0.25) {
            v.currentTime = at;
          }
        } else {
          this.detachHls(cam);
          unload(v);
        }
      }
    }
    this.pickMaster();
    if (shouldPlay) this.play();
    else for (const v of [...Object.values(this.videos), ...(this.gridProxyVideo ? [this.gridProxyVideo] : [])]) v.pause();
    this.drawThumbnails(true);
    this.startFrameUpdates();
  },
};

document.addEventListener('keydown', (e) => {
  if (!player.clips.length || e.target.closest('input, select, textarea, button, a, [contenteditable=true]')) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  player.wakeChrome();
  const key = e.key.toLowerCase();
  if (e.key === 'Escape' && !document.fullscreenElement) {
    if ($('#viewer-clip-panel') && !$('#viewer-clip-panel').hidden) player.toggleClipPanel(false);
    else if ($('#viewer-details') && !$('#viewer-details').hidden) player.toggleDetails(false);
    else location.hash = $('#back').getAttribute('href');
    return;
  }
  if (e.key === ' ' || key === 'k') { e.preventDefault(); player.playing ? player.pause() : player.play(); return; }
  if (e.key === 'ArrowRight' || key === 'l') { e.preventDefault(); player.seek(player.position() + 5); return; }
  if (e.key === 'ArrowLeft' || key === 'j') { e.preventDefault(); player.seek(player.position() - 5); return; }
  if (e.key === '.' && !player.playing) { e.preventDefault(); player.seek(player.position() + 1 / 30); return; }
  if (e.key === ',' && !player.playing) { e.preventDefault(); player.seek(player.position() - 1 / 30); return; }
  if (e.key === '[' && player.i > 0) { e.preventDefault(); player.load(player.i - 1, player.playing); return; }
  if (e.key === ']' && player.i + 1 < player.clips.length) { e.preventDefault(); player.load(player.i + 1, player.playing); return; }
  if (key === 'g') { player.focus('grid'); return; }
  if (key >= '1' && key <= '6') {
    const cam = player.cams[Number(key) - 1];
    if (cam) player.focus(cam);
    return;
  }
  if (key === 'f') { player.toggleFullscreen(); return; }
  if (key === 'i') { player.toggleDetails(); return; }
  if (key === 'c') { player.toggleClipPanel(); return; }
  if (key === 'h') { player.toggleHud(); return; }
});
