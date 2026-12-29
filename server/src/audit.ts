import type { PoolConnection } from 'mysql2/promise';

/**
 * 在業務異動的同一筆交易中寫入操作紀錄。
 * @param connection 執行該異動的資料庫連線
 * @param actorId 操作者的員工編號
 * @param action 執行的動作
 * @param target 受影響的資料對象
 * @param detail 供日後查核的異動摘要
 */
export async function audit(connection: PoolConnection, actorId: number, action: string, target: string, detail: string) {
  await connection.execute(
    'INSERT INTO staff_audit (actor_id, action, target, detail) VALUES (?, ?, ?, ?)',
    [actorId, action, target, detail]
  );
}
