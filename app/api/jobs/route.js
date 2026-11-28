import { NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';

export async function GET() {
  try {
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    const [jobs, balance] = await Promise.all([
      supabase.from('clip_jobs')
        .select('id,video_url,status,clips,error_message,created_at,transcript_source,processing_started_at,framing,source_duration_ms,credits_held,extra_moments')
        .eq('user_id', user.id).order('created_at', { ascending: false }).limit(30),
      supabase.rpc('get_credit_balance'),
    ]);
    if (jobs.error) return NextResponse.json({ error: 'Unable to load jobs' }, { status: 500 });
    const ledger = await supabase.from('credit_ledger').select('id,delta_credits,reason,created_at')
      .eq('user_id', user.id).order('created_at', { ascending: false }).order('id', { ascending: false }).limit(10);
    return NextResponse.json({ jobs: jobs.data, creditsRemaining: balance.error ? null : balance.data,
      creditLedger: ledger.error ? null : ledger.data }, {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch {
    return NextResponse.json({ error: 'Unable to load jobs' }, { status: 500 });
  }
}
