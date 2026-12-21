"""Local organization, HLS playback, clip export, and durable retention for Glovebox dashcam libraries."""
import hashlib
from datetime import datetime, timedelta
from contextlib import contextmanager
from concurrent.futures import ThreadPoolExecutor
import http.client
import io
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import tempfile
import threading
import time
import zipfile
from urllib.parse import urlsplit, urlencode
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError

from flask import Flask, Response, abort, jsonify, render_template, request, send_file, stream_with_context
try:
    from playback_cache import ScrubCache, TelemetryWarmer, cached_telemetry
    from hls_cache import (
        HlsCache, detect_hw_encoder, export_clip,
        grid_cache_key, mp4_duration, profile_cache_key,
    )
except ModuleNotFoundError:
    from library.playback_cache import ScrubCache, TelemetryWarmer, cached_telemetry
    from library.hls_cache import (
        HlsCache, detect_hw_encoder, export_clip,
        grid_cache_key, mp4_duration, profile_cache_key,
    )

app = Flask(__name__, root_path=str(Path(__file__).resolve().parent))
app.config['MAX_CONTENT_LENGTH'] = 16384
SOURCES = Path(os.environ.get('SOURCES', '/sources')).resolve()
RETAINED = Path(os.environ.get('RETAINED', '/retained')).resolve()
DATA = Path(os.environ.get('DATA', '/data')).resolve()
SETTLE = int(os.environ.get('SETTLE_SECONDS', '120'))
# Recent minutes join one drive until the car stops recording this long.
DRIVE_GAP = int(os.environ.get('DRIVE_GAP_SECONDS', '300'))
CLIP = re.compile(r'^(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2})-(.+)\.mp4$', re.I)
KINDS = {'RecentClips', 'SavedClips', 'SentryClips', 'ArchivedClips'}
copy_lock = threading.Lock()
scan_lock = threading.Lock()
cache = {'at': 0, 'events': {}, 'scanning': False}
EVENT_ID = re.compile(r'^[0-9a-f]{64}$')
RECORDING_SERVER = os.environ.get('RECORDING_SERVER', '')
preview_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix='previews')
preview_lock = threading.Lock()
preview_jobs = {}
scrub_cache = ScrubCache()
telemetry_warmer = TelemetryWarmer()
hls_cache = HlsCache()
_upstream_local = threading.local()
CAMERA_NAME = re.compile(r'^[a-z0-9_]+$', re.I)
STAMP_RE = re.compile(r'^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$')


def _recording_request(target_path, headers):
    """Send a keep-alive HTTP GET to RECORDING_SERVER, reconnecting once on stale sockets."""
    parsed = urlsplit(RECORDING_SERVER)
    host = parsed.hostname or '127.0.0.1'
    port = parsed.port or (443 if parsed.scheme == 'https' else 80)
    conn_cls = http.client.HTTPSConnection if parsed.scheme == 'https' else http.client.HTTPConnection
    req_headers = {'Connection': 'keep-alive', **headers}
    for attempt in range(2):
        conn = getattr(_upstream_local, 'conn', None)
        if conn is None or getattr(_upstream_local, 'target', None) != (parsed.scheme, host, port):
            if conn is not None:
                try:
                    conn.close()
                except OSError:
                    pass
            conn = conn_cls(host, port, timeout=30)
            _upstream_local.conn = conn
            _upstream_local.target = (parsed.scheme, host, port)
        try:
            conn.request('GET', target_path, headers=req_headers)
            return conn, conn.getresponse()
        except (OSError, http.client.HTTPException):
            try:
                conn.close()
            except OSError:
                pass
            _upstream_local.conn = None
            if attempt == 1:
                raise


@contextmanager
def database():
    DATA.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DATA / 'library.sqlite', timeout=30)
    conn.row_factory = sqlite3.Row
    try:
        with conn:
            conn.execute('CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, tags TEXT, note TEXT)')
            yield conn
    finally:
        conn.close()


def inside(path, root):
    resolved = path.resolve()
    if not resolved.is_relative_to(root) or path.is_symlink():
        raise ValueError('Unsafe file path')
    return resolved


def scan_sources():
    events = {}
    # Do not follow symlink directories, and ignore in-progress transfer files.
    stack = [SOURCES]
    while stack:
        parent = stack.pop()
        try:
            with os.scandir(parent) as it:
                entries = list(it)
        except OSError:
            continue
        relative = parent.relative_to(SOURCES)
        parts = relative.parts
        kind_index = next((i for i, p in enumerate(parts) if p in KINDS), None)
        kind = parts[kind_index] if kind_index is not None else None
        for entry in entries:
            name = entry.name
            try:
                if entry.is_symlink():
                    continue
                if entry.is_dir(follow_symlinks=False):
                    if not name.startswith('.') and name.casefold() != 'encryptedclips':
                        stack.append(Path(entry.path))
                    continue
                if kind is None:
                    continue
                match = CLIP.fullmatch(name)
                if not match:
                    continue
                size = entry.stat(follow_symlinks=False).st_size
            except OSError:
                continue
            path = Path(entry.path)
            # Recent driving is retained as a minute across all available cameras.
            # Saved/Sentry retain the complete event directory.
            event_parts = parts[:kind_index + 2] if kind in {'SavedClips', 'SentryClips'} else parts
            event_path = Path(*event_parts).as_posix()
            key = event_path if len(parts) > kind_index + 1 and kind in {'SavedClips', 'SentryClips'} else relative.as_posix() + '/' + match[1]
            event_id = hashlib.sha256(key.encode()).hexdigest()
            event = events.setdefault(event_id, {
                'id': event_id, 'path': key, 'kind': kind,
                'date': event_parts[-1] if kind in {'SavedClips', 'SentryClips'} and len(event_parts) > kind_index + 1 else match[1],
                'source': '/'.join(parts[:kind_index]), 'size': 0,
                'kept': False, '_files': [], '_videos': [],
            })
            event['size'] += size
            event['_videos'].append(path)
    for event in events.values():
        videos = sorted(event['_videos'])
        sidecars = set()
        for parent in {v.parent for v in videos}:
            try:
                sidecars.update(p for p in parent.iterdir()
                                if p.suffix.lower() in {'.json', '.jpg', '.jpeg', '.png'} and p.is_file() and not p.is_symlink())
            except OSError:
                pass  # A source cleanup/upload can race discovery.
        event['encrypted'] = 'EncryptedClips' in videos[0].parts
        try:
            with videos[0].open('rb') as handle:
                event['encrypted'] = handle.read(8)[4:8] != b'ftyp'
        except OSError:
            pass
        event['_videos'] = videos
        event['_files'] = sorted(set(videos) | sidecars)
    return group_drives({key: event for key, event in events.items() if not event['encrypted']})


def minute_start(event):
    try:
        return datetime.strptime(event['date'], '%Y-%m-%d_%H-%M-%S')
    except ValueError:
        return None


def saved_minutes(event):
    """A Saved event's camera files, one entry per recorded minute."""
    minutes = {}
    for video in event['_videos']:
        stamp = CLIP.fullmatch(video.name)[1]
        minute = minutes.setdefault(stamp, {'date': stamp, 'path': event['path'] + '/' + stamp,
                                            'saved': True, 'size': 0, '_videos': [], '_files': []})
        minute['_videos'].append(video)
        minute['_files'].append(video)
        try:
            minute['size'] += video.stat().st_size
        except OSError:
            pass
    return list(minutes.values())


def group_drives(events):
    """Join the car's one-minute Recent/Archived clips into drives.

    A minute starting DRIVE_GAP or more after the previous one ended begins a
    new drive. Saving a clip moves the last minutes of a drive out of
    RecentClips into the Saved event, so drives take those minutes back in;
    the Saved event is still listed by itself too. Sentry events are parked
    recordings, not driving."""
    grouped, runs = {}, {}
    for key, event in events.items():
        if event['kind'] in {'SavedClips', 'SentryClips'} or minute_start(event) is None:
            grouped[key] = event
            if event['kind'] == 'SavedClips':
                runs.setdefault(event['source'], []).extend(m for m in saved_minutes(event) if minute_start(m))
        else:
            runs.setdefault(event['source'], []).append(event)
    for minutes in runs.values():
        minutes.sort(key=lambda e: e['date'])
        drives, end = [], None
        for minute in minutes:
            start = minute_start(minute)
            if end is None or start - end >= timedelta(seconds=DRIVE_GAP):
                drives.append([])
            drives[-1].append(minute)
            end = max(end or start, start + timedelta(seconds=60))
        for drive in drives:
            recorded = [m for m in drive if not m.get('saved')]
            if not recorded:
                continue  # only Saved footage: that is the Saved event itself
            # Named after its first RecentClips minute, so the drive keeps its
            # notes when Saved minutes are added in front; once that minute is
            # pruned the remainder is a new drive.
            drive_id = hashlib.sha256(('drive:' + recorded[0]['path']).encode()).hexdigest()
            grouped[drive_id] = {
                **recorded[0], 'id': drive_id, 'date': drive[0]['date'], 'end': drive[-1]['date'],
                'minutes': len({m['date'] for m in drive}),
                'size': sum(m['size'] for m in drive),
                '_videos': sorted({v for m in drive for v in m['_videos']}),
                '_files': sorted({f for m in drive for f in m['_files']}),
            }
    return grouped


def rescan():
    try:
        events = scan_sources()
    except OSError:
        app.logger.exception('Archive scan failed')
        events = None
    with scan_lock:
        if events is not None:
            cache.update(events=events, at=time.monotonic())
        cache['scanning'] = False


def scanned(refresh=False, nonblocking=False):
    """Discovered source events. After the first scan a stale cache refreshes
    in the background, so video requests never wait on a walk of the archive."""
    with scan_lock:
        if nonblocking and not app.config.get('TESTING'):
            if (refresh or not cache['at'] or time.monotonic() - cache['at'] > 60) and not cache['scanning']:
                cache['scanning'] = True
                threading.Thread(target=rescan, daemon=True).start()
            return cache['events']
        if refresh or not cache['at']:
            cache.update(events=scan_sources(), at=time.monotonic())
        elif time.monotonic() - cache['at'] > 60 and not cache['scanning']:
            cache['scanning'] = True
            threading.Thread(target=rescan, daemon=True).start()
        return cache['events']


def start_background_scan():
    with scan_lock:
        if not cache['at'] and not cache['scanning'] and SOURCES.is_dir():
            cache['scanning'] = True
            threading.Thread(target=rescan, daemon=True).start()


def kept_event(manifest):
    # A completed bundle, including its manifest, is the authority for Keep.
    # Kept footage remains browsable when its source disappears or is pruned.
    try:
        saved = json.loads(manifest.read_text())
        if saved.get('encrypted') or any('encryptedclips' in Path(p).as_posix().casefold().split('/') for p in saved.get('files', [])):
            return None
        if saved['id'] != manifest.parent.name:
            return None
        files = [inside(manifest.parent / 'footage' / p, RETAINED) for p in saved['files']]
        saved.pop('files')
        if not all(p.is_file() for p in files):
            return None
        saved.update(kept=True, _files=files, _videos=sorted(p for p in files if p.suffix.lower() == '.mp4'))
        return saved
    except (OSError, ValueError, KeyError, TypeError):
        app.logger.warning('Unreadable retained manifest: %s', manifest.parent.name)
        return None


def find_event(event_id):
    """One event, without notes: cheap enough for every range request."""
    if not EVENT_ID.fullmatch(event_id):
        return None
    manifest = RETAINED / event_id / 'manifest.json'
    if manifest.is_file() and (saved := kept_event(manifest)):
        return saved
    return scanned().get(event_id)


def catalog(refresh=False, nonblocking=False):
    events = {key: dict(value) for key, value in scanned(refresh, nonblocking=nonblocking).items()}
    for manifest in RETAINED.glob('*/manifest.json'):
        if saved := kept_event(manifest):
            events[saved['id']] = saved
    with database() as conn:
        notes = {row['id']: dict(row) for row in conn.execute('SELECT * FROM notes')}
    for key, event in events.items():
        event.update(tags=notes.get(key, {}).get('tags', ''), note=notes.get(key, {}).get('note', ''))
    return events


def retain(event):
    with copy_lock:
        destination = RETAINED / event['id']
        if destination.exists():
            if catalog().get(event['id'], {}).get('kept'):
                return  # Another request completed while this one waited.
            raise ValueError('An incomplete retained bundle already exists. Check retained storage before retrying.')
        files = event['_files']
        stats = {p: (p.stat().st_size, p.stat().st_mtime_ns) for p in files}
        if any(time.time() - p.stat().st_mtime < SETTLE for p in files):
            raise ValueError('This recording is still settling after upload. Try again in two minutes.')
        RETAINED.mkdir(parents=True, exist_ok=True)
        incoming = RETAINED / '.incoming'
        incoming.mkdir(exist_ok=True)
        staging = Path(tempfile.mkdtemp(prefix=event['id'][:12] + '-', dir=incoming))
        try:
            copied, checksums = [], {}
            for source in files:
                inside(source, SOURCES)
                relative = source.relative_to(SOURCES).as_posix()
                target = staging / 'footage' / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                digest = hashlib.sha256()
                with source.open('rb') as src, target.open('xb') as dst:
                    while block := src.read(1024 * 1024):
                        digest.update(block)
                        dst.write(block)
                    dst.flush()
                    os.fsync(dst.fileno())
                if (source.stat().st_size, source.stat().st_mtime_ns) != stats[source] or target.stat().st_size != stats[source][0]:
                    raise ValueError('An upload changed during retention. Retry when the upload finishes.')
                copied.append(relative)
                checksums[relative] = digest.hexdigest()
            current = scan_sources().get(event['id'])
            if current is None or current['_files'] != files:
                raise ValueError('The recording changed during retention. Retry when the upload finishes.')
            if any((p.stat().st_size, p.stat().st_mtime_ns) != stats[p] for p in files):
                raise ValueError('The recording changed during retention. Please retry.')
            manifest = {k: v for k, v in event.items() if not k.startswith('_') and k not in {'tags', 'note'}}
            manifest.update(files=copied, sha256=checksums, retained_at=time.time())
            with (staging / 'manifest.json').open('x') as handle:
                json.dump(manifest, handle)
                handle.flush()
                os.fsync(handle.fileno())
            # Atomic publication: incomplete copies never appear as kept.
            os.replace(staging, destination)
        finally:
            if staging.exists():
                shutil.rmtree(staging)


@app.before_request
def same_origin():
    if request.method == 'POST':
        origin = request.headers.get('Origin')
        if request.headers.get('Sec-Fetch-Site') == 'cross-site' or (origin and urlsplit(origin).netloc != request.host):
            abort(403)
        if not request.is_json:
            abort(415)


@app.get('/health')
def health():
    with database() as conn:
        conn.execute('SELECT 1')
    if RECORDING_SERVER:
        try:
            with urlopen(RECORDING_SERVER + '/health', timeout=3) as response:
                response.read()
        except (OSError, URLError):
            return jsonify(status='recording helper unavailable'), 503
    return jsonify(status='ok', hw_encoder=detect_hw_encoder())


@app.get('/')
def home():
    return render_template('index.html')


def _warm_after_events(records_snapshot):
    """Queue telemetry and scrub sprite warming off the request thread."""
    ordered = sorted(records_snapshot.values(), key=lambda event: event['date'], reverse=True)
    if RECORDING_SERVER:
        paths = []
        for event in ordered[:8]:
            candidates = event['_videos']
            if not candidates:
                continue
            path = next((p for p in candidates if p.name.endswith('-front.mp4')), candidates[0])
            try:
                paths.append(inside(path, RETAINED if event['kept'] else SOURCES))
            except (OSError, ValueError):
                continue
        server = RECORDING_SERVER
        telemetry_warmer.enqueue(paths, DATA / 'telemetry', lambda path: fetch_telemetry(path, server))
    scrub_cache.warm([path for event in ordered for path in event_videos(event)], DATA / 'scrub')


@app.get('/api/events')
def events():
    refresh_flag = request.args.get('refresh') == '1'
    nonblocking = request.args.get('async') == '1'
    records = catalog(refresh_flag, nonblocking=nonblocking)
    if RECORDING_SERVER or records:
        if nonblocking:
            threading.Thread(target=_warm_after_events, args=(dict(records),), daemon=True).start()
        else:
            _warm_after_events(records)
    payload = sorted(({k: v for k, v in e.items() if not k.startswith('_')}
                      for e in records.values()), key=lambda e: e['date'], reverse=True)
    resp = jsonify(payload)
    resp.headers['X-Library-Scanning'] = '1' if cache.get('scanning') else '0'
    return resp


@app.get('/api/events/<event_id>/videos')
def videos(event_id):
    event = find_event(event_id)
    if event is None:
        abort(404)
    scrub_cache.warm(event_videos(event), DATA / 'scrub', first=True)
    descriptors = []
    for index, path in enumerate(event['_videos']):
        stat = path.stat()
        descriptors.append({'name': path.name, 'url': f'/media/{event_id}/{index}', 'snapshot': event_id,
                            'path': str(index), 'size': stat.st_size,
                            'duration': round(mp4_duration(path), 3),
                            'revision': f'{stat.st_size}-{stat.st_mtime_ns}'})
    return jsonify(descriptors)


def event_videos(event):
    if event.get('encrypted'):
        return []
    paths = []
    for path in event['_videos']:
        try:
            paths.append(inside(path, RETAINED if event['kept'] else SOURCES))
        except (OSError, ValueError):
            continue
    return paths


def recording_file(event_id, index):
    event = find_event(event_id)
    if event is None or index < 0 or index >= len(event['_videos']):
        abort(404)
    try:
        return inside(event['_videos'][index], RETAINED if event['kept'] else SOURCES)
    except (OSError, ValueError):
        abort(404)


@app.get('/api/telemetry/<event_id>/<int:index>')
def telemetry(event_id, index):
    path = recording_file(event_id, index)
    if not RECORDING_SERVER:
        return jsonify(samples=[], duration=0)
    try:
        value = cached_telemetry(path, DATA / 'telemetry', lambda: fetch_telemetry(path, RECORDING_SERVER))
        return Response(json.dumps(value), mimetype='application/json', headers={'Cache-Control': 'private, max-age=3600'})
    except HTTPError as exc:
        return jsonify(error='No readable recorded telemetry'), exc.code
    except (OSError, URLError, ValueError):
        return jsonify(error='Recorded telemetry is temporarily unavailable'), 503


def fetch_telemetry(path, server):
    with urlopen(server + '/telemetry?' + urlencode({'path': str(path)}), timeout=35) as result:
        return json.loads(result.read())


@app.get('/api/scrub/<event_id>/<int:index>')
def scrub(event_id, index):
    path = recording_file(event_id, index)
    try:
        state = scrub_cache.status(path, DATA / 'scrub', retry=request.args.get('retry') == '1')
    except OSError:
        state = {'state': 'unavailable'}
    if state['state'] == 'ready':
        state = dict(state, url=f'/api/scrub/{event_id}/{index}/image')
    cache_control = 'private, max-age=3600' if state['state'] == 'ready' and request.args.get('v') else 'private, no-cache'
    return jsonify(state), 202 if state['state'] in {'queued', 'loading'} else 200, {'Cache-Control': cache_control}


@app.get('/api/scrub/<event_id>/<int:index>/image')
def scrub_image(event_id, index):
    path = recording_file(event_id, index)
    try:
        image = scrub_cache.image(path, DATA / 'scrub')
    except OSError:
        abort(404)
    if image is None:
        abort(404)
    response = send_file(image, conditional=True, mimetype='image/jpeg')
    response.headers['Cache-Control'] = 'private, max-age=31536000, immutable' if request.args.get('v') else 'private, no-cache'
    return response


def _hls_quality(value):
    return 'mobile' if value == 'mobile' else 'original'


def _grid_quality(value):
    return 'grid-hd' if value == 'hd' else 'grid-mobile'


def _event_minutes(event):
    root = RETAINED if event['kept'] else SOURCES
    minutes = {}
    for index, path in enumerate(event['_videos']):
        match = CLIP.fullmatch(path.name)
        if not match:
            continue
        try:
            resolved = inside(path, root)
        except (OSError, ValueError):
            continue
        minutes.setdefault(match[1], {})[match[2]] = (index, resolved)
    return minutes


def _emit_hls_entries(lines, map_uri, seg_uri, duration, ranges, target_duration_ref):
    lines.append(f'#EXT-X-MAP:URI="{map_uri}"')
    if ranges:
        for r in ranges:
            d = float(r['duration'])
            if d > target_duration_ref[0]:
                target_duration_ref[0] = d
            lines.append(f'#EXTINF:{d:.3f},')
            lines.append(f'#EXT-X-BYTERANGE:{int(r["length"])}@{int(r["offset"])}')
            lines.append(seg_uri)
    else:
        if duration > target_duration_ref[0]:
            target_duration_ref[0] = duration
        lines.append(f'#EXTINF:{duration:.3f},')
        lines.append(seg_uri)


@app.get('/api/hls/<event_id>/<camera>/index.m3u8')
def hls_playlist(event_id, camera):
    if not CAMERA_NAME.fullmatch(camera):
        abort(404)
    event = find_event(event_id)
    if event is None:
        abort(404)
    quality = _hls_quality(request.args.get('quality'))
    root = RETAINED if event['kept'] else SOURCES
    entries = []
    for index, path in enumerate(event['_videos']):
        match = CLIP.fullmatch(path.name)
        if not match or match[2] != camera:
            continue
        try:
            resolved = inside(path, root)
            stat = resolved.stat()
        except (OSError, ValueError):
            continue
        dur = mp4_duration(resolved)
        rev = f'{stat.st_size}-{stat.st_mtime_ns}'
        entries.append((index, resolved, dur, rev))
    if not entries:
        abort(404)
    hls_dir = DATA / 'hls'
    # For original lossless mode, remux minute 0 inline (~0.3s) if uncached so
    # even the very first view gets 4s #EXT-X-BYTERANGE seeking right away, and
    # warm the next couple of minutes in the background. Avoid queuing mobile
    # transcodes until minute 0 has finished so CPU isn't split on first play.
    if quality == 'original':
        try:
            hls_cache.ensure_segment(entries[0][1], hls_dir, profile='original')
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
        for _, warm_path, _, _ in entries[1:3]:
            hls_cache.warm_segment(warm_path, hls_dir, profile='original')
    body = []
    max_dur = [1.0]
    q_param = f'&quality={quality}' if quality != 'original' else ''
    for pos, (index, resolved, dur, rev) in enumerate(entries):
        if pos > 0:
            body.append('#EXT-X-DISCONTINUITY')
        key = profile_cache_key(resolved, quality)
        ranges = hls_cache.cached_ranges(key, hls_dir)
        map_uri = f'/api/hls/{event_id}/{index}/init.mp4?v={rev}{q_param}'
        seg_uri = f'/api/hls/{event_id}/{index}/seg.m4s?v={rev}{q_param}'
        _emit_hls_entries(body, map_uri, seg_uri, dur, ranges, max_dur)
    target_duration = max(1, int(max_dur[0]) + 1)
    header = [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        f'#EXT-X-TARGETDURATION:{target_duration}',
        '#EXT-X-MEDIA-SEQUENCE:0',
        '#EXT-X-PLAYLIST-TYPE:VOD',
    ]
    return Response('\n'.join(header + body + ['#EXT-X-ENDLIST']) + '\n',
                    mimetype='application/vnd.apple.mpegurl',
                    headers={'Cache-Control': 'private, no-cache'})


@app.get('/api/hls/<event_id>/<int:index>/<any("init.mp4", "seg.m4s"):part>')
def hls_segment(event_id, index, part):
    event = find_event(event_id)
    if event is None or index < 0 or index >= len(event['_videos']):
        abort(404)
    root = RETAINED if event['kept'] else SOURCES
    try:
        path = inside(event['_videos'][index], root)
    except (OSError, ValueError):
        abort(404)
    quality = _hls_quality(request.args.get('quality'))
    hls_dir = DATA / 'hls'
    try:
        init_path, seg_path = hls_cache.ensure_segment(path, hls_dir, profile=quality)
    except (OSError, ValueError, subprocess.SubprocessError):
        abort(503)
    # Warm the next minute(s) of the same camera in the background.
    if part == 'seg.m4s':
        match = CLIP.fullmatch(path.name)
        if match:
            cam = match[2]
            warm_limit = 2 if quality == 'original' else 1
            warmed = 0
            for next_path in event['_videos'][index + 1:]:
                nm = CLIP.fullmatch(next_path.name)
                if nm and nm[2] == cam:
                    try:
                        hls_cache.warm_segment(inside(next_path, root), hls_dir, profile=quality)
                    except (OSError, ValueError):
                        pass
                    warmed += 1
                    if warmed >= warm_limit:
                        break
    target = init_path if part == 'init.mp4' else seg_path
    mime = 'video/mp4' if part == 'init.mp4' else 'video/iso.segment'
    response = send_file(target, conditional=True, mimetype=mime)
    response.headers['Cache-Control'] = 'private, max-age=31536000, immutable' if request.args.get('v') else 'private, no-cache'
    return response


@app.get('/api/hls-grid/<event_id>/index.m3u8')
def hls_grid_playlist(event_id):
    event = find_event(event_id)
    if event is None:
        abort(404)
    quality_arg = 'hd' if request.args.get('quality') == 'hd' else 'mobile'
    profile = _grid_quality(quality_arg)
    minutes = _event_minutes(event)
    if not minutes:
        abort(404)
    stamps = sorted(minutes)
    hls_dir = DATA / 'hls'
    body = []
    max_dur = [1.0]
    for pos, stamp in enumerate(stamps):
        cams = {cam: info[1] for cam, info in minutes[stamp].items()}
        sample = cams.get('front') or next(iter(cams.values()))
        dur = mp4_duration(sample)
        key = grid_cache_key(cams, profile)
        ranges = hls_cache.cached_ranges(key, hls_dir)
        if pos > 0:
            body.append('#EXT-X-DISCONTINUITY')
        map_uri = f'/api/hls-grid/{event_id}/{stamp}/init.mp4?quality={quality_arg}&v={key[:16]}'
        seg_uri = f'/api/hls-grid/{event_id}/{stamp}/seg.m4s?quality={quality_arg}&v={key[:16]}'
        _emit_hls_entries(body, map_uri, seg_uri, dur, ranges, max_dur)
    # Warm minute 1 only if minute 0 is already cached, avoiding CPU contention
    # between two 6-camera decodes on initial playback.
    if len(stamps) > 1:
        first_cams = {cam: info[1] for cam, info in minutes[stamps[0]].items()}
        if hls_cache.is_cached(grid_cache_key(first_cams, profile), hls_dir):
            next_cams = {cam: info[1] for cam, info in minutes[stamps[1]].items()}
            hls_cache.warm_grid_segment(next_cams, hls_dir, profile=profile)
    target_duration = max(1, int(max_dur[0]) + 1)
    header = [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        f'#EXT-X-TARGETDURATION:{target_duration}',
        '#EXT-X-MEDIA-SEQUENCE:0',
        '#EXT-X-PLAYLIST-TYPE:VOD',
    ]
    return Response('\n'.join(header + body + ['#EXT-X-ENDLIST']) + '\n',
                    mimetype='application/vnd.apple.mpegurl',
                    headers={'Cache-Control': 'private, no-cache'})


@app.get('/api/hls-grid/<event_id>/<stamp>/<any("init.mp4", "seg.m4s"):part>')
def hls_grid_segment(event_id, stamp, part):
    if not STAMP_RE.fullmatch(stamp):
        abort(404)
    event = find_event(event_id)
    if event is None:
        abort(404)
    minutes = _event_minutes(event)
    if stamp not in minutes:
        abort(404)
    quality_arg = 'hd' if request.args.get('quality') == 'hd' else 'mobile'
    profile = _grid_quality(quality_arg)
    cams = {cam: info[1] for cam, info in minutes[stamp].items()}
    hls_dir = DATA / 'hls'
    try:
        init_path, seg_path, _ = hls_cache.ensure_grid_segment(cams, hls_dir, profile=profile)
    except (OSError, ValueError, subprocess.SubprocessError):
        abort(503)
    if part == 'seg.m4s':
        stamps = sorted(minutes)
        pos = stamps.index(stamp)
        if pos + 1 < len(stamps):
            next_cams = {cam: info[1] for cam, info in minutes[stamps[pos + 1]].items()}
            hls_cache.warm_grid_segment(next_cams, hls_dir, profile=profile)
    target = init_path if part == 'init.mp4' else seg_path
    mime = 'video/mp4' if part == 'init.mp4' else 'video/iso.segment'
    response = send_file(target, conditional=True, mimetype=mime)
    response.headers['Cache-Control'] = 'private, max-age=31536000, immutable' if request.args.get('v') else 'private, no-cache'
    return response


@app.get('/api/events/<event_id>/export')
def export_event_clip(event_id):
    event = find_event(event_id)
    if event is None:
        abort(404)
    camera = request.args.get('camera', 'front')
    if camera != 'grid' and not CAMERA_NAME.fullmatch(camera):
        abort(400)
    include_hud = request.args.get('hud', '1') != '0'
    unit = 'kmh' if request.args.get('unit') == 'kmh' else 'mph'
    try:
        start_sec = float(request.args.get('start', '0'))
        end_sec = float(request.args.get('end', '30'))
    except ValueError:
        abort(400)
    if not (start_sec >= 0 and end_sec > start_sec and end_sec - start_sec <= 600):
        return jsonify(error='Clip length must be between 0.5 seconds and 10 minutes.'), 400
    root = RETAINED if event['kept'] else SOURCES
    minutes = {}
    for path in event['_videos']:
        match = CLIP.fullmatch(path.name)
        if not match:
            continue
        try:
            resolved = inside(path, root)
        except (OSError, ValueError):
            continue
        minutes.setdefault(match[1], {})[match[2]] = resolved
    segments = []
    cursor = 0.0
    for stamp in sorted(minutes):
        cams = minutes[stamp]
        if camera == 'grid':
            sample = cams.get('front') or next(iter(cams.values()))
            dur = mp4_duration(sample)
            segments.append({'stamp': stamp, 'offset': cursor, 'duration': dur, 'cameras': cams})
        elif camera in cams:
            dur = mp4_duration(cams[camera])
            segments.append({'stamp': stamp, 'offset': cursor, 'duration': dur, 'cameras': {camera: cams[camera]}})
        else:
            sample = cams.get('front') or next(iter(cams.values()))
            dur = mp4_duration(sample)
            segments.append({'stamp': stamp, 'offset': cursor, 'duration': dur, 'cameras': {}})
        cursor += dur
    if not segments:
        abort(404)
    # Collect and merge vehicle telemetry samples across spanned minutes
    telemetry_samples = []
    start_dt = None
    for seg in segments:
        seg_end = seg['offset'] + seg['duration']
        if seg_end <= start_sec or seg['offset'] >= end_sec:
            continue
        if start_dt is None:
            try:
                base = datetime.strptime(seg['stamp'], '%Y-%m-%d_%H-%M-%S')
                start_dt = base + timedelta(seconds=max(0.0, start_sec - seg['offset']))
            except ValueError:
                pass
        if include_hud and RECORDING_SERVER:
            telem_path = seg['cameras'].get('front') or next(iter(seg['cameras'].values()), None)
            if telem_path is not None:
                try:
                    data = cached_telemetry(telem_path, DATA / 'telemetry', lambda p=telem_path: fetch_telemetry(p, RECORDING_SERVER))
                    for s in data.get('samples', []):
                        t = seg['offset'] + float(s.get('time', 0)) - start_sec
                        if -2.0 <= t <= (end_sec - start_sec) + 2.0:
                            telemetry_samples.append({**s, 'time': t})
                except (OSError, URLError, ValueError, HTTPError):
                    pass
    telemetry_samples.sort(key=lambda s: s['time'])
    cam_labels = {
        'front': 'FRONT CAMERA', 'back': 'REAR CAMERA',
        'left_repeater': 'LEFT REPEATER', 'right_repeater': 'RIGHT REPEATER',
        'left_pillar': 'LEFT PILLAR', 'right_pillar': 'RIGHT PILLAR',
    }
    cam_label = cam_labels.get(camera, camera.replace('_', ' ').upper())
    export_dir = DATA / 'exports'
    export_dir.mkdir(parents=True, exist_ok=True)
    fd, temp_name = tempfile.mkstemp(dir=export_dir, suffix='.mp4')
    os.close(fd)
    output_path = Path(temp_name)
    try:
        export_clip(
            segments, start_sec, end_sec, output_path,
            grid=(camera == 'grid'),
            telemetry_samples=telemetry_samples,
            start_dt=start_dt,
            cam_label=cam_label,
            unit=unit,
            include_hud=include_hud,
        )
    except ValueError as exc:
        output_path.unlink(missing_ok=True)
        return jsonify(error=str(exc)), 400
    except (OSError, subprocess.SubprocessError):
        output_path.unlink(missing_ok=True)
        app.logger.exception('Clip export failed')
        return jsonify(error='Could not export clip. Try a shorter range or another camera.'), 500
    safe_date = re.sub(r'[^0-9A-Za-z_-]+', '-', event.get('date', 'clip'))
    filename = f'glovebox-{safe_date}-{camera}-clip.mp4'
    file_size = output_path.stat().st_size
    def stream_and_cleanup():
        try:
            with output_path.open('rb') as handle:
                while chunk := handle.read(256 * 1024):
                    yield chunk
        finally:
            output_path.unlink(missing_ok=True)
    return Response(
        stream_with_context(stream_and_cleanup()),
        mimetype='video/mp4',
        headers={
            'Content-Disposition': f'attachment; filename="{filename}"',
            'Content-Length': str(file_size),
            'Cache-Control': 'private, no-store',
        }
    )


@app.get('/media/<event_id>/<int:index>')
def media(event_id, index):
    path = recording_file(event_id, index)
    if request.args.get('download') == '1' or not RECORDING_SERVER:
        return send_file(path, conditional=True, as_attachment=request.args.get('download') == '1')
    headers = {key: request.headers[key] for key in ['Range', 'If-Range'] if key in request.headers}
    target_path = '/media?' + urlencode({'path': str(path)})
    try:
        conn, upstream = _recording_request(target_path, headers)
    except (OSError, http.client.HTTPException):
        abort(503)
    if upstream.status >= 400:
        body = upstream.read()
        resp_headers = {key: value for key, value in upstream.getheaders() if key.lower() in {'content-range', 'accept-ranges', 'content-type'}}
        return Response(body, status=upstream.status, headers=resp_headers)
    status = upstream.status
    allowed = {'content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'cache-control'}
    resp_headers = {key: value for key, value in upstream.getheaders() if key.lower() in allowed}
    def chunks():
        completed = False
        try:
            while block := upstream.read(256 * 1024):
                yield block
            completed = True
        finally:
            if not completed:
                # Client aborted mid-stream: close socket so unread bytes don't corrupt keep-alive.
                try:
                    conn.close()
                except OSError:
                    pass
                if getattr(_upstream_local, 'conn', None) is conn:
                    _upstream_local.conn = None
    return Response(stream_with_context(chunks()), status=status, headers=resp_headers)


def preview_file(event, regenerate=False):
    fronts = [p for p in event['_videos'] if p.name.endswith('-front.mp4')] or event['_videos']
    video = fronts[len(fronts) // 2]  # mid-drive rather than the parked start
    inside(video, RETAINED if event['kept'] else SOURCES)
    stat = video.stat()
    key = hashlib.sha256(f'{video}:{stat.st_size}:{stat.st_mtime_ns}'.encode()).hexdigest()
    target = DATA / 'previews' / (key + '.jpg')
    if target.is_file() or regenerate:
        return target, video
    for sidecar in event['_files']:
        if sidecar.suffix.lower() not in {'.jpg', '.jpeg', '.png'}:
            continue
        inside(sidecar, RETAINED if event['kept'] else SOURCES)
        try:
            with sidecar.open('rb') as image:
                magic = image.read(8)
            if magic.startswith(b'\xff\xd8') or magic == b'\x89PNG\r\n\x1a\n':
                return sidecar, None
        except OSError:
            continue
    return target, video


def generate_preview(video, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = target.with_suffix('.pending.jpg')
    try:
        for offset in ['2', '0']:
            result = subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin',
                                     '-ss', offset, '-i', str(video), '-frames:v', '1', '-vf', 'scale=480:-2',
                                     '-threads', '1', '-q:v', '4', '-y', str(temporary)],
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=25)
            if result.returncode == 0 and temporary.is_file() and temporary.stat().st_size > 0:
                os.replace(temporary, target)
                return True
        return False
    except (OSError, subprocess.TimeoutExpired):
        return False
    finally:
        temporary.unlink(missing_ok=True)


@app.get('/api/events/<event_id>/preview')
def preview(event_id):
    event = find_event(event_id)
    if event is None:
        abort(404)
    try:
        target, video = preview_file(event, regenerate=request.args.get('retry') == '1')
    except OSError:
        return jsonify(state='unavailable')
    if target.is_file():
        return jsonify(state='ready', url=f'/api/events/{event_id}/thumbnail')
    with preview_lock:
        # Discard finished jobs from other pages; image files are the durable cache.
        for key, job in list(preview_jobs.items()):
            if key != str(target) and job.done():
                del preview_jobs[key]
        job = preview_jobs.get(str(target))
        if job and job.done() and request.args.get('retry') == '1':
            del preview_jobs[str(target)]
            job = None
        if job is None:
            if len(preview_jobs) >= 64:
                return jsonify(state='queued')
            job = preview_jobs[str(target)] = preview_pool.submit(generate_preview, video, target)
        if job.done():
            if target.is_file():
                return jsonify(state='ready', url=f'/api/events/{event_id}/thumbnail')
            return jsonify(state='unavailable')
        return jsonify(state='loading' if job.running() else 'queued')


@app.get('/api/events/<event_id>/thumbnail')
def thumbnail(event_id):
    event = find_event(event_id)
    if event is None:
        abort(404)
    path, _ = preview_file(event)
    if not path.is_file():
        abort(404)
    return send_file(path, conditional=True)


@app.get('/source.zip')
def source():
    # Corresponding source for the adapted GPL Glovebox viewer; no state/secrets.
    output = io.BytesIO()
    root = Path(__file__).parent
    with zipfile.ZipFile(output, 'w', zipfile.ZIP_DEFLATED) as archive:
        for name in ['app.py', 'playback_cache.py', 'hls_cache.py', 'start.py', 'entrypoint.sh', 'Dockerfile', 'requirements.txt', 'LICENSE', 'NOTICE.md', 'VIEWER.md']:
            archive.write(root / name, name)
        for folder in ['static', 'templates', 'recording']:
            for path in (root / folder).rglob('*'):
                if path.is_file():
                    archive.write(path, path.relative_to(root).as_posix())
    output.seek(0)
    return send_file(output, as_attachment=True, download_name='glovebox-library-source.zip')


@app.post('/api/events/<event_id>')
def update(event_id):
    event = catalog().get(event_id)
    if event is None:
        abort(404)
    body = request.get_json()
    if not isinstance(body, dict):
        abort(400)
    tags, note = body.get('tags', ''), body.get('note', '')
    if not isinstance(tags, str) or not isinstance(note, str) or len(tags) > 500 or len(note) > 8000:
        abort(400)
    # Save notes even if a subsequent copy cannot complete.
    with database() as conn:
        conn.execute('INSERT INTO notes VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET tags=excluded.tags, note=excluded.note',
                     (event_id, tags, note))
    if body.get('keep') is True and not event['kept']:
        try:
            retain(event)
        except ValueError as exc:
            return jsonify(error=str(exc)), 409
        except OSError:
            app.logger.exception('Retention copy failed')
            return jsonify(error='Copy failed; recording is not marked kept. Check free space, permissions and source availability.'), 409
    return jsonify(status='ok', hw_encoder=detect_hw_encoder())


if RECORDING_SERVER and not app.config.get('TESTING'):
    start_background_scan()
