import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { NextResponse, NextRequest } = require('next/server');
const jsxRuntime = require('react/jsx-runtime');
const { createServerClient } = require('@supabase/ssr');
const { AuthSessionMissingError, isAuthSessionMissingError } = require('@supabase/supabase-js');
const productionEnv = {
  NODE_ENV: 'production',
  NEXT_PUBLIC_SUPABASE_URL: 'https://project.supabase.co',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'fixture-public',
};

async function load(file, exports, env = {}, globals = {}) {
  const context = vm.createContext({ AbortSignal, Headers, URL, process: { env }, ...globals });
  const source = await readFile(new URL(file, import.meta.url), 'utf8');
  const code = file.endsWith('.ts') || file.endsWith('.tsx')
    ? ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText
    : source;
  const routeModule = new vm.SourceTextModule(code, { context });
  await routeModule.link((specifier) => {
    const values = specifier === 'next/server' ? { NextResponse }
      : specifier === 'react/jsx-runtime' ? jsxRuntime
      : exports[specifier];
    assert.ok(values, `Unexpected import: ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context });
  });
  await routeModule.evaluate();
  return routeModule.namespace;
}

test('password API validates input, sets confirmation callback, and reports session state', async () => {
  const calls = [];
  const auth = {
    signUp: async (input) => { calls.push(input); return { data: { user: { id: 'owner' }, session: null }, error: null }; },
    signInWithPassword: async (input) => { calls.push(input); return { data: { user: { id: 'owner' }, session: {} }, error: null }; },
  };
  const { authenticate } = await load('../lib/auth-handler.ts', {
    '@/utils/supabase/server': { createClient: async () => ({ auth }) },
  });
  const request = (body) => new Request('https://app.example/api/auth/signup', { method: 'POST', body: JSON.stringify(body) });
  for (const body of [null, {}, { email: 'bad', password: 'long-enough' }, { email: 'owner@example.com', password: 12 }]) {
    assert.equal((await authenticate(request(body), true)).status, 400);
  }
  assert.equal((await authenticate(new Request('https://app.example/api/auth/login', { method: 'POST', body: '{' }))).status, 400);
  assert.equal(calls.length, 0);
  const signup = await authenticate(request({ email: ' owner@example.com ', password: 'long-enough' }), true);
  assert.equal(signup.status, 200);
  assert.equal((await signup.json()).confirmationRequired, true);
  assert.equal(calls[0].options.emailRedirectTo, 'https://app.example/auth/callback');
  assert.equal(calls[0].email, 'owner@example.com');
  const login = await authenticate(request({ email: 'owner@example.com', password: 'password' }));
  assert.equal((await login.json()).confirmationRequired, false);
  assert.equal(login.headers.get('cache-control'), 'private, no-store');
});

test('auth configuration and provider failures return useful errors without exceptions', async () => {
  for (const createClient of [async () => { throw new Error('private config'); }, async () => ({ auth: {
    signInWithPassword: async () => ({ error: { message: 'Invalid login credentials' } }),
  } })]) {
    const { authenticate } = await load('../lib/auth-handler.ts', { '@/utils/supabase/server': { createClient } });
    const response = await authenticate(new Request('https://app.example/api/auth/login', {
      method: 'POST', body: JSON.stringify({ email: 'owner@example.com', password: 'password' }),
    }));
    assert.ok([400, 503].includes(response.status));
    assert.doesNotMatch(await response.text(), /private config/);
  }
});

test('email confirmation token hashes and PKCE callbacks establish sessions; failures redirect', async () => {
  const calls = [];
  const { GET } = await load('../app/auth/callback/route.js', { '@/utils/supabase/server': {
    createClient: async () => ({ auth: {
      verifyOtp: async (input) => { calls.push(input); return { error: null }; },
      exchangeCodeForSession: async (code) => { calls.push(code); return { error: code === 'expired' ? {} : null }; },
    } }),
  } });
  const confirmed = await GET({ url: 'https://app.example/auth/callback?token_hash=fixture&type=signup' });
  assert.equal(confirmed.headers.get('location'), 'https://app.example/dashboard');
  assert.equal(confirmed.headers.get('cache-control'), 'private, no-store');
  assert.equal(calls[0].token_hash, 'fixture');
  assert.equal(calls[0].type, 'signup');
  assert.match((await GET({ url: 'https://app.example/auth/callback?code=expired' })).headers.get('location'), /login\?error=invalid_link/);
  assert.match((await GET({ url: 'https://app.example/auth/callback?token_hash=fixture&type=invalid' })).headers.get('location'), /missing_code/);
  assert.match((await GET({ url: 'https://app.example/auth/callback?error=access_denied' })).headers.get('location'), /google_cancelled/);
  assert.match((await GET({ url: 'https://app.example/auth/callback?error_code=server_error' })).headers.get('location'), /google_unavailable/);
  assert.match((await GET({ url: 'https://app.example/auth/callback?error=access_denied&error_code=otp_expired' })).headers.get('location'), /invalid_link/);
  const failing = await load('../app/auth/callback/route.js', { '@/utils/supabase/server': { createClient: async () => { throw new Error('private detail'); } } });
  assert.match((await failing.GET({ url: 'https://app.example/auth/callback?code=fixture' })).headers.get('location'), /unavailable/);
});

test('password cookies survive mobile and desktop reloads and Back to login without a redirect', async () => {
  const { authCookieOptions } = await load('../utils/supabase/cookie-options.ts', {}, productionEnv);
  const { authCookieOptions: devOptions } = await load('../utils/supabase/cookie-options.ts', {}, { NODE_ENV: 'development' });
  assert.deepEqual({ ...devOptions }, { path: '/', sameSite: 'lax', secure: false });
  const user = { id: 'owner', email: 'owner@example.com', aud: 'authenticated' };
  const session = (accessToken, lifetime) => ({ access_token: accessToken, refresh_token: 'fixture-refresh', expires_in: lifetime, token_type: 'bearer', user });
  let refreshes = 0;
  const fetch = async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/token')) {
      const grant = new URL(url).searchParams.get('grant_type');
      if (grant === 'password') return Response.json(session('original', 3600));
      assert.equal(grant, 'refresh_token');
      assert.equal(JSON.parse(init.body).refresh_token, 'fixture-refresh');
      refreshes += 1;
      return Response.json(session('refreshed', 3600));
    }
    assert.equal(path, '/auth/v1/user');
    assert.match(new Headers(init.headers).get('authorization'), /^Bearer (original|refreshed)$/);
    return Response.json(user);
  };
  const sdk = { createServerClient: (url, key, options) => createServerClient(url, key, { ...options, global: { fetch } }) };
  const jar = new NextResponse();
  const { createClient } = await load('../utils/supabase/server.ts', {
    '@supabase/ssr': sdk,
    './cookie-options': { authCookieOptions },
    'next/headers': { cookies: async () => jar.cookies },
  }, productionEnv);
  const { authenticate } = await load('../lib/auth-handler.ts', { '@/utils/supabase/server': { createClient } });
  const login = await authenticate(new Request('https://app.example/api/auth/login', {
    method: 'POST', body: JSON.stringify({ email: user.email, password: 'password' }),
  }));
  assert.equal(login.status, 200);
  assert.equal(login.headers.get('cache-control'), 'private, no-store');
  const cookie = jar.cookies.get('sb-project-auth-token');
  assert.equal(cookie.path, '/');
  assert.equal(cookie.sameSite, 'lax');
  assert.equal(cookie.secure, true);

  const { proxy } = await load('../proxy.ts', {
    '@supabase/ssr': sdk, '@/utils/supabase/cookie-options': { authCookieOptions },
  }, productionEnv);
  const request = (path, userAgent, value) => new NextRequest(`https://app.example${path}`, {
    headers: { 'user-agent': userAgent, ...(value ? { cookie: `${cookie.name}=${value}` } : {}) },
  });
  for (const userAgent of ['Mobile Safari', 'Desktop Chrome']) {
    const dashboard = await proxy(request('/dashboard', userAgent, cookie.value));
    assert.equal(dashboard.headers.get('x-middleware-next'), '1');
    assert.equal(dashboard.headers.get('location'), null);
  }
  const expired = 'base64-' + Buffer.from(JSON.stringify({ ...session('original', -30), expires_at: 1 })).toString('base64url');
  const revisitLogin = request('/login?mode=signup', 'Mobile Safari', expired);
  const continued = await proxy(revisitLogin);
  assert.equal(continued.headers.get('x-middleware-next'), '1');
  assert.equal(continued.headers.get('location'), null);
  assert.match(continued.headers.get('cache-control'), /private.*no-store/);
  const refreshed = continued.cookies.get(cookie.name);
  assert.notEqual(refreshed.value, cookie.value);
  assert.equal(refreshed.secure, true);
  assert.equal(revisitLogin.cookies.get(cookie.name).value, refreshed.value);
  const dashboardRefresh = await proxy(request('/dashboard', 'Desktop Chrome', expired));
  assert.equal(dashboardRefresh.cookies.get(cookie.name).value, refreshed.value);
  assert.match(dashboardRefresh.headers.get('x-middleware-request-cookie'), /sb-project-auth-token=base64-/);
  assert.equal(refreshes, 2);

  const anonymous = await proxy(request('/login', 'Desktop Chrome'));
  assert.equal(anonymous.headers.get('x-middleware-next'), '1');
  assert.equal(anonymous.headers.get('location'), null);
});

test('Google OAuth starts only when the app callback, provider URL, and Google response validate', async () => {
  const request = new Request('https://app.example/api/auth/google', { method: 'POST', headers: { origin: 'https://app.example' } });
  const authorize = new URL('/auth/v1/authorize', productionEnv.NEXT_PUBLIC_SUPABASE_URL);
  authorize.search = new URLSearchParams({ provider: 'google', redirect_to: 'https://app.example/auth/callback',
    code_challenge_method: 's256', code_challenge: 'fixture' });
  const google = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  google.search = new URLSearchParams({ client_id: '123-fixture.apps.googleusercontent.com',
    redirect_uri: 'https://project.supabase.co/auth/v1/callback', response_type: 'code', state: 'fixture', scope: 'openid email' });
  for (const fixture of [
    { success: true },
    { oauthOrigin: 'https://wrong.example' },
    { authorizeUrl: authorize.href.replace('app.example', 'wrong.example') },
    { supabaseStatus: 400 },
    { googleUrl: google.href.replace('accounts.google.com', 'wrong.example') },
    { googleUrl: google.href.replace('project.supabase.co', 'wrong.example') },
    { googleUrl: google.href.replace('123-fixture.apps.googleusercontent.com', 'invalid') },
    { googleResponse: new Response('OAuth 400 invalid_request', { status: 400 }) },
    { googleResponse: Response.redirect('https://accounts.google.com/signin/oauth/error?authError=fixture') },
  ]) {
    const fetched = [];
    const { POST } = await load('../app/api/auth/google/route.js', { '@/utils/supabase/server': {
      createClient: async () => ({ auth: { signInWithOAuth: async ({ provider, options }) => {
        assert.equal(provider, 'google');
        assert.equal(options.redirectTo, 'https://app.example/auth/callback');
        assert.equal(options.skipBrowserRedirect, true);
        return { data: { url: fixture.authorizeUrl || authorize.href } };
      } } }),
    } }, { ...productionEnv, GOOGLE_OAUTH_APP_ORIGIN: fixture.oauthOrigin }, { fetch: async (url, options) => {
      assert.equal(options.redirect, 'manual');
      fetched.push(url.origin);
      if (url.origin === authorize.origin) return new Response(null, { status: fixture.supabaseStatus || 302,
        headers: { location: fixture.googleUrl || google.href } });
      return fixture.googleResponse || Response.redirect('https://accounts.google.com/v3/signin/identifier');
    } });
    const response = await POST(request);
    assert.equal(response.status, fixture.success ? 200 : 503);
    const body = await response.json();
    if (fixture.success) assert.equal(body.url, google.href);
    else {
      assert.equal(body.url, undefined);
      assert.match(body.error, /sign in with email/);
      if (fixture.googleUrl) assert.deepEqual(fetched, [authorize.origin]);
    }
  }
});

test('signed-in login revisits offer a stable link back to the studio', async () => {
  function Link() {}
  const exports = {
    'next/link': { default: Link }, '@/components/brand': { Brand() {} },
    '@/components/theme-toggle': { ThemeToggle() {} },
  };
  for (const user of [null, { email: 'owner@example.com' }]) {
    const { default: layout } = await load('../app/login/layout.tsx', { ...exports,
      '@/utils/supabase/server': { createClient: async () => ({ auth: { getUser: async () => ({ data: { user } }) } }) },
    }, productionEnv);
    const result = await layout({ children: 'login form' });
    if (!user) assert.equal(result, 'login form');
    else {
      const link = result.props.children[1].props.children[1];
      assert.equal(link.type, Link);
      assert.equal(link.props.href, '/dashboard');
    }
  }
});

test('dashboard layout redirects anonymous users and permits a verified session', async () => {
  function StudioProfileProvider() {}
  for (const { user, error } of [
    { user: null, error: new AuthSessionMissingError() },
    { user: null, error: { code: 'refresh_token_not_found' } },
    { user: null, error: { status: 403, code: 'unexpected_failure' } },
    { user: { id: 'owner', email: 'owner@example.com' }, error: null },
  ]) {
    const { default: layout } = await load('../app/dashboard/layout.tsx', {
      '@supabase/supabase-js': { isAuthSessionMissingError },
      '@/utils/supabase/server': { createClient: async () => ({ auth: { getUser: async () => ({ data: { user }, error }) } }) },
      '@/components/studio-sidebar': { StudioProfileProvider },
      'next/navigation': { redirect: (path) => { throw new Error(`redirect:${path}`); } },
    }, { NEXT_PUBLIC_SUPABASE_URL: 'https://project.supabase.co', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'fixture' });
    if (user) {
      const result = await layout({ children: 'dashboard' });
      assert.equal(result.type, StudioProfileProvider);
      assert.equal(result.props.email, user.email);
      assert.equal(result.props.children, 'dashboard');
    } else if (error?.status === 403) {
      const result = await layout({ children: 'dashboard' });
      assert.equal(result.type, 'main');
      assert.match(result.props.children.props.children, /Unable to verify your session/);
    } else await assert.rejects(layout({ children: 'dashboard' }), /redirect:\/login/);
  }
});

test('non-JSON errors retain their HTTP status without treating a 403 as sign-out', async () => {
  const { readResponse, StudioRequestError } = await load('../lib/studio-api.ts', {});
  await assert.rejects(readResponse(new Response('<h1>Forbidden</h1>', { status: 403 })),
    (error) => error instanceof StudioRequestError && error.status === 403 && /403/.test(error.message));
});
