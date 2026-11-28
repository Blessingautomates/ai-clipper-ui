"""YouTube ingestion with a local yt-dlp substitute."""
from pathlib import Path
import base64
import os
import tempfile
import unittest
from unittest.mock import MagicMock, patch

from yt_dlp.downloader.http import HttpFD
from yt_dlp.extractor.youtube import YoutubeIE
from yt_dlp.utils import DownloadError

import media


URL = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'


class YouTubeTests(unittest.TestCase):
    def test_single_video_links_are_normalized_before_extraction(self):
        with patch.object(media, 'download_youtube') as download:
            for link in ('https://youtu.be/dQw4w9WgXcQ?si=ignored', URL + '&list=ignored',
                         'https://www.youtube.com/shorts/dQw4w9WgXcQ',
                         'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ'):
                media.download_source(link, Path('fixture'))
                download.assert_called_with(URL, Path('fixture'))
        for link in ('https://www.youtube.com/playlist?list=example',
                     'https://youtu.be/dQw4w9WgXcQ/extra', 'https://www.youtube.com:80/watch?v=dQw4w9WgXcQ',
                     'https://user:secret@www.youtube.com/watch?v=dQw4w9WgXcQ'):
            with self.assertRaisesRegex(media.YouTubeSourceError, 'single YouTube video'):
                media.canonical_youtube_url(link)
        self.assertIsNone(media.canonical_youtube_url('https://youtube.com.example.com/owned.mp4'))

    def run_download(self, extract):
        downloader = MagicMock()

        def configure(options):
            downloader.__enter__.return_value.extract_info.side_effect = lambda *args, **kwargs: extract(options, *args, **kwargs)
            return downloader

        with tempfile.TemporaryDirectory() as directory, patch('yt_dlp.YoutubeDL', side_effect=configure):
            return media.download_youtube(URL, Path(directory) / 'video').read_bytes()

    def test_download_selects_bounded_https_formats_and_keeps_a_local_file(self):
        formats = [{'format_id': str(height), 'height': height, 'ext': 'mp4', 'filesize': size,
                    'url': f'https://example.invalid/{height}.mp4', 'vcodec': 'avc1', 'acodec': 'mp4a'}
                   for height, size in [(360, 10), (720, media.MAX_SOURCE_BYTES + 1), (1080, 20)]]

        def transfer(_downloader, filename, info):
            self.assertEqual(info['format_id'], '360')
            Path(filename).write_bytes(b'fixture')
            return True

        with tempfile.TemporaryDirectory() as directory, \
             patch.object(YoutubeIE, '_real_initialize'), \
             patch.object(YoutubeIE, '_real_extract', return_value={
                 'id': 'dQw4w9WgXcQ', 'title': 'Fixture', 'duration': 42, 'formats': formats,
             }) as extract, patch.object(HttpFD, 'real_download', autospec=True, side_effect=transfer):
            path = media.download_youtube(URL, Path(directory) / 'source.video')
            self.assertEqual(path.read_bytes(), b'fixture')
            extract.assert_called_once_with(URL)

    def test_oversized_long_live_and_restricted_sources_fail_clearly(self):
        def metadata(info):
            return lambda opts, *_args, **_kwargs: opts['match_filter'](info, incomplete=False)

        def blocked(*_args, **_kwargs):
            raise DownloadError('Sign in to confirm you’re not a bot. See private provider diagnostic')

        def oversized(opts, *_args, **_kwargs):
            opts['progress_hooks'][0]({'downloaded_bytes': media.MAX_SOURCE_BYTES + 1})

        for extract, message in ((metadata({'duration': 1801}), '30 minute limit'),
                                 (metadata({'duration': None}), 'verify the YouTube video duration'),
                                 (metadata({'live_status': 'is_live'}), 'finished YouTube video'),
                                 (oversized, '256 MB limit'), (blocked, 'blocked the worker with a bot check')):
            with self.subTest(message=message), self.assertRaisesRegex(media.YouTubeSourceError, message) as raised:
                self.run_download(extract)
            self.assertNotIn('private provider diagnostic', str(raised.exception))

    def test_runtime_ipv4_cookie_file_and_proxy_are_scoped_to_extraction(self):
        cookie = b'# Netscape HTTP Cookie File\n'
        lookup = []

        def extract(options, *_args, **_kwargs):
            self.assertEqual(options['js_runtimes'], {'node': {}})
            self.assertEqual(options['source_address'], '0.0.0.0')
            self.assertEqual(options['proxy'], 'https://fixture.invalid:8443')
            lookup.append(Path(options['cookiefile']))
            self.assertEqual(lookup[0].read_bytes(), cookie)
            Path(options['outtmpl']).write_bytes(b'fixture')

        with patch.dict(os.environ, {'YOUTUBE_COOKIES_B64': base64.b64encode(cookie).decode(),
                                     'YOUTUBE_PROXY_URL': 'https://fixture.invalid:8443'}):
            self.assertEqual(self.run_download(extract), b'fixture')
        self.assertFalse(lookup[0].exists())

    def test_invalid_url_and_private_video_have_distinct_errors(self):
        for diagnostic, message in [('Unsupported URL: https://bad.invalid', 'URL is invalid'),
                                    ('Private video. Sign in', 'video is private')]:
            def fail(*_args, **_kwargs):
                raise DownloadError(diagnostic)
            with self.assertRaisesRegex(media.YouTubeSourceError, message):
                self.run_download(fail)
