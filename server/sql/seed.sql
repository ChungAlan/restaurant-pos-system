SET NAMES utf8mb4;

-- 固定初始資料的 ID。重跑時保留既有帳號、桌況、菜單及庫存。
START TRANSACTION;

INSERT INTO users (id, username, password_hash, display_name, role) VALUES
  (1, 'boss', COALESCE(@boss_hash, '$2b$10$dVCeWThPQ9av/07XFBey/OGkJnXzv7GqiB0vWR98LDSq/bEMfgNrG'), '王老闆', 'ADMIN'),
  (2, 'chef', COALESCE(@chef_hash, '$2b$10$cQqL50IG4z850OUuSgLDe.xaBsHqqKL1QXkj04zeIm5Zkp.47gH/u'), '阿明主廚', 'KITCHEN'),
  (3, 'cashier', COALESCE(@cashier_hash, '$2b$10$D3lZS0tZoGQVc8w8okUWIuVS9Hv9sSoqgf4TNKGSDb/VTKCJQU17a'), '小美收銀', 'CASHIER')
ON DUPLICATE KEY UPDATE id = id;

INSERT INTO dining_tables (id, table_code, capacity, status, session_token) VALUES
  (1, 'A1', 2, 'AVAILABLE', LOWER(HEX(RANDOM_BYTES(24)))),
  (2, 'A2', 4, 'AVAILABLE', LOWER(HEX(RANDOM_BYTES(24)))),
  (3, 'B1', 4, 'AVAILABLE', LOWER(HEX(RANDOM_BYTES(24)))),
  (4, 'B2', 6, 'AVAILABLE', LOWER(HEX(RANDOM_BYTES(24))))
ON DUPLICATE KEY UPDATE id = id;

INSERT INTO categories (id, name, sort_order) VALUES
  (1, '主餐', 1),
  (2, '小點', 2),
  (3, '飲品', 3)
ON DUPLICATE KEY UPDATE id = id;

INSERT INTO menu_items (id, category_id, name, description, price, stock, is_available) VALUES
  (1, 1, '炙燒松露牛排丼', '舒肥翼板牛搭配黑松露醬與溫泉蛋', 280.00, 20, 1),
  (2, 1, '明太子奶油鮭魚義大利麵', '香煎挪威鮭魚配濃厚明太子白醬', 260.00, NULL, 1),
  (3, 1, '經典日式唐揚雞定食', '現炸雞腿塊附白飯、味增湯與小菜', 220.00, NULL, 1),
  (4, 2, '松露薯條', '現炸脆薯拌入黑松露橄欖油與起司粉', 120.00, NULL, 1),
  (5, 3, '莊園美式咖啡', '中深焙單品豆，可選冰熱', 90.00, NULL, 1),
  (6, 3, '鮮奶冬瓜檸檬', '古早味冬瓜露與現榨檸檬汁', 85.00, NULL, 1)
ON DUPLICATE KEY UPDATE id = id;

COMMIT;
