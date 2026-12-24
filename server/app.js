'use strict';
// VOCALINK ACCOUNTでログインした人にだけ、チェック画面を渡すサーバー。
// 音声ファイルと判定結果は受け取らない。保存するのは利用者番号と日時だけ(server/db.js)。
const crypto = require('node:crypto');
const pages = require('./pages.js');
const store = require('./db.js');

const LOGIN_MS = 15 * 60e3;
const BAD_INVITE = '招待コードが違うか、期限切れか、すでに使われています。招待した人に確認してください。';
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
const random = () => crypto.randomBytes(32).toString('base64url');

/** ログイン途中の情報に、期限と署名を付けてCookieに入れる */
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

/** 送信フォームの中身を読む。大きすぎるものは受け取らない */
async function readForm(req) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 20 * 1024) return null; chunks.push(c); }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

/** oidcがnull(設定前)の間は、準備中の画面だけを返す。trustProxyがnullなら試行回数を制限しない。adminsは管理者の利用者番号 */
function createApp({ publicUrl, oidc, secret, db, admins = new Set(), trustProxy = null }) {
  const secure = publicUrl.startsWith('https:'), prefix = secure ? '__Host-' : '';
  const SESSION = `${prefix}vc`, LOGIN = `${prefix}vc-login`;
  const logins = oidc && createSigner(secret, 'login');
  const loginLimit = new Limiter(30, 15 * 60e3), registerLimit = new Limiter(10, 3600e3);
  const started = Date.now() - process.uptime() * 1000;

  const cookie = (name, value, ms) => `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(ms / 1000)}${secure ? '; Secure' : ''}`;
  const readCookie = (req, name) => (req.headers.cookie ?? '').split(';').map((c) => c.trim()).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);
  const allowed = (limiter, req) => {
    if (trustProxy === null) return true;
    const chain = [...(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean), req.socket.remoteAddress];
    return limiter.take(chain[Math.max(0, chain.length - 1 - trustProxy)]);
  };
  const withRole = (u) => u && { ...u, admin: admins.has(u.vocalink_id) };
  const count = (where, ...a) => db.prepare(`SELECT COUNT(*) n FROM users ${where}`).get(...a).n;

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x'), p = url.pathname;
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    const go = (to, cookies = []) => send(303, '', { Location: to, 'Set-Cookie': cookies });
    const get = req.method === 'GET' || req.method === 'HEAD';

    if (p === '/healthz') return send(200, 'ok', { 'Content-Type': 'text/plain' });
    const token = oidc && readCookie(req, SESSION), user = oidc && withRole(store.sessionUser(db, token));
    const notFound = () => send(404, pages.message('ページが見つかりません', 'URLを確認してください。', user));
    const asset = pages.assets.get(p);
    if (asset && get) {
      if (!asset.open && !user) return send(403, pages.message('ログインが必要です', 'VOCALINK ACCOUNTでログインしてください。'));
      return send(200, asset.body, { 'Content-Type': asset.type, 'Cache-Control': `${asset.open ? 'public' : 'private'}, max-age=604800` });
    }
    if (!oidc) return send(503, pages.message('準備中です', 'ログインの準備をしています。しばらくしてからお試しください。'));

    let form = null;
    if (!get) {
      if (req.method !== 'POST') return send(405, pages.message('操作を受け付けられませんでした', 'トップページから開き直してください。', user), { Allow: 'GET, HEAD, POST' });
      // 変更操作は、自サイトの画面から送られたものだけを受け付ける(ほかのサイトに勝手に操作されるのを防ぐ)
      const from = req.headers.origin, own = from === publicUrl || ((!from || from === 'null') && req.headers['sec-fetch-site'] === 'same-origin');
      if (!own) return send(403, pages.message('操作を受け付けられませんでした', 'ページを開き直してから、もう一度お試しください。', user));
      form = await readForm(req);
      if (!form) return send(413, pages.message('操作を受け付けられませんでした', '送られた内容が大きすぎます。', user), { Connection: 'close' });
    }
    const field = (n) => (form?.get(n) ?? '').trim();
    const signIn = (status, kind, error, headers) => send(status, pages.signIn({ kind, open: store.isOpen(db), error }), headers);

    // ---- 登録とログイン ----
    if (get) {
      if (p === '/' || p === '/index.html') return send(200, user ? pages.tool(user) : pages.landing());
      if (p === '/login' || p === '/register') return user ? go('/') : signIn(200, p.slice(1));
      if (p === '/auth/start') return allowed(loginLimit, req) ? start() : signIn(429, 'login', '試行回数が多すぎます。15分ほど待ってからお試しください。');
      if (p === '/auth/callback') return callback();
    }
    if (p === '/register') return beginRegister();
    if (p === '/logout' && form) { store.endSession(db, token); return go('/', [cookie(SESSION, '', 0)]); }

    // ---- ここから先はログインが必要 ----
    if (p === '/account' || p.startsWith('/account/')) return user ? accountRoutes() : go('/login');
    // 管理者以外には、管理者画面があることも知らせない
    if ((p === '/admin' || p.startsWith('/admin/')) && user?.admin) return adminRoutes();
    return notFound();

    function begin(register) {
      const login = { state: random(), nonce: random(), verifier: random(), register };
      return { to: oidc.authorizeUrl(login), set: cookie(LOGIN, logins.sign(login, LOGIN_MS), LOGIN_MS) };
    }
    function start() { const b = begin(null); return go(b.to, [b.set]); }
    function beginRegister() {
      if (!allowed(registerLimit, req)) return signIn(429, 'register', '登録の試行回数が多すぎます。1時間ほど待ってからお試しください。');
      const invite = field('invite') ? store.findInvite(db, field('invite')) : null;
      if (invite === null && !store.isOpen(db)) return signIn(403, 'register', BAD_INVITE);
      // フォーム送信からの外部転送はCSP(form-action)で止まるため、画面を1枚はさんで移動する
      const b = begin({ invite });
      return send(200, pages.goVocalink(b.to), { Refresh: `0; url=${b.to}`, 'Set-Cookie': b.set });
    }
    async function callback() {
      const done = cookie(LOGIN, '', 0), q = (n) => url.searchParams.get(n) ?? '';
      const fail = (status, error, kind = 'login') => signIn(status, kind, error, { 'Set-Cookie': done });
      // ログインを始めたブラウザーだけが完了できるよう、stateをCookieと照合する
      const login = logins.open(readCookie(req, LOGIN));
      if (!login || login.state !== q('state')) return fail(400, 'ログインの受付期限が切れたか、別の画面で始めたログインです。もう一度お試しください。');
      if (!q('code')) return fail(400, q('error') === 'access_denied' ? 'ログインをキャンセルしました。' : 'VOCALINK ACCOUNTでログインできませんでした。もう一度お試しください。');
      if (!allowed(loginLimit, req)) return fail(429, '試行回数が多すぎます。15分ほど待ってからお試しください。');
      let sub;
      try { ({ sub } = await oidc.exchange({ code: q('code'), verifier: login.verifier, nonce: login.nonce })); } catch (e) {
        console.error('vocalink login:', e.message);
        return fail(502, 'VOCALINK ACCOUNTとの通信に失敗しました。時間をおいてもう一度お試しください。');
      }
      const known = db.prepare('SELECT id, suspended FROM users WHERE vocalink_id = ?').get(sub);
      if (known?.suspended) return fail(403, 'このアカウントは利用を停止されています。心当たりがない場合は、公式サイトのお問い合わせからご連絡ください。');
      let id = known?.id;
      if (!id) {
        // 管理者は、招待制にしていても登録できる
        if (!login.register && !admins.has(sub)) return fail(403, `はじめて使う方は、${store.isOpen(db) ? '内容を確認して' : '招待コードを入力して'}登録してください。`, 'register');
        id = store.register(db, sub, login.register?.invite ?? null, admins.has(sub));
        if (!id) return fail(403, BAD_INVITE, 'register');
      }
      store.endSession(db, token);
      return go('/', [done, cookie(SESSION, store.createSession(db, id), store.SESSION_MS)]);
    }

    function accountRoutes() {
      const page = (status, extra = {}) => send(status, pages.account(user, { others: db.prepare('SELECT COUNT(*) n FROM sessions WHERE user_id = ? AND expires_at > ?').get(user.id, Date.now()).n - 1, ...extra }));
      if (get) return p === '/account' ? page(200) : notFound();
      if (p === '/account/logout-others') { store.endOthers(db, user.id, token); return page(200, { done: 'ほかの端末からログアウトしました。' }); }
      if (p === '/account/delete') {
        if (user.admin) return page(403, { error: '管理者は、この画面から退会できません。' });
        if (field('confirm') !== '退会') return page(400, { error: '退会するには、「退会」と入力してください。' });
        db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
        return send(200, pages.deleted(), { 'Set-Cookie': cookie(SESSION, '', 0) });
      }
      return notFound();
    }

    function adminRoutes() {
      if (p === '/admin' && get) {
        const q = (url.searchParams.get('q') ?? '').trim().slice(0, 100), now = Date.now(), pragma = (n) => db.prepare(`PRAGMA ${n}`).get()[n];
        const list = db.prepare("SELECT * FROM users WHERE ? = '' OR instr(lower(vocalink_id), lower(?)) OR instr(lower(memo), lower(?)) ORDER BY id DESC LIMIT 201").all(q, q, q);
        return send(200, pages.admin(user, {
          q, list: list.slice(0, 200).map(withRole), more: list.length > 200, open: store.isOpen(db),
          stats: {
            users: count(''), suspended: count('WHERE suspended = 1'), fresh: count('WHERE created_at > ?', now - 7 * store.DAY), active: count('WHERE login_at > ?', now - store.DAY),
            memory: process.memoryUsage().rss, disk: pragma('page_count') * pragma('page_size'), since: started,
          },
        }));
      }
      if (p === '/admin/registration' && form) {
        if (!['open', 'invite'].includes(field('mode'))) return send(400, pages.message('変更できませんでした', '画面を開き直してください。', user));
        store.setOpen(db, field('mode') === 'open'); return go('/admin');
      }
      if (p === '/admin/invites') {
        const page = (status, extra) => send(status, pages.adminInvites(user, { list: store.listInvites(db), open: store.isOpen(db), ...extra }));
        if (get) return page(200);
        const uses = Number(field('uses')), days = Number(field('days'));
        if (!store.INVITE_USES.includes(uses) || !store.INVITE_DAYS.includes(days)) return page(400, { error: '使える人数と期限を選んでください。' });
        const code = store.createInvite(db, { uses, days, memo: field('memo').slice(0, 100) });
        return code ? page(200, { code }) : page(400, { error: `使えるコードは${store.INVITE_MAX}個までです。使わないコードを止めてください。` });
      }
      const stop = /^\/admin\/invites\/(\d{1,12})\/stop$/.exec(p);
      if (stop && form) { db.prepare('UPDATE invites SET stopped = 1 WHERE id = ?').run(Number(stop[1])); return go('/admin/invites'); }

      const m = /^\/admin\/users\/(\d{1,12})(?:\/(memo|suspend|delete))?$/.exec(p);
      const member = m && withRole(db.prepare('SELECT * FROM users WHERE id = ?').get(Number(m[1])));
      if (!m) return notFound();
      if (!member) return send(404, pages.message('利用者が見つかりません', '退会したか、削除された可能性があります。', user));
      const page = (status, extra = {}) => send(status, pages.adminUser(user, member, extra)), back = () => go(`/admin/users/${member.id}`);
      if (get) return m[2] ? notFound() : page(200);
      if (m[2] === 'memo') { db.prepare('UPDATE users SET memo = ? WHERE id = ?').run(field('memo').slice(0, 200), member.id); return back(); }
      // 自分やほかの管理者を締め出す操作はできない
      if (m[2] && member.admin) return page(403, { error: '管理者に対しては、この操作はできません。' });
      if (m[2] === 'suspend') {
        const off = field('suspended') === '1';
        db.prepare('UPDATE users SET suspended = ? WHERE id = ?').run(off ? 1 : 0, member.id);
        if (off) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(member.id);
        return back();
      }
      if (m[2] === 'delete') {
        if (field('confirm') !== '削除') return page(400, { error: '削除するには、「削除」と入力してください。' });
        db.prepare('DELETE FROM users WHERE id = ?').run(member.id); return go('/admin');
      }
      return notFound();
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
