'use strict';
// 画面。ヘッダーやフッターは app/index.html を土台に使い、本文だけを差し替える。
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { INVITE_USES, INVITE_DAYS } = require('./db.js');

const DIR = path.join(__dirname, '../app');
const ACCOUNT_URL = 'https://www.vocalink-team.com/account.html';
const TYPES = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const render = (x) => (x instanceof Raw ? x.s : Array.isArray(x) ? x.map(render).join('') : x === null || x === undefined || x === false ? '' : esc(x));
/** 埋め込む値はすべて自動でエスケープされる */
const html = (parts, ...vals) => new Raw(parts.reduce((o, p, i) => o + render(vals[i - 1]) + p));
const when = (t) => new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(t);

/** ログイン前の画面でも使うファイルはopen。解析のプログラムはログイン中だけ渡す */
const assets = new Map([['style.css', true], ['site.js', true], ['analysis.js', false], ['app.js', false]].map(([name, open]) => {
  const body = fs.readFileSync(path.join(DIR, name));
  return [`/${name}`, { open, body, type: TYPES[path.extname(name)], url: `/${name}?v=${createHash('sha256').update(body).digest('hex').slice(0, 10)}` }];
}));

const swap = (page, from, to) => {
  if (page.split(from).length !== 2) throw new Error(`app/index.html に「${from}」が1つだけ必要です`);
  return page.replace(from, () => to);
};
let base = fs.readFileSync(path.join(DIR, 'index.html'), 'utf8');
// 中身から作った目印をURLに付け、更新後に古いCSSやJSがブラウザーに残らないようにする
for (const [name, a] of assets) base = swap(base, `"${name.slice(1)}"`, `"${a.url}"`);
let shell = base;
for (const name of ['/analysis.js', '/app.js']) shell = swap(shell, `<script src="${assets.get(name).url}" defer></script>\n`, '');

const nav = (user) => (user
  ? html`${user.admin && html`<a href="/admin">管理</a>`}<a href="/account">設定</a><form method="post" action="/logout"><button class="link">ログアウト</button></form>`
  : html`<a class="cta" href="/register">新規登録</a><a class="link" href="/login">ログイン</a>`).toString();
const withNav = (page, user) => swap(page, '<!-- account -->', nav(user));
const tool = (user) => withNav(base, user);
const layout = (title, body, user) => withNav(shell, user)
  .replace(/<title>.*?<\/title>/, () => `<title>${esc(title)}｜VOCALINK VOCAL CHECK</title>`)
  .replace(/(<main[^>]*>).*<\/main>/s, (_, open) => `${open}\n${body}\n</main>`);

const head = (label, title) => html`<section class="intro page-head"><p class="kicker"><b>${label}</b></p><h1 class="page-title">${title}<span aria-hidden="true">.</span></h1></section>`;
const alert = (m) => m && html`<p class="error" role="alert">${m}</p>`;
const saved = (m) => m && html`<p class="saved" role="status">${m}</p>`;
const pill = (kind, text) => html`<span class="pill ${kind}">${text}</span>`;
const stat = (label, value, note) => html`<div class="card"><p>${label}</p><p class="stat-value">${value}</p><p>${note}</p></div>`;
const crumb = html`<p class="crumb"><a href="/admin">← 管理者画面</a></p>`;

const landing = () => layout('歌唱データチェック（デモ版）', html`<section class="intro">
  <p class="kicker"><b>VOCAL DATA CHECK</b> // デモ版</p>
  <h1>録音の問題を、<br><span>送る前に。</span></h1>
  <p class="lead">MIX師へ歌唱データを送る前に、音割れ、音量不足、無音、ノイズを自分で確認できます。利用にはVOCALINK ACCOUNTが必要です。</p>
  <div class="export-buttons"><a class="btn btn-main" href="/register">新規登録してはじめる</a><a class="btn" href="/login">ログイン</a></div>
</section>
<section class="panel"><h2>音声ファイルは送信しません</h2><p>解析はすべて、お使いのブラウザの中だけで行います。ログインしても、音声ファイルや判定結果がサーバーへ送られることはありません。</p></section>`);

const signIn = ({ kind, open, error }) => {
  const reg = kind === 'register', title = reg ? '新規登録' : 'ログイン';
  return layout(title, html`${head('VOCALINK ACCOUNT', title)}<div class="panel">${alert(error)}
${reg ? html`<p>VOCAL CHECKは、VOCALINK ACCOUNTで利用します。お持ちでない方は、次の画面で作成できます。</p>
<form method="post" action="/register" class="stack">${!open && html`<label>招待コード<input name="invite" required maxlength="200" autocomplete="off" autocapitalize="none" spellcheck="false"></label>`}
<p>登録すると、VOCALINK ACCOUNTの利用者番号と、登録・ログインの日時を保存します。メールアドレスと表示名は受け取りません。</p>
<button class="btn btn-main">VOCALINK ACCOUNTで登録する</button></form><p>登録済みの方は<a href="/login">ログイン</a></p>`
    : html`<p><a class="btn btn-main" href="/auth/start">VOCALINK ACCOUNTでログイン</a></p><p>パスワードを忘れた方は、<a href="${ACCOUNT_URL}">VOCALINK ACCOUNTの画面</a>で再設定できます。</p><p>はじめての方は<a href="/register">新規登録</a></p>`}</div>`);
};
const goVocalink = (url) => layout('移動しています', html`${head('VOCALINK ACCOUNT', '移動しています')}<div class="panel"><p>VOCALINK ACCOUNTに移動します。</p><p>自動で移動しない場合は、<a href="${url}">こちらから進んでください</a>。</p></div>`);
const message = (title, text, user) => layout(title, html`${head('VOCAL CHECK', title)}<div class="panel"><p>${text}</p><p><a href="/">トップへ戻る</a></p></div>`, user);

const account = (user, { error, done, others }) => layout('設定', html`${head('VOCAL CHECK', '設定')}${alert(error)}${saved(done)}
<section class="panel"><h2>アカウント</h2><dl class="facts"><dt>利用者番号</dt><dd>${user.vocalink_id}</dd><dt>登録日時</dt><dd>${when(user.created_at)}</dd></dl>
<p>VOCAL CHECKは、メールアドレスを受け取らず、この番号だけで利用者を見分けます。メールアドレスやパスワードの変更は、<a href="${ACCOUNT_URL}">VOCALINK ACCOUNTの画面</a>で行います。</p></section>
<section class="panel"><h2>ログイン中の端末</h2><p>${others ? `この端末のほかに、${others}件のログインが残っています。` : 'ログインしているのは、この端末だけです。'}ログインは7日で切れます。</p>
${others > 0 && html`<form method="post" action="/account/logout-others"><button class="btn">ほかの端末からログアウトする</button></form>`}</section>
<section class="panel"><h2>退会</h2>${user.admin ? html`<p>管理者は、この画面から退会できません。先に、サーバーの設定（<code>ADMIN_IDS</code>）から利用者番号を外してください。</p>`
    : html`<p>利用者番号と登録・ログインの記録を削除します。サーバー会社のバックアップには、その後もしばらく残ることがあります。VOCALINK ACCOUNT自体は残り、ほかのサービスで引き続き使えます。</p>
<form method="post" action="/account/delete" class="stack"><label>確認のため、「退会」と入力してください<input name="confirm" required autocomplete="off" maxlength="20"></label><button class="btn btn-danger">退会する</button></form>`}</section>`, user);
const deleted = () => layout('退会しました', html`${head('VOCAL CHECK', '退会しました')}<div class="panel"><p>利用者番号と、登録・ログインの記録を削除しました。</p><p><a href="${ACCOUNT_URL}">VOCALINK ACCOUNTの画面</a>の「連携中のサービス」で、VOCAL CHECKとの連携も解除できます。</p><p><a href="/">トップへ戻る</a></p></div>`);

// ---- 管理者画面 ----
const mb = (n) => `${Math.max(1, Math.round(n / 1048576))}MB`;
const admin = (user, { q, list, more, stats: s, open }) => layout('管理者画面', html`${head('Admin', '管理者画面')}
<div class="stats">${stat('利用者', `${s.users}人`, `停止中 ${s.suspended}人`)}${stat('7日間の新規登録', `${s.fresh}人`, '登録日時で数えた人数')}${stat('24時間のログイン', `${s.active}人`, '新しくログインした人数')}${stat('サーバーのメモリ', mb(s.memory), `データ ${mb(s.disk)}、${when(s.since)} に起動`)}</div>
<h2 class="section-title">登録の受け付け</h2><p class="state">${open ? pill('ok', '誰でも登録できます') : pill('warn', '招待コードが必要です')}</p>
<div class="actions"><a class="btn btn-main" href="/admin/invites">招待コードを作る</a><form method="post" action="/admin/registration"><input type="hidden" name="mode" value="${open ? 'invite' : 'open'}"><button class="btn">${open ? '招待コードを必須にする' : '誰でも登録できるようにする'}</button></form></div>
<h2 class="section-title">利用者</h2><form method="get" action="/admin" class="inline"><label>利用者番号かメモで検索<input name="q" value="${q}" maxlength="100" autocapitalize="none" spellcheck="false"></label><button class="btn">検索する</button></form>
${list.length ? html`<ul class="rows">${list.map((u) => html`<li><div class="grow"><a href="/admin/users/${u.id}">${u.memo || u.vocalink_id}</a><small>${u.memo && html`${u.vocalink_id}<br>`}${u.id === user.id && 'あなた、'}${when(u.created_at)} 登録</small></div>${u.admin && pill('role', '管理者')}${u.suspended === 1 && pill('warn', '停止中')}</li>`)}</ul>` : html`<p class="empty">一致する利用者はいません。</p>`}
${more && html`<p class="note">新しい順に200人まで表示しています。ほかの利用者は検索してください。</p>`}
<p class="note">音声ファイルと判定結果はサーバーに届かないため、ここにも表示できません。</p>`, user);

const adminInvites = (user, { list, open, code, error }) => layout('招待コード', html`${crumb}${head('Admin', '招待コード')}${alert(error)}
${open && html`<p class="note">今は、招待コードがなくても誰でも登録できる設定です。必須にするには、管理者画面で切り替えてください。</p>`}
${code && html`<div class="panel"><h2>コードを作りました</h2><p><code class="invite">${code}</code></p><p><strong>この画面を閉じると、もう表示できません。</strong>今のうちにコピーして、相手に直接伝えてください。</p></div>`}
<div class="panel"><h2>新しく作る</h2><form method="post" action="/admin/invites" class="stack">
<label>使える人数<select name="uses">${INVITE_USES.map((n) => html`<option value="${n}">${n}人</option>`)}</select></label>
<label>期限<select name="days">${INVITE_DAYS.map((n) => html`<option value="${n}"${n === 30 && html` selected`}>${n}日</option>`)}</select></label>
<label>メモ（任意）<small>どこに送ったかの目印。相手の氏名や連絡先は書かないでください</small><input name="memo" maxlength="100" autocomplete="off"></label>
<button class="btn btn-main">コードを作る</button></form></div>
<h2 class="section-title">作ったコード</h2>${list.length ? html`<ul class="rows">${list.map((i) => html`<li><div class="grow"><span>${i.memo || 'メモなし'}</span><small>末尾 ${i.hint}、${i.used}/${i.max_uses}人が使用、${when(i.expires_at)} まで</small></div>${i.state ? pill('off', i.state) : html`${pill('ok', '使えます')}<form method="post" action="/admin/invites/${i.id}/stop"><button class="btn btn-small">止める</button></form>`}</li>`)}</ul>` : html`<p class="empty">まだ作っていません。</p>`}
<p class="note">コードを止めても、すでに登録した人はそのまま使えます。期限から90日が過ぎたコードは、一覧から自動で消えます。</p>`, user);

const adminUser = (user, u, { error, done }) => layout('利用者', html`${crumb}${head('Admin', '利用者')}${alert(error)}${saved(done)}
<p class="state">${u.admin && pill('role', '管理者')}${u.suspended ? pill('warn', '停止中') : pill('ok', '利用中')}</p>
<section class="panel"><h2>利用状況</h2><dl class="facts"><dt>利用者番号</dt><dd>${u.vocalink_id}</dd><dt>登録日時</dt><dd>${when(u.created_at)}</dd><dt>最後のログイン</dt><dd>${when(u.login_at)}</dd></dl></section>
<section class="panel"><h2>メモ</h2><form method="post" action="/admin/users/${u.id}/memo" class="stack"><label>誰かを見分けるための覚え書き<small>管理者だけに見えます。本名や連絡先は書かないでください</small><input name="memo" value="${u.memo}" maxlength="200" autocomplete="off"></label><button class="btn">保存する</button></form></section>
${!u.admin && html`<section class="panel"><h2>利用停止</h2><p>${u.suspended ? '今はログインできません。再開すると、また使えるようになります。' : '停止するとすぐにログアウトさせ、再開するまでログインできなくします。'}</p><form method="post" action="/admin/users/${u.id}/suspend"><input type="hidden" name="suspended" value="${u.suspended ? 0 : 1}"><button class="btn">${u.suspended ? '利用を再開する' : '利用を停止する'}</button></form></section>
<details class="danger"><summary>この利用者を削除する</summary><p>利用者番号と記録を削除します。元に戻せません。VOCALINK ACCOUNT自体は残り、本人はもう一度登録できます。使わせたくない場合は、削除せずに利用を停止してください。</p><form method="post" action="/admin/users/${u.id}/delete" class="stack"><label>確認のため、「削除」と入力してください<input name="confirm" required autocomplete="off" maxlength="20"></label><button class="btn btn-danger">利用者を削除する</button></form></details>`}`, user);

module.exports = { assets, tool, landing, signIn, goVocalink, message, account, deleted, admin, adminInvites, adminUser };
