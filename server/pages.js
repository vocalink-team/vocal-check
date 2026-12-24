'use strict';
// 画面。見出しやフッターは app/index.html を土台に使い、本文だけを差し替える。
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const DIR = path.join(__dirname, '../app');
const ACCOUNT_URL = 'https://www.vocalink-team.com/account.html';
const TYPES = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** ログイン前の画面でも使うファイルはopen。解析のプログラムはログイン中だけ渡す */
const assets = new Map([['style.css', true], ['site.js', true], ['analysis.js', false], ['app.js', false]].map(([name, open]) => {
  const body = fs.readFileSync(path.join(DIR, name));
  return [`/${name}`, { open, body, type: TYPES[path.extname(name)], url: `/${name}?v=${createHash('sha256').update(body).digest('hex').slice(0, 10)}` }];
}));

const swap = (html, from, to) => {
  if (html.split(from).length !== 2) throw new Error(`app/index.html に「${from}」が1つだけ必要です`);
  return html.replace(from, () => to);
};
let base = fs.readFileSync(path.join(DIR, 'index.html'), 'utf8');
// 中身から作った目印をURLに付け、更新後に古いCSSやJSがブラウザーに残らないようにする
for (const [name, a] of assets) base = swap(base, `"${name.slice(1)}"`, `"${a.url}"`);

const NAV_IN = `<a href="${ACCOUNT_URL}">アカウント</a><form method="post" action="/logout"><button class="link">ログアウト</button></form>`;
const NAV_OUT = '<a class="cta" href="/register">新規登録</a><a class="link" href="/login">ログイン</a>';
const tool = swap(base, '<!-- account -->', NAV_IN);

let shell = swap(base, '<!-- account -->', NAV_OUT);
for (const name of ['/analysis.js', '/app.js']) shell = swap(shell, `<script src="${assets.get(name).url}" defer></script>\n`, '');
const layout = (title, body) => shell
  .replace(/<title>.*?<\/title>/, () => `<title>${esc(title)}｜VOCALINK VOCAL CHECK</title>`)
  .replace(/(<main[^>]*>).*<\/main>/s, (_, open) => `${open}\n${body}\n</main>`);
const head = (label, title) => `<p class="kicker"><b>${label}</b></p>\n<h1 class="page-title">${title}<span aria-hidden="true">.</span></h1>`;
const alert = (m) => (m ? `<p class="error" role="alert">${esc(m)}</p>` : '');

const landing = layout('歌唱データチェック（デモ版）', `<section class="intro">
  <p class="kicker"><b>VOCAL DATA CHECK</b> // デモ版</p>
  <h1>録音の問題を、<br><span>送る前に。</span></h1>
  <p class="lead">MIX師へ歌唱データを送る前に、音割れ、音量不足、無音、ノイズを自分で確認できます。利用にはVOCALINK ACCOUNTが必要です。</p>
  <div class="export-buttons"><a class="btn btn-main" href="/register">新規登録してはじめる</a><a class="btn" href="/login">ログイン</a></div>
</section>
<section class="panel"><h2>音声ファイルは送信しません</h2><p>解析はすべて、お使いのブラウザの中だけで行います。ログインしても、音声ファイルや判定結果がサーバーへ送られることはありません。</p></section>`);

const signIn = (kind, error) => {
  const reg = kind === 'register', title = reg ? '新規登録' : 'ログイン';
  return layout(title, `<section class="intro">${head('VOCALINK ACCOUNT', title)}</section>
<div class="panel">${alert(error)}
${reg ? '<p>VOCAL CHECKは、VOCALINK ACCOUNTで利用します。お持ちでない方は、次の画面で作成できます。</p>' : ''}
<p><a class="btn btn-main" href="/auth/start">VOCALINK ACCOUNTで${reg ? '登録する' : 'ログイン'}</a></p>
<p>VOCAL CHECKは、ログインの確認にだけVOCALINK ACCOUNTの利用者番号を使い、保存しません。</p>
${reg ? '<p>登録済みの方は<a href="/login">ログイン</a></p>' : `<p>パスワードを忘れた方は、<a href="${ACCOUNT_URL}">VOCALINK ACCOUNTの画面</a>で再設定できます。</p>\n<p>はじめての方は<a href="/register">新規登録</a></p>`}</div>`);
};
const message = (title, text) => layout(title, `<section class="intro">${head('VOCAL CHECK', esc(title))}</section>\n<div class="panel"><p>${esc(text)}</p><p><a href="/">トップへ戻る</a></p></div>`);

module.exports = { assets, tool, landing, signIn, message };
