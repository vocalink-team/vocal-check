'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { setup, listen } = require('./mock.js');
const { createApp } = require('../server/app.js');
const start = async (t, o) => { const s = await setup(o); t.after(s.close); return s; };

test('ログインしていない人には、チェック画面も解析プログラムも渡さない', async (t) => {
  const s = await start(t), c = s.client();
  for (const p of ['/', '/index.html', '/login', '/register']) {
    const r = await c(p); assert.equal(r.status, 200, p); assert.match(r.text, /VOCALINK ACCOUNT/);
    assert.doesNotMatch(r.text, /id="drop"|analysis\.js|app\.js/, p);
  }
  for (const p of ['/app.js', '/analysis.js', '/app.js?v=1']) { const r = await c(p); assert.equal(r.status, 403, p); assert.doesNotMatch(r.text, /decodeAudioData|THRESHOLDS/); }
  for (const p of ['/app/index.html', '/app/app.js', '/server/app.js', '/index.js', '/.env', '/package.json', '/..%2f.env', '/%2e%2e/.env']) assert.equal((await c(p)).status, 404, p);
  for (const p of ['/style.css', '/site.js']) assert.equal((await c(p)).status, 200, p);
  assert.equal((await c('/', { method: 'POST' })).status, 405);
});

test('ログインすると使え、ログアウトすると使えなくなる', async (t) => {
  const s = await start(t), c = s.client(), r = await c.login();
  assert.equal(r.status, 303); assert.equal(r.loc, '/');
  const page = await c('/');
  assert.match(page.text, /id="drop"/); assert.match(page.text, /ログアウト/); assert.equal(page.headers.get('cache-control'), 'no-store');
  const src = [...page.text.matchAll(/(?:src|href)="(\/[^"]+\?v=[0-9a-f]{10})"/g)].map((m) => m[1]);
  assert.equal(src.length, 4);
  for (const u of src) assert.equal((await c(u)).status, 200, u);
  assert.match((await c('/app.js')).headers.get('cache-control'), /^private/);
  assert.equal((await c('/login')).loc, '/');
  assert.equal((await c('/logout', { method: 'POST', headers: { origin: 'https://evil.example' } })).status, 403);
  assert.match((await c('/')).text, /id="drop"/);
  assert.equal((await c('/logout', { method: 'POST', headers: { origin: s.base } })).loc, '/');
  assert.doesNotMatch((await c('/')).text, /id="drop"/);
});

test('利用者番号だけを求め、Cookieにも利用者の情報を入れない', async (t) => {
  const s = await start(t), c = s.client();
  assert.equal(new URL((await c('/auth/start')).loc).searchParams.get('scope'), 'openid');
  const r = await c.login();
  assert.match(r.headers.getSetCookie().join('\n'), /vc=.*HttpOnly; SameSite=Lax/);
  assert.deepEqual(Object.keys(JSON.parse(Buffer.from(c.jar.get('vc').split('.')[0], 'base64url'))), ['exp']);
});

test('不正なログインの戻りと、作り替えたCookieを拒否する', async (t) => {
  const s = await start(t), a = s.client(), b = s.client();
  assert.equal((await b(s.idp.approve((await a('/auth/start')).loc))).status, 400, '別のブラウザーでは完了できない');
  const used = s.idp.approve((await a('/auth/start')).loc);
  assert.equal((await a(used)).status, 303); assert.equal((await a(used)).status, 400, '使い回しできない');
  const x = s.client(), st = new URL((await x('/auth/start')).loc).searchParams.get('state');
  assert.match((await x(`/auth/callback?error=access_denied&state=${st}`)).text, /キャンセル/);
  for (const extra of [{ nonce: 'x' }, { aud: 'other' }, { iss: 'https://evil.example' }, { exp: 1 }, { sub: '' }]) {
    s.idp.extra = extra; const y = s.client();
    assert.equal((await y.login()).status, 502, JSON.stringify(extra)); assert.doesNotMatch((await y('/')).text, /id="drop"/);
  }
  const body = (o) => Buffer.from(JSON.stringify(o)).toString('base64url'), sig = a.jar.get('vc').split('.')[1];
  const z = s.client(); await z('/auth/start');
  for (const v of [`${body({ exp: 9e15 })}.${sig}`, `${body({ exp: 9e15 })}.`, 'x', '..', z.jar.get('vc-login')]) { z.jar.set('vc', v); assert.doesNotMatch((await z('/')).text, /id="drop"/, v); }
});

test('7日でログインが切れる', async (t) => {
  const s = await start(t), c = s.client(); await c.login();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 7 * 864e5 + 1000 });
  assert.doesNotMatch((await c('/')).text, /id="drop"/);
});

test('同じ人からのログインの試行回数を制限する', async (t) => {
  const s = await start(t, { trustProxy: 1 }), c = s.client(), from = (ip) => ({ headers: { 'x-forwarded-for': `9.9.9.9, ${ip}` } });
  for (let i = 0; i < 30; i++) assert.equal((await c('/auth/start', from('1.1.1.1'))).status, 303);
  assert.equal((await c('/auth/start', from('1.1.1.1'))).status, 429);
  assert.equal((await c('/auth/start', from('2.2.2.2'))).status, 303, 'ほかの人には影響しない');
});

test('設定前は準備中の画面だけを出し、本番のCookieは保護する', async (t) => {
  const srv = http.createServer(createApp({ publicUrl: 'https://check.example', oidc: null, secret: '' })), base = `http://127.0.0.1:${await listen(srv)}`;
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const r = await fetch(base); assert.equal(r.status, 503); assert.doesNotMatch(await r.text(), /id="drop"/);
  assert.equal((await fetch(`${base}/app.js`)).status, 403);
  assert.match(r.headers.get('strict-transport-security'), /max-age/);
  const srv2 = http.createServer(createApp({ publicUrl: 'https://check.example', oidc: { authorizeUrl: () => 'https://a.example/' }, secret: 's' })), b2 = `http://127.0.0.1:${await listen(srv2)}`;
  t.after(() => { srv2.closeAllConnections(); srv2.close(); });
  assert.match((await fetch(`${b2}/auth/start`, { redirect: 'manual' })).headers.get('set-cookie'), /^__Host-vc-login=.*; Secure$/);
});
