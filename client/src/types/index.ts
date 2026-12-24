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