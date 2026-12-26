import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';

const dist = new URL('../dist/', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('.vite/manifest.json', dist), 'utf8'));
const chunks = Object.values(manifest).filter(chunk => chunk.file.endsWith('.js'));
const sizes = new Map(chunks.map(({ file }) => {
  const data = readFileSync(new URL(file, dist));
  return [file, { bytes: data.length, gzip: gzipSync(data).length }];
}));

// 只跟隨靜態相依檔。相同檔案跨入口只算一次，包含首頁預載的框架。
function measure(...entries) {
  const files = new Set();
  function visit(key) {
    const { file, imports = [] } = manifest[key];
    if (files.has(file)) {
      return;
    }
    files.add(file);
    imports.forEach(visit);
  }
  visit('index.html');
  for (const entry of entries) {
    const chunk = chunks.find(item => item.name === entry);
    assert.ok(chunk?.isDynamicEntry, entry + ' 應維持動態載入');
    visit(chunk.src);
  }
  const total = { bytes: 0, gzip: 0 };
  for (const file of files) {
    const size = sizes.get(file);
    total.bytes += size.bytes;
    total.gzip += size.gzip;
  }
  return total;
}

test('每個 JavaScript 檔案維持在 500 kB 內', () => {
  for (const [file, size] of sizes) {
    assert.ok(size.bytes <= 500_000, file + ' 超過 500 kB');
  }
});

test('首頁、登入、角色頁面和報表圖形分開載入', () => {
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
  for (const [label, entries] of Object.entries(routes)) {
    const { bytes, gzip } = measure(...entries);
    console.log(label, (bytes / 1000).toFixed(2), 'kB / gzip', (gzip / 1000).toFixed(2), 'kB');
    if (!entries.includes('SalesChart')) {
      const limit = entries.length ? 450_000 : 300_000;
      assert.ok(bytes <= limit, label + ' 的 JS 超過 ' + limit / 1000 + ' kB');
    }
  }
});
