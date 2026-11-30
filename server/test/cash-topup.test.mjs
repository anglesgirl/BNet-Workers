import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { recordCashTopup } from '../src/cash-topup.ts';

const consoleSource = readFileSync(new URL('../src/console.ts', import.meta.url), 'utf8');
const yuanToFenSource = consoleSource.match(/^function yuanToFen\(value\)\s*\{[\s\S]*?^\}/m)?.[0];
assert.ok(yuanToFenSource, 'console.ts must define yuanToFen(value)');
const yuanToFen = runInNewContext(`(${yuanToFenSource})`);

class SQLiteStatement {
  constructor(database, sql) {
    this.database = database;
    this.sql = sql;
    this.values = [];
  }

  bind(...values) {
    this.values = values;
    return this;
  }

  first() {
    return this.database.prepare(this.sql).get(...this.values) ?? null;
  }

  run() {
    return this.database.prepare(this.sql).run(...this.values);
  }
}

// A small D1-compatible adapter backed by SQLite. batch() is transactional,
// matching D1 batch semantics, while executing the production SQL unchanged.
class SQLiteD1 {
  constructor(database) {
    this.database = database;
  }

  prepare(sql) {
    return new SQLiteStatement(this.database, sql);
  }

  async batch(statements) {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const results = statements.map((statement) => statement.run());
      this.database.exec('COMMIT');
      return results;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }
}

function createFixture() {
  const database = new DatabaseSync(':memory:');
  database.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      balance_cents INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE topups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_no TEXT NOT NULL UNIQUE,
      user_id INTEGER REFERENCES users(id),
      computer_id TEXT NOT NULL DEFAULT '',
      amount_cents INTEGER NOT NULL,
      status TEXT NOT NULL,
      channel TEXT NOT NULL DEFAULT 'wechat',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      paid_at TEXT
    );
    INSERT INTO users (id, balance_cents) VALUES (7, 500);
  `);
  return { database, env: { DB: new SQLiteD1(database) } };
}

function assertYuanRejected(value) {
  let thrown;
  try {
    yuanToFen(value);
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, `expected ${JSON.stringify(value)} to be rejected`);
  assert.match(String(thrown.message), /金额/);
}

test('console converts yuan to integer fen without floating-point rounding', () => {
  assert.equal(yuanToFen('1'), 100);
  assert.equal(yuanToFen('1.25'), 125);
  assert.equal(yuanToFen('1.2'), 120);
  assert.equal(yuanToFen('0.01'), 1);
});

test('console rejects zero, negative, malformed, over-precision, and unsafe yuan values', () => {
  for (const value of ['0', '0.00', '-1', '+1', 'abc', '1.234', '1.', '.5', '1e2', '', '90071992547410']) {
    assertYuanRejected(value);
  }
});

test('server cash-top-up operation rejects invalid fen and missing members', async (t) => {
  const { database, env } = createFixture();
  t.after(() => database.close());

  for (const amountCents of [0, -1, 1.25, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(recordCashTopup(env, 7, amountCents), /整数分/);
  }
  await assert.rejects(recordCashTopup(env, 0, 100), /会员 ID/);
  assert.equal(await recordCashTopup(env, 999, 100), false);
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM topups').get().count, 0);
});

test('simultaneous cash top-ups preserve both increments, ledger rows, reports, and shift totals', async (t) => {
  const { database, env } = createFixture();
  t.after(() => database.close());

  const results = await Promise.all([
    recordCashTopup(env, 7, 100),
    recordCashTopup(env, 7, 125),
  ]);
  assert.deepEqual(results, [true, true]);
  assert.equal(database.prepare('SELECT balance_cents FROM users WHERE id = 7').get().balance_cents, 725);

  const ledger = database.prepare(
    'SELECT order_no, user_id, amount_cents, status, channel, paid_at FROM topups ORDER BY id',
  ).all();
  assert.equal(ledger.length, 2);
  assert.equal(new Set(ledger.map((row) => row.order_no)).size, 2);
  assert.deepEqual(ledger.map((row) => row.amount_cents).sort((a, b) => a - b), [100, 125]);
  for (const row of ledger) {
    assert.equal(row.user_id, 7);
    assert.equal(row.status, 'paid');
    assert.equal(row.channel, 'cash');
    assert.ok(row.paid_at);
  }

  // These are the existing report and shift aggregation filters: cash rows remain visible.
  const shanghaiDate = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const report = database.prepare(
    "SELECT channel, COALESCE(SUM(amount_cents), 0) AS total FROM topups WHERE status = 'paid' AND date(paid_at, '+8 hours') = ? GROUP BY channel",
  ).all(shanghaiDate);
  assert.deepEqual(report.map((row) => ({ channel: row.channel, total: row.total })), [{ channel: 'cash', total: 225 }]);

  const shift = database.prepare(
    "SELECT channel, COALESCE(SUM(amount_cents), 0) AS total FROM topups WHERE status = 'paid' AND paid_at >= ? AND paid_at < ? GROUP BY channel",
  ).all('1970-01-01T00:00:00.000Z', '9999-01-01T00:00:00.000Z');
  assert.deepEqual(shift.map((row) => ({ channel: row.channel, total: row.total })), [{ channel: 'cash', total: 225 }]);
});

test('a failed ledger insert rolls back the balance increment', async (t) => {
  const { database, env } = createFixture();
  t.after(() => database.close());
  database.exec(`
    CREATE TRIGGER reject_cash_topup BEFORE INSERT ON topups
    WHEN NEW.channel = 'cash'
    BEGIN SELECT RAISE(ABORT, 'ledger insert blocked'); END;
  `);

  await assert.rejects(recordCashTopup(env, 7, 250), /ledger insert blocked/);
  assert.equal(database.prepare('SELECT balance_cents FROM users WHERE id = 7').get().balance_cents, 500);
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM topups').get().count, 0);
});
