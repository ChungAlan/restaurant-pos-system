import { randomUUID } from 'node:crypto';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import sharp from 'sharp';
import { linkGroups, readGroups } from './modifiers.js';
import { isStation, OrderError, transaction, validMoney } from './orders.js';

/**
 * 組合菜單分類、規格和餐點，顧客端另計食材可供份數。
 * @param admin 是否包含下架品項及後台維護資訊
 */
export function readMenu(admin = false) {
  return transaction(/* 以一致快照取得完整菜單 */ async connection => {
    // 按顯示順序排列的菜單分類。
    const [categories] = await connection.query<RowDataPacket[]>(
      'SELECT id, name, sort_order FROM categories ORDER BY sort_order, id'
    );
    // 後台餐點或顧客可見的供應中品項。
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
    // 規格內容與各餐點綁定的群組編號。
    const { groups, byItem } = await readGroups(connection, items.map(/* 指定需要讀取規格的品項 */ item => item.id), admin ? 'admin' : 'menu');
    return {
      categories,
      groups,
      items: items.map(/* 取餐點庫存和配方可供數的較小值 */ ({ capacity, ...item }) => ({
        ...item, stock: capacity == null ? item.stock : Math.min(item.stock ?? Infinity, Number(capacity)),
        price: Number(item.price), tags: item.tags ?? [], groupIds: byItem.get(item.id) ?? [],
      })),
    };
  }, 'read');
}

/**
 * 驗證圖片類型和大小，校正方向並統一輸出 WebP。
 * @param value 上傳的圖片資料網址，空值表示未提供圖片內容
 */
async function normalizePhoto(value: unknown) {
  if (value === null || value === undefined) {
    return value;
  }
  // 限定支援格式後取出的圖片類型與編碼內容。
  const match = typeof value === 'string' && /^data:image\/(jpeg|png|webp);base64,([a-zA-Z0-9+/]+={0,2})$/.exec(value);
  if (!match) {
    throw new OrderError(400, '請選擇 JPG、PNG 或 WebP 圖片');
  }
  const bytes = Buffer.from(match[2]!, 'base64'); // 解碼後用來核對檔案大小的原始資料。
  if (bytes.length > 5 * 1024 * 1024) {
    throw new OrderError(400, '照片大小請控制在 5 MB 以內');
  }
  try {
    const image = sharp(bytes, { limitInputPixels: 25_000_000 }); // 限制輸入像素數的圖片處理器。
    const meta = await image.metadata(); // 由實際內容辨識出的圖片格式與尺寸。
    if (meta.format !== match[1] || (meta.pages ?? 1) !== 1) {
      throw new Error('Invalid photo');
    }
    // 保留長寬比、不放大原圖的 WebP 內容。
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

/**
 * 檢查限量庫存是否符合資料庫整數範圍。
 * @param stock 非負整數份數或不限量的 null
 */
function stockValid(stock: unknown) {
  return stock === null || (typeof stock === 'number' && Number.isInteger(stock) && stock >= 0 && stock <= 2_147_483_647);
}

/**
 * 驗證可修改的菜單欄位並排除未送出的值。
 * @param body 新增或修改表單
 * @param creating 新增時需檢查必填欄位
 */
function parseFields(body: MenuInput, creating: boolean) {
  const fields: Record<string, string | number | null> = {}; // 只含已通過檢查且允許寫入的資料庫欄位。
  // 從請求取出的基本餐點資訊。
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
        tags.some(/* 檢查各個標籤的內容和長度 */ tag => typeof tag !== 'string' || !tag.trim() || tag.trim().length > 16)) {
      throw new OrderError(400, '最多 8 個標籤，每個標籤限 1 到 16 字');
    }
    fields.tags = JSON.stringify([...new Set(tags.map(/* 去除每個標籤兩端空白 */ tag => tag.trim()))]);
  }
  return fields;
}

/**
 * 在同一交易內維護餐點、照片和規格連結。
 * @param body 管理頁送出的餐點資料
 * @param id 編輯對象的編號，省略時新增
 */
export async function saveMenuItem(body: MenuInput, id?: number) {
  const fields = parseFields(body, id === undefined); // 依新增或編輯情境驗證過的欄位。
  // 在進入交易前完成解碼及轉檔，避免影像處理佔用點餐鎖。
  const photo = await normalizePhoto(body.photo); // 在取得資料庫鎖之前完成轉檔的照片。
  if (photo !== undefined) {
    fields.image_url = photo ? '/api/menu/photos/' + photo.key : null;
  }
  if (Object.keys(fields).length === 0 && body.groupIds === undefined) {
    throw new OrderError(400, '沒有要更新的欄位');
  }
  return transaction(/* 核對分類和編輯版本後才寫入資料 */ async connection => {
    if (body.categoryId !== undefined) {
      // 確認餐點所屬分類存在的查詢結果。
      const [cats] = await connection.query<RowDataPacket[]>(
        'SELECT id FROM categories WHERE id = ? FOR SHARE', [body.categoryId]
      );
      if (!cats.length) {
        throw new OrderError(409, '此分類已刪除，請重新選擇');
      }
    }
    let itemId = id;
    if (itemId === undefined) {
      // 新餐點的編號來源。
      const [created] = await connection.query<ResultSetHeader>('INSERT INTO menu_items SET ?', [fields]);
      itemId = created.insertId;
    } else {
      // 鎖定後讀取的餐點版本與現有庫存。
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT stock, revision FROM menu_items WHERE id = ? FOR UPDATE', [itemId]
      );
      const current = rows[0]; // 核對庫存及編輯衝突的基準。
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
