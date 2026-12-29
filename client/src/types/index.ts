/** 菜單分類，供餐點清單排序和篩選使用。 */
export interface Category {
  id: number;
  name: string;
  sort_order: number;
}

/** 可獨立停售或加價的規格選項。 */
export interface MenuChoice {
  id: string;
  name: string;
  price: number;
  available: boolean;
}

/** 一組可選規格，min 和 max 限定顧客能選擇的數量。 */
export interface ModifierGroup {
  id: number;
  name: string;
  min: number;
  max: number;
  revision: number;
  choices: MenuChoice[];
}

/** 同一次菜單查詢取得的分類、餐點和規格。 */
export interface MenuData {
  categories: Category[];
  items: MenuItem[];
  groups: ModifierGroup[];
}

/** 內場分站代號，用於分派與篩選製作工作。 */
export type Station = 'HOT' | 'FRY' | 'DRINK';

/** 目前供應的餐點資料，與下單後保留的品項快照分開。 */
export interface MenuItem {
  id: number;
  station: Station;
  kitchen_sold_out: number;
  revision: number;
  tags: string[];
  groupIds: number[];
  category_id: number;
  name: string;
  description: string | null;
  price: string | number;
  image_url: string | null;
  stock: number | null;
  is_available: number;
}

/** 保留選項和群組的名稱與加價，避免調整菜單後改變歷史明細。 */
export interface SelectedChoice {
  groupId: number;
  groupName: string;
  id: string;
  name: string;
  price: number;
}

/** 購物車中的一行，同樣的品項可因規格或備註不同分列。 */
export interface CartItem {
  menuItem: MenuItem;
  quantity: number;
  choices: SelectedChoice[];
  note: string;
}

/** 一行已下單的餐點，記錄製作進度和下單當時的價格。 */
export interface OrderItemRecord {
  id: number;
  menu_item_id: number;
  station: Station;
  started_at: string | null;
  ready_at: string | null;
  served_at: string | null;
  item_name_snapshot: string;
  base_price_snapshot: string | number | null;
  options_json: SelectedChoice[] | Record<string, string> | null;
  item_note: string | null;
  unit_price_snapshot: string | number;
  quantity: number;
  status: 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' | 'CANCELLED';
}

/** 一次送單的完整內容，同桌加點會產生另一張訂單。 */
export interface OrderRecord {
  guest_label: string | null;
  id: number;
  order_no: string;
  table_code?: string;
  status: 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' | 'PAID' | 'CANCELLED';
  total_amount: number;
  note: string | null;
  created_at: string;
  items: OrderItemRecord[];
}

/** 桌況與餐點進度分開管理，結帳後仍要清桌才能重新開放。 */
export type TableStatus = 'AVAILABLE' | 'OCCUPIED' | 'NEEDS_CLEANING';

/** 顧客呼叫服務後的處理進度與受理人員。 */
export interface ServiceRequest {
  id: number;
  kind: 'WATER' | 'UTENSILS' | 'ASSISTANCE' | 'CHECKOUT';
  status: 'PENDING' | 'ACCEPTED' | 'COMPLETED' | 'CANCELLED';
  note: string;
  created_at: string;
  accepted_by_name?: string | null;
}

/** 外場按桌取得的快照，session_token 用來區分同桌不同批客人。 */
export interface PosTable {
  guest_count: number | null;
  opened_at: string | null;
  requests: ServiceRequest[];
  id: number;
  table_code: string;
  capacity: number;
  status: TableStatus;
  session_token: string;
  updated_at: string;
  unpaid_total: number;
  order_count: number;
  ready_order_count: number;
  orders: OrderRecord[];
}

/** 整桌結帳時的收據，tenders 保存各種付款方式實際分攤的金額。 */
export interface CheckoutReceipt {
  id: number;
  discount: number;
  tenders: { method: CheckoutReceipt['method']; amount: number }[];
  items: OrderItemRecord[];
  tableCode: string;
  cashier: { id: number; username: string; displayName: string };
  orderCount: number;
  method: 'CASH' | 'CARD' | 'LINE_PAY';
  totalDue: number;
  amountPaid: number;
  changeGiven: number;
  paidAt: string;
}
