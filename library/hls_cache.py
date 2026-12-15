"""Lossless on-demand HLS (fMP4) virtual stitching and clip export helpers."""
import bisect
from datetime import datetime, timedelta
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


HUD_HEIGHT = 88
HUD_FPS = 10
FONT_BOLD_CANDIDATES = (
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    'C:/Windows/Fonts/arialbd.ttf',
    '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
)
FONT_REG_CANDIDATES = (
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    'C:/Windows/Fonts/arial.ttf',
    '/System/Library/Fonts/Supplemental/Arial.ttf',
)


def _load_font(candidates, size):
    from PIL import ImageFont
    for candidate in candidates:
        if os.path.isfile(candidate):
            try:
                return ImageFont.truetype(candidate, size)
            except OSError:
                continue
    return ImageFont.load_default()


def _sample_at(samples, times, offset):
    if not samples:
        return None
    idx = bisect.bisect_right(times, offset) - 1
    if idx < 0:
        return None
    sample = samples[idx]
    if offset - sample['time'] > 2.0:
        return None
    return sample


def _render_hud_frame(width, height, sample, clock_text, cam_label, unit, fonts):
    """Render one crisp 88px bottom telemetry bar frame (zero camera obstruction)."""
    from PIL import Image, ImageDraw
    img = Image.new('RGB', (width, height), (10, 12, 16))
    draw = ImageDraw.Draw(img)
    # Subtle top divider line separating the telemetry bar from the camera footage
    draw.line([(0, 0), (width, 0)], fill=(38, 48, 66), width=2)

    f_clock, f_sub, f_speed, f_unit, f_badge, f_small = fonts
    cy = height // 2

    # 1. Left: live timestamp + camera label
    draw.text((22, 18), clock_text, fill=(243, 246, 251), font=f_clock)
    draw.text((22, 49), cam_label, fill=(148, 163, 184), font=f_sub)

    if sample is None:
        msg = 'No recorded vehicle telemetry for this segment'
        draw.text((width // 2 - 190, cy - 10), msg, fill=(148, 163, 184), font=f_sub)
        return img

    # Layout anchor points scaled cleanly for 1280px or 1920px width
    cx = int(width * 0.40)

    # 2. Gear pill (P / D / R / N)
    gear_map = {0: 'P', 1: 'D', 2: 'R', 3: 'N'}
    gear = gear_map.get(sample.get('gear'), '—')
    gear_x = cx - 150
    draw.rounded_rectangle([gear_x - 22, cy - 22, gear_x + 22, cy + 22], radius=22,
                           fill=(23, 37, 64), outline=(59, 130, 246), width=2)
    draw.text((gear_x - 8, cy - 13), gear, fill=(96, 165, 250), font=f_badge)

    # 3. Left blinker, Speed + unit, Right blinker
    left_on = bool(sample.get('left'))
    right_on = bool(sample.get('right'))
    lx = cx - 92
    lcol = (52, 211, 153) if left_on else (42, 52, 68)
    draw.polygon([(lx - 14, cy), (lx + 2, cy - 12), (lx + 2, cy - 5), (lx + 14, cy - 5),
                  (lx + 14, cy + 5), (lx + 2, cy + 5), (lx + 2, cy + 12)], fill=lcol)

    mps = float(sample.get('speed_mps') or 0.0)
    spd = int(round(mps * (3.6 if unit == 'kmh' else 2.23693629)))
    spd_str = str(max(0, spd))
    bbox = draw.textbbox((0, 0), spd_str, font=f_speed)
    sw = bbox[2] - bbox[0]
    draw.text((cx - sw // 2, 12), spd_str, fill=(248, 250, 252), font=f_speed)
    unit_str = 'km/h' if unit == 'kmh' else 'MPH'
    ubox = draw.textbbox((0, 0), unit_str, font=f_unit)
    uw = ubox[2] - ubox[0]
    draw.text((cx - uw // 2, 57), unit_str, fill=(148, 163, 184), font=f_unit)

    rx = cx + 92
    rcol = (52, 211, 153) if right_on else (42, 52, 68)
    draw.polygon([(rx + 14, cy), (rx - 2, cy - 12), (rx - 2, cy - 5), (rx - 14, cy - 5),
                  (rx - 14, cy + 5), (rx - 2, cy + 5), (rx - 2, cy + 12)], fill=rcol)

    # 4. Self-Driving / Autopilot badge + Rotating Steering Wheel
    ap = int(sample.get('autopilot') or 0)
    ap_names = {0: 'MANUAL', 1: 'SELF DRIVING', 2: 'AUTOSTEER', 3: 'TACC'}
    ap_text = ap_names.get(ap, 'ASSIST')
    assisted = ap > 0
    ap_x = int(width * 0.60)
    pill_fill = (23, 45, 84) if assisted else (24, 30, 42)
    pill_border = (96, 165, 250) if assisted else (51, 65, 85)
    pill_fg = (147, 197, 253) if assisted else (148, 163, 184)
    draw.rounded_rectangle([ap_x - 86, cy - 19, ap_x + 86, cy + 19], radius=19,
                           fill=pill_fill, outline=pill_border, width=2)
    abox = draw.textbbox((0, 0), ap_text, font=f_small)
    aw = abox[2] - abox[0]
    draw.text((ap_x - aw // 2, cy - 8), ap_text, fill=pill_fg, font=f_small)

    # Steering wheel icon rotated by steering_deg
    wx = ap_x + 122
    wr = 21
    wcol = (96, 165, 250) if assisted else (203, 213, 225)
    wbg = (23, 45, 84) if assisted else (24, 30, 42)
    draw.ellipse([wx - wr - 4, cy - wr - 4, wx + wr + 4, cy + wr + 4], fill=wbg)
    draw.ellipse([wx - wr, cy - wr, wx + wr, cy + wr], outline=wcol, width=3)
    deg = float(sample.get('steering_deg') or 0.0)
    rad = math.radians(deg)
    cos_a, sin_a = math.cos(rad), math.sin(rad)
    def rot(px, py):
        return (wx + px * cos_a - py * sin_a, cy + px * sin_a + py * cos_a)
    # Horizontal top spoke + vertical bottom spoke
    draw.line([rot(-wr + 2, -2), rot(wr - 2, -2)], fill=wcol, width=3)
    draw.line([rot(0, 0), rot(0, wr - 2)], fill=wcol, width=3)
    draw.ellipse([wx - 4, cy - 4, wx + 4, cy + 4], fill=wcol)
    draw.text((wx + wr + 10, cy - 9), f'{deg:+.0f}°', fill=(148, 163, 184), font=f_small)

    # 5. Right: BRAKE pill + GAS live bar
    bx = width - 275
    brake_on = bool(sample.get('brake'))
    b_fill = (127, 29, 29) if brake_on else (24, 30, 42)
    b_border = (239, 68, 68) if brake_on else (51, 65, 85)
    b_fg = (254, 202, 202) if brake_on else (100, 116, 139)
    draw.rounded_rectangle([bx, cy - 19, bx + 84, cy + 19], radius=10,
                           fill=b_fill, outline=b_border, width=2)
    draw.text((bx + 16, cy - 8), 'BRAKE', fill=b_fg, font=f_small)

    gx = width - 176
    accel = max(0.0, min(1.0, float(sample.get('accelerator') or 0.0)))
    pct = int(round(accel * 100))
    draw.text((gx, 16), f'GAS  {pct}%', fill=(226, 232, 240) if pct > 1 else (148, 163, 184), font=f_small)
    bar_w = 150
    draw.rounded_rectangle([gx, 42, gx + bar_w, 60], radius=6, fill=(24, 30, 42), outline=(51, 65, 85), width=1)
    if pct > 0:
        fill_w = max(8, int(bar_w * accel))
        draw.rounded_rectangle([gx, 42, gx + fill_w, 60], radius=6, fill=(59, 130, 246))

    return img


def _build_hud_track(width, duration, samples, start_dt, cam_label, unit, output_path):
    """Generate a lightweight MP4 of the bottom telemetry bar at HUD_FPS."""
    times = [s['time'] for s in samples]
    total_frames = max(1, int(math.ceil(duration * HUD_FPS)))
    fonts = (
        _load_font(FONT_BOLD_CANDIDATES, 22),  # clock
        _load_font(FONT_REG_CANDIDATES, 14),   # subtitle
        _load_font(FONT_BOLD_CANDIDATES, 38),  # speed
        _load_font(FONT_BOLD_CANDIDATES, 13),  # unit
        _load_font(FONT_BOLD_CANDIDATES, 22),  # gear
        _load_font(FONT_BOLD_CANDIDATES, 14),  # small labels
    )
    proc = subprocess.Popen(
        ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin',
         '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{width}x{HUD_HEIGHT}',
         '-r', str(HUD_FPS), '-i', 'pipe:0',
         '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18',
         '-pix_fmt', 'yuv420p', '-y', str(output_path)],
        stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE
    )
    try:
        for i in range(total_frames):
            t = i / HUD_FPS
            sample = _sample_at(samples, times, t)
            clock_text = (start_dt + timedelta(seconds=t)).strftime('%Y-%m-%d  %H:%M:%S') if start_dt else f'+{t:06.1f}s'
            frame = _render_hud_frame(width, HUD_HEIGHT, sample, clock_text, cam_label, unit, fonts)
            proc.stdin.write(frame.tobytes())
        proc.stdin.close()
        proc.stdin = None
        _, err = proc.communicate(timeout=120)
        if proc.returncode != 0:
            raise subprocess.CalledProcessError(proc.returncode, 'ffmpeg', stderr=err)
    except Exception:
        proc.kill()
        proc.wait()
        raise


def export_clip(clip_segments, start_sec, end_sec, output_path, grid=False, camera_order=None,
                telemetry_samples=None, start_dt=None, cam_label='FRONT CAMERA', unit='mph', include_hud=True):
    """Export a time range [start_sec, end_sec] across one or more 1-minute clips.

    When include_hud=True, renders a dedicated 88px telemetry bar cleanly BELOW
    the camera video(s) using vstack so no camera pixels are ever obstructed.
    """
    duration = max(0.5, min(600.0, float(end_sec) - float(start_sec)))
    hud_path = None
    if include_hud:
        fd, name = tempfile.mkstemp(dir=Path(output_path).parent, suffix='.hud.mp4')
        os.close(fd)
        hud_path = Path(name)
    try:
        if hud_path is not None:
            hud_width = 1920 if grid else 1280
            _build_hud_track(
                hud_width, duration, telemetry_samples or [], start_dt,
                'ALL 6 CAMERAS' if grid else cam_label, unit, hud_path
            )
        if not grid:
            return _export_single_camera(clip_segments, start_sec, duration, output_path, hud_path=hud_path)
        return _export_grid(
            clip_segments, start_sec, duration, output_path,
            camera_order or ['front', 'back', 'left_repeater', 'right_repeater', 'left_pillar', 'right_pillar'],
            hud_path=hud_path
        )
    finally:
        if hud_path is not None:
            hud_path.unlink(missing_ok=True)


def _export_single_camera(clip_segments, start_sec, duration, output_path, hud_path=None):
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
    concat_path = None
    try:
        if len(selected) > 1:
            with tempfile.NamedTemporaryFile('w', suffix='.txt', delete=False, encoding='utf-8') as concat:
                for _, path in selected:
                    escaped = str(path).replace("'", "'\\''")
                    concat.write(f"file '{escaped}'\n")
                concat_path = Path(concat.name)
        if hud_path is None:
            if concat_path is None:
                cmd = [
                    'ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin',
                    '-ss', f'{local_start:.3f}', '-i', str(selected[0][1]),
                    '-t', f'{duration:.3f}', '-c', 'copy', '-an', '-movflags', '+faststart',
                    '-y', str(output_path)
                ]
            else:
                cmd = [
                    'ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin',
                    '-f', 'concat', '-safe', '0', '-i', str(concat_path),
                    '-ss', f'{local_start:.3f}', '-t', f'{duration:.3f}',
                    '-c', 'copy', '-an', '-movflags', '+faststart',
                    '-y', str(output_path)
                ]
            subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=120, check=True)
            return

        # Re-encode with the dedicated 1280x88 telemetry bar cleanly stacked BELOW the video.
        cmd = ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin']
        if concat_path is None:
            cmd += ['-ss', f'{local_start:.3f}', '-t', f'{duration:.3f}', '-i', str(selected[0][1])]
            v_filter = '[0:v]setpts=PTS-STARTPTS,scale=1280:-2,setsar=1[main]'
        else:
            cmd += ['-f', 'concat', '-safe', '0', '-i', str(concat_path)]
            v_filter = (f'[0:v]trim=start={local_start:.3f}:duration={duration:.3f},'
                        f'setpts=PTS-STARTPTS,scale=1280:-2,setsar=1[main]')
        cmd += [
            '-i', str(hud_path),
            '-filter_complex', f'{v_filter};[1:v]setpts=PTS-STARTPTS[hud];[main][hud]vstack=inputs=2[out]',
            '-map', '[out]', '-t', f'{duration:.3f}',
            '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21',
            '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
            '-y', str(output_path)
        ]
        subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=240, check=True)
    finally:
        if concat_path is not None:
            concat_path.unlink(missing_ok=True)


def _export_grid(clip_segments, start_sec, duration, output_path, camera_order, hud_path=None):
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
        if hud_path is not None:
            cmd += ['-i', str(hud_path)]
            filter_parts.append(
                '[v0][v1][v2][v3][v4][v5]xstack=inputs=6:'
                'layout=0_0|w0_0|w0+w1_0|0_h0|w0_h0|w0+w1_h0[grid]'
            )
            filter_parts.append(f'[{input_idx}:v]setpts=PTS-STARTPTS[hud]')
            filter_parts.append('[grid][hud]vstack=inputs=2[out]')
        else:
            filter_parts.append(
                '[v0][v1][v2][v3][v4][v5]xstack=inputs=6:'
                'layout=0_0|w0_0|w0+w1_0|0_h0|w0_h0|w0+w1_h0[out]'
            )
        cmd += [
            '-filter_complex', ';'.join(filter_parts),
            '-map', '[out]', '-t', f'{duration:.3f}',
            '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22',
            '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
            '-y', str(output_path)
        ]
        subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=300, check=True)
    finally:
        for p in temp_files:
            p.unlink(missing_ok=True)
