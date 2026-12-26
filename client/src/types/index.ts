export interface Category {
  id: number;
  name: string;
  sort_order: number;
}

export interface MenuChoice {
  id: string;
  name: string;
  price: number;
  available: boolean;
}

export interface ModifierGroup {
  id: number;
  name: string;
  min: number;
  max: number;
  revision: number;
  choices: MenuChoice[];
}

export interface MenuData {
  categories: Category[];
  items: MenuItem[];
  groups: ModifierGroup[];
}

export type Station = 'HOT' | 'FRY' | 'DRINK';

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

export interface SelectedChoice {
  groupId: number;
  groupName: string;
  id: string;
  name: string;
  price: number;
}

export interface CartItem {
  menuItem: MenuItem;
  quantity: number;
  choices: SelectedChoice[];
  note: string;
}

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

export type TableStatus = 'AVAILABLE' | 'OCCUPIED' | 'NEEDS_CLEANING';

export interface ServiceRequest {
  id: number;
  kind: 'WATER' | 'UTENSILS' | 'ASSISTANCE' | 'CHECKOUT';
  status: 'PENDING' | 'ACCEPTED' | 'COMPLETED' | 'CANCELLED';
  note: string;
  created_at: string;
  accepted_by_name?: string | null;
}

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
