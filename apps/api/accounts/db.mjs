// 数据库：Node 自带的 node:sqlite（DatabaseSync，同步 API）。启动时建表、按 settings.schema_version 迁移。
// 所有积分变动都包在 tx() 里（BEGIN IMMEDIATE），一次事务里写钱包、冻结、流水，要么全成要么全不成。
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_PRICING } from './plans.mjs';

export const SCHEMA_VERSION = 1;

const MIGRATIONS = {
  1: `
    CREATE TABLE IF NOT EXISTS users(
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL, username_key TEXT NOT NULL UNIQUE,
      nickname TEXT NOT NULL, email TEXT, email_key TEXT UNIQUE,
      pass_hash TEXT NOT NULL, pass_salt TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      disabled INTEGER NOT NULL DEFAULT 0,
      must_change_password INTEGER NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'CNY',
      plan TEXT NOT NULL DEFAULT 'free',
      plan_started_at INTEGER, plan_period_end INTEGER,
      plan_next TEXT,
      created_at INTEGER NOT NULL, last_login_at INTEGER, note TEXT
    );
    CREATE INDEX IF NOT EXISTS users_created ON users(created_at);
    CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created_at INTEGER, expires_at INTEGER, ip TEXT, ua TEXT);
    CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
    CREATE TABLE IF NOT EXISTS wallets(
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL,
      kind TEXT NOT NULL,
      balance INTEGER NOT NULL, expires_at INTEGER,
      source TEXT, created_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS wallets_user ON wallets(user_id, kind);
    CREATE TABLE IF NOT EXISTS holds(
      request_id TEXT PRIMARY KEY, user_id INTEGER NOT NULL,
      amount INTEGER NOT NULL, parts TEXT NOT NULL,
      op TEXT NOT NULL, tier TEXT, status TEXT NOT NULL,
      created_at INTEGER, settled_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS holds_status ON holds(status, settled_at);
    CREATE INDEX IF NOT EXISTS holds_user ON holds(user_id);
    CREATE TABLE IF NOT EXISTS ledger(
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, at INTEGER NOT NULL,
      delta INTEGER NOT NULL, balance_after INTEGER NOT NULL,
      kind TEXT NOT NULL,
      op TEXT, tier TEXT, request_id TEXT, order_id INTEGER, note TEXT, actor_id INTEGER
    );
    CREATE INDEX IF NOT EXISTS ledger_user ON ledger(user_id, id);
    CREATE TABLE IF NOT EXISTS orders(
      id INTEGER PRIMARY KEY, no TEXT NOT NULL UNIQUE,
      user_id INTEGER NOT NULL, item TEXT NOT NULL,
      currency TEXT NOT NULL, amount INTEGER NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER, paid_at INTEGER, paid_by INTEGER, pay_note TEXT
    );
    CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id, id);
    CREATE INDEX IF NOT EXISTS orders_status ON orders(status, id);
    CREATE TABLE IF NOT EXISTS pricing(op TEXT, tier TEXT, credits INTEGER, PRIMARY KEY(op, tier));
    CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
  `,
};

/**
 * 打开（必要时新建）数据库并迁移到最新版本。返回 { db, tx, get, all, run, setting, setSetting, close }。
 * 数据库文件的目录不存在时先建好。
 */
export function openDb(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
  db.exec('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT)');

  const cache = new Map();
  const stmt = (sql) => { let s = cache.get(sql); if (!s) { s = db.prepare(sql); cache.set(sql, s); } return s; };
  const get = (sql, ...a) => stmt(sql).get(...a);
  const all = (sql, ...a) => stmt(sql).all(...a);
  const run = (sql, ...a) => stmt(sql).run(...a);

  let depth = 0;
  /** 事务：BEGIN IMMEDIATE（一开始就拿写锁，免得读完再写时撞上别的写者）。嵌套调用并进外层事务 */
  function tx(fn) {
    if (depth > 0) return fn();
    db.exec('BEGIN IMMEDIATE');
    depth++;
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* 已经回滚 */ }
      throw e;
    } finally { depth--; }
  }

  const setting = (key, dflt = null) => { const r = get('SELECT value FROM settings WHERE key = ?', key); return r ? r.value : dflt; };
  const setSetting = (key, value) => run('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, String(value));

  // 迁移：从当前版本一级一级往上走，每一级一个事务
  const from = Number(setting('schema_version', '0')) || 0;
  if (from > SCHEMA_VERSION) throw new Error(`数据库版本 ${from} 比程序认识的 ${SCHEMA_VERSION} 新，请升级程序`);
  for (let v = from + 1; v <= SCHEMA_VERSION; v++) {
    tx(() => { db.exec(MIGRATIONS[v]); setSetting('schema_version', v); });
  }
  // 默认单价：缺的补上，已有的（管理员改过的）不动
  tx(() => { for (const p of DEFAULT_PRICING) run('INSERT OR IGNORE INTO pricing(op, tier, credits) VALUES(?, ?, ?)', p.op, p.tier, p.credits); });

  return { db, tx, get, all, run, setting, setSetting, close: () => db.close(), version: SCHEMA_VERSION, migratedFrom: from };
}
