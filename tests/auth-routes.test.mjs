import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { NextResponse, NextRequest } = require('next/server');
const { jsx } = require('react/jsx-runtime');

async function load(file, exports, env = {}) {
  const context = vm.createContext({ URL, process: { env } });
  const source = await readFile(new URL(file, import.meta.url), 'utf8');
  const code = file.endsWith('.ts') || file.endsWith('.tsx')
    ? ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText
    : source;
  const routeModule = new vm.SourceTextModule(code, { context });
  await routeModule.link((specifier) => {
    const values = specifier === 'next/server' ? { NextResponse }
      : specifier === 'react/jsx-runtime' ? { jsx }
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
  assert.equal((await GET({ url: 'https://app.example/auth/callback?token_hash=fixture&type=signup' })).headers.get('location'), 'https://app.example/dashboard');
  assert.equal(calls[0].token_hash, 'fixture');
  assert.equal(calls[0].type, 'signup');
  assert.match((await GET({ url: 'https://app.example/auth/callback?code=expired' })).headers.get('location'), /login\?error=invalid_link/);
  assert.match((await GET({ url: 'https://app.example/auth/callback?token_hash=fixture&type=invalid' })).headers.get('location'), /missing_code/);
  const failing = await load('../app/auth/callback/route.js', { '@/utils/supabase/server': { createClient: async () => { throw new Error('private detail'); } } });
  assert.match((await failing.GET({ url: 'https://app.example/auth/callback?code=fixture' })).headers.get('location'), /unavailable/);
});

test('dashboard proxy forwards refreshed auth cookies to the server render and browser', async () => {
  const request = new NextRequest('https://app.example/dashboard');
  const { proxy } = await load('../proxy.ts', { '@supabase/ssr': {
    createServerClient: (_url, _key, { cookies }) => ({ auth: { getUser: async () => {
      cookies.setAll([{ name: 'sb-session', value: 'refreshed', options: { httpOnly: true, path: '/' } }]);
      return { data: { user: { id: 'owner' } }, error: null };
    } } }),
  } }, { NEXT_PUBLIC_SUPABASE_URL: 'https://project.supabase.co', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'fixture-public' });
  const response = await proxy(request);
  assert.equal(request.cookies.get('sb-session').value, 'refreshed');
  assert.equal(response.cookies.get('sb-session').value, 'refreshed');
  assert.match(response.headers.get('set-cookie'), /HttpOnly/);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
});

test('dashboard layout redirects anonymous users and permits a verified session', async () => {
  function StudioProfileProvider() {}
  for (const user of [null, { id: 'owner', email: 'owner@example.com' }]) {
    const { default: layout } = await load('../app/dashboard/layout.tsx', {
      '@/utils/supabase/server': { createClient: async () => ({ auth: { getUser: async () => ({ data: { user }, error: null }) } }) },
      '@/components/studio-sidebar': { StudioProfileProvider },
      'next/navigation': { redirect: (path) => { throw new Error(`redirect:${path}`); } },
    }, { NEXT_PUBLIC_SUPABASE_URL: 'https://project.supabase.co', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'fixture' });
    if (user) {
      const result = await layout({ children: 'dashboard' });
      assert.equal(result.type, StudioProfileProvider);
      assert.equal(result.props.email, user.email);
      assert.equal(result.props.children, 'dashboard');
    } else await assert.rejects(layout({ children: 'dashboard' }), /redirect:\/login/);
  }
});
