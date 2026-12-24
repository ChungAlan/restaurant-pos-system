import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const template = await readFile(new URL('../.env.example', import.meta.url), 'utf8');
const config = template.replace(/^POS_(?:MYSQL_ROOT_PASSWORD|DB_PASSWORD|JWT_SECRET)=$/gm,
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
