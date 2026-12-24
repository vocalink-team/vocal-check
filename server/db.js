'use strict';
// 利用者の記録。保存するのは、VOCALINK ACCOUNTの利用者番号と、登録・ログインの日時、管理者のメモだけ。
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const DAY = 864e5, SESSION_MS = 7 * DAY;
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const randomToken = () => crypto.randomBytes(32).toString('base64url');

function openDb(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY, vocalink_id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, login_at INTEGER NOT NULL,
      suspended INTEGER NOT NULL DEFAULT 0, memo TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS invites (
      id INTEGER PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, hint TEXT NOT NULL, memo TEXT NOT NULL, max_uses INTEGER NOT NULL,
      used INTEGER NOT NULL DEFAULT 0, stopped INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  return db;
}
function cleanup(db, now = Date.now()) {
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
  db.prepare('DELETE FROM invites WHERE expires_at < ?').run(now - 90 * DAY);
}

// ---- ログイン中の記録。Cookieの値そのものは保存しない ----
function createSession(db, userId, now = Date.now()) {
  const token = randomToken();
  db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(sha256(token), userId, now + SESSION_MS);
  db.prepare('UPDATE users SET login_at = ? WHERE id = ?').run(now, userId);
  return token;
}
const sessionUser = (db, token) => (token && db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.expires_at > ? AND u.suspended = 0').get(sha256(token), Date.now())) || null;
const endSession = (db, token) => token && db.prepare('DELETE FROM sessions WHERE id = ?').run(sha256(token));

const endOthers = (db, userId, token) => db.prepare('DELETE FROM sessions WHERE user_id = ? AND id <> ?').run(userId, sha256(token));

// ---- 登録の受け付け方。管理者が切り替えるまでは、誰でも登録できる ----
const isOpen = (db) => db.prepare("SELECT value FROM meta WHERE key = 'registration'").get()?.value !== 'invite';
const setOpen = (db, open) => db.prepare("INSERT OR REPLACE INTO meta VALUES ('registration', ?)").run(open ? 'open' : 'invite');

// ---- 招待コード。コードそのものは保存せず、作った直後に1回だけ表示する(SiteGuardと同じ) ----
const LETTERS = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // 0とO、1とIとLなど、見間違えやすい文字を除く
const INVITE_USES = [1, 3, 5, 10], INVITE_DAYS = [7, 30, 90], INVITE_MAX = 100;
const USABLE = 'stopped = 0 AND used < max_uses AND expires_at > ?';
/** 小文字、全角、区切りの有無の違いは無視する */
const normalize = (s) => String(s).normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 40);
function createInvite(db, { uses, days, memo }, now = Date.now()) {
  if (db.prepare(`SELECT COUNT(*) n FROM invites WHERE ${USABLE}`).get(now).n >= INVITE_MAX) return null;
  const c = Array.from({ length: 12 }, () => LETTERS[crypto.randomInt(LETTERS.length)]).join(''), code = `VC-${c.slice(0, 4)}-${c.slice(4, 8)}-${c.slice(8)}`;
  db.prepare('INSERT INTO invites (code_hash, hint, memo, max_uses, created_at, expires_at) VALUES (?,?,?,?,?,?)').run(sha256(normalize(code)), c.slice(8), memo, uses, now, now + days * DAY);
  return code;
}
const findInvite = (db, code, now = Date.now()) => db.prepare(`SELECT id FROM invites WHERE code_hash = ? AND ${USABLE}`).get(sha256(normalize(code)), now)?.id ?? null;
const listInvites = (db, now = Date.now()) => db.prepare('SELECT * FROM invites ORDER BY id DESC LIMIT 200').all()
  .map((i) => ({ ...i, state: i.stopped ? '停止' : i.used >= i.max_uses ? '使用済み' : i.expires_at <= now ? '期限切れ' : null }));

/** 利用者を登録し、招待コードの使用回数も同時に記録する。登録できなければnull */
function register(db, vocalinkId, inviteId, always = false, now = Date.now()) {
  db.exec('BEGIN IMMEDIATE');
  try {
    // ログインの途中でコードが使い切られたり、招待制に変わったりした場合は登録しない
    const ok = inviteId === null ? always || isOpen(db) : db.prepare(`UPDATE invites SET used = used + 1 WHERE id = ? AND ${USABLE}`).run(inviteId, now).changes > 0;
    if (!ok) { db.exec('ROLLBACK'); return null; }
    const id = Number(db.prepare('INSERT INTO users (vocalink_id, created_at, login_at) VALUES (?,?,?)').run(vocalinkId, now, now).lastInsertRowid);
    db.exec('COMMIT');
    return id;
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

// ---- 管理者の設定(ADMIN_IDS)。SiteGuardと同じ読み方で、引用符、全角文字、大文字が混ざっていても読む ----
const parseIds = (s) => new Set(String(s ?? '').normalize('NFKC').split(/[\s,、"'「」<>]+/).filter(Boolean).map((x) => x.toLowerCase()));
/** 設定の間違いをログから見分けるための説明。利用者番号は出さない */
function adminStatus(db, admins) {
  if (!admins.size) return 'ADMIN_IDSが未設定のため、管理者画面は使えません';
  const n = db.prepare('SELECT vocalink_id FROM users').all().filter((u) => admins.has(u.vocalink_id)).length;
  return `ADMIN_IDSに${admins.size}件の番号があり、${n ? `登録済みの利用者${n}人と一致しています` : '登録済みの利用者とは一致していません。設定ページの利用者番号と見比べてください'}`;
}

module.exports = { parseIds, adminStatus, openDb, cleanup, createSession, sessionUser, endSession, endOthers, isOpen, setOpen, createInvite, findInvite, listInvites, register, INVITE_USES, INVITE_DAYS, INVITE_MAX, SESSION_MS, DAY };
