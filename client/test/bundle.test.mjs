import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';

const dist = new URL('../dist/', import.meta.url); // 前端建置輸出目錄。
// 來源入口與輸出檔的對照表。
const manifest = JSON.parse(readFileSync(new URL('.vite/manifest.json', dist), 'utf8'));
// 要計算載入成本的腳本。
const chunks = Object.values(manifest).filter(/* 排除樣式表和圖片 */ chunk => chunk.file.endsWith('.js'));
// 各腳本壓縮前後的位元組數。
const sizes = new Map(chunks.map(/* 讀取實際輸出檔計算大小 */ ({ file }) => {
  const data = readFileSync(new URL(file, dist)); // 用來量測實際大小的檔案內容。
  return [file, { bytes: data.length, gzip: gzipSync(data).length }];
}));

/**
 * 累計首頁和指定分頁共用的原始與壓縮大小。
 * 只跟隨靜態相依檔。相同檔案跨入口只算一次，包含首頁預載的框架。
 * @param entries 要一起計入的動態入口名稱
 */
function measure(...entries) {
  const files = new Set(); // 跨入口去重後的檔名。
  /**
   * 沿建置清單遞迴收集尚未造訪的靜態依賴。
   * @param key Vite 清單中的來源鍵
   */
  function visit(key) {
    const { file, imports = [] } = manifest[key]; // 輸出路徑及必須一併下載的靜態依賴。
    if (files.has(file)) {
      return;
    }
    files.add(file);
    imports.forEach(visit);
  }
  visit('index.html');
  // 逐一加入要量測的分頁入口。
  for (const entry of entries) {
    // 核對是否仍為動態載入的區塊。
    const chunk = chunks.find(/* 以建置名稱找入口 */ item => item.name === entry);
    assert.ok(chunk?.isDynamicEntry, entry + ' 應維持動態載入');
    visit(chunk.src);
  }
  const total = { bytes: 0, gzip: 0 }; // 原始及 gzip 壓縮後的累計大小。
  // 每份共用程式碼只計算一次。
  for (const file of files) {
    const size = sizes.get(file); // 這份腳本的兩種大小。
    total.bytes += size.bytes;
    total.gzip += size.gzip;
  }
  return total;
}

// 避免單一區塊超出建置預算。
test('每個 JavaScript 檔案維持在 500 kB 內', () => {
  // 逐檔核對大小上限。
  for (const [file, size] of sizes) {
    assert.ok(size.bytes <= 500_000, file + ' 超過 500 kB');
  }
});

// 檢查各角色的初次載入成本。
test('首頁、登入、角色頁面和報表圖形分開載入', () => {
  // 各角色進入工作台需要的動態入口組合。
  const routes = {
    '首頁': [],
    '顧客': ['CustomerOrderPage'],
    '登入': ['StaffGate'],
    '廚房': ['StaffGate', 'KitchenKdsPage'],
    '外場': ['StaffGate', 'PosCashierPage'],
    '三端展示外框': ['StaffGate', 'LiveSplitDemoPage'],
    '後台（無交易）': ['StaffGate', 'AdminDashboardPage'],
    '菜單管理': ['StaffGate', 'AdminDashboardPage', 'MenuManager'],
    '食材與配方': ['StaffGate', 'AdminDashboardPage', 'InventoryPanel'],
    '員工與紀錄': ['StaffGate', 'AdminDashboardPage', 'StaffPanel'],
    '進階分析': ['StaffGate', 'AdminDashboardPage', 'OperationsPanel'],
    '收據與交班': ['StaffGate', 'PosCashierPage', 'FinancePanel'],
    '後台（含圖表）': ['StaffGate', 'AdminDashboardPage', 'SalesChart'],
  };
  // 以頁面名稱標示超出預算的位置。
  for (const [label, entries] of Object.entries(routes)) {
    const { bytes, gzip } = measure(...entries); // 這個情境真正會載入的腳本總量。
    console.log(label, (bytes / 1000).toFixed(2), 'kB / gzip', (gzip / 1000).toFixed(2), 'kB');
    if (!entries.includes('SalesChart')) {
      const limit = entries.length ? 450_000 : 300_000; // 首頁和分頁使用不同的位元組上限。
      assert.ok(bytes <= limit, label + ' 的 JS 超過 ' + limit / 1000 + ' kB');
    }
  }
});
