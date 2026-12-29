import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

// 初始化本機容器設定的範本。
const template = await readFile(new URL('../.env.example', import.meta.url), 'utf8');
// 已填入隨機密碼和簽章密鑰的設定內容。
const config = template.replace(/^POS_(?:MYSQL_ROOT_PASSWORD|DB_PASSWORD|JWT_SECRET)=$/gm,
  // 為每個機密欄位分別產生隨機值。
  key => key + randomBytes(32).toString('hex'));

try {
  await writeFile(new URL('../.env', import.meta.url), config, { flag: 'wx', mode: 0o600 });
  console.log('已建立 Compose 的 .env，請妥善保存。');
} catch (error) {
  if (error.code !== 'EEXIST') {
    throw error;
  }
  console.log('已有 .env，保留原本設定。');
}
