import type { Env } from './lib';

/**
 * 将现金充值写入余额和流水。
 * D1 batch 在同一事务中按顺序执行，任一语句失败时整批回滚。
 */
export async function recordCashTopup(
  env: Pick<Env, 'DB'>,
  userId: number,
  amountCents: number,
): Promise<boolean> {
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw new RangeError('会员 ID 无效');
  }
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    throw new RangeError('充值金额必须是大于 0 的整数分');
  }

  const user = await env.DB.prepare('SELECT id FROM users WHERE id = ?')
    .bind(userId).first<{ id: number }>();
  if (!user) return false;

  const orderNo = `CASH-${crypto.randomUUID()}`;
  const paidAt = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET balance_cents = balance_cents + ? WHERE id = ?')
      .bind(amountCents, userId),
    env.DB.prepare(
      "INSERT INTO topups (order_no, user_id, computer_id, amount_cents, status, channel, paid_at) VALUES (?, ?, '', ?, 'paid', 'cash', ?)",
    ).bind(orderNo, userId, amountCents, paidAt),
  ]);
  return true;
}
