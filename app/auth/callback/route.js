import { createClient } from '@/utils/supabase/server';
import { NextResponse } from 'next/server';

function redirectAfterAuth(url) {
  return NextResponse.redirect(url, { headers: { 'Cache-Control': 'private, no-store' } });
}

// Handles both the Google OAuth redirect and the email-confirmation link.
// Both arrive here with a `code` that must be exchanged for a session.
//
// IMPORTANT: this must use the cookie-backed server client. The previous
// version used the plain browser client from `lib/supabaseClient`, which
// stores the session in memory only -- so no auth cookie was ever written
// and the user landed on /dashboard logged out. `createClient()` here reads
// and writes the request/response cookie jar, so the session persists.
export async function GET(request) {
  const requestUrl = new URL(request.url);
  const code = requestUrl.searchParams.get('code');
  const tokenHash = requestUrl.searchParams.get('token_hash');
  const type = requestUrl.searchParams.get('type');
  const next = requestUrl.searchParams.get('next') || '/dashboard';

  if (requestUrl.searchParams.has('error') || requestUrl.searchParams.has('error_code')) {
    const errorCode = requestUrl.searchParams.get('error_code');
    const failure = ['otp_expired', 'flow_state_expired'].includes(errorCode) ? 'invalid_link'
      : requestUrl.searchParams.get('error') === 'access_denied' ? 'google_cancelled' : 'google_unavailable';
    return redirectAfterAuth(new URL(`/login?error=${failure}`, requestUrl));
  }

  if (!code && !(tokenHash && ['email', 'signup'].includes(type))) {
    return redirectAfterAuth(
      new URL('/login?error=missing_code', request.url)
    );
  }

  try {
    const supabase = await createClient();
    const { error } = code
      ? await supabase.auth.exchangeCodeForSession(code)
      : await supabase.auth.verifyOtp({ token_hash: tokenHash, type });
    if (error) return redirectAfterAuth(new URL('/login?error=invalid_link', requestUrl));
  } catch {
    return redirectAfterAuth(new URL('/login?error=unavailable', requestUrl));
  }

  // Validate the parsed origin: URL parsing can normalize backslashes and
  // whitespace into an external destination even when `next` starts with '/'.
  let redirectUrl = new URL('/dashboard', requestUrl);
  try {
    const nextUrl = new URL(next, requestUrl);
    if (nextUrl.origin === requestUrl.origin) {
      redirectUrl = nextUrl;
    }
  } catch {
    // Malformed destinations use the default dashboard redirect.
  }
  return redirectAfterAuth(redirectUrl);
}
