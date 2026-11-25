import { NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';

export async function authenticate(request: Request, signup = false) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON request.' }, { status: 400 });
  }
  if (typeof body?.email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email.trim())
      || body.email.length > 320 || typeof body?.password !== 'string' || !body.password
      || body.password.length > 1024 || (signup && body.password.length < 6)) {
    return NextResponse.json({ error: 'Enter a valid email and password (at least 6 characters for signup).' }, { status: 400 });
  }
  try {
    const supabase = await createClient();
    const credentials = { email: body.email.trim(), password: body.password };
    const { data, error } = signup
      ? await supabase.auth.signUp({ ...credentials, options: {
        emailRedirectTo: new URL('/auth/callback', request.url).toString(),
      } })
      : await supabase.auth.signInWithPassword(credentials);
    if (error) return NextResponse.json({ error: error.message }, { status: 400 });
    return NextResponse.json({ user: data.user, confirmationRequired: signup && !data.session }, {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch {
    return NextResponse.json({ error: 'Sign-in is temporarily unavailable.' }, { status: 503 });
  }
}
