'use strict';
// 起動ファイル。設定は環境変数か、同じ場所の .env から読む。
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('./server/app.js');
const { createOidc, proxyFromEnv } = require('./server/oidc.js');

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

const oidc = ready ? createOidc({ clientId, clientSecret, issuer: env('VOCALINK_ISSUER') || undefined, redirectUri: `${publicUrl}/auth/callback`, proxy: proxyFromEnv() }) : null;
http.createServer(createApp({ publicUrl, oidc, secret: clientSecret, trustProxy })).listen(port, host, () => {
  console.log(`VOCAL CHECK: ${publicUrl} (ポート ${port})`);
  // 設定が足りないときは、ログインなしで使わせずに準備中の画面を出す
  if (!ready) console.log('VOCALINK_CLIENT_IDかVOCALINK_CLIENT_SECRETが未設定のため、準備中の画面を表示します');
  if (trustProxy === null) console.log('TRUST_PROXYが未設定のため、ログインの試行回数を制限していません');
});
