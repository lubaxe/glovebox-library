'use strict';
// Archive integration for the GPL Glovebox player. See NOTICE.md.
let records = [], current = '', busy = false, listPage = 0, scanning = false, scanPoll = null;
let search = '', sourceFilter = '', sortOrder = 'newest';
let previewObserver;
const kinds = { sentry: 'SentryClips', saved: 'SavedClips', recent: 'RecentClips' };
const names = { '': 'Overview', sentry: 'Sentry', saved: 'Saved', recent: 'Recent', kept: 'Kept', sources: 'Sources' };
const status = text => { $('#status').textContent = text; };

async function api(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) {
    let message = 'Request failed (' + response.status + ')';
    try { message = (await response.json()).error || message; } catch {}
    throw new Error(message);
  }
  return response.json();
}

function updateTopbarChips() {
  const chips = $('#chips');
  if (!chips) return;
  if (!records.length && !scanning) { chips.replaceChildren(); return; }
  const totalBytes = records.reduce((sum, e) => sum + (e.size || 0), 0);
  const keptCount = records.filter(e => e.kept).length;
  const sentryCount = records.filter(e => e.kind === 'SentryClips').length;
  const items = [];
  if (scanning) items.push(el('span', { class: 'chip live' }, el('span', { class: 'dot' }), 'Syncing library…'));
  if (records.length) {
    items.push(
      el('span', { class: 'chip ok' }, el('span', { class: 'dot' }), `${records.length} recordings`),
      el('span', { class: 'chip' }, gb(totalBytes)),
    );
    if (sentryCount) items.push(el('span', { class: 'chip warn' }, el('span', { class: 'dot' }), `${sentryCount} sentry`));
    if (keptCount) items.push(el('span', { class: 'chip ok' }, el('span', { class: 'dot' }), `${keptCount} kept`));
  }
  chips.replaceChildren(...items);
  for (const svg of document.querySelectorAll('.refresh-btn svg')) svg.classList.toggle('spinning', scanning);
}

function page(name, title, ...nodes) {
  player.stop();
  current = name;
  document.title = title + ' · Glovebox Library';
  $('#title').textContent = title;
  for (const a of document.querySelectorAll('#nav a')) {
    a.classList.toggle('active', a.dataset.nav === (name.split(':')[0] || 'overview'));
  }
  document.body.classList.toggle('viewer-active', nodes.some(node => node?.classList?.contains('cinema-viewer')));
  $('.content').classList.toggle('viewer-open', document.body.classList.contains('viewer-active'));
  $('#view').replaceChildren(...nodes);
  window.scrollTo(0, 0);
  $('.content').scrollTop = 0;
}

function clipTime(stamp) { return stamp.replace('_', 'T').replace(/T(\d{2})-(\d{2})-(\d{2})/, 'T$1:$2:$3'); }
function timeOf(event) { return carTime(clipTime(event.date)); }
function spanOf(event) {
  if (!event.end) return fmtTime(timeOf(event));
  const end = new Date(carTime(clipTime(event.end)).getTime() + 60000);
  return fmtTime(timeOf(event)) + ' – ' + fmtTime(end);
}
function kindOf(event) { return Object.keys(kinds).find(k => kinds[k] === event.kind) || 'recent'; }
function empty(title, text) {
  return el('div', { class: 'empty' }, icon('film'), el('h3', {}, title), el('p', { class: 'muted' }, text));
}

function skeletonGrid(count = 8) {
  return el('div', { class: 'grid skeleton-grid', 'aria-busy': 'true', 'aria-label': 'Loading recordings' },
    Array.from({ length: count }, () =>
      el('article', { class: 'card skeleton-card' },
        el('div', { class: 'thumb preview-pending' }),
        el('div', { class: 'card-body' },
          el('div', { class: 'skeleton-line skeleton-title' }),
          el('div', { class: 'skeleton-line skeleton-sub' })))));
}

function showLoadingShell() {
  if (records.length || current.includes(':event')) return;
  const kind = location.hash.replace(/^#\/?/, '').split('/')[0];
  const title = names[kind] || 'Overview';
  page(kind || '', title, skeletonGrid(8));
}

function recordsFingerprint(list) {
  return list.length + ':' + list.map(e => `${e.id}:${e.size}:${e.kept ? 1 : 0}:${e.tags || ''}:${e.note || ''}`).join('|');
}

async function fetchEvents({ forceRefresh = false, silent = false } = {}) {
  clearTimeout(scanPoll);
  if (!records.length && !silent) showLoadingShell();
  try {
    const query = forceRefresh ? '?refresh=1&async=1' : '?async=1';
    const response = await fetch('/api/events' + query);
    if (!response.ok) throw new Error('Request failed (' + response.status + ')');
    const isScanning = response.headers.get('X-Library-Scanning') === '1';
    const next = await response.json();
    const changed = recordsFingerprint(next) !== recordsFingerprint(records);
    const hadNone = !records.length;
    records = next;
    scanning = isScanning;
    updateTopbarChips();
    status('');
    if ((changed || hadNone) && !current.includes(':event')) {
      if (records.length || !isScanning) route();
      else showLoadingShell();
    }
    if (isScanning) {
      scanPoll = setTimeout(() => fetchEvents({ silent: true }), 1500);
    }
  } catch (error) {
    scanning = false;
    updateTopbarChips();
    status(error.message);
  }
}

async function refresh() {
  scanning = true;
  updateTopbarChips();
  await fetchEvents({ forceRefresh: true, silent: true });
}

function eventCard(event) {
  const locked = event.encrypted;
  const kind = kindOf(event);
  const thumb = el('div', { class: 'thumb' },
    locked ? el('span', { class: 'lock-mark' }, icon('lock')) : null,
    el('span', { class: 'when' }, spanOf(event)),
    el('span', { class: 'badge' + (event.kept ? ' kept' : ' ' + kind) },
      icon(event.kept ? 'check' : locked ? 'lock' : kind === 'sentry' ? 'shield' : kind === 'saved' ? 'bookmark' : 'film'),
      event.kept ? 'Kept' : locked ? 'Encrypted' : event.kind.replace('Clips', '')));
  const state = el('span', { class: 'preview-state', role: 'status' }, 'Preview waiting');
  thumb.append(state, el('span', { class: 'play' }, icon('play')));
  thumb.classList.add('preview-pending');
  const retry = el('button', { type: 'button', class: 'preview-retry', hidden: true, 'aria-label': 'Retry preview' }, 'Retry preview');

  const tagList = (event.tags || '').split(',').map(t => t.trim()).filter(Boolean);
  const titleText = event.minutes
    ? `Drive · ${event.minutes} min`
    : `${event.kind.replace('Clips', '')} recording`;

  const card = el('article', { class: 'card archive-card' },
    el('a', { class: 'card-link', href: '#/event/' + event.id },
      thumb,
      el('div', { class: 'card-body' },
        el('div', { class: 'card-title' }, tagList.length ? tagList.join(', ') : titleText),
        el('div', { class: 'card-sub' }, `${event.source || 'local'} · ${gb(event.size)}${event.minutes ? ` · ${event.minutes} min` : ''}`),
        tagList.length ? el('div', { class: 'card-tags' }, tagList.slice(0, 4).map(t => el('span', { class: 'tag-pill' }, t))) : null,
        event.note ? el('div', { class: 'card-sub' }, event.note.slice(0, 96)) : null)),
    retry);

  async function loadPreview(again = false) {
    if (!card.isConnected) return;
    retry.hidden = true; thumb.classList.add('preview-pending');
    state.textContent = again ? 'Retrying preview…' : 'Loading preview…';
    try {
      const result = await api('/api/events/' + event.id + '/preview' + (again ? '?retry=1' : ''));
      if (!card.isConnected) return;
      if (result.state === 'ready') {
        const image = el('img', { src: result.url, alt: '', class: 'preview-image' });
        image.onload = () => { thumb.classList.remove('preview-pending'); state.remove(); };
        image.onerror = () => { image.remove(); failed(); };
        thumb.prepend(image);
      } else if (result.state === 'unavailable') failed();
      else {
        state.textContent = result.state === 'queued' ? 'Preview queued…' : 'Generating preview…';
        setTimeout(() => loadPreview(), 1200);
      }
    } catch { failed(); }
  }
  function failed() { thumb.classList.remove('preview-pending'); state.textContent = 'Preview unavailable'; retry.hidden = false; }
  retry.onclick = () => loadPreview(true);
  card.loadPreview = loadPreview;
  previewObserver?.observe(card);
  return card;
}

function buildOverviewHeader() {
  const totalBytes = records.reduce((s, e) => s + (e.size || 0), 0);
  const sentryCount = records.filter(e => e.kind === 'SentryClips').length;
  const savedCount = records.filter(e => e.kind === 'SavedClips').length;
  const keptCount = records.filter(e => e.kept).length;
  const sourceCount = new Set(records.map(e => e.source)).size;

  const hero = el('section', { class: 'hero-banner' },
    el('div', { class: 'hero-left' },
      el('span', { class: 'hero-orb' }, icon('film')),
      el('div', {},
        el('h2', { class: 'hero-title' }, records.length ? `${records.length} recordings in library` : 'Library ready'),
        el('p', { class: 'hero-sub' }, records.length
          ? `${gb(totalBytes)} across ${sourceCount || 1} ${sourceCount === 1 ? 'source' : 'sources'} · Read-only footage protection`
          : 'Waiting for dashcam footage from your local mount or remote importer.'))),
    el('div', { class: 'hero-actions' },
      el('button', { type: 'button', class: 'btn-primary refresh-btn', onclick: refresh }, icon('refresh'), 'Refresh library')));

  const kpi = (href, tone, ic, label, value, sub) => el('a', { class: `stat ${tone}`, href },
    el('div', { class: 'stat-head' }, el('span', { class: 'stat-icon' }, icon(ic)), label),
    el('div', { class: 'stat-value' }, String(value)),
    el('div', { class: 'stat-sub' }, sub));

  const stats = el('section', { class: 'stats', 'aria-label': 'Archive summary' },
    kpi('#/sentry', sentryCount ? 'warn' : '', 'shield', 'Sentry', sentryCount, 'Motion & alert events'),
    kpi('#/saved', 'accent', 'bookmark', 'Saved', savedCount, 'Manual & honk clips'),
    kpi('#/kept', keptCount ? 'ok' : '', 'check', 'Kept', keptCount, 'Protected from cleanup'),
    kpi('#/sources', '', 'cloud', 'Storage', gb(totalBytes), `${sourceCount || 0} active ${sourceCount === 1 ? 'source' : 'sources'}`));

  return [hero, stats];
}

function showList(kind) {
  const input = el('input', { type: 'search', placeholder: 'Search dates, tags, notes or sources…', 'aria-label': 'Search recordings' });
  input.value = search;
  const sources = el('select', { 'aria-label': 'Archive source' },
    el('option', { value: '' }, 'All sources'),
    [...new Set(records.map(e => e.source))].sort().map(s => el('option', { value: s }, s || 'local')));
  sources.value = sourceFilter;
  const sort = el('select', { 'aria-label': 'Sort order' },
    el('option', { value: 'newest' }, 'Newest first'),
    el('option', { value: 'oldest' }, 'Oldest first'));
  sort.value = sortOrder;

  const refreshBtn = el('button', { type: 'button', class: 'refresh-btn', onclick: refresh }, icon('refresh'), 'Refresh');
  const toolbar = el('div', { class: 'archive-toolbar' },
    el('div', { class: 'search-field' }, icon('search'), input),
    sources, sort, refreshBtn);

  const results = el('div');
  const headerNodes = kind === '' ? buildOverviewHeader() : [];
  page(kind, names[kind] || 'Overview', ...headerNodes, toolbar, results);

  function render() {
    previewObserver?.disconnect();
    previewObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          previewObserver.unobserve(entry.target);
          entry.target.loadPreview();
        }
      }
    }, { rootMargin: '240px' });

    const query = search.trim().toLowerCase();
    let matches = records.filter(event =>
      (!sourceFilter || event.source === sourceFilter) &&
      (!kind || (kind === 'kept' ? event.kept : event.kind === kinds[kind] || (kind === 'recent' && event.kind === 'ArchivedClips'))) &&
      (!query || [event.date, event.tags, event.note, event.source].join(' ').toLowerCase().includes(query)));

    if (sortOrder === 'oldest') matches = [...matches].reverse();

    const keptInView = matches.filter(e => e.kept).length;
    results.replaceChildren(el('div', { class: 'archive-summary' },
      el('span', {}, `${matches.length} ${matches.length === 1 ? 'recording' : 'recordings'} · ${keptInView} kept`),
      query || sourceFilter ? el('button', {
        type: 'button', class: 'btn-quiet',
        onclick: () => { search = ''; sourceFilter = ''; input.value = ''; sources.value = ''; listPage = 0; render(); }
      }, 'Clear filters') : null));

    if (!matches.length) {
      results.append(empty('No recordings match', 'Adjust your search or source filter, or refresh after a backup or remote import.'));
      return;
    }

    const pageCount = Math.ceil(matches.length / 60);
    listPage = Math.max(0, Math.min(listPage, pageCount - 1));
    const pageSlice = matches.slice(listPage * 60, (listPage + 1) * 60);

    // Group by calendar day with per-day counts
    const groups = [];
    for (const event of pageSlice) {
      const label = fmtDay(timeOf(event));
      let group = groups[groups.length - 1];
      if (!group || group.label !== label) {
        group = { label, items: [] };
        groups.push(group);
      }
      group.items.push(event);
    }

    for (const group of groups) {
      const grid = el('div', { class: 'grid' }, group.items.map(eventCard));
      results.append(
        el('h3', { class: 'day' }, group.label, el('span', { class: 'day-count' }, `${group.items.length}`)),
        grid);
    }

    if (pageCount > 1) {
      results.append(el('div', { class: 'archive-pager' },
        el('button', { disabled: listPage === 0, onclick: () => { listPage--; render(); window.scrollTo(0, 0); } }, 'Previous'),
        el('span', { class: 'muted' }, `Page ${listPage + 1} of ${pageCount}`),
        el('button', { disabled: listPage === pageCount - 1, onclick: () => { listPage++; render(); window.scrollTo(0, 0); } }, 'Next')));
    }
  }

  input.oninput = () => { search = input.value; listPage = 0; render(); };
  sources.onchange = () => { sourceFilter = sources.value; listPage = 0; render(); };
  sort.onchange = () => { sortOrder = sort.value; listPage = 0; render(); };
  render();
}

function retentionPanel(event) {
  const tags = el('input', { type: 'text', maxlength: 500, placeholder: 'incident, insurance, highway' }); tags.value = event.tags;
  const note = el('textarea', { maxlength: 8000, rows: 3, placeholder: 'Add context or notes about this recording…' }); note.value = event.note;
  const save = el('button', { type: 'button' }, 'Save notes');
  const keep = el('button', { type: 'button', class: 'btn-primary', disabled: event.kept },
    icon(event.kept ? 'check' : 'bookmark'), event.kept ? 'Kept permanently' : 'Keep original footage');

  async function persist(retain) {
    busy = true; save.disabled = keep.disabled = true;
    status(retain ? 'Copying original camera files to protected storage…' : 'Saving notes…');
    try {
      await api('/api/events/' + event.id, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tags: tags.value, note: note.value, keep: retain }),
      });
      records = await api('/api/events?async=1');
      updateTopbarChips();
      await showEvent(event.id);
      status(retain ? 'Kept permanently. The source can now expire without losing this copy.' : 'Notes saved.');
    } catch (error) { status(error.message); }
    finally { busy = false; save.disabled = false; keep.disabled = records.find(e => e.id === event.id)?.kept || false; }
  }

  save.onclick = () => persist(false);
  keep.onclick = () => persist(true);
  return el('section', { class: 'panel retention-panel' },
    el('h3', {}, 'Organization & retention'),
    el('p', { class: event.kept ? 'keep-status' : 'muted' }, event.kept
      ? 'Original files retained permanently in your Keep folder.'
      : 'Keep copies every available camera for this ' + (event.minutes ? 'whole drive' : 'event') + '. Your normal archive cleanup continues.'),
    el('div', { class: 'fields' },
      el('label', {}, 'Tags (comma-separated)', tags),
      el('label', {}, 'Notes', note)),
    el('div', { class: 'actions' }, save, keep),
    el('p', { class: 'muted archive-path' }, event.path));
}

async function showEvent(id) {
  const event = records.find(e => e.id === id);
  if (!event) { page('', 'Recording', empty('Recording unavailable', 'Refresh the library to see current recordings.')); return; }
  const routeAtStart = location.hash;
  page(kindOf(event) + ':loading', names[kindOf(event)],
    el('section', { class: 'cinema-viewer recording-loading', role: 'status' },
      el('span', { class: 'recording-spinner' }), 'Loading recording and camera previews…'));
  status('Loading recording and camera previews…');
  try {
    const files = await api('/api/events/' + id + '/videos');
    if (location.hash !== routeAtStart) return;
    const minutes = new Map();
    for (const file of files) {
      const match = file.name.match(/^(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2})-(.+)\.mp4$/i);
      if (!match) continue;
      if (!minutes.has(match[1])) minutes.set(match[1], { start: clipTime(match[1]), cameras: {} });
      minutes.get(match[1]).cameras[match[2]] = file;
    }
    const clips = [...minutes.values()].sort((a, b) => a.start.localeCompare(b.start));
    if (!clips.length) throw Error('This recording has no available video files. Refresh the archive.');
    const title = fmtDay(timeOf(event)) + ' · ' + spanOf(event);
    const kind = kindOf(event);
    if (event.encrypted) {
      page(kind + ':event', names[kind],
        el('div', { class: 'player-head' },
          el('a', { class: 'icon-btn', href: '#/' + kind, title: 'Back' }, icon('back')),
          el('h2', {}, title)),
        el('div', { class: 'notice' },
          el('span', { class: 'stat-icon' }, icon('lock')),
          el('div', {},
            el('h3', {}, 'Encrypted by your car'),
            el('p', {}, 'This recording cannot play directly in the browser. You can still download and retain the original files.'),
            el('div', { class: 'actions' },
              el('a', { class: 'btn btn-primary', href: 'https://dashcam.tesla.com', target: '_blank', rel: 'noopener' }, 'Open Tesla viewer', icon('external'))))),
        el('div', { class: 'section-head' }, el('h2', {}, 'Original files')),
        el('div', { class: 'minute-files' }, clips.map(c =>
          el('div', { class: 'minute-row' },
            el('span', { class: 't' }, fmtTime(carTime(c.start))),
            el('div', { class: 'file-chips' },
              Object.entries(c.cameras).map(([camera, file]) =>
                el('a', { href: mediaURL(file, true) }, icon('download'), CAMERA_NAMES[camera] || camera)))))));
    } else {
      player.open(kind + ':event', names[kind], clips, 0, title,
        [clips.length + ' min · ' + (event.source || 'local') + ' · ' + gb(event.size)], '#/' + kind, null);
    }
    ($('#viewer-details') || $('#view')).append(retentionPanel(event));
    status('');
    if (!event.encrypted) watchPlayerLoading();
  } catch (error) {
    if (location.hash !== routeAtStart) return;
    page(kindOf(event), 'Recording unavailable', empty('Could not load recording', error.message),
      el('a', { class: 'btn', href: '#/' + kindOf(event) }, 'Back to recordings'));
    status(error.message);
  }
}

function watchPlayerLoading() {
  const targets = player.cams.map(camera => ({ key: camera, video: player.videos[camera], spare: player.spares?.[camera], name: CAMERA_NAMES[camera] || camera }));
  if (player.gridProxyVideo) {
    targets.push({ key: 'grid', video: player.gridProxyVideo, spare: null, name: '6-camera grid' });
  }
  for (const { key, video: initialVideo, spare, name } of targets) {
    if (!initialVideo) continue;
    const box = initialVideo.parentElement;
    const label = el('span', { class: 'camera-loading', role: 'status' }, 'Loading camera…');
    box.append(label);
    let loadingTimer = null;
    function getVideo() {
      return key === 'grid' ? player.gridProxyVideo : player.videos[key];
    }
    function update() {
      const video = getVideo();
      if (!video) return;
      const loading = Boolean(video.getAttribute('src') || video.dataset?.hlsSrc) && !video.error && video.readyState < 2;
      box.classList.toggle('stream-error', !!video.error);
      label.textContent = video.error ? 'Camera file is incomplete or cannot be decoded.' : 'Loading ' + name + '…';
      const choice = $('#camera-rail').querySelector('[data-camera="' + key + '"]');
      if (loading) {
        if (!loadingTimer && !box.classList.contains('stream-loading')) {
          // Debounce transient readyState dips (chunk fetches / minute swaps) so
          // cameras don't flicker dark during normal playback.
          loadingTimer = setTimeout(() => {
            loadingTimer = null;
            const current = getVideo();
            if (!current || !(current.getAttribute('src') || current.dataset?.hlsSrc) || current.error || current.readyState >= 2) return;
            box.classList.add('stream-loading');
            choice?.classList.add('loading');
            choice?.setAttribute('aria-busy', 'true');
          }, 450);
        }
      } else {
        if (loadingTimer) { clearTimeout(loadingTimer); loadingTimer = null; }
        box.classList.remove('stream-loading');
        choice?.classList.remove('loading');
        choice?.setAttribute('aria-busy', 'false');
      }
    }
    for (const video of [initialVideo, spare].filter(Boolean))
      for (const event of ['loadstart', 'waiting', 'playing', 'loadeddata', 'canplay', 'error', 'emptied']) video.addEventListener(event, update);
    update();
  }
}

function showSources() {
  const groups = new Map();
  let grandTotal = 0;
  for (const event of records) {
    const key = event.source || 'local';
    const info = groups.get(key) || { count: 0, size: 0, kept: 0 };
    info.count++;
    info.size += event.size || 0;
    if (event.kept) info.kept++;
    grandTotal += event.size || 0;
    groups.set(key, info);
  }
  const cards = [...groups].sort((a, b) => b[1].size - a[1].size).map(([source, info]) => {
    const share = grandTotal ? Math.max(2, Math.round((info.size / grandTotal) * 100)) : 0;
    return el('div', { class: 'source-card' },
      el('div', { class: 'source-card-head' },
        el('strong', {}, source),
        el('span', { class: 'chip' }, gb(info.size))),
      el('div', { class: 'source-bar' }, el('span', { style: `width:${share}%` })),
      el('div', { class: 'source-card-meta' }, `${info.count} recordings · ${info.kept} kept · ${share}% of archive`));
  });

  page('sources', 'Sources',
    el('p', { class: 'muted' }, 'Local footage mounts and imported remote destinations discovered by Glovebox Library.'),
    cards.length ? el('section', { class: 'sources-grid' }, cards) : empty('No sources discovered yet', 'Configure FOOTAGE_PATH or the optional remote importer in your Compose stack.'),
    el('section', { class: 'panel' },
      el('h3', { style: 'margin:0 0 6px' }, 'Configuration'),
      el('p', { class: 'muted', style: 'margin:0' }, 'SMB/NFS mounts and rsync/rclone imports are configured in your Docker Compose project. All source volumes are mounted read-only.')));
}

function route() {
  if (busy) return;
  const path = location.hash.replace(/^#\/?/, '').split('/');
  status('');
  if (path[0] === 'event') { showEvent(path[1]); return; }
  if (path[0] === 'sources') { showSources(); return; }
  listPage = 0; showList(names[path[0]] ? path[0] : '');
}
window.addEventListener('hashchange', route);
window.addEventListener('beforeunload', event => { if (busy) { event.preventDefault(); event.returnValue = ''; } });
fetchEvents();
