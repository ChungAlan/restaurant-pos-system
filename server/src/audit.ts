import type { PoolConnection } from 'mysql2/promise';

export async function audit(connection: PoolConnection, actorId: number, action: string, target: string, detail: string) {
  await connection.execute(
    'INSERT INTO staff_audit (actor_id, action, target, detail) VALUES (?, ?, ?, ?)',
    [actorId, action, target, detail]
  );
}
