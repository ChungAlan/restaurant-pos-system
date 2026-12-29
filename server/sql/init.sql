SET NAMES utf8mb4;

-- 1. 員工帳號與權限表（老闆、廚房內場、外場收銀）
CREATE TABLE IF NOT EXISTS users (
  id INT AUTO_INCREMENT PRIMARY KEY,
  username VARCHAR(50) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  display_name VARCHAR(50) NOT NULL,
  role ENUM('ADMIN', 'KITCHEN', 'CASHIER') NOT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  revision INT UNSIGNED NOT NULL DEFAULT 1,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 與業務操作一起提交，actor_id 指向實際操作的員工，target 保留當時的異動對象。
CREATE TABLE IF NOT EXISTS staff_audit (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  actor_id INT NOT NULL,
  action VARCHAR(32) NOT NULL,
  target VARCHAR(100) NOT NULL,
  detail VARCHAR(255) NOT NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  FOREIGN KEY (actor_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 各裝置分開登入，登出只撤銷當次登入，保留同帳號的其他班台。
CREATE TABLE IF NOT EXISTS staff_sessions (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  user_id INT NOT NULL,
  expires_at TIMESTAMP NOT NULL,
  CONSTRAINT fk_staff_sessions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_staff_sessions_expiry (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 2. 桌位與 QR Code 驗證表（清桌時重置 session_token 防止離店後誤下單）
CREATE TABLE IF NOT EXISTS dining_tables (
  id INT AUTO_INCREMENT PRIMARY KEY,
  table_code VARCHAR(20) NOT NULL UNIQUE,
  capacity INT NOT NULL DEFAULT 4,
  status ENUM('AVAILABLE', 'OCCUPIED', 'NEEDS_CLEANING') NOT NULL DEFAULT 'AVAILABLE',
  session_token VARCHAR(64) NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 一次用餐共用一個桌次，即使加點多次，人數也只記錄一次。
CREATE TABLE IF NOT EXISTS dining_visits (
  table_id INT NOT NULL,
  session_token VARCHAR(64) NOT NULL,
  guest_count INT NULL,
  opened_by INT NULL,
  opened_at TIMESTAMP NULL,
  closed_at TIMESTAMP NULL,
  PRIMARY KEY (table_id, session_token),
  FOREIGN KEY (table_id) REFERENCES dining_tables(id),
  FOREIGN KEY (opened_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 顧客重送呼叫時沿用 request_id。唯一鍵另含桌子和用餐憑證，清桌後不沿用前一批的請求。
CREATE TABLE IF NOT EXISTS service_requests (
  id INT AUTO_INCREMENT PRIMARY KEY,
  table_id INT NOT NULL,
  session_token VARCHAR(64) NOT NULL,
  request_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  kind ENUM('WATER','UTENSILS','ASSISTANCE','CHECKOUT') NOT NULL,
  note VARCHAR(80) NOT NULL DEFAULT '',
  status ENUM('PENDING','ACCEPTED','COMPLETED','CANCELLED') NOT NULL DEFAULT 'PENDING',
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  accepted_at TIMESTAMP(3) NULL,
  accepted_by INT NULL,
  finished_at TIMESTAMP(3) NULL,
  finished_by INT NULL,
  UNIQUE KEY uq_service_retry (table_id, session_token, request_id),
  INDEX idx_service_active (status, table_id, session_token),
  FOREIGN KEY (table_id) REFERENCES dining_tables(id),
  FOREIGN KEY (accepted_by) REFERENCES users(id),
  FOREIGN KEY (finished_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 3. 菜單分類表
CREATE TABLE IF NOT EXISTS categories (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(50) NOT NULL,
  sort_order INT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 4. 餐點品項表
CREATE TABLE IF NOT EXISTS menu_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  category_id INT NOT NULL,
  name VARCHAR(100) NOT NULL,
  description VARCHAR(255) NULL,
  price DECIMAL(10, 2) NOT NULL,
  image_url VARCHAR(255) NULL,
  tags JSON NULL,
  revision INT UNSIGNED NOT NULL DEFAULT 1,
  station ENUM('HOT', 'FRY', 'DRINK') NOT NULL DEFAULT 'HOT',
  stock INT NULL COMMENT 'NULL 代表不限量，數值代表剩餘份數',
  is_available TINYINT(1) NOT NULL DEFAULT 1,
  kitchen_sold_out BOOLEAN NOT NULL DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_menu_category FOREIGN KEY (category_id) REFERENCES categories(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 照片與菜單分開讀取，避免每次庫存異動都重傳圖片。
CREATE TABLE IF NOT EXISTS menu_photos (
  menu_item_id INT PRIMARY KEY,
  photo_key CHAR(36) CHARACTER SET ascii UNIQUE NOT NULL,
  content MEDIUMBLOB NOT NULL,
  FOREIGN KEY (menu_item_id) REFERENCES menu_items(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 群組整組編輯，選項依畫面順序儲存，群組可套用至多道餐點。
CREATE TABLE IF NOT EXISTS modifier_groups (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(50) NOT NULL UNIQUE,
  min_choices TINYINT UNSIGNED NOT NULL,
  max_choices TINYINT UNSIGNED NOT NULL,
  choices JSON NOT NULL,
  revision INT UNSIGNED NOT NULL DEFAULT 1
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS menu_item_groups (
  menu_item_id INT NOT NULL,
  group_id INT NOT NULL,
  sort_order INT NOT NULL,
  PRIMARY KEY (menu_item_id, group_id),
  FOREIGN KEY (menu_item_id) REFERENCES menu_items(id) ON DELETE CASCADE,
  FOREIGN KEY (group_id) REFERENCES modifier_groups(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 5. 訂單主檔
CREATE TABLE IF NOT EXISTS orders (
  id INT AUTO_INCREMENT PRIMARY KEY,
  order_no VARCHAR(32) NOT NULL UNIQUE,
  table_id INT NOT NULL,
  session_token VARCHAR(64) NOT NULL COMMENT '同桌多次加點可依此合併結帳',
  request_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  request_hash CHAR(64) CHARACTER SET ascii NULL,
  guest_label VARCHAR(20) NULL,
  status ENUM('PENDING', 'PREPARING', 'READY', 'SERVED', 'PAID', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
  total_amount DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  note VARCHAR(255) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_orders_table FOREIGN KEY (table_id) REFERENCES dining_tables(id),
  INDEX idx_orders_status_created (status, created_at),
  INDEX idx_orders_table_session (table_id, session_token),
  UNIQUE KEY uq_order_request (table_id, session_token, request_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 6. 訂單明細（含名稱與單價快照，確保日後調價不影響歷史營收報表）
CREATE TABLE IF NOT EXISTS order_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  order_id INT NOT NULL,
  menu_item_id INT NOT NULL,
  item_name_snapshot VARCHAR(100) NOT NULL,
  base_price_snapshot DECIMAL(10, 2) NULL COMMENT '舊訂單為 NULL，視為無加價',
  unit_price_snapshot DECIMAL(10, 2) NOT NULL,
  quantity INT NOT NULL,
  stock_deducted BOOLEAN NULL COMMENT '下單時是否扣庫存，NULL 為舊版訂單',
  options_json JSON NULL COMMENT '下單當時的群組、選項與加價快照',
  item_note VARCHAR(255) NULL,
  started_at TIMESTAMP(3) NULL,
  ready_at TIMESTAMP(3) NULL,
  served_at TIMESTAMP(3) NULL,
  served_by INT NULL,
  station ENUM('HOT', 'FRY', 'DRINK') NOT NULL DEFAULT 'HOT',
  status ENUM('PENDING', 'PREPARING', 'READY', 'SERVED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
  CONSTRAINT fk_order_items_order FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
  CONSTRAINT fk_order_items_menu FOREIGN KEY (menu_item_id) REFERENCES menu_items(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 7. 結帳紀錄表
CREATE TABLE IF NOT EXISTS payments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  order_id INT NOT NULL,
  cashier_id INT NULL,
  method ENUM('CASH', 'CARD', 'LINE_PAY') NOT NULL,
  amount_due DECIMAL(10, 2) NOT NULL,
  amount_paid DECIMAL(10, 2) NOT NULL,
  change_given DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  paid_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_payments_order FOREIGN KEY (order_id) REFERENCES orders(id),
  CONSTRAINT fk_payments_cashier FOREIGN KEY (cashier_id) REFERENCES users(id),
  UNIQUE KEY uq_payment_order (order_id),
  INDEX idx_payments_paid_at (paid_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 只有未結束的班次會產生 active_cashier。唯一索引阻止兩台裝置替同一人重複開班。
CREATE TABLE IF NOT EXISTS cashier_shifts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  cashier_id INT NOT NULL,
  opened_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  closed_at TIMESTAMP NULL,
  opening DECIMAL(10,2) NOT NULL,
  counted DECIMAL(12,2) NULL,
  expected DECIMAL(12,2) NULL,
  active_cashier INT GENERATED ALWAYS AS (IF(closed_at IS NULL, cashier_id, NULL)) STORED UNIQUE,
  FOREIGN KEY (cashier_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 整桌合併結帳產生一張收據。net_cash 只計現金淨額，退款保留原快照和沖回原因。
CREATE TABLE IF NOT EXISTS receipts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  cashier_id INT NOT NULL,
  shift_id INT NULL,
  total_due DECIMAL(10,2) NOT NULL,
  discount DECIMAL(10,2) NOT NULL,
  net_cash DECIMAL(10,2) NOT NULL,
  snapshot JSON NOT NULL,
  paid_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  refunded_at TIMESTAMP NULL,
  refund_reason VARCHAR(100) NULL,
  FOREIGN KEY (cashier_id) REFERENCES users(id),
  FOREIGN KEY (shift_id) REFERENCES cashier_shifts(id),
  INDEX idx_cashier_receipts (cashier_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 一張收據可結清多筆訂單，逐單保留已分攤的折抵和付款明細，供報表對帳。
CREATE TABLE IF NOT EXISTS receipt_orders (
  order_id INT PRIMARY KEY,
  receipt_id INT NOT NULL,
  discount DECIMAL(10,2) NOT NULL,
  tenders JSON NOT NULL,
  FOREIGN KEY (order_id) REFERENCES orders(id),
  FOREIGN KEY (receipt_id) REFERENCES receipts(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 採用每種原料自己的最小單位。配方變更不改寫歷史用量。
CREATE TABLE IF NOT EXISTS ingredients (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(60) NOT NULL UNIQUE,
  unit VARCHAR(8) NOT NULL,
  stock BIGINT UNSIGNED NOT NULL,
  threshold INT UNSIGNED NOT NULL,
  unit_cost DECIMAL(10,2) NOT NULL,
  revision INT UNSIGNED NOT NULL DEFAULT 1
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- quantity 為製作一份餐點所需的原料量，下單時還要乘上該行的餐點份數。
CREATE TABLE IF NOT EXISTS recipes (
  menu_item_id INT NOT NULL,
  ingredient_id INT NOT NULL,
  quantity INT UNSIGNED NOT NULL,
  PRIMARY KEY (menu_item_id, ingredient_id),
  FOREIGN KEY (menu_item_id) REFERENCES menu_items(id) ON DELETE CASCADE,
  FOREIGN KEY (ingredient_id) REFERENCES ingredients(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 保留每次扣料的用量及單位成本。取消未開工餐點時按原紀錄回補，避免配方更新改變結果。
CREATE TABLE IF NOT EXISTS ingredient_movements (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  ingredient_id INT NOT NULL,
  order_item_id INT NULL,
  actor_id INT NULL,
  kind ENUM('CREATE', 'ADJUST', 'CONSUME', 'RESTORE') NOT NULL,
  delta BIGINT NOT NULL,
  unit_cost DECIMAL(10,2) NOT NULL,
  reason VARCHAR(100) NOT NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_item_movement (order_item_id, ingredient_id, kind),
  FOREIGN KEY (ingredient_id) REFERENCES ingredients(id),
  FOREIGN KEY (order_item_id) REFERENCES order_items(id),
  FOREIGN KEY (actor_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
