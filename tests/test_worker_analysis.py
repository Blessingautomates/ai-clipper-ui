"""Provider selection and timestamp integrity, without keys or provider access."""
import contextlib
import io
import json
import os
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import analysis_config
import transcript
import worker


class AnalysisTests(unittest.TestCase):
    def test_unconfigured_preview_and_single_openai_key(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertIsNone(analysis_config.analysis_config())
        with patch.dict(os.environ, {'OPENAI_API_KEY': 'fixture-key'}, clear=True):
            config = analysis_config.analysis_config()
            self.assertEqual(config.model, 'gpt-4o-mini')
            self.assertEqual(config.base_url, 'https://api.openai.com/v1')
            self.assertNotIn('fixture-key', repr(config))

    def test_explicit_provider_wins_over_legacy_keys_without_client_headers(self):
        constructor = Mock(return_value='client')
        env = {'LLM_API_KEY': 'new-key', 'LLM_BASE_URL': 'https://provider.example/v1/',
               'LLM_MODEL': 'supported-model', 'AGENTROUTER_API_KEY': 'obsolete-key'}
        with patch.dict(os.environ, env, clear=True), patch.dict(sys.modules, {'openai': SimpleNamespace(OpenAI=constructor)}):
            self.assertEqual(worker.make_llm_client(), 'client')
            self.assertEqual(worker.model_name(), 'supported-model')
        constructor.assert_called_once_with(api_key='new-key', base_url='https://provider.example/v1', timeout=90.0, max_retries=1)

    def test_incomplete_or_invalid_provider_configuration_fails_clearly(self):
        for env in [{'LLM_BASE_URL': 'https://provider.example/v1'},
                    {'LLM_API_KEY': 'key', 'LLM_BASE_URL': 'https://provider.example/v1'},
                    {'LLM_MODEL': 'model'}, {'AGENTROUTER_API_KEY': 'key'},
                    {'LLM_API_KEY': 'key', 'LLM_BASE_URL': 'https://user:key@provider.example/v1', 'LLM_MODEL': 'model'}]:
            with self.subTest(env=env), patch.dict(os.environ, env, clear=True), self.assertRaises(RuntimeError):
                analysis_config.analysis_config()

    def test_legacy_provider_is_only_explicit_and_has_no_spoofed_headers(self):
        constructor = Mock()
        with patch.dict(os.environ, {'AGENTROUTER_API_KEY': 'key', 'LLM_MODEL': 'supported-model'}, clear=True), \
             patch.dict(sys.modules, {'openai': SimpleNamespace(OpenAI=constructor)}):
            worker.make_llm_client()
        self.assertNotIn('default_headers', constructor.call_args.kwargs)

    def test_malformed_numbers_and_missing_scores_are_rejected(self):
        for start, end, score in [(float('nan'), 12, 80), (0, float('inf'), 80),
                                  (-1, 12, 80), (12, 0, 80), (0, 12, float('inf')), (0, 12, None)]:
            self.assertIsNone(worker.normalize_clip({'start_time': start, 'end_time': end, 'virality_score': score}, 20))

    def test_hooks_are_grounded_and_invented_hooks_are_dropped(self):
        segments = [{'start': 0, 'end': 6, 'text': 'A surprising opening'},
                    {'start': 6, 'end': 12, 'text': 'A practical next step'},
                    {'start': 12, 'end': 18, 'text': 'A useful final lesson'}]
        raw = [{'start_time': 1, 'end_time': 7, 'virality_score': 90, 'hook_sentence': 'A practical next step'},
               {'start_time': 0, 'end_time': 6, 'virality_score': 100, 'hook_sentence': 'Invented sensational speech'}]
        with contextlib.redirect_stdout(io.StringIO()):
            clips = worker.validate_clips(raw, 18, segments)
        self.assertEqual(len(clips), 1)
        self.assertEqual((clips[0]['start_time'], clips[0]['end_time']), (6, 12))

    def test_unicode_hooks_and_repeat_selection(self):
        segments = [{'start': 0, 'end': 6, 'text': 'هذه فكرة مفيدة'},
                    {'start': 6, 'end': 12, 'text': 'خطوة عملية أخرى'},
                    {'start': 12, 'end': 18, 'text': 'هذه فكرة مفيدة'}]
        self.assertEqual(worker.locate_phrase('هذه فكرة مفيدة', segments, hint=11), 12)
        self.assertIsNone(worker.locate_phrase('مفيدة فكرة هذه', segments))

    def test_short_tail_after_grounding_is_rejected(self):
        with contextlib.redirect_stdout(io.StringIO()):
            clips = worker.validate_clips([{'start_time': 0, 'end_time': 8, 'virality_score': 80,
                                            'hook_sentence': 'Tail hook'}], 18,
                                          [{'start': 16, 'end': 18, 'text': 'Tail hook'}])
        self.assertEqual(clips, [])

    def test_grounding_does_not_extend_beyond_the_supplied_transcript_window(self):
        with contextlib.redirect_stdout(io.StringIO()):
            clips = worker.validate_clips([{'start_time': 0, 'end_time': 8, 'virality_score': 80,
                                            'hook_sentence': 'Window tail'}], 1800,
                                          [{'start': 16, 'end': 18, 'text': 'Window tail'}])
        self.assertEqual(clips, [])

    def test_long_speech_is_split_to_the_model_budget_without_losing_segments(self):
        segments = [{'start': i * 10, 'end': i * 10 + 10, 'text': 'word ' * 90} for i in range(100)]
        windows = worker.window_segments(segments, max_tokens=1000)
        self.assertGreater(len(windows), 1)
        self.assertTrue(all(worker.estimate_tokens(worker.build_timestamped_transcript(w)) <= 1000 for w in windows))
        self.assertEqual({s['start'] for w in windows for s in w}, {s['start'] for s in segments})

    def test_json_mode_retry_is_limited_to_unsupported_format(self):
        class ProviderError(Exception):
            status_code = 400
        response = SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content='{"clips": []}'))])
        create = Mock(side_effect=[ProviderError('unsupported response_format'), response])
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        worker._analyze_window(client, [], 10, None, None)
        self.assertEqual(create.call_count, 2)
        self.assertNotIn('response_format', create.call_args.kwargs)
        error = ProviderError('invalid API key: response_format')
        error.status_code = 401
        create.reset_mock(side_effect=True)
        create.side_effect = error
        with self.assertRaises(ProviderError):
            worker._analyze_window(client, [], 10, None, None)
        self.assertEqual(create.call_count, 1)

    def test_provider_errors_redact_keys_in_logs_and_report(self):
        create = Mock(side_effect=RuntimeError('invalid secret-fixture-key'))
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        output = io.StringIO()
        with patch.dict(os.environ, {'LLM_API_KEY': 'secret-fixture-key'}, clear=True), contextlib.redirect_stdout(output):
            with self.assertRaises(RuntimeError) as error:
                worker.analyze_clips([{'start': 0, 'end': 6, 'text': 'Speech'}], 6, client=client)
        self.assertNotIn('secret-fixture-key', str(error.exception) + output.getvalue())

    def test_transcript_rejects_invalid_or_missing_timings(self):
        raw = [{'start': 0, 'end': 6, 'text': 'Valid speech'},
               {'start': float('nan'), 'end': 8, 'text': 'Bad'},
               {'start': 3, 'end': 2, 'text': 'Reversed'}, {'start': 0, 'text': 'No end'},
               {'start': 0, 'end': 6, 'text': 17}]
        self.assertEqual(transcript._normalise_segments(raw), [raw[0]])

    def test_whisper_requests_segment_timestamps_and_refuses_flat_text(self):
        create = Mock(return_value={'text': 'Speech without timings'})
        client = SimpleNamespace(audio=SimpleNamespace(transcriptions=SimpleNamespace(create=create)))
        with patch('builtins.open', return_value=io.BytesIO(b'audio')), self.assertRaises(transcript.TranscriptUnavailable):
            transcript._whisper_segments(client, 'fixture.mp3')
        self.assertEqual(create.call_args.kwargs['timestamp_granularities'], ['segment'])


if __name__ == '__main__':
    unittest.main()
