"""Owned synthetic video: real HTTP download, FFmpeg cuts and storage bytes.

Only DNS validation is overridden for this loopback fixture. Production always
requires public addresses. Queue/storage doubles never touch Supabase resources.
"""
import contextlib
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit

import media
import worker
from test_worker_queue import FakeQueue


class MediaTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.directory = tempfile.TemporaryDirectory(prefix='clipper-owned-fixture-')
        cls.root = Path(cls.directory.name)
        cls.source = cls.root / 'owned.mp4'
        subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-y', '-f', 'lavfi',
                        '-i', 'testsrc2=size=320x180:rate=24', '-f', 'lavfi',
                        '-i', 'sine=frequency=440:sample_rate=44100', '-t', '18',
                        '-c:v', 'libx264', '-threads', '2', '-pix_fmt', 'yuv420p',
                        '-c:a', 'aac', '-movflags', '+faststart', str(cls.source)], check=True)
        cls.contents = cls.source.read_bytes()
        contents = cls.contents
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path == '/redirect':
                    self.send_response(302)
                    self.send_header('Location', '/owned.mp4')
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header('Content-Type', 'video/mp4')
                self.send_header('Content-Length', str(len(contents)))
                self.end_headers()
                self.wfile.write(contents)
            def log_message(self, *_):
                pass
        cls.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.url = f'http://127.0.0.1:{cls.server.server_port}/owned.mp4'

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()
        cls.directory.cleanup()

    def fixture_target(self, url):
        parsed = urlsplit(url)
        return parsed, '127.0.0.1', self.server.server_port

    def test_url_to_three_real_uploaded_mp4s_and_local_cleanup(self):
        queue = FakeQueue()
        queue.row['video_url'] = self.url
        scratch = []
        download = media.download_source
        def capture(url, destination):
            scratch.append(destination.parent)
            return download(url, destination)
        with patch.dict(os.environ, {'LLM_API_KEY': '', 'AGENTROUTER_API_KEY': '', 'OPENAI_API_KEY': '', 'LLM_BASE_URL': '', 'LLM_MODEL': '', 'CLIPS_STORAGE_BUCKET': 'clips'}), \
             patch.object(media, 'public_target', side_effect=self.fixture_target), \
             patch.object(media, 'download_source', side_effect=capture), \
             contextlib.redirect_stdout(io.StringIO()):
            clips = worker.process_video_job(queue, dict(queue.row))
        self.assertEqual(queue.row['status'], 'completed')
        self.assertEqual(len(clips), 3)
        self.assertTrue(all(not path.exists() for path in scratch))
        for clip in clips:
            self.assertEqual(clip['selection_source'], 'preview')
            uploaded = queue.storage.objects[clip['object_path']]
            self.assertEqual(hashlib.sha256(uploaded).hexdigest(), clip['sha256'])
            with tempfile.TemporaryDirectory() as directory:
                downloaded = Path(directory) / 'download.mp4'
                downloaded.write_bytes(uploaded)
                checked = media.validate_mp4(downloaded, 6)
                self.assertEqual((checked['width'], checked['height']), (320, 180))

    def test_real_duration_is_metered_before_transcription_or_rendering(self):
        queue = FakeQueue()
        queue.row['video_url'] = self.url
        queue.hold_result = {'status': 'insufficient'}
        with patch.object(media, 'public_target', side_effect=self.fixture_target), \
             patch.object(worker.transcript_mod, 'get_transcript') as transcribe, \
             patch.object(media, 'render_clips') as render, \
             contextlib.redirect_stdout(io.StringIO()):
            self.assertIsNone(worker.process_video_job(queue, dict(queue.row)))
        self.assertEqual(queue.credit_holds[0]['p_duration_ms'], 18000)
        self.assertEqual(queue.row['status'], 'failed')
        transcribe.assert_not_called()
        render.assert_not_called()

    def test_silent_video_is_playable_without_an_audio_stream(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / 'silent.mp4'
            subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-y', '-i', str(self.source),
                            '-an', '-c:v', 'copy', str(source)], check=True)
            rendered = media.render_clips(source, [{'start_time': 2, 'end_time': 4}], Path(directory))
            self.assertEqual(len(rendered), 1)
            self.assertEqual(media.validate_mp4(rendered[0][0], 2)['width'], 320)

    def test_all_selected_offsets_are_rendered(self):
        suggestions = [{'title': str(i), 'start_time': i * 3, 'end_time': i * 3 + 2,
                        'virality_score': 90 - i} for i in range(4)]
        with tempfile.TemporaryDirectory() as directory:
            results = media.render_clips(self.source, suggestions, Path(directory))
            self.assertEqual(len(results), 4)
            self.assertEqual([c['start_time'] for _, c in results], [0, 3, 6, 9])
            # Compare the decoded first frame against the source at each cut.
            def frame(path, start):
                return subprocess.run(['ffmpeg', '-v', 'error', '-ss', str(start), '-i', str(path),
                                       '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
                                      capture_output=True, check=True).stdout
            for output, metadata in results:
                original, cut = frame(self.source, metadata['start_time']), frame(output, 0)
                self.assertEqual(len(original), len(cut))
                self.assertLess(sum(abs(a - b) for a, b in zip(original, cut)) / len(cut), 12)

    def test_smart_crop_removes_baked_bars_and_blur_keeps_the_full_frame(self):
        with tempfile.TemporaryDirectory() as directory:
            workdir = Path(directory)
            letterboxed = workdir / 'letterboxed.mp4'
            subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=red:size=200x100:rate=8',
                            '-t', '3', '-vf', 'pad=200:160:0:30:black', '-pix_fmt', 'yuv420p', str(letterboxed)], check=True)
            bars = media.detect_letterbox(letterboxed, 3)
            self.assertEqual(bars, (200, 100, 0, 30))
            self.assertIn('crop=200:100:0:30', media.framing_filter('smart_crop', bars))
            self.assertIn('scale=1080:1920', media.framing_filter('smart_crop', bars))
            self.assertIn('force_original_aspect_ratio=decrease', media.framing_filter('blur_backdrop'))
            self.assertIn('boxblur=', media.framing_filter('blur_backdrop'))
            settings = [{'start_time': 1, 'end_time': 2}]
            for framing in ('smart_crop', 'blur_backdrop'):
                with self.subTest(framing=framing):
                    captions = [{'start': .5, 'end': 1.5, 'text': 'A real caption'}] if framing == 'blur_backdrop' else None
                    output, meta = media.render_clips(letterboxed, settings, workdir, framing, caption_segments=captions)[0]
                    self.assertEqual((meta['width'], meta['height']), (1080, 1920))
                    self.assertTrue(output.exists())
                    if captions:
                        self.assertIn('00:00:00,000 --> 00:00:00,500', (workdir / 'clip-1.srt').read_text())

    def test_smart_count_applies_credits_and_manual_cap_after_analyzing_full_source(self):
        suggestions = [{'start_time': i * 60, 'end_time': i * 60 + 15, 'virality_score': i + 80}
                       for i in range(6)]
        segments = [{'start': 0, 'end': 10, 'text': 'Beginning'}, {'start': 300, 'end': 315, 'text': 'Final reveal'}]
        with tempfile.TemporaryDirectory() as directory, \
             patch.object(media, 'download_source'), patch.object(media, 'probe', return_value=(None, None, 320)), \
             patch.object(worker, 'analysis_config', return_value=True), \
             patch.object(worker.transcript_mod, 'get_transcript', return_value={'segments': segments, 'source': 'whisper'}), \
             patch.object(worker, 'analyze_clips', return_value=suggestions) as analyze, \
             patch.object(media, 'render_clips', side_effect=lambda _, selected, *_args, **_kw: selected) as render:
            for capacity, cap, expected in [(8, None, 6), (4, None, 4), (7, 2, 2), (2, 5, 2)]:
                with self.subTest(capacity=capacity, cap=cap):
                    selected, source, extra = worker.build_video(self.url, Path(directory), authorize=lambda _: capacity,
                                                                clip_limit=cap, priority_prompt='Final reveal', burn_captions=True)
                    self.assertEqual(source, 'whisper')
                    self.assertEqual(len(selected), expected)
                    self.assertEqual(extra, 6 - expected)
                    self.assertEqual(selected[0]['start_time'], 300)
                    analyze.assert_called_with(segments, 320, priority_prompt='Final reveal')
                    self.assertIs(render.call_args.kwargs['caption_segments'], segments)

    def test_failed_download_records_failure_and_cleans_scratch(self):
        queue = FakeQueue()
        scratch = []
        def fail(_url, destination):
            scratch.append(destination.parent)
            destination.write_bytes(b'partial')
            raise ValueError('download failed')
        with patch.object(media, 'download_source', side_effect=fail), contextlib.redirect_stdout(io.StringIO()):
            self.assertIsNone(worker.process_video_job(queue, dict(queue.row)))
        self.assertEqual(queue.row['status'], 'failed')
        self.assertEqual(queue.row['clips'], [])
        self.assertTrue(all(not path.exists() for path in scratch))

    def test_transcription_and_ai_selection_render_real_timed_clips(self):
        transcribed = []
        prompts = []
        def transcribe(**request):
            contents = request['file'].read()
            self.assertGreater(len(contents), 0)
            self.assertLess(len(contents), worker.transcript_mod.WHISPER_MAX_BYTES)
            self.assertEqual(request['response_format'], 'verbose_json')
            transcribed.append(True)
            return {'segments': [
                {'start': 0, 'end': 6, 'text': 'The surprising opening hook'},
                {'start': 6, 'end': 12, 'text': 'The practical next step'},
                {'start': 12, 'end': 18, 'text': 'A useful final lesson'},
            ]}
        def analyze(**request):
            prompts.append(request['messages'][1]['content'])
            return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=json.dumps({'clips': [
                {'title': 'Opening', 'start_time': 0, 'end_time': 6, 'hook_sentence': 'The surprising opening hook', 'virality_score': 80},
                {'title': 'Next step', 'start_time': 6, 'end_time': 12, 'hook_sentence': 'The practical next step', 'virality_score': 75},
            ]})))])
        whisper = SimpleNamespace(audio=SimpleNamespace(transcriptions=SimpleNamespace(create=transcribe)))
        llm = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=analyze)))
        with tempfile.TemporaryDirectory() as directory, \
             patch.dict(os.environ, {'LLM_API_KEY': 'fixture-only', 'LLM_BASE_URL': 'https://fixture.invalid', 'LLM_MODEL': 'fixture-model'}), \
             patch.object(media, 'public_target', side_effect=self.fixture_target), \
             patch.object(worker, 'make_llm_client', return_value=llm), \
             patch.object(worker.transcript_mod, '_download_audio', side_effect=AssertionError('Must use downloaded source')), \
             contextlib.redirect_stdout(io.StringIO()):
            rendered, source, extra = worker.build_video(self.url, Path(directory), whisper)
            self.assertEqual(extra, 0)
            self.assertEqual(source, 'whisper')
            self.assertEqual(len(rendered), 2)
            self.assertTrue(transcribed)
            self.assertIn('[00:00:06.000 -> 00:00:12.000] The practical next step', prompts[0])
            for path, clip in rendered:
                self.assertEqual(clip['selection_source'], 'ai')
                self.assertEqual(media.validate_mp4(path, 6)['width'], 320)

    def test_private_targets_and_credentials_rejected(self):
        for url in ('http://127.0.0.1/video', 'http://[::1]/video', 'http://169.254.169.254/video',
                    'file:///etc/passwd', 'https://user:pass@example.com/video', 'http://example.com:8080/video'):
            with self.assertRaises(ValueError):
                media.public_target(url)

    def test_private_redirect_target_is_rejected_before_connecting(self):
        actual = media.public_target
        def first_public(url):
            if url.endswith('/redirect'):
                return self.fixture_target(url)
            return actual(url)
        with tempfile.TemporaryDirectory() as directory, patch.object(media, 'public_target', side_effect=first_public):
            with self.assertRaises(ValueError):
                media.download_source(self.url.replace('/owned.mp4', '/redirect'), Path(directory) / 'source')

    def test_stream_size_limit_and_invalid_media(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(media, 'public_target', side_effect=self.fixture_target), \
             patch.object(media, 'MAX_SOURCE_BYTES', 10):
            with self.assertRaises(ValueError):
                media.download_source(self.url, Path(directory) / 'source')
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'invalid.mp4'
            path.write_bytes(b'not a video')
            with self.assertRaises(RuntimeError):
                media.validate_mp4(path)

    def test_invalid_timestamps_fail_before_rendering(self):
        for start, end in ((float('nan'), 10), (-1, 10), (0, float('inf')), (20, 25), (5, 3)):
            with tempfile.TemporaryDirectory() as directory, self.assertRaises(ValueError):
                media.render_clips(self.source, [{'start_time': start, 'end_time': end}], Path(directory))

    def test_job_deadline_and_missing_time_budget(self):
        import time
        with self.assertRaises(TimeoutError), media.job_deadline(0.02):
            time.sleep(0.1)
        with patch.object(worker, 'reap_stale_jobs'), patch.object(worker, 'claim_job') as claim, \
             contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(worker.run_queue(FakeQueue(), budget_seconds=1), 0)
            claim.assert_not_called()


if __name__ == '__main__':
    unittest.main()
