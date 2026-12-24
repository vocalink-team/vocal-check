'use strict';
// 模擬のVOCALINK ACCOUNTと、それにつながるVOCAL CHECKを立ち上げる(テスト専用)
const http = require('node:http'), https = require('node:https'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const { createApp } = require('../server/app.js');
const { createOidc } = require('../server/oidc.js');
const { openDb } = require('../server/db.js');

const listen = async (s) => { s.listen(0, '127.0.0.1'); await once(s, 'listening'); return s.address().port; };
const e64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const newKey = (kid) => { const k = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }); return { ...k, kid, jwk: { ...k.publicKey.export({ format: 'jwk' }), kid, alg: 'ES256' } }; };
const sign = (k, claims) => { const b = `${e64({ alg: 'ES256', kid: k.kid })}.${e64(claims)}`; return `${b}.${crypto.sign('sha256', Buffer.from(b), { key: k.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`; };

async function setup({ trustProxy = null, admins } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${dir}/k`, '-out', `${dir}/c`, '-days', '5', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
  const tls = { key: fs.readFileSync(`${dir}/k`), cert: fs.readFileSync(`${dir}/c`) };
  fs.rmSync(dir, { recursive: true });
  const db = openDb(':memory:');
  const idp = { key: newKey('k1'), sub: 'user-1', extra: {}, codes: new Map() };
  const issuerServer = https.createServer(tls, (q, r) => {
    const send = (c, o) => { r.writeHead(c, { 'content-type': 'application/json' }); r.end(JSON.stringify(o)); };
    if (q.url === '/auth/v1/.well-known/jwks.json') return send(200, { keys: [idp.key.jwk] });
    // ブラウザーで確認するときの許可画面。すぐに許可したことにして戻す
    if (q.url.startsWith('/auth/v1/oauth/authorize')) return r.writeHead(303, { location: base + idp.approve(`https://x${q.url}`) }).end();
    let b = ''; q.on('data', (c) => { b += c; }); q.on('end', () => {
      const p = new URLSearchParams(b), a = idp.codes.get(p.get('code')); idp.codes.delete(p.get('code'));
      const challenge = crypto.createHash('sha256').update(p.get('code_verifier') ?? '').digest('base64url');
      if (q.headers.authorization !== `Basic ${Buffer.from('cid:sec').toString('base64')}` || !a || a.redirect_uri !== p.get('redirect_uri') || a.code_challenge !== challenge) return send(400, { error: 'invalid_grant' });
      const now = Math.floor(Date.now() / 1000);
      send(200, { id_token: sign(idp.key, { iss: issuer, aud: 'cid', sub: idp.sub, iat: now, exp: now + 600, nonce: a.nonce, ...idp.extra }) });
    });
  });
  const issuer = `https://localhost:${await listen(issuerServer)}/auth/v1`;
  const srv = http.createServer(), base = `http://127.0.0.1:${await listen(srv)}`;
  const oidc = createOidc({ clientId: 'cid', clientSecret: 'sec', issuer, redirectUri: `${base}/auth/callback`, ca: tls.cert });
  srv.on('request', createApp({ publicUrl: base, oidc, secret: 'sec', db, admins: new Set(admins), trustProxy }));
  /** 利用者がVOCALINK ACCOUNTの画面で許可したあとに戻ってくるURL */
  idp.approve = (url) => { const q = Object.fromEntries(new URL(url).searchParams), code = crypto.randomUUID(); idp.codes.set(code, q); return `/auth/callback?${new URLSearchParams({ code, state: q.state })}`; };
  const client = () => {
    const jar = new Map();
    const go = async (p, { method = 'GET', headers = {}, form } = {}) => {
      const r = await fetch(base + p, { method: form ? 'POST' : method, redirect: 'manual', headers: { cookie: [...jar].map((x) => x.join('=')).join('; '), ...(form ? { origin: base } : {}), ...headers }, body: form && new URLSearchParams(form) });
      for (const c of r.headers.getSetCookie()) { const [k, v] = c.split(';')[0].split('='); if (v) jar.set(k, v); else jar.delete(k); }
      return { status: r.status, loc: r.headers.get('location'), headers: r.headers, text: await r.text() };
    };
    go.jar = jar;
    go.login = async () => go(idp.approve((await go('/auth/start')).loc));
    /** 利用者番号subの人として、登録またはログインする */
    go.register = async (sub = idp.sub, form = {}) => { idp.sub = sub; const r = await go('/register', { form }); return r.status === 200 ? go(idp.approve(r.headers.get('refresh').slice(7))) : r; };
    go.loginAs = (sub) => { idp.sub = sub; return go.login(); };
    return go;
  };
  return { idp, base, db, client, close: () => { for (const s of [srv, issuerServer]) { s.closeAllConnections(); s.close(); } } };
}
module.exports = { setup, listen };
