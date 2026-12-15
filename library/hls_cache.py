"""Lossless on-demand HLS (fMP4) virtual stitching and clip export helpers."""
import math
import os
from pathlib import Path
import struct
import subprocess
import tempfile
import threading
import time

try:
    from playback_cache import source_key
except ModuleNotFoundError:
    from library.playback_cache import source_key


MAX_HLS_CACHE_BYTES = int(os.environ.get('HLS_CACHE_MAX_BYTES', str(2 * 1024 * 1024 * 1024)))
_duration_cache = {}
_duration_lock = threading.Lock()


def mp4_duration(path, fallback=60.0):
    """Read exact MP4 duration in seconds from the mvhd atom without spawning ffprobe."""
    try:
        resolved = Path(path).resolve(strict=True)
        stat = resolved.stat()
        cache_key = (str(resolved), stat.st_size, stat.st_mtime_ns)
    except OSError:
        return fallback
    with _duration_lock:
        cached = _duration_cache.get(cache_key)
        if cached is not None:
            return cached
    duration = _parse_mvhd_duration(resolved, stat.st_size)
    if duration is None or not math.isfinite(duration) or duration <= 0 or duration > 600:
        duration = fallback
    with _duration_lock:
        if len(_duration_cache) > 8192:
            _duration_cache.clear()
        _duration_cache[cache_key] = duration
    return duration


def _parse_mvhd_duration(path, size):
    try:
        with path.open('rb') as handle:
            pos = 0
            while pos + 8 <= size:
                handle.seek(pos)
                hdr = handle.read(8)
                if len(hdr) < 8:
                    return None
                box_size, box_type = struct.unpack('>I4s', hdr)
                hdr_size = 8
                if box_size == 1:
                    ext = handle.read(8)
                    if len(ext) < 8:
                        return None
                    box_size = struct.unpack('>Q', ext)[0]
                    hdr_size = 16
                elif box_size == 0:
                    box_size = size - pos
                if box_size < hdr_size or pos + box_size > size:
                    return None
                if box_type == b'moov':
                    return _find_mvhd(handle, pos + hdr_size, pos + box_size)
                pos += box_size
    except OSError:
        return None
    return None


def _find_mvhd(handle, start, end):
    pos = start
    while pos + 8 <= end:
        handle.seek(pos)
        hdr = handle.read(8)
        if len(hdr) < 8:
            return None
        box_size, box_type = struct.unpack('>I4s', hdr)
        hdr_size = 8
        if box_size == 1:
            ext = handle.read(8)
            if len(ext) < 8:
                return None
            box_size = struct.unpack('>Q', ext)[0]
            hdr_size = 16
        elif box_size == 0:
            box_size = end - pos
        if box_size < hdr_size or pos + box_size > end:
            return None
        if box_type == b'mvhd':
            handle.seek(pos + hdr_size)
            data = handle.read(32)
            if len(data) < 20:
                return None
            version = data[0]
            if version == 0:
                timescale, duration = struct.unpack('>II', data[12:20])
            elif version == 1 and len(data) >= 32:
                timescale, duration = struct.unpack('>IQ', data[20:32])
            else:
                return None
            return duration / timescale if timescale > 0 else None
        pos += box_size
    return None


def _split_fmp4(source_path, init_dest, seg_dest):
    """Split a fragmented MP4 at the first 'moof' box into init.mp4 and seg.m4s."""
    size = source_path.stat().st_size
    moof_offset = None
    with source_path.open('rb') as handle:
        pos = 0
        while pos + 8 <= size:
            handle.seek(pos)
            hdr = handle.read(8)
            if len(hdr) < 8:
                break
            box_size, box_type = struct.unpack('>I4s', hdr)
            hdr_size = 8
            if box_size == 1:
                ext = handle.read(8)
                if len(ext) < 8:
                    break
                box_size = struct.unpack('>Q', ext)[0]
                hdr_size = 16
            elif box_size == 0:
                box_size = size - pos
            if box_size < hdr_size or pos + box_size > size:
                break
            if box_type == b'moof':
                moof_offset = pos
                break
            pos += box_size
        if not moof_offset or moof_offset >= size:
            raise ValueError('Fragmented MP4 missing moof atom')
        handle.seek(0)
        init_bytes = handle.read(moof_offset)
        init_dest.write_bytes(init_bytes)
        with seg_dest.open('wb') as out:
            while chunk := handle.read(1024 * 1024):
                out.write(chunk)


class HlsCache:
    """Thread-safe, LRU-pruned disk cache of lossless fMP4 HLS segments."""

    def __init__(self, max_bytes=MAX_HLS_CACHE_BYTES):
        self.max_bytes = max_bytes
        self.locks = [threading.Lock() for _ in range(32)]
        self.prune_lock = threading.Lock()
        self.last_prune = 0.0

    def ensure_segment(self, path, directory):
        directory = Path(directory)
        key = source_key(path)
        init_path = directory / f'{key}.init.mp4'
        seg_path = directory / f'{key}.m4s'
        if init_path.is_file() and seg_path.is_file():
            self._touch(init_path, seg_path)
            return init_path, seg_path
        lock = self.locks[int(key[:8], 16) % len(self.locks)]
        with lock:
            if init_path.is_file() and seg_path.is_file():
                self._touch(init_path, seg_path)
                return init_path, seg_path
            directory.mkdir(parents=True, exist_ok=True)
            fd_raw, name_raw = tempfile.mkstemp(dir=directory, suffix='.pending.fmp4')
            os.close(fd_raw)
            fd_init, name_init = tempfile.mkstemp(dir=directory, suffix='.pending.init')
            os.close(fd_init)
            fd_seg, name_seg = tempfile.mkstemp(dir=directory, suffix='.pending.m4s')
            os.close(fd_seg)
            raw_tmp, init_tmp, seg_tmp = Path(name_raw), Path(name_init), Path(name_seg)
            try:
                subprocess.run(
                    ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin',
                     '-i', str(path), '-c', 'copy', '-an', '-sn', '-dn',
                     '-movflags', 'frag_keyframe+empty_moov+default_base_moof+omit_tfhd_offset',
                     '-f', 'mp4', '-y', str(raw_tmp)],
                    stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                    timeout=30, check=True
                )
                if source_key(path) != key:
                    raise OSError('Source changed during HLS remux')
                _split_fmp4(raw_tmp, init_tmp, seg_tmp)
                os.replace(init_tmp, init_path)
                os.replace(seg_tmp, seg_path)
            finally:
                raw_tmp.unlink(missing_ok=True)
                init_tmp.unlink(missing_ok=True)
                seg_tmp.unlink(missing_ok=True)
        self._maybe_prune(directory)
        return init_path, seg_path

    def _touch(self, *paths):
        now = time.time()
        for p in paths:
            try:
                os.utime(p, (now, now))
            except OSError:
                pass

    def _maybe_prune(self, directory):
        now = time.monotonic()
        if now - self.last_prune < 30:
            return
        if not self.prune_lock.acquire(blocking=False):
            return
        try:
            self.last_prune = now
            entries = []
            total = 0
            for p in directory.iterdir():
                if not p.is_file() or p.name.endswith('.pending.fmp4') or '.pending.' in p.name:
                    continue
                try:
                    st = p.stat()
                except OSError:
                    continue
                total += st.st_size
                entries.append((st.st_mtime, st.st_size, p))
            if total <= self.max_bytes:
                return
            entries.sort(key=lambda item: item[0])
            target = int(self.max_bytes * 0.8)
            for _, size, p in entries:
                if total <= target:
                    break
                try:
                    p.unlink(missing_ok=True)
                    total -= size
                except OSError:
                    pass
        finally:
            self.prune_lock.release()


def export_clip(clip_segments, start_sec, end_sec, output_path, grid=False, camera_order=None):
    """Export a time range [start_sec, end_sec] across one or more 1-minute clips.

    clip_segments is a list of dicts:
        {'offset': float, 'duration': float, 'cameras': {cam_name: Path}}
    When grid=False, 'cameras' has a single entry for the requested camera.
    When grid=True, composites up to 6 cameras into a 1920x1080 3x2 grid MP4.
    """
    duration = max(0.5, min(600.0, float(end_sec) - float(start_sec)))
    if not grid:
        return _export_single_camera(clip_segments, start_sec, duration, output_path)
    return _export_grid(clip_segments, start_sec, duration, output_path, camera_order or [
        'front', 'back', 'left_repeater', 'right_repeater', 'left_pillar', 'right_pillar'
    ])


def _export_single_camera(clip_segments, start_sec, duration, output_path):
    selected = []
    end_sec = start_sec + duration
    for seg in clip_segments:
        seg_end = seg['offset'] + seg['duration']
        if seg_end <= start_sec or seg['offset'] >= end_sec:
            continue
        cam_files = list(seg['cameras'].values())
        if not cam_files:
            continue
        selected.append((seg['offset'], cam_files[0]))
    if not selected:
        raise ValueError('No video available in the selected time range')
    local_start = max(0.0, start_sec - selected[0][0])
    if len(selected) == 1:
        cmd = [
            'ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin',
            '-ss', f'{local_start:.3f}', '-i', str(selected[0][1]),
            '-t', f'{duration:.3f}', '-c', 'copy', '-an', '-movflags', '+faststart',
            '-y', str(output_path)
        ]
        subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=120, check=True)
        return
    with tempfile.NamedTemporaryFile('w', suffix='.txt', delete=False, encoding='utf-8') as concat:
        for _, path in selected:
            escaped = str(path).replace("'", "'\\''")
            concat.write(f"file '{escaped}'\n")
        concat_path = Path(concat.name)
    try:
        cmd = [
            'ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin',
            '-f', 'concat', '-safe', '0', '-i', str(concat_path),
            '-ss', f'{local_start:.3f}', '-t', f'{duration:.3f}',
            '-c', 'copy', '-an', '-movflags', '+faststart',
            '-y', str(output_path)
        ]
        subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=120, check=True)
    finally:
        concat_path.unlink(missing_ok=True)


def _export_grid(clip_segments, start_sec, duration, output_path, camera_order):
    end_sec = start_sec + duration
    temp_files = []
    inputs = []
    try:
        for cam in camera_order[:6]:
            selected = []
            for seg in clip_segments:
                seg_end = seg['offset'] + seg['duration']
                if seg_end <= start_sec or seg['offset'] >= end_sec:
                    continue
                if cam in seg['cameras']:
                    selected.append((seg['offset'], seg['cameras'][cam]))
            if not selected:
                inputs.append(None)
                continue
            local_start = max(0.0, start_sec - selected[0][0])
            if len(selected) == 1:
                inputs.append((local_start, selected[0][1], False))
            else:
                with tempfile.NamedTemporaryFile('w', suffix='.txt', delete=False, encoding='utf-8') as concat:
                    for _, path in selected:
                        escaped = str(path).replace("'", "'\\''")
                        concat.write(f"file '{escaped}'\n")
                    cpath = Path(concat.name)
                temp_files.append(cpath)
                inputs.append((local_start, cpath, True))
        if not any(inputs):
            raise ValueError('No camera footage available in the selected time range')
        cmd = ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin']
        filter_parts = []
        input_idx = 0
        for slot, item in enumerate(inputs):
            if item is None:
                filter_parts.append(f'color=c=0x0a0c10:s=640x360:d={duration:.3f}:r=24[v{slot}]')
            else:
                local_start, path, is_concat = item
                if is_concat:
                    cmd += ['-f', 'concat', '-safe', '0', '-i', str(path)]
                    filter_parts.append(
                        f'[{input_idx}:v]trim=start={local_start:.3f}:duration={duration:.3f},'
                        f'setpts=PTS-STARTPTS,scale=640:360:force_original_aspect_ratio=decrease,'
                        f'pad=640:360:(ow-iw)/2:(oh-ih)/2:color=0x0a0c10,setsar=1[v{slot}]'
                    )
                else:
                    cmd += ['-ss', f'{local_start:.3f}', '-t', f'{duration:.3f}', '-i', str(path)]
                    filter_parts.append(
                        f'[{input_idx}:v]setpts=PTS-STARTPTS,'
                        f'scale=640:360:force_original_aspect_ratio=decrease,'
                        f'pad=640:360:(ow-iw)/2:(oh-ih)/2:color=0x0a0c10,setsar=1[v{slot}]'
                    )
                input_idx += 1
        filter_parts.append(
            '[v0][v1][v2][v3][v4][v5]xstack=inputs=6:'
            'layout=0_0|w0_0|w0+w1_0|0_h0|w0_h0|w0+w1_h0[out]'
        )
        cmd += [
            '-filter_complex', ';'.join(filter_parts),
            '-map', '[out]', '-t', f'{duration:.3f}',
            '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
            '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
            '-y', str(output_path)
        ]
        subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=300, check=True)
    finally:
        for p in temp_files:
            p.unlink(missing_ok=True)
