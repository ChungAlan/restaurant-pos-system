export interface Category {
  id: number;
  name: string;
  sort_order: number;
}

export interface MenuItem {
  id: number;
  category_id: number;
  name: string;
  description: string | null;
  price: string | number;
  image_url: string | null;
  stock: number | null;
  is_available: number;
}

export interface CartItem {
  menuItem: MenuItem;
  quantity: number;
}

export interface OrderItemRecord {
  id?: number;
  item_name_snapshot: string;
  unit_price_snapshot: string | number;
  quantity: number;
  status: string;
}

export interface OrderRecord {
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

export interface PosTable {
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
  tableCode: string;
  cashier: { id: number; username: string; displayName: string };
  orderCount: number;
  method: 'CASH' | 'CARD' | 'LINE_PAY';
  totalDue: number;
  amountPaid: number;
  changeGiven: number;
  paidAt: string;
}
