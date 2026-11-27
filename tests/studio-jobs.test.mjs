import assert from 'node:assert/strict';
import test from 'node:test';
import { completedTransitions, HISTORY_FILTERS, isActiveJob, isStudioJobVisible, jobActivityTransitions, pipelineStage, timestamp, visibleJobNotice } from '../lib/studio-jobs.mjs';

test('upload keeps only live jobs while history offers all four status filters', () => {
  const jobs = ['pending', 'queued', 'processing', 'completed', 'failed'].map((status) => ({ status }));
  const statusesFor = (view, filter) => jobs.filter((job) => isStudioJobVisible(job, view, filter)).map(({ status }) => status);
  const active = ['pending', 'queued', 'processing'];
  assert.deepEqual(statusesFor('upload'), active);
  assert.deepEqual(statusesFor('upload', 'Ready'), active);
  assert.deepEqual(HISTORY_FILTERS.map((filter) => statusesFor('history', filter)), [
    ['pending', 'queued', 'processing', 'completed', 'failed'], active, ['completed'], ['failed'],
  ]);
  jobs[2].status = 'completed';
  assert.deepEqual(statusesFor('upload'), ['pending', 'queued']);
  assert.deepEqual(statusesFor('history', 'Ready'), ['completed', 'completed']);
});

test('queue notices belong to one job and disappear when it advances or leaves the list', () => {
  const notice = { jobId: 'new-job', message: 'Job queued.' };
  const unrelated = { id: 'older-job', status: 'pending' };
  for (const status of ['pending', 'queued']) assert.equal(visibleJobNotice(notice, [unrelated, { id: 'new-job', status }]), notice);
  for (const status of ['processing', 'completed', 'failed']) assert.equal(visibleJobNotice(notice, [unrelated, { id: 'new-job', status }]), null);
  assert.equal(visibleJobNotice(notice, [unrelated]), null);
  assert.equal(visibleJobNotice(null, [unrelated]), null);
});

test('real processing stages override elapsed guide time, without reporting premature completion', () => {
  for (const [field, stage, index] of [['stage', 'transcribing', 1], ['processing_stage', 'detecting-hooks', 2], ['current_stage', 'rendering', 3], ['stage', 'uploading_clips', 3]]) {
    assert.deepEqual(pipelineStage({ status: 'processing', [field]: stage }, 9000), { index, real: true });
  }
  assert.deepEqual(pipelineStage({ status: 'processing', stage: 'completed' }, 9000), { index: 3, real: false });
  assert.deepEqual(pipelineStage({ status: 'pending', stage: 'rendering' }, 9000), { index: 0, real: true });
});

test('rolling processing guide advances and stays below clips ready until the API completes', () => {
  for (const [elapsed, index] of [[0, 1], [25, 2], [50, 3], [3600, 3], [-20, 1]]) {
    assert.deepEqual(pipelineStage({ status: 'processing' }, elapsed), { index, real: false });
  }
  assert.deepEqual(pipelineStage({ status: 'completed' }, 0), { index: 4, real: true });
  assert.deepEqual(pipelineStage({ status: 'failed' }, 90), { index: -1, real: true });
  for (const status of ['pending', 'queued', 'processing']) assert.equal(isActiveJob({ status }), true);
  for (const status of ['completed', 'failed']) assert.equal(isActiveJob({ status }), false);
});

test('completion notifications require an opted-in active-to-completed transition', () => {
  const previous = new Map([['a', 'processing'], ['b', 'pending'], ['c', 'completed'], ['d', 'processing']]);
  const requested = new Set(['a', 'c', 'd', 'e']);
  const jobs = ['a', 'b', 'c', 'e'].map((id) => ({ id, status: 'completed' }));
  jobs.push({ id: 'd', status: 'failed' });
  assert.deepEqual(completedTransitions(previous, jobs, requested).map((job) => job.id), ['a']);
  assert.deepEqual(completedTransitions(new Map(jobs.map((job) => [job.id, job.status])), jobs, requested), []);
});

test('in-app activity ignores the initial backlog and reports live updates without repeating them', () => {
  const previous = new Map([['queue', 'pending'], ['start', 'queued'], ['ready', 'processing'], ['failed', 'processing']]);
  const jobs = [
    { id: 'queue', status: 'queued' }, { id: 'start', status: 'processing' },
    { id: 'ready', status: 'completed' }, { id: 'failed', status: 'failed' }, { id: 'new', status: 'pending' },
  ];
  assert.deepEqual(jobActivityTransitions(new Map(), jobs, false), []);
  const updates = [
    { jobId: 'start', message: 'Processing started' }, { jobId: 'ready', message: 'Clips ready' }, { jobId: 'failed', message: 'Processing failed' },
  ];
  assert.deepEqual(jobActivityTransitions(previous, jobs, false), updates);
  assert.deepEqual(jobActivityTransitions(previous, jobs, true), [...updates, { jobId: 'new', message: 'Video queued' }]);
  assert.deepEqual(jobActivityTransitions(new Map(jobs.map(({ id, status }) => [id, status])), jobs, true), []);
});

test('source timestamps and elapsed timers format safely', () => {
  assert.equal(timestamp(134.9), '2:14');
  assert.equal(timestamp(-1), '0:00');
  assert.equal(timestamp(undefined), '0:00');
  assert.equal(timestamp('bad'), '0:00');
  assert.equal(timestamp(3661), '61:01');
});
