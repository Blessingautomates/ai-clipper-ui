import Link from 'next/link';
import type { User } from '@supabase/supabase-js';
import { Brand } from '@/components/brand';
import { ThemeToggle } from '@/components/theme-toggle';
import { createClient } from '@/utils/supabase/server';

export const dynamic = 'force-dynamic';

export default async function LoginLayout({ children }: { children: React.ReactNode }) {
  let signedInUser: User | null = null;
  try {
    if (process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
      const supabase = await createClient();
      const { data: { user }, error } = await supabase.auth.getUser();
      if (!error) signedInUser = user;
    }
  } catch { /* Keep account access available during an auth service failure. */ }
  if (!signedInUser) return children;
  return <main className="auth-page">
    <header className="auth-header section-shell"><Brand /><div className="auth-header-actions"><ThemeToggle /></div></header>
    <section className="auth-card section-shell" aria-labelledby="signed-in-title">
      <div className="auth-title"><h1 id="signed-in-title">You’re signed in</h1>{signedInUser.email && <p>{signedInUser.email}</p>}</div>
      <Link href="/dashboard" prefetch={false} className="button button-primary">Open your studio</Link>
    </section>
  </main>;
}
