import { readFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import mysql, { type RowDataPacket } from 'mysql2/promise';
import { dbConfig } from './dbConfig.js';

// 只有這條執行專案內固定 SQL 檔的連線允許多敘述，API 連線池維持預設設定。
const connection = await mysql.createConnection({ ...dbConfig, multipleStatements: true });

async function runSql(file: string) {
  const sql = await readFile(new URL(`../sql/${file}`, import.meta.url), 'utf8');
  await connection.query(sql);
  console.log(`已在 ${dbConfig.database} 執行 ${file}`);
}

// 空白的展示站可明確指定三組獨立密碼。啟動後重建容器不會重設員工密碼。
async function seedEmptyDatabase() {
  if (process.env.NODE_ENV === 'production') {
    const roles = ['BOSS', 'CHEF', 'CASHIER'];
    const passwords = roles.map((role) => process.env['BOOTSTRAP_' + role + '_PASSWORD'] ?? '');
    if (passwords.every((password) => !password)) {
      return;
    }
    if (new Set(passwords).size !== roles.length ||
        passwords.some((password) => password.trim().length < 16 || Buffer.byteLength(password) > 72)) {
      throw new Error('初始化展示站需要三組不同密碼，每組至少 16 字元，最多 72 位元組。');
    }
    const hashes = await Promise.all(passwords.map((password) => bcrypt.hash(password, 12)));
    await connection.execute('SET @boss_hash = ?, @chef_hash = ?, @cashier_hash = ?', hashes);
  }
  await runSql('seed.sql');
}

// CREATE TABLE IF NOT EXISTS 不會替舊資料卷補欄位。每次只執行尚未完成的新增操作。
async function migrateSchema() {
  const [columns] = await connection.query<RowDataPacket[]>(
    `SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('orders', 'order_items', 'menu_items', 'users')`
  );
  const [indexes] = await connection.query<RowDataPacket[]>(
    `SELECT TABLE_NAME, INDEX_NAME FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('orders', 'payments') AND NON_UNIQUE = 0`
  );
  const present = new Set([
    ...columns.map((row) => `${row.TABLE_NAME}.${row.COLUMN_NAME}`),
    ...indexes.map((row) => `${row.TABLE_NAME}.${row.INDEX_NAME}`),
  ]);

  if (!present.has('users.revision')) {
    await connection.query('ALTER TABLE users ADD COLUMN revision INT UNSIGNED NOT NULL DEFAULT 1');
  }
  if (!present.has('menu_items.tags')) {
    await connection.query('ALTER TABLE menu_items ADD COLUMN tags JSON NULL');
  }
  if (!present.has('menu_items.revision')) {
    await connection.query('ALTER TABLE menu_items ADD COLUMN revision INT UNSIGNED NOT NULL DEFAULT 1');
  }
  if (!present.has('menu_items.kitchen_sold_out')) {
    await connection.query('ALTER TABLE menu_items ADD COLUMN kitchen_sold_out BOOLEAN NOT NULL DEFAULT 0');
  }
  if (!present.has('menu_items.station')) {
    await connection.query("ALTER TABLE menu_items ADD COLUMN station ENUM('HOT','FRY','DRINK') NOT NULL DEFAULT 'HOT'");
    await connection.query(
      `UPDATE menu_items m JOIN categories c ON m.category_id = c.id
       SET m.station = CASE WHEN c.name = '飲品' THEN 'DRINK'
         WHEN m.name IN ('經典日式唐揚雞定食', '松露薯條') THEN 'FRY' ELSE 'HOT' END`
    );
  }
  if (!present.has('order_items.station')) {
    await connection.query("ALTER TABLE order_items ADD COLUMN station ENUM('HOT','FRY','DRINK') NOT NULL DEFAULT 'HOT'");
    await connection.query(
      'UPDATE order_items i JOIN menu_items m ON i.menu_item_id = m.id SET i.station = m.station'
    );
  }
  if (!present.has('order_items.started_at')) {
    await connection.query('ALTER TABLE order_items ADD COLUMN started_at TIMESTAMP(3) NULL');
  }
  if (!present.has('order_items.ready_at')) {
    await connection.query('ALTER TABLE order_items ADD COLUMN ready_at TIMESTAMP(3) NULL');
  }
  if (!present.has('order_items.served_at')) {
    await connection.query('ALTER TABLE order_items ADD COLUMN served_at TIMESTAMP(3) NULL');
  }
  if (!present.has('order_items.served_by')) {
    await connection.query('ALTER TABLE order_items ADD COLUMN served_by INT NULL');
  }
  if (!present.has('payments.uq_payment_order')) {
    const [duplicates] = await connection.query<RowDataPacket[]>(
      'SELECT order_id FROM payments GROUP BY order_id HAVING COUNT(*) > 1 LIMIT 1'
    );
    if (duplicates.length > 0) {
      throw new Error('發現同一張訂單有多筆付款，請先核對帳務。程式不會刪除既有紀錄。');
    }
    await connection.query('ALTER TABLE payments ADD UNIQUE KEY uq_payment_order (order_id)');
  }
  if (!present.has('order_items.base_price_snapshot')) {
    await connection.query('ALTER TABLE order_items ADD COLUMN base_price_snapshot DECIMAL(10, 2) NULL');
  }
  if (!present.has('order_items.item_note')) {
    await connection.query('ALTER TABLE order_items ADD COLUMN item_note VARCHAR(255) NULL');
  }
  if (!present.has('order_items.stock_deducted')) {
    await connection.query('ALTER TABLE order_items ADD COLUMN stock_deducted BOOLEAN NULL');
  }
  if (!present.has('orders.guest_label')) {
    await connection.query('ALTER TABLE orders ADD COLUMN guest_label VARCHAR(20) NULL');
  }
  if (!present.has('orders.request_id')) {
    await connection.query(
      'ALTER TABLE orders ADD COLUMN request_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL'
    );
  }
  if (!present.has('orders.request_hash')) {
    await connection.query('ALTER TABLE orders ADD COLUMN request_hash CHAR(64) CHARACTER SET ascii NULL');
  }
  if (!present.has('orders.uq_order_request')) {
    await connection.query(
      'ALTER TABLE orders ADD UNIQUE KEY uq_order_request (table_id, session_token, request_id)'
    );
  }
}

// 只移轉舊版尚未使用的示範資料。保留員工自行設定的密碼和用餐中的桌次。
async function migrateDemoAccess() {
  const [legacy] = await connection.query<RowDataPacket[]>(
    `SELECT id FROM users WHERE password_hash = 'temp_hash_replace_later'
     AND (id, username) IN ((1, 'boss'), (2, 'chef'), (3, 'cashier'))`
  );
  for (const row of legacy) {
    await connection.query(
      "UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = 'temp_hash_replace_later'",
      [await bcrypt.hash('123456', 10), row.id]
    );
  }
  await connection.query(
    `UPDATE dining_tables SET session_token = LOWER(HEX(RANDOM_BYTES(24)))
     WHERE status = 'AVAILABLE' AND session_token = CONCAT('token-', LOWER(table_code), '-init')`
  );
}

try {
  await runSql('init.sql');
  await migrateSchema();
  await migrateDemoAccess();
  if (process.argv.includes('--bootstrap')) {
    // 容器啟動時只在空資料庫建立展示資料，重啟不補回曾移除的帳號或餐點。
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT EXISTS(SELECT 1 FROM users) OR EXISTS(SELECT 1 FROM dining_tables)
           OR EXISTS(SELECT 1 FROM categories) OR EXISTS(SELECT 1 FROM menu_items) AS populated`
    );
    if (!rows[0]!.populated) {
      await seedEmptyDatabase();
    }
  } else if (!process.argv.includes('--schema-only')) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('正式環境請用 --schema-only 更新結構，或以 --bootstrap 初始化空白展示站。');
    }
    await runSql('seed.sql');
  }
} finally {
  await connection.end();
}
