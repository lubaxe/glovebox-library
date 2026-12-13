import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
const context=vm.createContext({window:{}});vm.runInContext(readFileSync(new URL('./telemetry.js',import.meta.url),'utf8'),context);
const {at,speed}=context.window.GloveboxTelemetry;
test('Telemetry follows media time, discrete transitions and backwards seeking',()=>{
 const samples=[{time:0,gear:1,brake:false},{time:.5,gear:1,brake:true},{time:1,gear:2,brake:false}];
 assert.equal(at(samples,.4),samples[0]);assert.equal(at(samples,.5),samples[1]);assert.equal(at(samples,1.4),samples[2]);assert.equal(at(samples,.1),samples[0]);
});
test('Missing and stale telemetry never become a fabricated zero-speed state',()=>{assert.equal(at([],0),null);assert.equal(at([{time:1}],0),null);assert.equal(at([{time:1}],2.01),null);});
test('Zero-duration frames choose the newest sample at that media timestamp',()=>{const samples=[{time:0},{time:1,brake:false},{time:1,brake:true}];assert.equal(at(samples,1),samples[2]);});
test('Speed units use metres per second with MPH and km/h conversion',()=>{assert.equal(speed(10,'mph'),22);assert.equal(speed(10,'kmh'),36);assert.equal(speed(0,'mph'),0);});

function playbackHarness() {
 const scrub = {value: 0};
 const sandbox = vm.createContext({window: {}, AbortController, setTimeout, clearTimeout, performance, document: {hidden: false, addEventListener() {}, querySelector: () => scrub}});
 vm.runInContext(readFileSync(new URL('./scrub.js', import.meta.url), 'utf8'), sandbox);
 vm.runInContext(readFileSync(new URL('./glovebox-player.js', import.meta.url), 'utf8'), sandbox);
 const player = vm.runInContext('player', sandbox);
 const videos = Array.from({length: 6}, () => ({
  currentTime: 0, duration: 60, readyState: 1, seeking: false, listeners: new Set(), getAttribute: () => null,
  addEventListener(event, listener) { this.listeners.add(listener); },
  removeEventListener(event, listener) { this.listeners.delete(listener); },
  metadata() {
   this.readyState = 1;
   for (const listener of [...this.listeners]) { this.listeners.delete(listener); listener(); }
  },
 }));
 const cameras = ['front', 'back', 'left_repeater', 'right_repeater', 'left_pillar', 'right_pillar'];
 const clips = [0, 1, 2].map(index => ({cameras: Object.fromEntries(cameras.map(camera => [camera, {snapshot: 'test', path: index + '-' + camera}]))}));
 const canvases = Object.fromEntries(cameras.map(camera => [camera, {hidden: true, draws: [], labels: [], getContext() { return {drawImage: (...args) => this.draws.push(args), fillRect() {}, fillText: text => this.labels.push(text)}; }}]));
 Object.assign(player, {
  clips, cams: cameras, selectedCamera: 'grid', offsets: [0, 60, 120], duration: 180, master: videos[0],
  videos: Object.fromEntries(cameras.map((camera, index) => [camera, videos[index]])),
  scrubCanvases: canvases, previewRequests: new Set(), telemetryWarmController: new AbortController(),
  telemetryQueue: new sandbox.window.GloveboxScrub.WorkQueue(2),
  previewCache: {read: () => ({image: {}, width: 240, height: 136, columns: 10, frames: 120, interval: 0.5})},
  telemetryForClip: () => ({samples: []}),
  active: () => videos, clock: 0, playCount: 0, loads: [],
  updateClock(offset, index = this.i) { this.clock = this.offsets[index] + offset; },
  play() { this.playing = true; this.playCount++; },
  pause() { this.playing = false; },
  discardPrepared() {},
  load(index, autoplay, keepPreview = false) {
   this.cancelSeek(); if (!keepPreview) this.clearScrubPreview(); this.pause(); this.i = index; this.loads.push(index);
   for (const video of videos) { video.readyState = 0; video.currentTime = 0; }
  },
 });
 return {player, videos, scrub, canvases, sandbox};
}

test('Scrubbing draws cached frames without seeking any full-resolution video', () => {
 const {player, videos, scrub, canvases} = playbackHarness();
 player.beginScrub();
 player.previewScrub(12.5);
 assert.ok(videos.every(video => video.currentTime === 0));
 assert.ok(Object.values(canvases).every(canvas => !canvas.hidden && canvas.draws.length === 2));
 assert.equal(player.loads.length, 0);
 assert.equal(player.clock, 12.5);
 assert.equal(player.playing, false);
 scrub.value = 24;
 player.finishScrub();
 assert.ok(videos.every(video => video.currentTime === 24));
 assert.equal(player.scrubbing, false);
 assert.equal(player.playCount, 0);
});

test('Scrubbing pauses playback and resumes only once when finished', () => {
 const {player, scrub} = playbackHarness();
 player.playing = true;
 player.beginScrub(); player.beginScrub();
 assert.equal(player.playing, false);
 player.previewScrub(15);
 scrub.value = 20;
 player.finishScrub(); player.finishScrub();
 assert.equal(player.playing, true);
 assert.equal(player.playCount, 1);
});

test('Cross-minute drag previews instantly and loads full-quality cameras only on release', () => {
 const {player, videos, scrub} = playbackHarness();
 player.beginScrub(); player.previewScrub(75);
 assert.equal(player.i, 0);
 assert.equal(player.clock, 75);
 assert.equal(player.position(), 75);
 scrub.value = 75;
 player.finishScrub();
 assert.equal(player.i, 1);
 videos[0].metadata();
 assert.equal(videos[0].currentTime, 15);
 assert.equal(videos[1].currentTime, 0);
 for (const video of videos.slice(1)) video.metadata();
 assert.ok(videos.every(video => video.currentTime === 15));
 assert.equal(player.playing, false);
});

test('Rapid dragging never reloads or seeks the original video streams', () => {
 const {player, videos} = playbackHarness();
 player.beginScrub();
 for (let position = 0; position < 180; position += 0.5) player.previewScrub(position);
 assert.equal(player.loads.length, 0);
 assert.ok(videos.every(video => video.currentTime === 0));
 assert.equal(player.position(), 179.5);
 assert.equal(player.clock, 179.5);
});

test('Uncached positions cover the old video with an explicit preparation surface', () => {
 const {player, canvases} = playbackHarness();
 player.previewCache = {read: () => null, request: () => new Promise(() => {})};
 player.beginScrub(); player.previewScrub(75);
 assert.ok(Object.values(canvases).every(canvas => !canvas.hidden && canvas.labels.at(-1) === 'Preparing scrub preview...'));
 assert.equal(player.i, 0);
 assert.equal(player.clock, 75);
});

test('Each grid camera keeps its preview until its own full-quality seek finishes', () => {
 const {player, videos, canvases, scrub} = playbackHarness();
 for (const video of videos) video.seeking = true;
 player.beginScrub(); player.previewScrub(10); scrub.value = 10; player.finishScrub();
 videos[0].seeking = false; player.finishCameraSeek(videos[0]);
 assert.equal(canvases.front.hidden, true);
 assert.equal(canvases.back.hidden, false);
 assert.equal(player.previewTargets.size, 5);
 for (const video of videos.slice(1)) { video.seeking = false; player.finishCameraSeek(video); }
 assert.ok(Object.values(canvases).every(canvas => canvas.hidden));
 assert.equal(player.previewTargets.size, 0);
});

test('Changing clips while a released seek is pending removes stale previews', () => {
 const {player, videos, canvases, scrub} = playbackHarness();
 for (const video of videos) video.seeking = true;
 player.beginScrub(); player.previewScrub(10); scrub.value = 10; player.finishScrub();
 player.load(1, false);
 assert.ok(Object.values(canvases).every(canvas => canvas.hidden));
 assert.equal(player.previewTargets.size, 0);
});

test('Starting another drag cancels the previous seek handoff without hiding its new preview', () => {
 const {player, videos, canvases, scrub} = playbackHarness();
 for (const video of videos) video.seeking = true;
 player.beginScrub(); player.previewScrub(10); scrub.value = 10; player.finishScrub();
 player.beginScrub(); player.previewScrub(75);
 for (const video of videos) { video.seeking = false; player.finishCameraSeek(video); }
 assert.equal(player.position(), 75);
 assert.equal(player.clock, 75);
 assert.equal(player.seekTarget, null);
 assert.equal(player.previewTargets.size, 0);
 assert.ok(Object.values(canvases).every(canvas => !canvas.hidden));
});

test('Starting another drag detaches metadata callbacks from a previous cross-minute release', () => {
 const {player, videos, canvases, scrub} = playbackHarness();
 player.playing = true;
 player.beginScrub(); player.previewScrub(75); scrub.value = 75; player.finishScrub();
 assert.ok(videos.every(video => video.listeners.size === 1));
 player.beginScrub(); player.previewScrub(137);
 assert.ok(videos.every(video => video.listeners.size === 0));
 for (const video of videos) video.metadata();
 assert.ok(videos.every(video => video.currentTime === 0));
 assert.equal(player.position(), 137);
 assert.equal(player.clock, 137);
 assert.equal(player.playing, false);
 assert.ok(Object.values(canvases).every(canvas => !canvas.hidden));
 scrub.value = 140; player.finishScrub();
 for (const video of videos) video.metadata();
 assert.ok(videos.every(video => video.currentTime === 20));
 assert.equal(player.playing, true);
});

test('Telemetry foreground and background requests share one pending fetch', async () => {
 const {player, sandbox} = playbackHarness();
 let resolveResponse;
 let requests = 0;
 sandbox.fetch = () => { requests++; return new Promise(resolve => { resolveResponse = resolve; }); };
 const file = {snapshot: 'event', path: '1', revision: 'size-mtime'};
 const background = player.requestTelemetry(file);
 const foreground = player.requestTelemetry(file, true);
 await Promise.resolve();
 assert.equal(requests, 1);
 const recorded = {samples: [{time: 0, speed_mps: 5}], duration: 60};
 resolveResponse({ok: true, json: async () => recorded});
 assert.equal(await background, recorded);
 assert.equal(await foreground, recorded);
 assert.equal(await player.requestTelemetry(file), recorded);
 assert.equal(requests, 1);
});

test('Failed telemetry fetches are retryable and missing telemetry stays empty', async () => {
 const {player, sandbox} = playbackHarness();
 const file = {snapshot: 'event', path: '2'};
 let requests = 0;
 sandbox.fetch = async () => (++requests === 1 ? {ok: false} : {ok: true, json: async () => ({samples: [], duration: 60})});
 assert.equal(await player.requestTelemetry(file), null);
 const empty = await player.requestTelemetry(file);
 assert.equal(empty.samples.length, 0);
 assert.equal(await player.requestTelemetry(file), empty);
 assert.equal(requests, 2);
});

test('Rapid cross-minute seeks discard obsolete metadata handlers', () => {
 const {player, videos} = playbackHarness();
 player.seek(75); player.seek(137); player.seek(148);
 assert.equal(player.position(), 148);
 for (const video of videos) {
  assert.equal(video.listeners.size, 1);
  video.metadata();
  assert.equal(video.currentTime, 28);
 }
 assert.equal(player.i, 2);
 assert.equal(player.clock, 148);
});

test('Pending seeks cannot restart playback after an explicit pause', () => {
 const {player, videos} = playbackHarness();
 player.playing = true; player.seek(75);
 assert.equal(player.playing, true);
 player.pause();
 for (const video of videos) video.metadata();
 assert.equal(player.playing, false);
 assert.equal(player.playCount, 1);
});

test('Seek clamps short recordings and rejects non-finite positions', () => {
 const {player, videos} = playbackHarness();
 for (const video of videos) video.duration = 12;
 player.seek(40);
 assert.ok(videos.every(video => video.currentTime === 11.9));
 assert.equal(player.clock, 11.9);
 player.seek(-5);
 assert.ok(videos.every(video => video.currentTime === 0));
 player.seek(NaN); player.seek(Infinity);
 assert.ok(videos.every(video => video.currentTime === 0));
});

test('Cancelling a pending seek detaches every metadata listener', () => {
 const {player, videos} = playbackHarness();
 player.seek(75); player.cancelSeek();
 assert.ok(videos.every(video => video.listeners.size === 0));
 assert.equal(player.seekTarget, null);
});

test('Multi-camera drift uses smooth proportional playbackRate without hard seeking small drift', () => {
 const {player, videos} = playbackHarness();
 for (const video of videos) { video.readyState = 4; video.paused = false; video.playbackRate = 1; }
 videos[0].currentTime = 10.0;
 videos[1].currentTime = 10.08; // slightly ahead (+0.08s) -> gentle slow down, no seek
 videos[2].currentTime = 9.90;  // slightly behind (-0.10s) -> gentle speed up, no seek
 videos[3].currentTime = 10.01; // within deadband -> exact 1.0x
 videos[4].currentTime = 11.5;  // > 1.2s drift -> hard seek to master
 player.onTime(videos[0]);
 assert.equal(videos[1].currentTime, 10.08);
 assert.ok(videos[1].playbackRate < 1 && videos[1].playbackRate >= 0.96);
 assert.equal(videos[2].currentTime, 9.90);
 assert.ok(videos[2].playbackRate > 1 && videos[2].playbackRate <= 1.04);
 assert.equal(videos[3].playbackRate, 1);
 assert.equal(videos[4].currentTime, 10.0);
 assert.equal(videos[4].playbackRate, 1);
});

test('Thumbnail rail skips canvas redraws while cinema chrome is auto-hidden', () => {
 const {player} = playbackHarness();
 let draws = 0;
 player.drawThumbnail = () => { draws++; };
 player.chromeHidden = true;
 player.drawThumbnails(false);
 assert.equal(draws, 0);
 player.drawThumbnails(true);
 assert.equal(draws, player.cams.length);
});
