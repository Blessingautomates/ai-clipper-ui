import { redirect } from 'next/navigation';
import { isAuthSessionMissingError } from '@supabase/supabase-js';
import { StudioProfileProvider } from '@/components/studio-sidebar';
import { createClient } from '@/utils/supabase/server';

export const dynamic = 'force-dynamic';

const invalidSessionCodes = new Set(['bad_jwt', 'refresh_token_not_found', 'refresh_token_already_used', 'session_expired', 'session_not_found', 'user_not_found']);

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
    redirect('/login');
  }
  const supabase = await createClient();
  const { data: { user }, error } = await supabase.auth.getUser();
  if (error && !isAuthSessionMissingError(error) && !invalidSessionCodes.has(error.code ?? '')) {
    return <main className="section-shell dashboard-main">
      <p role="alert" className="alert alert-error">Unable to verify your session right now. Reload this page to try again.</p>
    </main>;
  }
  if (error || !user) redirect('/login');
  return <StudioProfileProvider email={user.email}>{children}</StudioProfileProvider>;
}
