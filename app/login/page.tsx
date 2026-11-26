'use client';

import { Suspense, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { createClient } from '@/utils/supabase/client';
import Link from 'next/link';
import { ArrowLeft, ArrowRight, Check, Eye, EyeOff, LoaderCircle, ShieldCheck, Sparkles } from 'lucide-react';
import { Brand } from '@/components/brand';
import { ThemeToggle } from '@/components/theme-toggle';

export default function LoginPage() {
  return <Suspense fallback={<div className="auth-loading" role="status"><LoaderCircle className="spin" /> Opening your studio…</div>}><LoginForm /></Suspense>;
}

function LoginForm() {
  const params = useSearchParams();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isSignUp, setIsSignUp] = useState(() => params.get('mode') === 'signup');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [dismissCallbackError, setDismissCallbackError] = useState(false);

  const router = useRouter();
  const callbackError = params.get('error');
  const visibleError = error || (!dismissCallbackError && (callbackError === 'missing_code'
    || callbackError === 'invalid_link' ? 'Sign-in link is missing or expired. Please sign in again.'
    : callbackError === 'unavailable' ? 'Sign-in is temporarily unavailable. Please try again.' : callbackError?.slice(0, 300)));

  const handleGoogleLogin = async () => {
    setLoading(true);
    setDismissCallbackError(true);
    setError(null);
    setMessage(null);
    try {
      const { error } = await createClient().auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: `${window.location.origin}/auth/callback`,
        },
      });
      if (error) throw error;
    } catch (err) {
      setError((err instanceof Error && err.message) || 'Google sign-in failed');
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setDismissCallbackError(true);
    setError(null);
    setMessage(null);

    try {
      const supabase = createClient();
      if (isSignUp) {
        const { data, error } = await supabase.auth.signUp({
          email,
          password,
          options: {
            emailRedirectTo: `${window.location.origin}/auth/callback`,
          },
        });
        if (error) throw error;
        if (data.session) {
          router.push('/dashboard');
          router.refresh();
        } else {
          setMessage('Check your inbox for an account confirmation link.');
        }
      } else {
        const { error } = await supabase.auth.signInWithPassword({
          email,
          password,
        });
        if (error) throw error;
        router.push('/dashboard');
        router.refresh();
      }
    } catch (err) {
      setError((err instanceof Error && err.message) || 'Authentication failed');
    } finally {
      setLoading(false);
    }
  };

  return (
    <main className="auth-page">
      <header className="auth-header section-shell"><Brand /><div className="auth-header-actions"><ThemeToggle /><Link href="/" className="back-link"><ArrowLeft size={15} /> Back to home</Link></div></header>
      <div className="auth-shell section-shell">
        <aside className="auth-story"><span className="eyebrow"><span className="live-dot" /> THE STUDIO IS YOURS</span><h1>Great content.<br /><span>Even greater</span><br /><em>possibilities.</em></h1><p>Find your strongest moments. Make your next three clips. Get back to doing what you love.</p>
          <div className="auth-art" aria-hidden="true"><div className="auth-art-card"><span><Sparkles size={14} /> YOUR NEXT BIG MOMENT</span><strong>Just hit<br /><em>create.</em></strong><div className="auth-art-wave">{Array.from({ length: 24 }, (_, i) => <i key={i} style={{ height: `${20 + (i * 37) % 70}%` }} />)}</div></div><span className="auth-art-tag"><Check size={15} /> Made for creators</span></div>
        </aside>
        <section className="auth-card" aria-label="Account access">
          <div className="auth-title"><span className="eyebrow accent">WELCOME TO YOUR CREATOR STUDIO</span><h2>{isSignUp ? 'Make room for your ideas.' : 'Welcome back, creator.'}</h2><p>{isSignUp ? 'Create an account and start making your next great clips.' : 'Your next great clip is waiting to happen.'}</p></div>
          <div className="segmented-control" aria-label="Account mode">{[false, true].map((signup) => <button key={String(signup)} type="button" disabled={loading} aria-pressed={isSignUp === signup} className={isSignUp === signup ? 'selected' : ''} onClick={() => { setIsSignUp(signup); setError(null); setDismissCallbackError(true); setMessage(null); }}>{signup ? 'Sign Up' : 'Sign In'}</button>)}</div>
          {visibleError && <div role="alert" className="alert alert-error">{visibleError}</div>}
          {message && <div role="status" className="alert alert-success"><Check size={17} /> {message}</div>}
          <button onClick={handleGoogleLogin} disabled={loading} type="button" className="button button-outline google-button"><svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" /><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" /><path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z" /><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z" /></svg>Continue with Google</button>
          <div className="auth-divider"><span>or use your email</span></div>
          <form onSubmit={handleSubmit} className="auth-form" aria-busy={loading}>
            <div className="field"><label htmlFor="email">Email address</label><input id="email" autoComplete="email" type="email" required disabled={loading} value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@yourstudio.com" /></div>
            <div className="field"><label htmlFor="password">Password {isSignUp && <small>6 characters minimum</small>}</label><div className="password-field"><input id="password" autoComplete={isSignUp ? 'new-password' : 'current-password'} minLength={isSignUp ? 6 : undefined} type={showPassword ? 'text' : 'password'} required disabled={loading} value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Enter your password" /><button type="button" aria-label={showPassword ? 'Hide password' : 'Show password'} onClick={() => setShowPassword(!showPassword)}>{showPassword ? <EyeOff size={18} /> : <Eye size={18} />}</button></div></div>
            <button type="submit" disabled={loading} className="button button-primary auth-submit">{loading ? <><LoaderCircle size={17} className="spin" /> Opening your studio…</> : <>{isSignUp ? 'Create your account' : 'Enter your studio'}<ArrowRight size={17} /></>}</button>
          </form>
          <p className="auth-security"><ShieldCheck size={15} /> Secure sign-in. Your studio, your content.</p>
        </section>
      </div>
      <footer className="auth-footer">Find the hook. Make the cut. <Sparkles size={13} /></footer>
    </main>
  );
}
