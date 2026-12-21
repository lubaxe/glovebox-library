"""Persistent, source-versioned caches for playback derivatives."""
from collections import OrderedDict
from concurrent.futures import Future, ThreadPoolExecutor
import hashlib
import json
import math
import os
from pathlib import Path
import re
import subprocess
import tempfile
import threading


VERSION = 'playback-v1'
MAX_JOBS = 64
MAX_DURATION = 120
WIDTH, HEIGHT, COLUMNS, INTERVAL = 240, 136, 10, 0.5
telemetry_locks = [threading.Lock() for _ in range(32)]
telemetry_slots = threading.BoundedSemaphore(4)


def source_key(path):
    resolved = path.resolve(strict=True)
    stat = resolved.stat()
    return hashlib.sha256(json.dumps([VERSION, str(resolved), stat.st_size,
                                      stat.st_mtime_ns]).encode()).hexdigest()


def read_json(path):
    try:
        return json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None


def atomic_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, name = tempfile.mkstemp(dir=path.parent, suffix='.pending')
    temporary = Path(name)
    try:
        with os.fdopen(descriptor, 'w', encoding='utf-8') as handle:
            json.dump(value, handle, separators=(',', ':'), allow_nan=False)
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def valid_telemetry(value):
    return (isinstance(value, dict) and isinstance(value.get('samples'), list)
            and isinstance(value.get('duration'), (int, float))
            and math.isfinite(value['duration']) and value['duration'] >= 0)


def cached_telemetry(path, directory, fetch):
    key = source_key(path)
    target = directory / (key + '.json')
    with telemetry_locks[int(key[:8], 16) % len(telemetry_locks)]:
        value = read_json(target)
        if valid_telemetry(value) and source_key(path) == key:
            return value
        with telemetry_slots:
            value = fetch()
        if not valid_telemetry(value):
            raise ValueError('Invalid telemetry response')
        if source_key(path) != key:
            raise OSError('Recording changed during telemetry extraction')
        atomic_json(target, value)
        return value


class TelemetryWarmer:
    def __init__(self):
        self.pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix='telemetry-warm')
        self.lock = threading.Lock()
        self.jobs = {}

    def warm(self, path, directory, fetch):
        try:
            cached_telemetry(path, directory, lambda: fetch(path))
        except (OSError, ValueError):
            pass

    def enqueue(self, paths, directory, fetch):
        with self.lock:
            for key, job in list(self.jobs.items()):
                if job.done():
                    del self.jobs[key]
            for path in paths[:8]:
                try:
                    key = str(directory / source_key(path))
                except OSError:
                    continue
                if key not in self.jobs and len(self.jobs) < 8:
                    self.jobs[key] = self.pool.submit(self.warm, path, directory, fetch)


def generate_sprite(path, directory, key):
    directory.mkdir(parents=True, exist_ok=True)
    descriptor, name = tempfile.mkstemp(dir=directory, suffix='.pending.jpg')
    os.close(descriptor)
    temporary = Path(name)
    try:
        if source_key(path) != key:
            return False
        probe = subprocess.run(['ffprobe', '-v', 'error', '-show_entries',
                                'format=duration', '-of', 'json', str(path)],
                               capture_output=True, timeout=10, check=True)
        duration = float(json.loads(probe.stdout)['format']['duration'])
        if not math.isfinite(duration) or not 0 < duration <= MAX_DURATION:
            return False
        capacity = math.ceil(duration / INTERVAL)
        rows = math.ceil(capacity / COLUMNS)
        filters = (f'fps=2:round=up,scale={WIDTH}:{HEIGHT}:force_original_aspect_ratio=decrease,'
                   f'pad={WIDTH}:{HEIGHT}:(ow-iw)/2:(oh-ih)/2,setsar=1,showinfo,'
                   f'tile={COLUMNS}x{rows}:nb_frames={capacity}')
        # Tesla cameras put a keyframe every half second, the sprite interval,
        # so decoding only keyframes gives the same sheet about ten times faster.
        result = subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'info', '-nostdin',
                                 '-skip_frame', 'nokey', '-threads', '1', '-t', str(MAX_DURATION), '-i', str(path),
                                 '-an', '-sn', '-dn', '-filter_threads', '1', '-vf', filters,
                                 '-frames:v', '1', '-update', '1', '-threads', '1', '-q:v', '5', '-y', str(temporary)],
                                stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                                timeout=75, check=True)
        numbers = re.findall(rb'Parsed_showinfo_\d+[^\r\n]*\bn:\s*(\d+)', result.stderr)
        frames = len(numbers)
        # Allow a partial trailing tile row (e.g. 60.08s clip -> capacity 121 / 13 rows,
        # 120 keyframes / 12 filled rows); scrub.js indexes strictly by frames & columns.
        if (not frames or frames > capacity
                or temporary.stat().st_size == 0 or source_key(path) != key):
            return False
        with temporary.open('rb') as handle:
            if handle.read(2) != b'\xff\xd8':
                return False
        os.replace(temporary, directory / (key + '.jpg'))
        atomic_json(directory / (key + '.json'), dict(
            state='ready', width=WIDTH, height=HEIGHT, columns=COLUMNS,
            frames=frames, interval=INTERVAL, duration=duration))
        return True
    except subprocess.TimeoutExpired:
        return None  # a busy server, not a bad file: try again on the next request
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        return False
    finally:
        temporary.unlink(missing_ok=True)


class ScrubCache:
    def __init__(self, warmers=2):
        self.pool = ThreadPoolExecutor(max_workers=3, thread_name_prefix='scrub')
        self.lock = threading.Lock()
        self.jobs = {}
        # Sprites made ahead of use, so scrubbing rarely waits. The pool above
        # stays free for whatever is being scrubbed right now.
        self.backlog = OrderedDict()
        self.wake = threading.Condition(self.lock)
        for number in range(warmers):
            threading.Thread(target=self.warm_loop, daemon=True, name=f'scrub-warm-{number}').start()

    def warm(self, paths, directory, first=False):
        """Queue sprites to make in the background; first puts these ahead in order."""
        with self.lock:
            items = [(str(directory), str(path)) for path in paths]
            for item in reversed(items) if first else items:
                if item in self.backlog:
                    if first:
                        self.backlog.move_to_end(item, last=False)
                elif first:
                    self.backlog[item] = None
                    self.backlog.move_to_end(item, last=False)
                else:
                    self.backlog[item] = None
            self.wake.notify_all()

    def warm_loop(self):
        while True:
            with self.lock:
                while not self.backlog:
                    self.wake.wait()
                (directory, path), _ = self.backlog.popitem(last=False)
                directory, path = Path(directory), Path(path)
                try:
                    key = source_key(path)
                except OSError:
                    continue
                job_key = str(directory / key)
                job = self.jobs.get(job_key)
                previous = read_json(directory / (key + '.json'))
                if (job and not job.done()) or (isinstance(previous, dict)
                                                and previous.get('state') in {'ready', 'unavailable'}):
                    continue
                future = Future()
                future.set_running_or_notify_cancel()
                self.jobs[job_key] = future
            try:
                future.set_result(self.generate(path, directory, key))
            except Exception:  # never lose a warmer thread
                future.set_result(False)

    def ready(self, directory, key):
        metadata = read_json(directory / (key + '.json'))
        image = directory / (key + '.jpg')
        if isinstance(metadata, dict) and metadata.get('state') == 'ready' and image.is_file():
            return metadata
        return None

    def image(self, path, directory):
        key = source_key(path)
        return directory / (key + '.jpg') if self.ready(directory, key) else None

    def generate(self, path, directory, key):
        success = generate_sprite(path, directory, key)
        if success is False:
            try:
                atomic_json(directory / (key + '.json'), {'state': 'unavailable'})
            except OSError:
                pass
        return success

    def status(self, path, directory, retry=False):
        key = source_key(path)
        with self.lock:
            ready = self.ready(directory, key)
            if ready:
                return ready
            for job_key, job in list(self.jobs.items()):
                if job.done():
                    del self.jobs[job_key]
            job_key = str(directory / key)
            job = self.jobs.get(job_key)
            if job:
                return {'state': 'loading' if job.running() else 'queued'}
            previous = read_json(directory / (key + '.json'))
            if isinstance(previous, dict) and previous.get('state') == 'unavailable' and not retry:
                return previous
            if len(self.jobs) >= MAX_JOBS:
                return {'state': 'queued'}
            self.jobs[job_key] = self.pool.submit(self.generate, path, directory, key)
            return {'state': 'queued'}
