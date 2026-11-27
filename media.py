"""Bounded video ingestion and local-only FFmpeg rendering."""
from __future__ import annotations

import contextlib
import hashlib
import http.client
import ipaddress
import json
import math
from pathlib import Path
import re
import signal
import socket
import subprocess
import time
from urllib.parse import parse_qs, urljoin, urlsplit

MAX_SOURCE_BYTES = 256 * 1024 * 1024
MAX_SOURCE_SECONDS = 30 * 60
JOB_BUDGET_SECONDS = 20 * 60
YOUTUBE_DOMAINS = ('youtube.com', 'youtube-nocookie.com', 'youtu.be')
YOUTUBE_HOSTS = frozenset((*YOUTUBE_DOMAINS, 'www.youtube.com', 'm.youtube.com',
                           'music.youtube.com', 'www.youtube-nocookie.com'))
YOUTUBE_ID = r'[A-Za-z0-9_-]{11}'


class YouTubeSourceError(ValueError):
    pass


def canonical_youtube_url(url):
    parsed = urlsplit(url)
    host = (parsed.hostname or '').removesuffix('.')
    if not any(host == domain or host.endswith('.' + domain) for domain in YOUTUBE_DOMAINS):
        return None
    default_port = 443 if parsed.scheme == 'https' else 80
    if host in YOUTUBE_HOSTS and parsed.scheme in ('http', 'https') and not parsed.username \
            and not parsed.password and parsed.port in (None, default_port):
        if host == 'youtu.be':
            match = re.fullmatch(rf'/({YOUTUBE_ID})/?', parsed.path)
        elif parsed.path == '/watch':
            candidate = parse_qs(parsed.query, keep_blank_values=True).get('v', [''])[0]
            match = re.fullmatch(rf'({YOUTUBE_ID})', candidate)
        else:
            match = re.fullmatch(rf'/(?:shorts|embed|live|v)/({YOUTUBE_ID})/?', parsed.path)
        if match:
            return f'https://www.youtube.com/watch?v={match[1]}'
    raise YouTubeSourceError('Use a link to a single YouTube video.')


def download_youtube(url, destination: Path):
    from yt_dlp import YoutubeDL
    from yt_dlp.utils import DownloadError

    deadline = time.monotonic() + 300

    def check_metadata(info, *, incomplete):
        if info.get('live_status') in ('is_live', 'is_upcoming', 'post_live') or info.get('is_live'):
            raise YouTubeSourceError('Use a finished YouTube video. Live streams and premieres are unsupported.')
        if incomplete:
            return
        duration = info.get('duration')
        if not isinstance(duration, (int, float)) or not math.isfinite(duration) or duration <= 0:
            raise YouTubeSourceError('Could not verify the YouTube video duration.')
        if duration > MAX_SOURCE_SECONDS:
            raise YouTubeSourceError('YouTube video exceeds the 30 minute limit.')

    def check_progress(progress):
        if time.monotonic() > deadline:
            raise YouTubeSourceError('YouTube download exceeded five minutes.')
        if max((progress.get(field) or 0 for field in ('downloaded_bytes', 'total_bytes'))) > MAX_SOURCE_BYTES:
            raise YouTubeSourceError('YouTube video exceeds the 256 MB limit.')

    class QuietLogger:
        def debug(self, _message):
            pass

        warning = error = debug

    filters = f'[protocol=https][height<=720][filesize<=?{MAX_SOURCE_BYTES}]'
    options = {
        'allowed_extractors': ['Youtube'], 'noplaylist': True,
        'format': f'best[ext=mp4]{filters}/best{filters}',
        'outtmpl': str(destination), 'max_filesize': MAX_SOURCE_BYTES,
        'match_filter': check_metadata, 'progress_hooks': [check_progress],
        'socket_timeout': 20, 'retries': 1, 'extractor_retries': 1,
        'quiet': True, 'noprogress': True, 'logger': QuietLogger(),
        'js_runtimes': {'node': {}},
    }
    try:
        with YoutubeDL(options) as downloader:
            downloader.extract_info(url, ie_key='Youtube')
    except DownloadError:
        raise YouTubeSourceError(
            'Could not download this YouTube video. It may be unavailable, private, restricted, '
            'blocked by YouTube, or missing a supported video format. Try a public video or upload an MP4.'
        ) from None
    if not destination.is_file() or destination.stat().st_size == 0:
        raise YouTubeSourceError('No downloadable YouTube video within the 256 MB limit was found.')
    if destination.stat().st_size > MAX_SOURCE_BYTES:
        raise YouTubeSourceError('YouTube video exceeds the 256 MB limit.')
    return destination


@contextlib.contextmanager
def job_deadline(seconds=JOB_BUDGET_SECONDS):
    """Actions/Linux worker: interrupt even a stalled external API request."""
    def expired(*_):
        raise TimeoutError('Video processing exceeded its time limit')
    old_handler = signal.signal(signal.SIGALRM, expired)
    old_timer = signal.setitimer(signal.ITIMER_REAL, seconds)
    try:
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, *old_timer)
        signal.signal(signal.SIGALRM, old_handler)


def public_target(url):
    parsed = urlsplit(url)
    if parsed.scheme not in ('http', 'https') or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError('Use a public HTTP or HTTPS direct video URL')
    port = parsed.port or (443 if parsed.scheme == 'https' else 80)
    if port not in (80, 443):
        raise ValueError('Video URL must use port 80 or 443')
    addresses = socket.getaddrinfo(parsed.hostname, port, type=socket.SOCK_STREAM)
    if not addresses or any(not ipaddress.ip_address(item[4][0]).is_global for item in addresses):
        raise ValueError('Video URL must resolve only to public internet addresses')
    return parsed, addresses[0][4][0], port


def download_source(url, destination: Path):
    """No proxies; pin each connection to its checked IP, retaining TLS SNI.

    Validate every direct-URL redirect too. FFmpeg receives only local files.
    """
    youtube_url = canonical_youtube_url(url)
    if youtube_url:
        return download_youtube(youtube_url, destination)
    deadline = time.monotonic() + 300
    for _ in range(6):
        parsed, address, port = public_target(url)
        connection_type = http.client.HTTPSConnection if parsed.scheme == 'https' else http.client.HTTPConnection
        connection = connection_type(parsed.hostname, port, timeout=30)
        connection._create_connection = lambda *_args, **_kwargs: socket.create_connection((address, port), timeout=30)
        try:
            path = parsed.path or '/'
            if parsed.query:
                path += '?' + parsed.query
            connection.request('GET', path, headers={'User-Agent': 'ToolStackClipper/1.0', 'Accept-Encoding': 'identity'})
            response = connection.getresponse()
            if response.status in (301, 302, 303, 307, 308):
                location = response.getheader('Location')
                if not location:
                    raise ValueError('Video URL returned a redirect without a destination')
                url = urljoin(url, location)
                continue
            if response.status != 200:
                raise ValueError(f'Video download returned HTTP {response.status}')
            if 'text/html' in (response.getheader('Content-Type') or '').lower():
                raise ValueError('This URL is a webpage. Please use a direct video file URL')
            length = response.getheader('Content-Length')
            if length and int(length) > MAX_SOURCE_BYTES:
                raise ValueError('Source video exceeds the 256 MB limit')
            size = 0
            with destination.open('wb') as handle:
                while True:
                    if time.monotonic() > deadline:
                        raise TimeoutError('Video download exceeded five minutes')
                    block = response.read(256 * 1024)
                    if not block:
                        break
                    size += len(block)
                    if size > MAX_SOURCE_BYTES:
                        raise ValueError('Source video exceeds the 256 MB limit')
                    handle.write(block)
            if not size or (length and size != int(length)):
                raise ValueError('Video download is empty or incomplete')
            return destination
        finally:
            connection.close()
    raise ValueError('Video URL redirected too many times')


def run(command, timeout=180):
    result = subprocess.run(command, capture_output=True, text=True, timeout=timeout)
    if result.returncode:
        # Avoid publishing raw FFmpeg output/URLs or provider credentials to jobs.
        raise RuntimeError(f'{Path(command[0]).name} could not process the video')
    return result.stdout


def probe(path: Path):
    info = json.loads(run(['ffprobe', '-v', 'error', '-protocol_whitelist', 'file,pipe',
                           '-show_format', '-show_streams', '-of', 'json', str(path)]))
    duration = float(info.get('format', {}).get('duration', 0))
    video = next((s for s in info.get('streams', []) if s.get('codec_type') == 'video'), None)
    if not video or not math.isfinite(duration) or duration <= 0:
        raise ValueError('Source has no playable video stream or valid duration')
    return info, video, duration


def preview_timestamps(duration):
    """Deterministic, honestly labelled selections when no AI keys are set."""
    count = min(3, max(1, int(duration // 5)))
    length = min(30.0, duration / count)
    return [{
        'clip_number': index + 1, 'title': f'Clip {index + 1}',
        'start_time': round(index * duration / count, 3),
        'end_time': round(min(duration, index * duration / count + length), 3),
        'selection_source': 'preview', 'suggested_caption': '',
    } for index in range(count)]


def render_clips(source: Path, suggestions, workdir: Path, framing='original', *, source_duration=None):
    if source_duration is None:
        _, _, source_duration = probe(source)
    if source_duration > MAX_SOURCE_SECONDS:
        raise ValueError('Source video exceeds the 30 minute limit')
    filters = 'scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1'
    if framing == 'vertical':
        # Center-crop using the displayed aspect ratio, including anamorphic sources.
        sar = 'if(gt(sar,0),sar,1)'
        filters = (f"crop=w='max(2,trunc(min(iw,ih*9/16/{sar})/2)*2)'"
                   f":h='max(2,trunc(min(ih,iw*{sar}*16/9)/2)*2)',scale=540:960,setsar=1")
    elif framing != 'original':
        raise ValueError('Unsupported clip framing')
    chosen = sorted(suggestions, key=lambda c: -(c.get('virality_score') or 0))[:3]
    rendered = []
    for index, suggestion in enumerate(chosen, 1):
        start, end = float(suggestion['start_time']), float(suggestion['end_time'])
        if not math.isfinite(start) or not math.isfinite(end) or start < 0 or end <= start or start >= source_duration:
            raise ValueError('Suggested clip timestamps are invalid')
        end = min(end, source_duration, start + 90)
        output = workdir / f'clip-{index}.mp4'
        run(['ffmpeg', '-nostdin', '-v', 'error', '-y', '-protocol_whitelist', 'file,pipe',
             '-ss', f'{start:.3f}', '-i', str(source), '-t', f'{end - start:.3f}',
             '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn',
             '-vf', filters,
             '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
             '-threads', '2', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart',
             '-map_metadata', '-1', str(output)], timeout=240)
        metadata = validate_mp4(output, end - start)
        rendered.append((output, {**suggestion, **metadata, 'clip_number': index,
                                  'start_time': start, 'end_time': end}))
    if not rendered:
        raise ValueError('No usable clip timestamps were suggested')
    return rendered


def validate_mp4(path: Path, expected_duration=None):
    info, video, duration = probe(path)
    audio = [s for s in info['streams'] if s.get('codec_type') == 'audio']
    if 'mp4' not in info['format']['format_name'] or video['codec_name'] != 'h264' or video.get('pix_fmt') != 'yuv420p':
        raise ValueError('Rendered clip is not a browser compatible MP4')
    if any(stream.get('codec_name') != 'aac' for stream in audio):
        raise ValueError('Rendered clip has incompatible audio')
    if expected_duration is not None and abs(duration - expected_duration) > 0.5:
        raise ValueError('Rendered clip duration differs from suggested timestamps')
    # Decode the entire result; metadata alone does not prove it plays.
    run(['ffmpeg', '-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'file,pipe',
         '-i', str(path), '-f', 'null', '-'], timeout=120)
    return {'duration_seconds': round(duration, 3), 'width': video['width'], 'height': video['height'],
            'size_bytes': path.stat().st_size, 'content_type': 'video/mp4',
            'sha256': hashlib.sha256(path.read_bytes()).hexdigest()}
