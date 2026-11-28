import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

// PGlite runs PostgreSQL in memory, with synthetic roles/data. No connection
// string, Supabase client, network request, or production credential is used.
// The runtime may be installed separately in /tmp; no project dependency change.
const runtimeRequire = process.env.CLIP_JOBS_TEST_RUNTIME
  ? createRequire(path.join(process.env.CLIP_JOBS_TEST_RUNTIME, 'package.json'))
  : createRequire(import.meta.url);
const { PGlite } = runtimeRequire('@electric-sql/pglite');
const migration = await readFile(new URL('../migrations/002_clip_jobs_reconciliation.sql', import.meta.url), 'utf8');
const bootstrap = await readFile(new URL('../migrations/000_fresh_clip_jobs.sql', import.meta.url), 'utf8');
const metering = await readFile(new URL('../migrations/004_credit_metering.sql', import.meta.url), 'utf8');
const smartPlans = await readFile(new URL('../migrations/005_smart_clip_plans.sql', import.meta.url), 'utf8');
const verification = await readFile(new URL('../docs/002_clip_jobs_verification.sql', import.meta.url), 'utf8');
const ownerA = '00000000-0000-0000-0000-000000000001';
const ownerB = '00000000-0000-0000-0000-000000000002';

async function baseline() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon NOLOGIN;
    CREATE ROLE authenticated NOLOGIN;
    CREATE ROLE service_role NOLOGIN BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (id uuid PRIMARY KEY);
    INSERT INTO auth.users VALUES ('${ownerA}'), ('${ownerB}');
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
      $$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, service_role;
    CREATE TABLE public.clip_jobs (
      id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
      user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
      video_url text NOT NULL,
      status text DEFAULT 'pending', clips jsonb DEFAULT '[]'::jsonb,
      error_message text, created_at timestamptz NOT NULL
    );
    ALTER TABLE public.clip_jobs ENABLE ROW LEVEL SECURITY;
    -- Synthetic permissive expressions, not a claim about the original policy.
    CREATE POLICY "Allow public insert and read for clip jobs" ON public.clip_jobs
      FOR ALL TO public USING (true) WITH CHECK (true);
    GRANT ALL ON public.clip_jobs TO anon, authenticated, service_role;
    GRANT SELECT (id,user_id,video_url,status,clips,error_message,created_at),
      INSERT (id,user_id,video_url,status,clips,error_message,created_at),
      UPDATE (id,user_id,video_url,status,clips,error_message,created_at)
      ON public.clip_jobs TO anon, authenticated, service_role;
  `);
  return db;
}

async function asRole(db, role, owner, sql, params = []) {
  await db.exec(`SET ROLE ${role}`);
  try {
    await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [owner ?? '']);
    return await db.query(sql, params);
  } finally {
    await db.exec('RESET ROLE');
  }
}

async function verify(db) {
  const outputs = await db.exec(verification);
  for (const output of outputs) {
    for (const row of output.rows) {
      if ('passed' in row) assert.equal(row.passed, true, JSON.stringify(row));
    }
  }
}

test('metering preserves legacy jobs and initializes one private starter grant per account', async () => {
  const db = await baseline();
  try {
    await db.exec(migration);
    const existing = await asRole(db, 'authenticated', ownerA, `INSERT INTO public.clip_jobs (user_id, video_url)
      VALUES ($1, 'https://example.com/legacy.mp4') RETURNING id`, [ownerA]);
    const id = existing.rows[0].id;
    await asRole(db, 'service_role', null, `UPDATE public.clip_jobs SET status = 'completed' WHERE id = $1`, [id]);
    await db.exec(metering);
    const newcomer = '00000000-0000-0000-0000-000000000003';
    await db.query('INSERT INTO auth.users VALUES ($1)', [newcomer]);
    for (const owner of [ownerA, ownerA, newcomer]) {
      const balance = await asRole(db, 'authenticated', owner, 'SELECT public.get_credit_balance() AS credits');
      assert.equal(balance.rows[0].credits, 30);
    }
    const legacy = await db.query('SELECT status, framing, credits_held, source_duration_ms FROM public.clip_jobs WHERE id = $1', [id]);
    assert.deepEqual(legacy.rows, [{ status: 'completed', framing: 'original', credits_held: null, source_duration_ms: null }]);
    const ledger = await asRole(db, 'authenticated', ownerA, 'SELECT user_id, reason, delta_credits, reference_id FROM public.credit_ledger');
    assert.deepEqual(ledger.rows, [{ user_id: ownerA, reason: 'initial_grant', delta_credits: 30, reference_id: ownerA }]);
    assert.deepEqual((await asRole(db, 'authenticated', ownerB, 'SELECT * FROM public.user_balances')).rows, []);
    await assert.rejects(asRole(db, 'anon', null, 'SELECT public.get_credit_balance()'), { code: '42501' });
    await assert.rejects(asRole(db, 'authenticated', ownerA, 'SELECT public.initialize_credit_balance($1)', [ownerB]), { code: '42501' });
    await assert.rejects(asRole(db, 'authenticated', ownerA, 'UPDATE public.user_balances SET credits_remaining = 300'), { code: '42501' });
    await assert.rejects(asRole(db, 'authenticated', ownerA, `INSERT INTO public.clip_jobs (user_id, video_url)
      VALUES ($1, 'https://example.com/bypass')`, [ownerA]), { code: '42501' });
    await assert.rejects(asRole(db, 'authenticated', ownerA, 'SELECT public.hold_job_credits($1, 1, 1)', [id]), { code: '42501' });
    await assert.rejects(asRole(db, 'authenticated', ownerA, `SELECT public.queue_credit_job('https://example.com/a', 'square')`), { code: '22023' });
  } finally { await db.close(); }
});

test('smart clip capacity uses the balance before a single duration charge and survives a retry', async () => {
  const db = await baseline();
  try {
    for (const sql of [migration, metering, smartPlans]) await db.exec(sql);
    const owner = (sql, params) => asRole(db, 'authenticated', ownerA, sql, params);
    const worker = (sql, params) => asRole(db, 'service_role', null, sql, params);
    const remaining = async () => (await owner('SELECT public.get_credit_balance() AS balance')).rows[0].balance;
    assert.equal(await remaining(), 30);
    await db.query('UPDATE public.user_balances SET credits_remaining = 6 WHERE user_id = $1', [ownerA]);
    const job = (await owner(`SELECT * FROM public.queue_credit_job('https://example.com/a.mp4',
      'blur_backdrop', true, 5, 'Opening reveal')`)).rows[0];
    assert.equal(job.user_id, ownerA);
    assert.equal(job.framing, 'blur_backdrop');
    assert.equal(job.burn_captions, true);
    assert.equal(job.clip_limit, 5);
    assert.equal(job.priority_prompt, 'Opening reveal');
    assert.equal((await worker('SELECT id FROM public.claim_job()')).rows[0].id, job.id);
    const reserveSql = 'SELECT public.reserve_clip_job_credits($1, $2, $3) AS reservation';
    const reserve = async (attempt) => (await worker(reserveSql, [job.id, attempt, 120001])).rows[0].reservation;
    await assert.rejects(owner(reserveSql, [job.id, 1, 120001]), { code: '42501' });
    assert.deepEqual(await reserve(1), { status: 'held', clip_capacity: 6 });
    assert.equal(await remaining(), 3);
    await worker("UPDATE public.clip_jobs SET processing_started_at = now() - interval '1 hour' WHERE id = $1", [job.id]);
    await worker('SELECT public.reap_stale_jobs()');
    await db.query('UPDATE public.user_balances SET credits_remaining = 1 WHERE user_id = $1', [ownerA]);
    assert.equal((await worker('SELECT attempts FROM public.claim_job()')).rows[0].attempts, 2);
    assert.deepEqual(await reserve(1), { status: 'stale' });
    assert.deepEqual(await reserve(2), { status: 'held', clip_capacity: 6 });
    await worker("UPDATE public.clip_jobs SET status = 'failed', processing_started_at = NULL WHERE id = $1", [job.id]);
    assert.equal(await remaining(), 4);
  } finally { await db.close(); }
});

test('attempt-scoped holds round up and terminal failures refund exactly once', async () => {
  const db = await baseline();
  try {
    await db.exec(migration);
    await db.exec(metering);
    const worker = (sql, params) => asRole(db, 'service_role', null, sql, params);
    const owner = (sql, params) => asRole(db, 'authenticated', ownerA, sql, params);
    const enqueue = async () => (await owner(`SELECT * FROM public.queue_credit_job('https://example.com/clip.mp4', 'vertical')`)).rows[0];
    const claim = async (job) => assert.equal((await worker('SELECT id FROM public.claim_job()')).rows[0].id, job.id);
    const remaining = async () => (await owner('SELECT public.get_credit_balance() AS credits')).rows[0].credits;
    const hold = async (job, attempt, duration) => (await worker('SELECT public.hold_job_credits($1, $2, $3) AS result', [job.id, attempt, duration])).rows[0].result;
    const status = (job, next) => worker('UPDATE public.clip_jobs SET status = $2, processing_started_at = NULL WHERE id = $1', [job.id, next]);
    const reap = async (job, maxAttempts) => {
      await worker("UPDATE public.clip_jobs SET processing_started_at = now() - interval '1 hour' WHERE id = $1", [job.id]);
      assert.equal((await worker("SELECT public.reap_stale_jobs(interval '30 minutes', $1) AS count", [maxAttempts])).rows[0].count, 1);
    };

    const completed = await enqueue();
    assert.equal(completed.framing, 'vertical');
    assert.equal(await remaining(), 30);
    await claim(completed);
    assert.equal(await hold(completed, 1, 60000), 'held');
    await status(completed, 'completed');
    assert.equal(await remaining(), 29);

    const retried = await enqueue();
    await claim(retried);
    assert.equal(await hold(retried, 1, 60001), 'held');
    assert.equal(await hold(retried, 1, 60001), 'held');
    assert.equal(await remaining(), 27);
    await reap(retried, 2);
    assert.equal(await remaining(), 27);
    await claim(retried);
    assert.equal(await hold(retried, 1, 60001), 'stale');
    assert.equal(await hold(retried, 2, 120001), 'source_changed');
    assert.equal(await hold(retried, 2, 60001), 'held');
    await reap(retried, 2);
    assert.equal(await remaining(), 29);
    await status(retried, 'failed');
    assert.equal(await remaining(), 29);

    const failed = await enqueue();
    await claim(failed);
    await assert.rejects(hold(failed, 1, 1800001), { code: '22023' });
    assert.equal(await hold(failed, 1, 1), 'held');
    await status(failed, 'failed');
    assert.equal(await remaining(), 29);

    const unaffordable = await enqueue();
    await claim(unaffordable);
    assert.equal(await hold(unaffordable, 1, 1800000), 'insufficient');
    await status(unaffordable, 'failed');
    assert.equal(await remaining(), 29);

    const last = await enqueue();
    await claim(last);
    assert.equal(await hold(last, 1, 1740000), 'held');
    await status(last, 'completed');
    assert.equal(await remaining(), 0);
    await assert.rejects(enqueue(), { code: 'PT402' });
    assert.deepEqual((await owner('SELECT job_id, delta_credits, reason FROM public.credit_ledger ORDER BY reason, delta_credits, job_id')).rows, [
      { job_id: null, delta_credits: 30, reason: 'initial_grant' },
      { job_id: last.id, delta_credits: -29, reason: 'job_hold' },
      { job_id: retried.id, delta_credits: -2, reason: 'job_hold' },
      ...[completed.id, failed.id].sort().map((job_id) => ({ job_id, delta_credits: -1, reason: 'job_hold' })),
      { job_id: failed.id, delta_credits: 1, reason: 'job_refund' },
      { job_id: retried.id, delta_credits: 2, reason: 'job_refund' },
    ]);
  } finally { await db.close(); }
});

test('audited empty baseline reconciles, verifies, and reruns', async () => {
  const db = await baseline();
  try {
    await db.exec(migration);
    await verify(db);
    await db.exec(migration);
    await verify(db);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM public.clip_jobs')).rows[0].n, 0);
  } finally { await db.close(); }
});

test('fresh project bootstrap plus reconciliation installs the verified queue and refuses existing tables', async () => {
  const db = await baseline();
  try {
    // Drop only this synthetic in-memory test table, never a connected database.
    await db.exec('DROP TABLE public.clip_jobs');
    await db.exec(bootstrap);
    assert.equal((await db.query("SELECT has_table_privilege('authenticated', 'public.clip_jobs', 'SELECT') AS allowed")).rows[0].allowed, false);
    await db.exec(migration);
    await verify(db);
    await assert.rejects(db.exec(bootstrap), /refuses an existing/);
    await db.exec('ROLLBACK');
    await verify(db);
  } finally { await db.close(); }
});

test('owned legacy data and populated metadata survive migration/reruns', async () => {
  const db = await baseline();
  try {
    await db.query(`INSERT INTO public.clip_jobs (user_id,video_url,status,clips,error_message,created_at)
      VALUES ($1,'https://example.com/legacy','completed','[{"start":1,"end":10,"text":"legacy"}]',
      'historical error','2026-01-01T00:00:00Z'),
      ($1,'https://example.com/pending','pending',NULL,NULL,'2026-01-02T00:00:00Z')`, [ownerA]);
    const before = (await db.query('SELECT * FROM public.clip_jobs ORDER BY created_at')).rows;
    await db.exec(migration);
    const after = (await db.query('SELECT * FROM public.clip_jobs ORDER BY created_at')).rows;
    assert.equal(after.length, before.length);
    for (let i = 0; i < before.length; i++) {
      for (const key of Object.keys(before[i])) {
        assert.deepEqual(after[i][key], key === 'clips' && before[i][key] === null ? [] : before[i][key]);
      }
      assert.deepEqual(after[i].updated_at, before[i].created_at);
      assert.equal(after[i].attempts, 0);
    }
    await asRole(db, 'service_role', null, 'SELECT * FROM public.claim_job()');
    const populated = (await db.query('SELECT * FROM public.clip_jobs ORDER BY created_at')).rows;
    await db.exec(migration);
    assert.deepEqual((await db.query('SELECT * FROM public.clip_jobs ORDER BY created_at')).rows, populated);
    await verify(db);
  } finally { await db.close(); }
});

test('RLS and independent column grants enforce ownership and worker-only state', async () => {
  const db = await baseline();
  try {
    await db.exec(migration);
    const inserted = await asRole(db, 'authenticated', ownerA,
      'INSERT INTO public.clip_jobs (user_id,video_url) VALUES ($1,$2) RETURNING *',
      [ownerA, 'https://example.com/a']);
    assert.equal(inserted.rows[0].status, 'pending');
    assert.deepEqual(inserted.rows[0].clips, []);
    assert.equal(inserted.rows[0].attempts, 0);
    assert.equal((await asRole(db, 'authenticated', ownerA, 'SELECT * FROM public.clip_jobs')).rows.length, 1);
    assert.equal((await asRole(db, 'authenticated', ownerB, 'SELECT * FROM public.clip_jobs')).rows.length, 0);
    await assert.rejects(asRole(db, 'authenticated', ownerB,
      'INSERT INTO public.clip_jobs (user_id,video_url) VALUES ($1,$2)', [ownerA, 'https://example.com/spoof']), /row-level security/);
    for (const [role, sql] of [
      ['anon', 'SELECT * FROM public.clip_jobs'],
      ['anon', "INSERT INTO public.clip_jobs (video_url) VALUES ('https://example.com/anon')"],
      ['authenticated', "INSERT INTO public.clip_jobs (user_id,video_url,status) VALUES ('" + ownerA + "','https://example.com/forged','completed')"],
      ['authenticated', "UPDATE public.clip_jobs SET status='failed'"],
      ['authenticated', 'DELETE FROM public.clip_jobs'],
      ['authenticated', 'SELECT * FROM public.claim_job()'],
      ['anon', 'SELECT public.reap_stale_jobs()'],
      ['service_role', "INSERT INTO public.clip_jobs (user_id,video_url) VALUES ('" + ownerA + "','https://example.com/service')"],
      ['service_role', 'DELETE FROM public.clip_jobs'],
      ['service_role', "UPDATE public.clip_jobs SET user_id='" + ownerB + "'"],
      ['service_role', "UPDATE public.clip_jobs SET video_url='https://example.com/reassigned'"],
    ]) await assert.rejects(asRole(db, role, ownerA, sql), /permission denied/);
    await verify(db);
  } finally { await db.close(); }
});

test('RPC claims, retries, terminal cap, timestamps, and stale attempt rejection work', async () => {
  const db = await baseline();
  try {
    await db.exec(migration);
    assert.deepEqual((await asRole(db, 'service_role', null, 'SELECT * FROM public.claim_job()')).rows, []);
    await asRole(db, 'authenticated', ownerA,
      'INSERT INTO public.clip_jobs (user_id,video_url) VALUES ($1,$2)', [ownerA, 'https://example.com/queued']);
    const claimed = (await asRole(db, 'service_role', null, 'SELECT * FROM public.claim_job()')).rows[0];
    assert.equal(claimed.status, 'processing');
    assert.equal(claimed.attempts, 1);
    assert.ok(claimed.processing_started_at);
    await asRole(db, 'service_role', null,
      "UPDATE public.clip_jobs SET processing_started_at=now()-interval '40 minutes' WHERE id=$1", [claimed.id]);
    assert.equal((await asRole(db, 'service_role', null,
      'SELECT public.reap_stale_jobs() AS n')).rows[0].n, 1);
    const reclaimed = (await asRole(db, 'service_role', null, 'SELECT * FROM public.claim_job()')).rows[0];
    assert.equal(reclaimed.attempts, 2);
    const stale = await asRole(db, 'service_role', null,
      "UPDATE public.clip_jobs SET status='completed', clips='[{\"title\":\"old\"}]' WHERE id=$1 AND status='processing' AND attempts=$2 RETURNING *",
      [claimed.id, claimed.attempts]);
    assert.deepEqual(stale.rows, []);
    await asRole(db, 'service_role', null,
      "UPDATE public.clip_jobs SET attempts=3, processing_started_at=now()-interval '40 minutes', error_message=NULL WHERE id=$1", [claimed.id]);
    assert.equal((await asRole(db, 'service_role', null, 'SELECT public.reap_stale_jobs() AS n')).rows[0].n, 1);
    const final = (await db.query('SELECT * FROM public.clip_jobs')).rows[0];
    assert.equal(final.status, 'failed');
    assert.equal(final.error_message, 'Abandoned after 3 attempt(s)');
    assert.equal(final.processing_started_at, null);
    assert.ok(final.updated_at >= claimed.updated_at);
    await assert.rejects(asRole(db, 'service_role', null,
      "SELECT public.reap_stale_jobs(interval '0 seconds',3)"), /must be positive/);
    await assert.rejects(asRole(db, 'service_role', null,
      "SELECT public.reap_stale_jobs(interval '30 minutes',0)"), /must be positive/);
    await verify(db);
  } finally { await db.close(); }
});

test('unsafe legacy rows fail atomically without data/schema/ACL loss', async () => {
  for (const row of [
    { owner: null, status: 'pending', clips: '[]' },
    { owner: ownerA, status: null, clips: '[]' },
    { owner: ownerA, status: 'processing', clips: '[]' },
    { owner: ownerA, status: 'completed', clips: '{"legacy":"object"}' },
    { owner: ownerA, status: 'completed', clips: 'null' },
  ]) {
    const db = await baseline();
    try {
      await db.query(`INSERT INTO public.clip_jobs (user_id,video_url,status,clips,created_at)
        VALUES ($1,'https://example.com/legacy',$2,$3::jsonb,now())`, [row.owner, row.status, row.clips]);
      const before = (await db.query('SELECT * FROM public.clip_jobs')).rows;
      await assert.rejects(db.exec(migration), /require|lack/);
      await db.exec('ROLLBACK');
      assert.deepEqual((await db.query('SELECT * FROM public.clip_jobs')).rows, before);
      assert.equal((await db.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema='public' AND table_name='clip_jobs'")).rows[0].n, 7);
      assert.equal((await db.query("SELECT has_table_privilege('anon','public.clip_jobs','UPDATE') AS allowed")).rows[0].allowed, true);
    } finally { await db.close(); }
  }
});

test('index name collisions and inherited excessive grants fail closed', async () => {
  for (const setup of [
    'CREATE INDEX clip_jobs_status_created_at_idx ON public.clip_jobs (created_at)',
    'CREATE ROLE inherited_reader; GRANT SELECT ON public.clip_jobs TO inherited_reader; GRANT inherited_reader TO anon',
  ]) {
    const db = await baseline();
    try {
      await db.exec(setup);
      await assert.rejects(db.exec(migration), /index definition|inherited privileges/);
      await db.exec('ROLLBACK');
      assert.equal((await db.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema='public' AND table_name='clip_jobs'")).rows[0].n, 7);
    } finally { await db.close(); }
  }
});
