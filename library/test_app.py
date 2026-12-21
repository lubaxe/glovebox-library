import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import tempfile
import unittest
from concurrent.futures import Future, ThreadPoolExecutor
import io
import subprocess
import threading
import time
from unittest.mock import Mock, patch
from urllib.error import HTTPError, URLError

spec = importlib.util.spec_from_file_location('library_app', Path(__file__).with_name('app.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
playback = importlib.import_module(module.ScrubCache.__module__)


class RetentionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=os.environ.get('TEST_TMPDIR'))
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        self.settings = patch.multiple(module, SOURCES=root / 'sources',
                                      RETAINED=root / 'retained', DATA=root / 'data', SETTLE=120, RECORDING_SERVER='')
        self.settings.start()
        self.addCleanup(self.settings.stop)
        scrub = patch.object(module, 'scrub_cache', playback.ScrubCache(warmers=0))
        scrub.start()
        self.addCleanup(scrub.stop)
        module.cache.update(at=0, events={})
        self.client = module.app.test_client()

    def clip(self, path, content=b'origftyp-video'):
        full = module.SOURCES / path
        full.parent.mkdir(parents=True, exist_ok=True)
        full.write_bytes(content)
        os.utime(full, (1000, 1000))
        return full

    def events(self):
        response = self.client.get('/api/events?refresh=1')
        self.assertEqual(response.status_code, 200)
        return response.json

    def test_event_all_cameras_sidecars_and_survives_source_deletion(self):
        folder = 'local/SentryClips/2026-10-15_12-00-00/'
        for camera in ['front', 'back', 'left_repeater', 'right_repeater', 'left_pillar', 'right_pillar']:
            self.clip(folder + '2026-10-15_11-59-00-' + camera + '.mp4')
        self.clip(folder + 'event.json', b'{"reason":"sentry"}')
        self.clip(folder + 'unfinished.partial', b'incomplete')
        event = self.events()[0]
        result = self.client.post('/api/events/' + event['id'], json={'keep': True, 'tags': 'incident, parking', 'note': 'Review this'})
        self.assertEqual(result.status_code, 200, result.data)
        manifest = json.loads((module.RETAINED / event['id'] / 'manifest.json').read_text())
        self.assertEqual(len(manifest['files']), 7)
        for name, digest in manifest['sha256'].items():
            copied = module.RETAINED / event['id'] / 'footage' / name
            self.assertEqual(hashlib.sha256(copied.read_bytes()).hexdigest(), digest)
        shutil.rmtree(module.SOURCES)
        kept = self.events()[0]
        self.assertTrue(kept['kept'])
        self.assertEqual(kept['tags'], 'incident, parking')
        self.assertEqual(kept['note'], 'Review this')
        videos = self.client.get('/api/events/' + event['id'] + '/videos').json
        self.assertEqual(len(videos), 6)
        media = self.client.get(videos[0]['url'], headers={'Range': 'bytes=0-3'})
        self.assertEqual(media.status_code, 206)
        self.assertEqual(media.data, b'orig')
        media.close()

    def test_recent_minutes_grouped_into_drives_per_source(self):
        for source in ['local', 'imports/cloud']:
            for minute in ['00', '01']:
                for camera in ['front', 'back']:
                    self.clip(f'{source}/RecentClips/2026-10-15_12-{minute}-00-{camera}.mp4')
        events = self.events()
        self.assertEqual(len(events), 2)
        self.assertEqual(len({e['id'] for e in events}), 2)
        for event in events:
            self.assertEqual(event['minutes'], 2)
            self.assertEqual(event['end'], '2026-10-15_12-01-00')
            self.assertEqual(len(module.catalog()[event['id']]['_videos']), 4)

    def test_five_minute_gap_starts_a_new_drive(self):
        # 12:04 starts 3 min after 12:00 ends; 12:10 starts 5 min after 12:04 ends.
        for stamp in ['12-00-00', '12-04-00', '12-10-00', '12-11-01']:
            self.clip(f'local/RecentClips/2026-10-15_{stamp}-front.mp4')
        self.clip('local/SavedClips/2026-10-15_12-05-00/2026-10-15_12-04-00-front.mp4')
        drives = sorted((e['date'], e.get('minutes')) for e in self.events() if e['kind'] == 'RecentClips')
        self.assertEqual(drives, [('2026-10-15_12-00-00', 2), ('2026-10-15_12-10-00', 2)])
        later = self.events()[0]
        self.assertEqual(len(self.client.get('/api/events/' + later['id'] + '/videos').json), 2)

    def test_saved_minutes_rejoin_their_drive(self):
        # Saving at 12:02:30 moved 12:00:10-12:01:10 out of RecentClips.
        saved = 'local/SavedClips/2026-10-15_12-02-30/'
        for stamp in ['12-00-10', '12-01-10']:
            self.clip(saved + f'2026-10-15_{stamp}-front.mp4')
        self.clip(saved + 'event.json', b'{}')
        for stamp in ['12-01-40', '12-02-40']:
            self.clip(f'local/RecentClips/2026-10-15_{stamp}-front.mp4')
        self.clip('local/SavedClips/2026-10-15_14-00-00/2026-10-15_13-59-00-front.mp4')  # no drive nearby
        events = self.events()
        drives = [e for e in events if e['kind'] == 'RecentClips']
        self.assertEqual(len(drives), 1)
        self.assertEqual((drives[0]['date'], drives[0]['end'], drives[0]['minutes']), ('2026-10-15_12-00-10', '2026-10-15_12-02-40', 4))
        self.assertEqual(len(self.client.get('/api/events/' + drives[0]['id'] + '/videos').json), 4)
        self.assertEqual(sum(e['kind'] == 'SavedClips' for e in events), 2)  # still listed themselves
        recent_only = hashlib.sha256(b'drive:local/RecentClips/2026-10-15_12-01-40').hexdigest()
        self.assertEqual(drives[0]['id'], recent_only)  # notes survive the Saved minutes joining

    def test_drive_is_kept_whole(self):
        for minute in ['00', '01', '02']:
            self.clip(f'local/RecentClips/2026-10-15_12-{minute}-00-front.mp4')
        drive = self.events()[0]
        self.assertEqual(self.client.post('/api/events/' + drive['id'], json={'keep': True}).status_code, 200)
        manifest = json.loads((module.RETAINED / drive['id'] / 'manifest.json').read_text())
        self.assertEqual(len(manifest['files']), 3)
        self.assertEqual(manifest['minutes'], 3)

    def test_fresh_upload_not_marked_kept(self):
        path = self.clip('local/RecentClips/2026-10-15_12-00-00-front.mp4')
        os.utime(path, None)
        event = self.events()[0]
        result = self.client.post('/api/events/' + event['id'], json={'keep': True})
        self.assertEqual(result.status_code, 409)
        self.assertFalse(self.events()[0]['kept'])

    def test_failure_publishes_no_bundle(self):
        self.clip('local/SavedClips/2026-10-15_12-00-00/2026-10-15_12-00-00-front.mp4')
        event = self.events()[0]
        with patch.object(module.os, 'replace', side_effect=OSError('disk full')), patch.object(module.app.logger, 'exception'):
            result = self.client.post('/api/events/' + event['id'], json={'keep': True})
        self.assertEqual(result.status_code, 409)
        self.assertFalse(self.events()[0]['kept'])
        self.assertEqual(list((module.RETAINED / '.incoming').iterdir()), [])

    def test_upload_added_during_copy_rejected(self):
        self.clip('local/RecentClips/2026-10-15_12-00-00-front.mp4')
        event = self.events()[0]
        with patch.object(module, 'scan_sources', return_value={}):
            result = self.client.post('/api/events/' + event['id'], json={'keep': True})
        self.assertEqual(result.status_code, 409)
        self.assertFalse(self.events()[0]['kept'])

    def test_repeat_keep_does_not_recopy(self):
        self.clip('local/RecentClips/2026-10-15_12-00-00-front.mp4')
        event = self.events()[0]
        url = '/api/events/' + event['id']
        self.assertEqual(self.client.post(url, json={'keep': True}).status_code, 200)
        with patch.object(module, 'retain', side_effect=AssertionError('recopied')):
            self.assertEqual(self.client.post(url, json={'keep': True}).status_code, 200)

    def test_existing_incomplete_bundle_is_not_reported_as_kept(self):
        self.clip('local/RecentClips/2026-10-15_12-00-00-front.mp4')
        event = self.events()[0]
        (module.RETAINED / event['id']).mkdir(parents=True)
        result = self.client.post('/api/events/' + event['id'], json={'keep': True})
        self.assertEqual(result.status_code, 409)
        self.assertFalse(self.events()[0]['kept'])

    def test_cross_site_write_and_unknown_file_rejected(self):
        self.assertEqual(self.client.post('/api/events/anything', json={}, headers={'Origin': 'https://evil.example'}).status_code, 403)
        self.assertEqual(self.client.post('/api/events/anything', data='{}').status_code, 415)
        self.assertEqual(self.client.get('/media/unknown/0').status_code, 404)

    def test_glovebox_shell_and_corresponding_source(self):
        response = self.client.get('/')
        self.assertEqual(response.status_code, 200)
        self.assertIn(b'player-tpl', response.data)
        self.assertIn(b'glovebox-player.js', response.data)
        with self.client.get('/static/glovebox.css') as stylesheet:
            self.assertEqual(stylesheet.status_code, 200)
        import io
        import zipfile
        with zipfile.ZipFile(io.BytesIO(self.client.get('/source.zip').data)) as archive:
            self.assertIn('LICENSE', archive.namelist())
            self.assertIn('static/library.js', archive.namelist())

    def test_encrypted_folder_and_payload_are_hidden_from_every_route(self):
        self.clip('local/RecentClips/2026-10-15_12-00-00-front.mp4')
        self.clip('local/EncryptedClips/RecentClips/2026-10-15_12-00-00-front.mp4')
        self.clip('imports/remote/encryptedclips/SavedClips/2026-10-15_12-00-00/2026-10-15_12-00-00-front.mp4')
        self.clip('local/SavedClips/2026-10-15_12-00-00/2026-10-15_12-00-00-front.mp4', b'encryptedbytes')
        self.assertEqual(len(self.events()), 1)
        encrypted_id = hashlib.sha256(b'local/EncryptedClips/RecentClips/2026-10-15_12-00-00').hexdigest()
        for route in [f'/media/{encrypted_id}/0', f'/api/telemetry/{encrypted_id}/0', f'/api/events/{encrypted_id}/videos', f'/api/events/{encrypted_id}/preview']:
            self.assertEqual(self.client.get(route).status_code, 404)

    def test_preview_generation_exposes_loading_then_cached_image(self):
        self.clip('local/RecentClips/2026-10-15_12-00-00-front.mp4')
        event = self.events()[0]
        from concurrent.futures import Future
        pending = Future()
        module.preview_jobs.clear()
        with patch.object(module.preview_pool, 'submit', return_value=pending):
            url = '/api/events/' + event['id'] + '/preview'
            self.assertEqual(self.client.get(url).json['state'], 'queued')
            pending.set_running_or_notify_cancel()
            self.assertEqual(self.client.get(url).json['state'], 'loading')
            target, _ = module.preview_file(module.catalog()[event['id']])
            target.parent.mkdir(parents=True)
            target.write_bytes(b'jpeg-preview')
            pending.set_result(True)
            result = self.client.get(url)
            self.assertEqual(result.json['state'], 'ready')
            with self.client.get(result.json['url']) as image:
                self.assertEqual(image.data, b'jpeg-preview')
        module.preview_jobs.clear()

    def test_preview_failure_is_visible_and_retryable(self):
        self.clip('local/RecentClips/2026-10-15_12-00-00-front.mp4')
        event = self.events()[0]
        from concurrent.futures import Future
        failed = Future(); failed.set_result(False)
        module.preview_jobs.clear()
        with patch.object(module.preview_pool, 'submit', return_value=failed) as submit:
            url = '/api/events/' + event['id'] + '/preview'
            self.assertEqual(self.client.get(url).json['state'], 'unavailable')
            self.client.get(url + '?retry=1')
            self.assertEqual(submit.call_count, 2)
        module.preview_jobs.clear()

    def test_bad_sidecar_falls_back_to_generated_preview(self):
        self.clip('local/RecentClips/2026-10-15_12-00-00-front.mp4')
        self.clip('local/RecentClips/thumb.png', b'not an image')
        event = next(iter(module.catalog(True).values()))
        target, video = module.preview_file(event)
        self.assertEqual(target.suffix, '.jpg')
        self.assertIsNotNone(video)

    def playback_video(self):
        path = self.clip('local/RecentClips/2026-10-15_12-00-00-front.mp4')
        event = self.events()[0]
        return path, event['id']

    def test_video_descriptor_revision_tracks_source_changes(self):
        path, event_id = self.playback_video()
        url = f'/api/events/{event_id}/videos'
        first = self.client.get(url).json[0]
        stat = path.stat()
        self.assertEqual(first['revision'], f'{stat.st_size}-{stat.st_mtime_ns}')
        path.write_bytes(path.read_bytes() + b'new-upload')
        second = self.client.get(url).json[0]
        self.assertNotEqual(first['revision'], second['revision'])
        self.assertEqual(second['size'], path.stat().st_size)

    def test_events_prewarm_only_eight_newest_primary_files(self):
        records = {}
        for index in range(12):
            front = self.clip(f'local/RecentClips/{index}-front.mp4')
            back = self.clip(f'local/RecentClips/{index}-back.mp4')
            records[str(index)] = {'date': f'{index:02}', 'kept': False, '_videos': [back, front]}
        with patch.object(module, 'catalog', return_value=records), patch.object(
                module, 'RECORDING_SERVER', 'http://helper'), patch.object(module.telemetry_warmer, 'enqueue') as enqueue:
            self.assertEqual(self.client.get('/api/events').status_code, 200)
            paths, directory, fetch = enqueue.call_args.args
            self.assertEqual([path.name for path in paths], [f'{index}-front.mp4' for index in range(11, 3, -1)])
            self.assertEqual(directory, module.DATA / 'telemetry')
            with patch.object(module, 'urlopen', return_value=self.helper_response({'samples': [], 'duration': 1})):
                self.assertEqual(fetch(paths[0]), {'samples': [], 'duration': 1})
        with patch.object(module.telemetry_warmer, 'enqueue') as enqueue:
            self.client.get('/api/events')
            enqueue.assert_not_called()

    def test_telemetry_warmer_is_bounded_and_deduplicates(self):
        paths = [self.clip(f'local/RecentClips/{index}-front.mp4') for index in range(12)]
        warmer = playback.TelemetryWarmer()
        self.addCleanup(warmer.pool.shutdown)
        pending = Future()
        with patch.object(warmer.pool, 'submit', return_value=pending) as submit:
            warmer.enqueue(paths, module.DATA / 'telemetry', Mock())
            warmer.enqueue(paths, module.DATA / 'telemetry', Mock())
            self.assertEqual(submit.call_count, 8)
            self.assertEqual(len(warmer.jobs), 8)
            self.assertEqual(warmer.pool._max_workers, 1)
            pending.set_result(None)
            warmer.enqueue(paths[8:], module.DATA / 'telemetry', Mock())
            self.assertEqual(len(warmer.jobs), 4)

    def test_telemetry_warmer_populates_foreground_cache_without_caching_failures(self):
        path, _ = self.playback_video()
        warmer = playback.TelemetryWarmer()
        self.addCleanup(warmer.pool.shutdown)
        fetch = Mock(return_value={'samples': [], 'duration': 1})
        warmer.warm(path, module.DATA / 'telemetry', fetch)
        value = playback.cached_telemetry(path, module.DATA / 'telemetry', Mock(side_effect=AssertionError('cache missed')))
        self.assertEqual(value['duration'], 1)
        path.write_bytes(path.read_bytes() + b'new')
        warmer.warm(path, module.DATA / 'telemetry', Mock(side_effect=URLError('offline')))
        self.assertEqual(len(list((module.DATA / 'telemetry').glob('*.json'))), 1)

    def helper_response(self, value):
        return io.BytesIO(json.dumps(value).encode())

    def test_telemetry_persists_success_and_empty_samples(self):
        path, event_id = self.playback_video()
        url = f'/api/telemetry/{event_id}/0'
        for value in [{'samples': [{'time': 1, 'speed_mps': 3}], 'duration': 2},
                      {'samples': [], 'duration': 0}]:
            path.write_bytes(path.read_bytes() + b'x')
            with patch.object(module, 'RECORDING_SERVER', 'http://helper'), patch.object(
                    module, 'urlopen', return_value=self.helper_response(value)) as upstream:
                first = self.client.get(url)
                self.assertEqual(first.json, value)
                self.assertEqual(first.headers['Cache-Control'], 'private, max-age=3600')
                self.assertEqual(self.client.get(url).json, value)
                upstream.assert_called_once()
            self.assertEqual(playback.cached_telemetry(path, module.DATA / 'telemetry',
                                                      Mock(side_effect=AssertionError('cache missed'))), value)

    def test_telemetry_changed_source_invalidates_cache(self):
        path, event_id = self.playback_video()
        url = f'/api/telemetry/{event_id}/0'
        with patch.object(module, 'RECORDING_SERVER', 'http://helper'), patch.object(
                module, 'urlopen', side_effect=[self.helper_response({'samples': [], 'duration': 1}),
                                               self.helper_response({'samples': [], 'duration': 2})]) as upstream:
            self.assertEqual(self.client.get(url).json['duration'], 1)
            previous = path.stat()
            os.utime(path, ns=(previous.st_atime_ns, previous.st_mtime_ns + 1_000_000))
            self.assertEqual(self.client.get(url).json['duration'], 2)
            self.assertEqual(upstream.call_count, 2)

    def test_telemetry_errors_are_not_cached(self):
        _, event_id = self.playback_video()
        url = f'/api/telemetry/{event_id}/0'
        errors = [URLError('offline'), HTTPError('http://helper', 422, 'bad file', {}, None),
                  io.BytesIO(b'not json'), self.helper_response({'error': 'busy'})]
        with patch.object(module, 'RECORDING_SERVER', 'http://helper'):
            for error in errors:
                with patch.object(module, 'urlopen', side_effect=error if isinstance(error, Exception) else None,
                                  return_value=error):
                    self.assertIn(self.client.get(url).status_code, {422, 503})
                self.assertFalse(list((module.DATA / 'telemetry').glob('*.json')))
            with patch.object(module, 'urlopen', return_value=self.helper_response({'samples': [], 'duration': 0})):
                self.assertEqual(self.client.get(url).status_code, 200)

    def test_telemetry_mutating_source_is_not_published(self):
        path, _ = self.playback_video()
        def fetch():
            path.write_bytes(b'changed')
            return {'samples': [], 'duration': 1}
        with self.assertRaises(OSError):
            playback.cached_telemetry(path, module.DATA / 'telemetry', fetch)
        self.assertFalse(list((module.DATA / 'telemetry').glob('*.json')))

    def test_telemetry_concurrent_requests_deduplicate(self):
        path, _ = self.playback_video()
        entered, release = threading.Event(), threading.Event()
        def fetch():
            entered.set()
            self.assertTrue(release.wait(5))
            return {'samples': [], 'duration': 1}
        fetch_mock = Mock(side_effect=fetch)
        with ThreadPoolExecutor(max_workers=8) as pool:
            jobs = [pool.submit(playback.cached_telemetry, path, module.DATA / 'telemetry', fetch_mock)
                    for _ in range(8)]
            self.assertTrue(entered.wait(5))
            release.set()
            for job in jobs:
                self.assertEqual(job.result(timeout=5)['duration'], 1)
        fetch_mock.assert_called_once()
        self.assertEqual(len(playback.telemetry_locks), 32)

    def test_scrub_routes_lifecycle_and_source_invalidation(self):
        path, event_id = self.playback_video()
        cache = playback.ScrubCache()
        self.addCleanup(cache.pool.shutdown)
        future = Future()
        url = f'/api/scrub/{event_id}/0'
        directory = module.DATA / 'scrub'
        key = playback.source_key(path)
        metadata = dict(state='ready', width=240, height=136, columns=10,
                        frames=122, interval=0.5, duration=61)
        with patch.object(module, 'scrub_cache', cache), patch.object(cache.pool, 'submit', return_value=future):
            self.assertEqual(self.client.get(url).status_code, 202)
            self.assertEqual(self.client.get(url).json['state'], 'queued')
            future.set_running_or_notify_cancel()
            self.assertEqual(self.client.get(url).json['state'], 'loading')
            directory.mkdir(parents=True)
            (directory / (key + '.jpg')).write_bytes(b'\xff\xd8jpeg')
            self.assertEqual(self.client.get(url + '/image').status_code, 404)
            playback.atomic_json(directory / (key + '.json'), metadata)
            future.set_result(True)
            response = self.client.get(url)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json, dict(metadata, url=url + '/image'))
            with self.client.get(url + '/image') as image:
                self.assertEqual(image.data, b'\xff\xd8jpeg')
                self.assertEqual(image.headers['Cache-Control'], 'private, no-cache')
            restarted = playback.ScrubCache()
            self.addCleanup(restarted.pool.shutdown)
            self.assertEqual(restarted.status(path, directory), metadata)
            path.write_bytes(path.read_bytes() + b'changed')
            self.assertEqual(self.client.get(url + '/image').status_code, 404)
            self.assertEqual(self.client.get(url).status_code, 202)

    def test_scrub_failure_survives_restart_and_explicit_retry(self):
        path, _ = self.playback_video()
        cache = playback.ScrubCache()
        self.addCleanup(cache.pool.shutdown)
        directory = module.DATA / 'scrub'
        with patch.object(playback, 'generate_sprite', return_value=False) as generate:
            self.assertEqual(cache.status(path, directory)['state'], 'queued')
            next(iter(cache.jobs.values())).result(timeout=5)
            self.assertEqual(cache.status(path, directory)['state'], 'unavailable')
            restarted = playback.ScrubCache()
            self.addCleanup(restarted.pool.shutdown)
            self.assertEqual(restarted.status(path, directory)['state'], 'unavailable')
            self.assertEqual(restarted.status(path, directory, retry=True)['state'], 'queued')
            next(iter(restarted.jobs.values())).result(timeout=5)
            self.assertEqual(generate.call_count, 2)

    def test_scrub_warmer_orders_event_first_and_skips_finished_sprites(self):
        directory = module.DATA / 'scrub'
        paths = []
        for name in ['a', 'b', 'c', 'd']:
            path = module.SOURCES / f'{name}.mp4'
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(name.encode())
            paths.append(path)
        playback.atomic_json(directory / (playback.source_key(paths[3]) + '.json'), {'state': 'unavailable'})
        cache = playback.ScrubCache(warmers=0)
        self.addCleanup(cache.pool.shutdown)
        cache.warm(paths[:2], directory)
        cache.warm([paths[2], paths[1]], directory, first=True)
        cache.warm(paths, directory)
        self.assertEqual([Path(path).name for _, path in cache.backlog], ['c.mp4', 'b.mp4', 'a.mp4', 'd.mp4'])
        made, started, release = [], threading.Event(), threading.Event()
        def generate(path, directory, key):
            made.append(path.name)
            if path.name == 'b.mp4':
                started.set()
                release.wait(5)
            return True
        with patch.object(cache, 'generate', side_effect=generate):
            threading.Thread(target=cache.warm_loop, daemon=True).start()
            self.assertTrue(started.wait(5))
            self.assertEqual(cache.status(paths[1], directory)['state'], 'loading')
            release.set()
            for _ in range(100):
                if not cache.backlog and all(job.done() for job in cache.jobs.values()):
                    break
                time.sleep(.02)
        self.assertEqual(made, ['c.mp4', 'b.mp4', 'a.mp4'])

    def test_scrub_job_queue_is_bounded(self):
        path, _ = self.playback_video()
        cache = playback.ScrubCache()
        self.addCleanup(cache.pool.shutdown)
        pending = Future()
        cache.jobs = {str(index): pending for index in range(playback.MAX_JOBS)}
        with patch.object(cache.pool, 'submit') as submit:
            self.assertEqual(cache.status(path, module.DATA / 'scrub')['state'], 'queued')
            submit.assert_not_called()
        self.assertEqual(len(cache.jobs), 64)
        self.assertEqual(cache.pool._max_workers, 3)

    def test_playback_routes_reject_unknown_index_encrypted_and_outside_paths(self):
        path, event_id = self.playback_video()
        self.clip('local/EncryptedClips/RecentClips/2026-10-15_12-00-00-front.mp4')
        encrypted_id = hashlib.sha256(b'local/EncryptedClips/RecentClips/2026-10-15_12-00-00').hexdigest()
        for prefix in ['/api/scrub/', '/api/telemetry/']:
            for suffix in ['unknown/0', f'{event_id}/9999', f'{event_id}/-1', f'{encrypted_id}/0']:
                self.assertEqual(self.client.get(prefix + suffix).status_code, 404)
        self.assertEqual(self.client.get(f'/api/scrub/{encrypted_id}/0/image').status_code, 404)
        with patch.object(module, 'find_event', return_value={'kept': False, '_videos': [module.DATA / 'outside.mp4']}):
            self.assertEqual(self.client.get(f'/api/scrub/{event_id}/0').status_code, 404)
            self.assertEqual(self.client.get(f'/api/telemetry/{event_id}/0').status_code, 404)
        self.assertEqual(path.read_bytes(), b'origftyp-video')

    def test_sprite_atomic_publication_and_command_bounds(self):
        path, _ = self.playback_video()
        directory = module.DATA / 'scrub'
        key = playback.source_key(path)
        def run(command, **kwargs):
            if command[0] == 'ffprobe':
                self.assertEqual(kwargs['timeout'], 10)
                return subprocess.CompletedProcess(command, 0, b'{"format":{"duration":"1.5"}}')
            self.assertLessEqual(kwargs['timeout'], 80)
            self.assertEqual(command[command.index('-filter_threads') + 1], '1')
            self.assertEqual(command[command.index('-threads') + 1], '1')
            self.assertFalse((directory / (key + '.json')).exists())
            self.assertFalse((directory / (key + '.jpg')).exists())
            Path(command[-1]).write_bytes(b'\xff\xd8jpeg')
            return subprocess.CompletedProcess(command, 0, stderr=b'[Parsed_showinfo_4] n: 0\n[Parsed_showinfo_4] n: 1\n[Parsed_showinfo_4] n: 2')
        with patch.object(playback.subprocess, 'run', side_effect=run):
            self.assertTrue(playback.generate_sprite(path, directory, key))
        self.assertEqual(playback.read_json(directory / (key + '.json'))['frames'], 3)
        self.assertFalse(list(directory.glob('*.pending*')))

    def test_sprite_allows_partial_trailing_row(self):
        path, _ = self.playback_video()
        directory = module.DATA / 'scrub'
        key = playback.source_key(path)
        stderr = '\n'.join(f'[Parsed_showinfo_4] n: {i}' for i in range(120)).encode()
        def run(command, **kwargs):
            if command[0] == 'ffprobe':
                return subprocess.CompletedProcess(command, 0, b'{"format":{"duration":"60.077"}}')
            Path(command[-1]).write_bytes(b'\xff\xd8jpeg')
            return subprocess.CompletedProcess(command, 0, stderr=stderr)
        with patch.object(playback.subprocess, 'run', side_effect=run):
            self.assertTrue(playback.generate_sprite(path, directory, key))
        meta = playback.read_json(directory / (key + '.json'))
        self.assertEqual(meta['state'], 'ready')
        self.assertEqual(meta['frames'], 120)

    def test_sprite_rejects_long_duration_and_changed_source(self):
        path, _ = self.playback_video()
        directory = module.DATA / 'scrub'
        key = playback.source_key(path)
        with patch.object(playback.subprocess, 'run', return_value=subprocess.CompletedProcess(
                [], 0, b'{"format":{"duration":"121"}}')) as run:
            self.assertFalse(playback.generate_sprite(path, directory, key))
            self.assertEqual(run.call_count, 1)
        def mutate(command, **kwargs):
            if command[0] == 'ffprobe':
                return subprocess.CompletedProcess(command, 0, b'{"format":{"duration":"0.5"}}')
            Path(command[-1]).write_bytes(b'\xff\xd8jpeg')
            path.write_bytes(b'changed')
            return subprocess.CompletedProcess(command, 0, stderr=b'[Parsed_showinfo_4] n: 0')
        with patch.object(playback.subprocess, 'run', side_effect=mutate):
            self.assertFalse(playback.generate_sprite(path, directory, key))
        self.assertFalse(list(directory.iterdir()))

    def test_atomic_json_failure_preserves_previous_value(self):
        target = module.DATA / 'telemetry' / 'atomic.json'
        playback.atomic_json(target, {'old': True})
        with patch.object(playback.os, 'replace', side_effect=OSError('disk full')):
            with self.assertRaises(OSError):
                playback.atomic_json(target, {'new': True})
        self.assertEqual(playback.read_json(target), {'old': True})
        self.assertEqual(list(target.parent.iterdir()), [target])

    def test_hls_lock_and_encoder_args(self):
        hls = importlib.import_module(module.HlsCache.__module__)
        cache = hls.HlsCache()
        # Grid cache keys carry a 'grid-' prefix and must map to a valid lock shard.
        p, _ = self.playback_video()
        gkey = hls.grid_cache_key({'front': p}, 'grid-mobile')
        self.assertTrue(gkey.startswith('grid-'))
        lock = cache._lock_for(gkey)
        self.assertIn(lock, cache.locks)
        # VAAPI uses CQP (supported by Debian main intel-media-va-driver on UHD GPUs).
        va = hls._encoder_args('vaapi', 2400, 3500, fps=24, qp=24)
        self.assertIn('-rc_mode', va)
        self.assertEqual(va[va.index('-rc_mode') + 1], 'CQP')
        self.assertEqual(va[va.index('-qp') + 1], '24')
        self.assertNotIn('-b:v', va)
        sw = hls._encoder_args('software', 2200, 3200, fps=24)
        self.assertIn('libx264', sw)
        self.assertIn('-b:v', sw)


if __name__ == '__main__':
    unittest.main()
