import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { act, createElement as el } from 'react';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const runtime = process.env.CLIPPER_DOM_TEST_RUNTIME;
const { JSDOM } = (runtime ? createRequire(join(runtime, 'package.json')) : require)('jsdom');
const modules = new Map();

function loadComponent(path) {
  const filename = ['.tsx', '.ts', ''].map((ext) => join(import.meta.dirname, '..', path + ext)).find(existsSync);
  if (filename.endsWith('.mjs')) return require(filename);
  if (modules.has(filename)) return modules.get(filename).exports;
  const compiled = { exports: {} };
  modules.set(filename, compiled);
  const code = ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  new Function('require', 'module', 'exports', code)((name) => {
    if (name === 'next/link') return { default: ({ href, children }) => el('a', { href }, children) };
    return name.startsWith('@/') ? loadComponent(name.slice(2)) : require(name);
  }, compiled, compiled.exports);
  return compiled.exports;
}

test('credits and profile buttons open their dialogs on both layouts', async () => {
  const { window } = new JSDOM('<div id="root"></div>', { url: 'https://studio.example/dashboard' });
  for (const key of ['window', 'document', 'navigator', 'localStorage', 'Event']) {
    Object.defineProperty(globalThis, key, { configurable: true, value: key === 'window' ? window : window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const viewport = new window.EventTarget();
  window.matchMedia = () => viewport;
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () {
    if (this.open) {
      this.open = false;
      this.dispatchEvent(new window.Event('close'));
    }
  };

  const { createRoot } = require('react-dom/client');
  const { StudioProfileProvider, StudioSidebar } = loadComponent('components/studio-sidebar');
  const root = createRoot(document.querySelector('#root'));
  let signedOut = false;
  try {
    await act(() => root.render(el(StudioProfileProvider, { email: 'studio@example.test' }, el(StudioSidebar, {
      creditsRemaining: 9, creditLedger: [{ id: 'grant', delta_credits: 30, reason: 'initial_grant', created_at: '2026-11-11T00:00:00Z' }],
      loading: false, activeView: 'upload', activity: [], history: [], signingOut: false,
      onSignOut() { signedOut = true; },
    }))));
    const mobile = document.querySelector('.studio-drawer');
    const desktop = document.querySelector('.studio-sidebar-desktop');
    const details = document.querySelector('.studio-account-dialog');
    const click = (element) => act(() => element.click());
    const close = () => click(details.querySelector('button[aria-label="Close dialog"]'));
    for (const panel of [desktop, mobile]) {
      if (panel === mobile) await click(document.querySelector('button[aria-label="Open studio menu"]'));
      const credits = panel.querySelector('button[aria-label="Credits & Usage, 9 credits remaining"]');
      assert.equal(credits.getAttribute('aria-controls'), details.id);
      await click(credits);
      assert.equal(details.open, true);
      assert.equal(details.querySelector('h2').textContent, 'Credits & Usage');
      assert.match(details.textContent, /9 credits remaining.*automatically refund.*Starting credits.*\+30/s);
      await close();
      assert.equal(details.open, false);

      await click(panel.querySelector('button[aria-label="Account & Preferences"]'));
      assert.equal(details.open, true);
      assert.equal(details.querySelector('h2').textContent, 'Account & Preferences');
      assert.match(details.textContent, /studio@example.test.*Notifications.*Browser alerts/s);
      await click(details.querySelector('button[aria-label="Warm Editorial Darkroom theme"]'));
      assert.equal(document.documentElement.dataset.theme, panel === desktop ? 'dark' : 'light');
      await click([...details.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Sign out'));
      assert.equal(signedOut, true);
      signedOut = false;
      await close();
    }
    const desktopViewport = new window.Event('change');
    desktopViewport.matches = true;
    assert.equal(mobile.open, true);
    await act(() => viewport.dispatchEvent(desktopViewport));
    assert.equal(mobile.open, false);
    assert.equal(window.location.pathname, '/dashboard');
  } finally {
    await act(() => root.unmount());
    window.close();
  }
});
