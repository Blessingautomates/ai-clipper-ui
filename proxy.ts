import { createServerClient, type SetAllCookies } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';
import { authCookieOptions } from '@/utils/supabase/cookie-options';

// Server Components cannot write refreshed cookies. Refresh before rendering
// the dashboard, and forward the new cookies to both the layout and browser.
export async function proxy(request: NextRequest) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) return NextResponse.next();

  const changes = new Map<string, Parameters<SetAllCookies>[0][number]>();
  const cacheHeaders = new Headers({ 'Cache-Control': 'private, no-store' });
  const supabase = createServerClient(url, key, {
    cookieOptions: authCookieOptions,
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll(cookiesToSet, headers) {
        for (const cookie of cookiesToSet) {
          request.cookies.set(cookie.name, cookie.value);
          changes.set(cookie.name, cookie);
        }
        for (const [name, value] of Object.entries(headers)) cacheHeaders.set(name, value);
      },
    },
  });

  const { data: { user }, error } = await supabase.auth.getUser();
  const response = request.nextUrl.pathname === '/login' && user && !error
    ? NextResponse.redirect(new URL('/dashboard', request.url))
    : NextResponse.next({ request });
  for (const { name, value, options } of changes.values()) response.cookies.set(name, value, options);
  cacheHeaders.forEach((value, name) => response.headers.set(name, value));
  return response;
}

export const config = { matcher: ['/dashboard/:path*', '/login'] };
