"""Actual OpenAI SDK requests against an isolated HTTP provider fixture."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

import transcript
import worker


class ProviderSDKTests(unittest.TestCase):
    def test_actual_sdk_chat_and_whisper_requests_use_configured_models_and_timestamps(self):
        requests = []
        clip = {'title': 'Opening', 'start_time': 0, 'end_time': 6,
                'virality_score': 80, 'hook_sentence': 'A surprising opening'}
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers['Content-Length']))
                requests.append((self.path, {name.lower(): value for name, value in self.headers.items()}, body))
                if self.path == '/v1/chat/completions':
                    result = {'id': 'fixture', 'object': 'chat.completion', 'created': 0,
                              'model': 'fixture-model', 'choices': [{'index': 0, 'finish_reason': 'stop',
                                'message': {'role': 'assistant', 'content': json.dumps({'clips': [clip]})}}]}
                elif self.path == '/v1/audio/transcriptions':
                    result = {'text': 'A surprising opening', 'language': 'en', 'duration': 6,
                              'segments': [{'id': 0, 'start': 0, 'end': 6, 'text': 'A surprising opening'}]}
                else:
                    self.send_error(404)
                    return
                encoded = json.dumps(result).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)
            def log_message(self, *_):
                pass
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with patch.dict(os.environ, {'LLM_API_KEY': 'fixture-analysis', 'LLM_BASE_URL': 'https://provider.example/v1',
                                        'LLM_MODEL': 'fixture-model', 'OPENAI_API_KEY': 'fixture-whisper'}, clear=True), \
                 worker.make_llm_client() as llm, worker.make_openai_client_or_none() as whisper, \
                 tempfile.TemporaryDirectory() as directory:
                # The production configuration requires HTTPS. Only this test
                # redirects the clients to the local fixture's HTTP transport.
                llm.base_url = whisper.base_url = f'http://127.0.0.1:{server.server_port}/v1/'
                audio = Path(directory) / 'audio.mp3'
                audio.write_bytes(b'fixture audio request bytes')
                segments = transcript._whisper_segments(whisper, str(audio))
                clips = worker.analyze_clips(segments, 6, client=llm)
                self.assertEqual(clips[0]['start_time'], 0)
                self.assertEqual(clips[0]['virality_score'], 80)
                self.assertEqual(len(requests), 2)
                audio_request, chat_request = requests
                self.assertEqual(audio_request[1]['authorization'], 'Bearer fixture-whisper')
                self.assertIn(b'whisper-1', audio_request[2])
                self.assertIn(b'timestamp_granularities', audio_request[2])
                self.assertIn(b'segment', audio_request[2])
                self.assertEqual(chat_request[1]['authorization'], 'Bearer fixture-analysis')
                payload = json.loads(chat_request[2])
                self.assertEqual(payload['model'], 'fixture-model')
                self.assertEqual(payload['response_format'], {'type': 'json_object'})
                self.assertIn('[00:00:00.000 -> 00:00:06.000]', payload['messages'][1]['content'])
                self.assertFalse(any(name.lower() == 'originator' for _, headers, _ in requests for name in headers))
                self.assertFalse(any('claude-code' in headers.get('user-agent', '') for _, headers, _ in requests))
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


if __name__ == '__main__':
    unittest.main()
