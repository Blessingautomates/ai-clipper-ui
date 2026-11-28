import { NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';

const headers = { 'Cache-Control': 'private, no-store' };
const configurationError = 'Google sign-in is unavailable because its OAuth configuration or callback URL is invalid. You can still sign in with email.';

function webOrigin(url) {
  return !url.username && !url.password && (url.protocol === 'https:'
    || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
}

export async function POST(request) {
  function unavailable(message = configurationError) {
    return NextResponse.json({ error: message }, { status: 503, headers });
  }

  try {
    const app = new URL(request.url);
    const auth = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL);
    const allowedOrigin = process.env.GOOGLE_OAUTH_APP_ORIGIN;
    const origin = request.headers.get('origin');
    if (!webOrigin(app) || !webOrigin(auth) || auth.pathname !== '/' || auth.search || auth.hash
      || !process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || (origin && origin !== app.origin)
      || (allowedOrigin && allowedOrigin.replace(/\/$/, '') !== app.origin)) return unavailable();

    const callback = new URL('/auth/callback', app).href;
    const supabase = await createClient();
    const { data, error } = await supabase.auth.signInWithOAuth({
      provider: 'google', options: { redirectTo: callback, skipBrowserRedirect: true },
    });
    if (error || !data?.url) return unavailable();

    const authorize = new URL(data.url);
    if (authorize.origin !== auth.origin || !webOrigin(authorize) || authorize.pathname !== '/auth/v1/authorize'
      || authorize.searchParams.get('provider') !== 'google' || authorize.searchParams.get('redirect_to') !== callback
      || authorize.searchParams.get('code_challenge_method')?.toLowerCase() !== 's256'
      || !authorize.searchParams.get('code_challenge')) return unavailable();

    const response = await fetch(authorize, { redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(5000) });
    const location = response.headers.get('location');
    if (![302, 303, 307, 308].includes(response.status) || !location) return unavailable();
    const google = new URL(location);
    const params = google.searchParams;
    if (google.origin !== 'https://accounts.google.com' || !webOrigin(google)
      || !['/o/oauth2/v2/auth', '/o/oauth2/auth'].includes(google.pathname)
      || !/^[a-z0-9-]+\.apps\.googleusercontent\.com$/i.test(params.get('client_id') || '')
      || params.get('redirect_uri') !== new URL('/auth/v1/callback', auth).href
      || params.get('response_type') !== 'code' || !params.get('state') || !params.get('scope')
      || params.has('error')) return unavailable();

    // Google can reject a correctly shaped URL when the deployment's client
    // ID or callback is missing from its Cloud Console configuration.
    const check = await fetch(google, { redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(5000) });
    const next = check.headers.get('location');
    if (check.status !== 200) {
      if (![302, 303, 307, 308].includes(check.status) || !next) return unavailable();
      const nextUrl = new URL(next, google);
      if (nextUrl.origin !== google.origin || !webOrigin(nextUrl) || /error|denied/i.test(nextUrl.pathname)
        || nextUrl.searchParams.has('error') || nextUrl.searchParams.has('authError')) return unavailable();
    } else {
      await check.body?.cancel();
    }

    return NextResponse.json({ url: google.href }, { headers });
  } catch {
    return unavailable('Google sign-in could not be verified. Try again or sign in with email.');
  }
}
