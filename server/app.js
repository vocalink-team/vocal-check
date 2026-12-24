'use strict';
// VOCALINK ACCOUNTでログインした人にだけ、チェック画面を渡すサーバー。
// 音声ファイルは受け取らない。利用者の情報も保存しない(ログイン中かどうかは、署名したCookieだけで確かめる)。
const crypto = require('node:crypto');
const pages = require('./pages.js');

const SESSION_MS = 7 * 864e5, LOGIN_MS = 15 * 60e3;
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
const random = () => crypto.randomBytes(32).toString('base64url');

/** 値に期限と署名を付ける。用途ごとに鍵を分け、ログイン途中のCookieをログイン済みとして使えないようにする */
function createSigner(secret, purpose) {
  const key = Buffer.from(crypto.hkdfSync('sha256', secret, '', `vocal-check:${purpose}`, 32));
  const mac = (s) => crypto.createHmac('sha256', key).update(s).digest();
  return {
    sign(data, ms) {
      const body = Buffer.from(JSON.stringify({ ...data, exp: Date.now() + ms })).toString('base64url');
      return `${body}.${mac(body).toString('base64url')}`;
    },
    open(token) {
      const [body, sig, rest] = String(token ?? '').split('.');
      if (!body || !sig || rest !== undefined) return null;
      const given = Buffer.from(sig, 'base64url'), want = mac(body);
      if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return null;
      const data = JSON.parse(Buffer.from(body, 'base64url'));
      return data.exp > Date.now() ? data : null;
    },
  };
}

class Limiter {
  constructor(max, ms) { this.max = max; this.ms = ms; this.map = new Map(); }
  take(key) {
    const now = Date.now(); let e = this.map.get(key);
    if (!e || e.reset <= now) {
      if (this.map.size > 20000) for (const [k, v] of this.map) if (v.reset <= now) this.map.delete(k);
      this.map.set(key, e = { n: 0, reset: now + this.ms });
    }
    return ++e.n <= this.max;
  }
}

/** oidcがnull(設定前)の間は、準備中の画面だけを返す。trustProxyがnullなら試行回数を制限しない */
function createApp({ publicUrl, oidc, secret, trustProxy = null }) {
  const secure = publicUrl.startsWith('https:'), prefix = secure ? '__Host-' : '';
  const SESSION = `${prefix}vc`, LOGIN = `${prefix}vc-login`;
  const sessions = oidc && createSigner(secret, 'session'), logins = oidc && createSigner(secret, 'login');
  const limit = new Limiter(30, 15 * 60e3);

  const cookie = (name, value, ms) => `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(ms / 1000)}${secure ? '; Secure' : ''}`;
  const readCookie = (req, name) => (req.headers.cookie ?? '').split(';').map((c) => c.trim()).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);
  const clientIp = (req) => {
    const chain = [...(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean), req.socket.remoteAddress];
    return chain[Math.max(0, chain.length - 1 - trustProxy)];
  };

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x'), p = url.pathname;
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    const go = (to, cookies = []) => send(303, '', { Location: to, 'Set-Cookie': cookies });

    if (p === '/healthz') return send(200, 'ok', { 'Content-Type': 'text/plain' });
    const asset = pages.assets.get(p), session = oidc && sessions.open(readCookie(req, SESSION));
    const get = req.method === 'GET' || req.method === 'HEAD';
    if (asset && get) {
      if (!asset.open && !session) return send(403, pages.message('ログインが必要です', 'VOCALINK ACCOUNTでログインしてください。'));
      return send(200, asset.body, { 'Content-Type': asset.type, 'Cache-Control': `${asset.open ? 'public' : 'private'}, max-age=604800` });
    }
    if (!oidc) return send(503, pages.message('準備中です', 'ログインの準備をしています。しばらくしてからお試しください。'));

    if (p === '/logout' && req.method === 'POST') {
      // ほかのサイトから勝手にログアウトさせられないようにする
      const from = req.headers.origin, own = from === publicUrl || ((!from || from === 'null') && req.headers['sec-fetch-site'] === 'same-origin');
      return own ? go('/', [cookie(SESSION, '', 0)]) : send(403, pages.message('操作を受け付けられませんでした', 'ページを開き直してから、もう一度お試しください。'));
    }
    if (!get) return send(405, pages.message('操作を受け付けられませんでした', 'トップページから開き直してください。'), { Allow: 'GET, HEAD' });

    if (p === '/' || p === '/index.html') return send(200, session ? pages.tool : pages.landing);
    if (p === '/login' || p === '/register') return session ? go('/') : send(200, pages.signIn(p.slice(1)));
    if (p === '/auth/start' || p === '/auth/callback') {
      if (trustProxy !== null && !limit.take(clientIp(req))) return send(429, pages.signIn('login', '試行回数が多すぎます。15分ほど待ってからお試しください。'));
      return p === '/auth/start' ? start() : callback();
    }
    return send(404, pages.message('ページが見つかりません', 'URLを確認してください。'));

    function start() {
      const login = { state: random(), nonce: random(), verifier: random() };
      go(oidc.authorizeUrl(login), [cookie(LOGIN, logins.sign(login, LOGIN_MS), LOGIN_MS)]);
    }
    async function callback() {
      const done = cookie(LOGIN, '', 0), q = (n) => url.searchParams.get(n) ?? '';
      const fail = (status, error) => send(status, pages.signIn('login', error), { 'Set-Cookie': done });
      // ログインを始めたブラウザーだけが完了できるよう、stateをCookieと照合する
      const login = logins.open(readCookie(req, LOGIN));
      if (!login || login.state !== q('state')) return fail(400, 'ログインの受付期限が切れたか、別の画面で始めたログインです。もう一度お試しください。');
      if (!q('code')) return fail(400, q('error') === 'access_denied' ? 'ログインをキャンセルしました。' : 'VOCALINK ACCOUNTでログインできませんでした。もう一度お試しください。');
      try { await oidc.exchange({ code: q('code'), verifier: login.verifier, nonce: login.nonce }); } catch (e) {
        console.error('vocalink login:', e.message);
        return fail(502, 'VOCALINK ACCOUNTとの通信に失敗しました。時間をおいてもう一度お試しください。');
      }
      return go('/', [done, cookie(SESSION, sessions.sign({}, SESSION_MS), SESSION_MS)]);
    }
  }

  return (req, res) => {
    for (const [k, v] of Object.entries({
      'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin', 'Cross-Origin-Opener-Policy': 'same-origin',
      ...(secure ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
    })) res.setHeader(k, v);
    handle(req, res).catch((e) => {
      console.error(e);
      if (res.headersSent) return res.destroy();
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }).end('エラーが発生しました。時間をおいてもう一度お試しください。');
    });
  };
}

module.exports = { createApp };
