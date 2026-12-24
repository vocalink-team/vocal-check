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
  assert.equal((await c('/', { method: 'PUT' })).status, 405);
  for (const p of ['/account', '/account/delete']) assert.equal((await c(p)).loc, '/login', p);
  for (const p of ['/admin', '/admin/invites', '/admin/users/1']) assert.equal((await c(p)).status, 404, p);
});

test('ログインすると使え、ログアウトすると使えなくなる', async (t) => {
  const s = await start(t), c = s.client();
  assert.equal((await c.login()).status, 403, '登録していない人はログインできない'); assert.equal(s.db.prepare('SELECT COUNT(*) n FROM users').get().n, 0);
  assert.equal((await c.register()).status, 303); assert.equal((await c('/logout', { form: {} })).loc, '/');
  const r = await c.login();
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

test('利用者番号だけを求め、Cookieには利用者の情報を入れない', async (t) => {
  const s = await start(t), c = s.client();
  assert.equal(new URL((await c('/auth/start')).loc).searchParams.get('scope'), 'openid');
  s.idp.extra = { email: 'a@vocalink.example', name: 'なまえ' };
  const r = await c.register();
  assert.match(r.headers.getSetCookie().join('\n'), /vc=.*HttpOnly; SameSite=Lax/);
  assert.match(c.jar.get('vc'), /^[\w-]{43}$/);
  const saved = JSON.stringify(['users', 'sessions'].map((x) => s.db.prepare(`SELECT * FROM ${x}`).all()));
  assert.match(saved, /user-1/); assert.doesNotMatch(saved, /@vocalink|なまえ/); assert.ok(!saved.includes(c.jar.get('vc')), 'Cookieの値そのものは保存しない');
});

test('不正なログインの戻りと、作り替えたCookieを拒否する', async (t) => {
  const s = await start(t), a = s.client(), b = s.client(); await a.register();
  assert.equal((await b(s.idp.approve((await a('/auth/start')).loc))).status, 400, '別のブラウザーでは完了できない');
  const used = s.idp.approve((await a('/auth/start')).loc);
  assert.equal((await a(used)).status, 303); assert.equal((await a(used)).status, 400, '使い回しできない');
  const x = s.client(), st = new URL((await x('/auth/start')).loc).searchParams.get('state');
  assert.match((await x(`/auth/callback?error=access_denied&state=${st}`)).text, /キャンセル/);
  for (const extra of [{ nonce: 'x' }, { aud: 'other' }, { iss: 'https://evil.example' }, { exp: 1 }, { sub: '' }]) {
    s.idp.extra = extra; const y = s.client();
    assert.equal((await y.login()).status, 502, JSON.stringify(extra)); assert.doesNotMatch((await y('/')).text, /id="drop"/);
  }
  const z = s.client(); await z('/auth/start');
  for (const v of ['x', '..', '%00', z.jar.get('vc-login'), s.db.prepare('SELECT id FROM sessions').get().id]) { z.jar.set('vc', v); assert.doesNotMatch((await z('/')).text, /id="drop"/, v); }
  // ログイン途中のCookieを書き換えて、登録の手続きを飛ばせない
  const q = s.client(), url = (await q('/auth/start')).loc, [body, sig] = q.jar.get('vc-login').split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url')), register: { invite: null } })).toString('base64url');
  q.jar.set('vc-login', `${forged}.${sig}`); assert.equal((await q(s.idp.approve(url))).status, 400);
});

test('7日でログインが切れる', async (t) => {
  const s = await start(t), c = s.client(); await c.register();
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

test('設定ページで、ほかの端末からのログアウトと退会ができる', async (t) => {
  const s = await start(t), a = s.client(), b = s.client(); await a.register(); await b.login();
  assert.match((await a('/account')).text, /user-1/); assert.match((await a('/account')).text, /1件のログインが残っています/);
  assert.equal((await a('/account/logout-others', { method: 'POST', headers: { origin: 'https://evil.example' } })).status, 403);
  assert.match((await a('/account/logout-others', { form: {} })).text, /ログアウトしました/);
  assert.equal((await b('/account')).loc, '/login'); assert.equal((await a('/account')).status, 200);
  assert.equal((await a('/account/delete', { form: { confirm: 'x' } })).status, 400);
  assert.match((await a('/account/delete', { form: { confirm: '退会' } })).text, /退会しました/);
  for (const x of ['users', 'sessions']) assert.equal(s.db.prepare(`SELECT COUNT(*) n FROM ${x}`).get().n, 0, x);
  assert.equal((await a('/account')).loc, '/login');
});

test('管理者画面は管理者だけが使え、利用停止はすぐに効く', async (t) => {
  const s = await start(t, { admins: ['boss'] }), boss = s.client(), taro = s.client();
  assert.equal((await boss.loginAs('boss')).status, 303, '管理者は登録の手続きなしで入れる'); await taro.register('taro');
  assert.doesNotMatch((await taro('/')).text, /href="\/admin"/); assert.match((await boss('/')).text, /href="\/admin"/);
  const id = s.db.prepare("SELECT id FROM users WHERE vocalink_id = 'taro'").get().id, me = s.db.prepare("SELECT id FROM users WHERE vocalink_id = 'boss'").get().id;
  for (const p of ['/admin', '/admin/invites', `/admin/users/${me}`]) assert.equal((await taro(p)).status, 404, p);
  for (const [p, form] of [['/admin/registration', { mode: 'invite' }], ['/admin/invites', { uses: 1, days: 7 }], [`/admin/users/${me}/memo`, { memo: 'x' }], [`/admin/users/${me}/suspend`, { suspended: 1 }], [`/admin/users/${me}/delete`, { confirm: '削除' }]]) assert.equal((await taro(p, { form })).status, 404, p);
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM users').get().n, 2);
  assert.match((await boss('/admin')).text, /2人/);
  await boss(`/admin/users/${id}/memo`, { form: { memo: '<b>歌い手</b>' } });
  const found = (await boss('/admin?q=' + encodeURIComponent('歌い手'))).text; assert.match(found, /&#60;b&#62;歌い手/); assert.doesNotMatch(found, /<b>歌い手|>boss</);
  assert.equal((await boss(`/admin/users/${id}/suspend`, { form: { suspended: '1' } })).status, 303);
  assert.equal((await taro('/account')).loc, '/login', 'すぐにログアウトする');
  assert.match((await taro.loginAs('taro')).text, /利用を停止/); assert.match((await taro.register('taro')).text, /利用を停止/, '登録し直しても使えない');
  await boss(`/admin/users/${id}/suspend`, { form: { suspended: '0' } }); assert.equal((await taro.loginAs('taro')).status, 303);
  // 管理者どうしは締め出せない
  for (const [p, form] of [['suspend', { suspended: '1' }], ['delete', { confirm: '削除' }]]) assert.equal((await boss(`/admin/users/${me}/${p}`, { form })).status, 403, p);
  assert.equal((await boss('/account/delete', { form: { confirm: '退会' } })).status, 403);
  assert.equal((await boss(`/admin/users/${id}/delete`, { form: { confirm: 'x' } })).status, 400);
  assert.equal((await boss(`/admin/users/${id}/delete`, { form: { confirm: '削除' } })).loc, '/admin'); assert.equal((await taro('/account')).loc, '/login');
  assert.equal((await boss(`/admin/users/${id}`)).status, 404);
});

test('招待制に切り替えると、使えるコードを持つ人だけが登録できる', async (t) => {
  const s = await start(t, { admins: ['boss'] }), boss = s.client(); await boss.loginAs('boss');
  await boss('/admin/registration', { form: { mode: 'invite' } });
  assert.match((await s.client()('/register')).text, /招待コード/);
  assert.equal((await s.client().register('a')).status, 403); assert.equal((await s.client().register('a', { invite: 'VC-XXXX-XXXX-XXXX' })).status, 403);
  const made = (await boss('/admin/invites', { form: { uses: 1, days: 7, memo: '友人' } })).text, code = /VC-[\w-]{14}/.exec(made)[0];
  assert.doesNotMatch((await boss('/admin/invites')).text, new RegExp(code), 'コードは1回だけ表示する');
  assert.equal((await s.client().register('a', { invite: code.toLowerCase().replaceAll('-', ' ') })).status, 303);
  assert.equal((await s.client().register('b', { invite: code })).status, 403, '使い切ったコード');
  assert.equal((await s.client().loginAs('a')).status, 303, '登録済みの人はコード不要');
  const next = /VC-[\w-]{14}/.exec((await boss('/admin/invites', { form: { uses: 5, days: 30 } })).text)[0];
  await boss(`/admin/invites/${s.db.prepare('SELECT MAX(id) id FROM invites').get().id}/stop`, { form: {} });
  assert.equal((await s.client().register('b', { invite: next })).status, 403, '止めたコード');
  assert.equal((await boss('/admin/invites', { form: { uses: 999, days: 7 } })).status, 400);
  await boss('/admin/registration', { form: { mode: 'open' } }); assert.equal((await s.client().register('b')).status, 303);
});

test('大きすぎる送信を受け取らない', async (t) => {
  const s = await start(t), c = s.client(); await c.register();
  assert.equal((await c('/account/delete', { form: { confirm: 'x'.repeat(30000) } })).status, 413);
});

test('ADMIN_IDSは、引用符や全角文字が混ざっていても読み、合わないときはログで分かる', async (t) => {
  const { parseIds, adminStatus } = require('../server/db.js'), id = '7f3a2c10-55aa-4a11-9d0e-1234567890ab';
  for (const v of [id, `"${id}"`, ` ${id.toUpperCase()} `, `「${id}」`, `x、${id}`, id.replaceAll('1', '１')]) assert.ok(parseIds(v).has(id), v);
  assert.equal(parseIds('').size, 0); assert.equal(parseIds(undefined).size, 0);
  const s = await start(t); await s.client().register(id);
  assert.match(adminStatus(s.db, parseIds('')), /未設定/); assert.match(adminStatus(s.db, parseIds('zzz')), /一致していません/);
  assert.match(adminStatus(s.db, parseIds(id)), /1人と一致/); assert.ok(!adminStatus(s.db, parseIds(id)).includes(id));
});
