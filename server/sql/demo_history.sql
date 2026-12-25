SET NAMES utf8mb4;

START TRANSACTION;

INSERT INTO orders (order_no, table_id, session_token, status, total_amount, created_at) VALUES
  ('ORD-DEMO-01', 1, 'demo-hist-1', 'PAID', 680.00, DATE_SUB(NOW(), INTERVAL 4 DAY) - INTERVAL 2 HOUR),
  ('ORD-DEMO-02', 2, 'demo-hist-2', 'PAID', 520.00, DATE_SUB(NOW(), INTERVAL 3 DAY) - INTERVAL 1 HOUR),
  ('ORD-DEMO-03', 3, 'demo-hist-3', 'PAID', 840.00, DATE_SUB(NOW(), INTERVAL 2 DAY) + INTERVAL 3 HOUR),
  ('ORD-DEMO-04', 4, 'demo-hist-4', 'PAID', 720.00, DATE_SUB(NOW(), INTERVAL 1 DAY) - INTERVAL 3 HOUR),
  ('ORD-DEMO-05', 1, 'demo-hist-5', 'PAID', 775.00, DATE_SUB(NOW(), INTERVAL 1 DAY) + INTERVAL 2 HOUR);

INSERT INTO order_items (order_id, menu_item_id, item_name_snapshot, unit_price_snapshot, quantity, status, station)
SELECT id, 1, '炙燒松露牛排丼', 280.00, 2, 'SERVED', 'HOT' FROM orders WHERE order_no = 'ORD-DEMO-01'
UNION ALL
SELECT id, 4, '松露薯條', 120.00, 1, 'SERVED', 'FRY' FROM orders WHERE order_no = 'ORD-DEMO-01'
UNION ALL
SELECT id, 2, '明太子奶油鮭魚義大利麵', 260.00, 2, 'SERVED', 'HOT' FROM orders WHERE order_no = 'ORD-DEMO-02'
UNION ALL
SELECT id, 1, '炙燒松露牛排丼', 280.00, 3, 'SERVED', 'HOT' FROM orders WHERE order_no = 'ORD-DEMO-03'
UNION ALL
SELECT id, 3, '經典日式唐揚雞定食', 220.00, 2, 'SERVED', 'FRY' FROM orders WHERE order_no = 'ORD-DEMO-04'
UNION ALL
SELECT id, 1, '炙燒松露牛排丼', 280.00, 1, 'SERVED', 'HOT' FROM orders WHERE order_no = 'ORD-DEMO-04'
UNION ALL
SELECT id, 2, '明太子奶油鮭魚義大利麵', 260.00, 2, 'SERVED', 'HOT' FROM orders WHERE order_no = 'ORD-DEMO-05'
UNION ALL
SELECT id, 6, '鮮奶冬瓜檸檬', 85.00, 3, 'SERVED', 'DRINK' FROM orders WHERE order_no = 'ORD-DEMO-05';

INSERT INTO payments (order_id, method, amount_due, amount_paid, change_given, paid_at)
SELECT id, 'CASH', total_amount, 1000.00, 1000.00 - total_amount, created_at FROM orders WHERE order_no = 'ORD-DEMO-01'
UNION ALL
SELECT id, 'CARD', total_amount, total_amount, 0.00, created_at FROM orders WHERE order_no = 'ORD-DEMO-02'
UNION ALL
SELECT id, 'LINE_PAY', total_amount, total_amount, 0.00, created_at FROM orders WHERE order_no = 'ORD-DEMO-03'
UNION ALL
SELECT id, 'CASH', total_amount, 1000.00, 1000.00 - total_amount, created_at FROM orders WHERE order_no = 'ORD-DEMO-04'
UNION ALL
SELECT id, 'CARD', total_amount, total_amount, 0.00, created_at FROM orders WHERE order_no = 'ORD-DEMO-05';

COMMIT;
