'use strict';
// 起動ファイル。設定は環境変数か、同じ場所の .env から読む。
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`Node.js 22.13以降が必要です（現在は${process.versions.node}）。サーバーの設定でバージョンを変更してください。`); process.exit(1);
}
const { createApp } = require('./server/app.js');
const { createOidc, proxyFromEnv } = require('./server/oidc.js');
const { openDb, cleanup } = require('./server/db.js');

const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
const env = (name) => process.env[name]?.trim() || '';

const port = Number(env('PORT') || env('SERVER_PORT') || 3000), host = env('HOST') || '0.0.0.0';
const publicUrl = new URL(env('PUBLIC_URL') || 'https://vocal-check.vocalink-team.com').origin;
if (!publicUrl.startsWith('https:') && !['localhost', '127.0.0.1'].includes(new URL(publicUrl).hostname)) {
  console.error('PUBLIC_URLには、https://で始まるURLを設定してください。'); process.exit(1);
}
const clientId = env('VOCALINK_CLIENT_ID'), clientSecret = env('VOCALINK_CLIENT_SECRET');
const ready = Boolean(clientId && clientSecret);
const trustProxy = env('TRUST_PROXY') === '' ? null : Number(env('TRUST_PROXY'));
if (trustProxy !== null && !(Number.isInteger(trustProxy) && trustProxy >= 0)) { console.error('TRUST_PROXYは0以上の整数で設定してください。'); process.exit(1); }

const dbPath = path.resolve(__dirname, env('DB_PATH') || 'data/vocal-check.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
const db = openDb(dbPath);
cleanup(db); setInterval(() => cleanup(db), 3600e3).unref();
const admins = new Set(env('ADMIN_IDS').split(',').map((s) => s.trim()).filter(Boolean));

const oidc = ready ? createOidc({ clientId, clientSecret, issuer: env('VOCALINK_ISSUER') || undefined, redirectUri: `${publicUrl}/auth/callback`, proxy: proxyFromEnv() }) : null;
http.createServer(createApp({ publicUrl, oidc, secret: clientSecret, db, admins, trustProxy })).listen(port, host, () => {
  console.log(`VOCAL CHECK: ${publicUrl} (ポート ${port})`);
  // 設定が足りないときは、ログインなしで使わせずに準備中の画面を出す
  if (!ready) console.log('VOCALINK_CLIENT_IDかVOCALINK_CLIENT_SECRETが未設定のため、準備中の画面を表示します');
  console.log(`管理者: ${admins.size ? `${admins.size}人を設定済み` : 'ADMIN_IDSが未設定のため、管理者画面は使えません'}`);
  if (trustProxy === null) console.log('TRUST_PROXYが未設定のため、ログインの試行回数を制限していません');
});
