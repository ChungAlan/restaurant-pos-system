import { randomUUID } from 'node:crypto';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import sharp from 'sharp';
import { linkGroups, readGroups } from './modifiers.js';
import { isStation, OrderError, transaction, validMoney } from './orders.js';

export function readMenu(admin = false) {
  return transaction(async connection => {
    const [categories] = await connection.query<RowDataPacket[]>(
      'SELECT id, name, sort_order FROM categories ORDER BY sort_order, id'
    );
    const [items] = await connection.query<RowDataPacket[]>(
      `SELECT m.id, m.category_id, m.name, m.description, m.price, m.stock, m.is_available,
              ${admin ? '' : 's.capacity,'}
              m.image_url, m.tags, m.revision, m.station, m.kitchen_sold_out
       FROM menu_items m JOIN categories c ON c.id = m.category_id
       ${admin ? '' : `LEFT JOIN (
         SELECT r.menu_item_id, MIN(i.stock DIV r.quantity) AS capacity
         FROM recipes r JOIN ingredients i ON i.id = r.ingredient_id GROUP BY r.menu_item_id
       ) s ON s.menu_item_id = m.id`}
       ${admin ? '' : 'WHERE m.is_available = 1'}
       ORDER BY c.sort_order, c.id, m.id`
    );
    const { groups, byItem } = await readGroups(connection, items.map(item => item.id), admin ? 'admin' : 'menu');
    return {
      categories,
      groups,
      items: items.map(({ capacity, ...item }) => ({
        ...item, stock: capacity == null ? item.stock : Math.min(item.stock ?? Infinity, Number(capacity)),
        price: Number(item.price), tags: item.tags ?? [], groupIds: byItem.get(item.id) ?? [],
      })),
    };
  }, 'read');
}

async function normalizePhoto(value: unknown) {
  if (value === null || value === undefined) {
    return value;
  }
  const match = typeof value === 'string' && /^data:image\/(jpeg|png|webp);base64,([a-zA-Z0-9+/]+={0,2})$/.exec(value);
  if (!match) {
    throw new OrderError(400, '請選擇 JPG、PNG 或 WebP 圖片');
  }
  const bytes = Buffer.from(match[2]!, 'base64');
  if (bytes.length > 5 * 1024 * 1024) {
    throw new OrderError(400, '照片大小請控制在 5 MB 以內');
  }
  try {
    const image = sharp(bytes, { limitInputPixels: 25_000_000 });
    const meta = await image.metadata();
    if (meta.format !== match[1] || (meta.pages ?? 1) !== 1) {
      throw new Error('Invalid photo');
    }
    const content = await image.rotate().resize(960, 960, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82 }).toBuffer();
    return { key: randomUUID(), content };
  } catch {
    throw new OrderError(400, '無法辨識照片，請使用 2500 萬像素以內的靜態圖片');
  }
}

interface MenuInput {
  station?: string;
  name?: string;
  description?: string | null;
  categoryId?: number;
  tags?: string[];
  price?: number;
  stock?: number | null;
  expectedStock?: number | null;
  expectedRevision?: number;
  isAvailable?: boolean;
  photo?: string | null;
  groupIds?: number[];
}

function stockValid(stock: unknown) {
  return stock === null || (typeof stock === 'number' && Number.isInteger(stock) && stock >= 0 && stock <= 2_147_483_647);
}

function parseFields(body: MenuInput, creating: boolean) {
  const fields: Record<string, string | number | null> = {};
  const { name, description, price, stock, categoryId, tags, isAvailable } = body;
  if (body.station !== undefined) {
    if (!isStation(body.station)) {
      throw new OrderError(400, '請選擇有效的廚房工作站');
    }
    fields.station = body.station;
  }
  if (creating || name !== undefined) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 100) {
      throw new OrderError(400, '餐點名稱請填寫 1 到 100 字');
    }
    fields.name = name.trim();
  }
  if (description !== undefined) {
    if (description !== null && (typeof description !== 'string' || description.length > 255)) {
      throw new OrderError(400, '餐點簡介最多 255 字');
    }
    fields.description = description?.trim() || null;
  }
  if (creating || categoryId !== undefined) {
    if (typeof categoryId !== 'number' || !Number.isSafeInteger(categoryId) || categoryId <= 0) {
      throw new OrderError(400, '請選擇餐點分類');
    }
    fields.category_id = categoryId;
  }
  if (creating || price !== undefined) {
    if (!validMoney(price)) {
      throw new OrderError(400, '請輸入有效的售價，最多兩位小數');
    }
    fields.price = price;
  }
  if (stock !== undefined) {
    if (!stockValid(stock) || (!creating && !stockValid(body.expectedStock))) {
      throw new OrderError(400, '請提供有效的庫存及調整前庫存，留空代表不限量');
    }
    fields.stock = stock;
  }
  if (isAvailable !== undefined) {
    if (typeof isAvailable !== 'boolean') {
      throw new OrderError(400, '上架狀態無效');
    }
    fields.is_available = Number(isAvailable);
  }
  if (tags !== undefined) {
    if (!Array.isArray(tags) || tags.length > 8 ||
        tags.some(tag => typeof tag !== 'string' || !tag.trim() || tag.trim().length > 16)) {
      throw new OrderError(400, '最多 8 個標籤，每個標籤限 1 到 16 字');
    }
    fields.tags = JSON.stringify([...new Set(tags.map(tag => tag.trim()))]);
  }
  return fields;
}

export async function saveMenuItem(body: MenuInput, id?: number) {
  const fields = parseFields(body, id === undefined);
  // 在進入交易前完成解碼及轉檔，避免影像處理佔用點餐鎖。
  const photo = await normalizePhoto(body.photo);
  if (photo !== undefined) {
    fields.image_url = photo ? '/api/menu/photos/' + photo.key : null;
  }
  if (Object.keys(fields).length === 0 && body.groupIds === undefined) {
    throw new OrderError(400, '沒有要更新的欄位');
  }
  return transaction(async connection => {
    if (body.categoryId !== undefined) {
      const [cats] = await connection.query<RowDataPacket[]>(
        'SELECT id FROM categories WHERE id = ? FOR SHARE', [body.categoryId]
      );
      if (!cats.length) {
        throw new OrderError(409, '此分類已刪除，請重新選擇');
      }
    }
    let itemId = id;
    if (itemId === undefined) {
      const [created] = await connection.query<ResultSetHeader>('INSERT INTO menu_items SET ?', [fields]);
      itemId = created.insertId;
    } else {
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT stock, revision FROM menu_items WHERE id = ? FOR UPDATE', [itemId]
      );
      const current = rows[0];
      if (!current || (body.stock !== undefined && body.expectedStock !== current.stock) ||
          (body.expectedRevision !== undefined && body.expectedRevision !== current.revision)) {
        throw new OrderError(409, '庫存或品項已變更，請重新開啟編輯核對最新資料');
      }
      await connection.query('UPDATE menu_items SET ? WHERE id = ?', [{ ...fields, revision: current.revision + 1 }, itemId]);
    }
    if (body.groupIds !== undefined) {
      await linkGroups(connection, itemId, body.groupIds);
    }
    if (photo !== undefined) {
      await connection.execute('DELETE FROM menu_photos WHERE menu_item_id = ?', [itemId]);
      if (photo) {
        await connection.execute(
          'INSERT INTO menu_photos (menu_item_id, photo_key, content) VALUES (?, ?, ?)', [itemId, photo.key, photo.content]
        );
      }
    }
    return itemId;
  });
}
