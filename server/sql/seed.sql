SET NAMES utf8mb4;

INSERT INTO users (username, password_hash, display_name, role) VALUES
  ('boss', 'temp_hash_replace_later', '王老闆', 'ADMIN'),
  ('chef', 'temp_hash_replace_later', '阿明主廚', 'KITCHEN'),
  ('cashier', 'temp_hash_replace_later', '小美收銀', 'CASHIER')
ON DUPLICATE KEY UPDATE display_name = VALUES(display_name);

INSERT INTO dining_tables (table_code, capacity, status, session_token) VALUES
  ('A1', 2, 'AVAILABLE', 'token-a1-init'),
  ('A2', 4, 'AVAILABLE', 'token-a2-init'),
  ('B1', 4, 'AVAILABLE', 'token-b1-init'),
  ('B2', 6, 'AVAILABLE', 'token-b2-init')
ON DUPLICATE KEY UPDATE capacity = VALUES(capacity);

INSERT INTO categories (id, name, sort_order) VALUES
  (1, '主餐', 1),
  (2, '小點', 2),
  (3, '飲品', 3)
ON DUPLICATE KEY UPDATE name = VALUES(name);

INSERT INTO menu_items (category_id, name, description, price, stock, is_available) VALUES
  (1, '炙燒松露牛排丼', '舒肥翼板牛搭配黑松露醬與溫泉蛋', 280.00, 20, 1),
  (1, '明太子奶油鮭魚義大利麵', '香煎挪威鮭魚配濃厚明太子白醬', 260.00, NULL, 1),
  (1, '經典日式唐揚雞定食', '現炸雞腿塊附白飯、味增湯與小菜', 220.00, NULL, 1),
  (2, '松露薯條', '現炸脆薯拌入黑松露橄欖油與起司粉', 120.00, NULL, 1),
  (3, '莊園美式咖啡', '中深焙單品豆，可選冰熱', 90.00, NULL, 1),
  (3, '鮮奶冬瓜檸檬', '古早味冬瓜露與現榨檸檬汁', 85.00, NULL, 1);