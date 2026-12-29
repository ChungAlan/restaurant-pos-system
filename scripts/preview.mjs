import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url)); // 專案設定檔所在的根目錄。
const secrets = '.env.preview.local'; // 展示資料庫及伺服器專用設定檔名。
const staff = '.env.preview-staff.local'; // 展示員工密碼的獨立檔名。

/**
 * 首次啟動時建立隨機設定並保留既有檔案。
 * @param name 設定檔相對名稱
 * @param variables 需要產生隨機值的環境變數名稱
 */
async function createOnce(name, variables) {
  // 每行一個環境變數的隨機設定內容。
  const contents = variables.map(/* 每個變數各自產生隨機值 */ key => key + '=' + randomBytes(24).toString('base64url')).join('\n') + '\n';
  try {
    await writeFile(root + name, contents, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') {
      throw error;
    }
  }
}

/** 建立限定於展示專案與設定檔的 Compose 操作。 */
export function previewCompose() {
  // Shell 變數優先於 --env-file，先排除開發環境的同名設定以隔離展示站。
  const env = Object.fromEntries(Object.entries(process.env).filter(/* 排除可能蓋過展示設定的變數 */ ([key]) =>
    !/^(POS_|PREVIEW_|COMPOSE_)/i.test(key)));
  // 固定指定隔離專案、環境檔與覆寫設定。
  const args = [
    'compose', '-p', 'restaurant-pos-preview', '--env-file', secrets, '--env-file', staff,
    '-f', 'docker-compose.yml', '-f', 'compose.preview.yml',
  ];
  return /* 傳入操作命令並固定執行目錄 */ (...command) => execFileSync('docker', [...args, ...command], {
    cwd: root, encoding: 'utf8', env, windowsHide: true, timeout: 600_000,
  }).trim();
}

/** 取得隔離展示站的員工測試密碼。 */
export async function previewPasswords() {
  const vars = parseEnv(await readFile(root + staff, 'utf8')); // 解析後的員工登入設定。
  return { boss: vars.PREVIEW_BOSS, chef: vars.PREVIEW_CHEF, cashier: vars.PREVIEW_CASHIER };
}

/**
 * 從通道服務紀錄擷取臨時網址。
 * @param compose 展示環境專用的 Compose 函式
 */
export function previewUrl(compose) {
  const logs = compose('logs', '--no-color', 'tunnel'); // 用來查找對外入口的通道紀錄。
  return logs.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/g)?.at(-1);
}

/**
 * 啟動、查詢或停止展示環境，啟動後等候公開入口可用。
 * @param action 命令列指定的 up、status 或 down
 */
async function main(action) {
  if (!['up', 'status', 'down'].includes(action)) {
    throw new Error('用法為 node scripts/preview.mjs up、status 或 down');
  }
  if (action === 'up') {
    await createOnce(secrets, ['POS_MYSQL_ROOT_PASSWORD', 'POS_DB_PASSWORD', 'POS_JWT_SECRET']);
    await createOnce(staff, ['PREVIEW_BOSS', 'PREVIEW_CHEF', 'PREVIEW_CASHIER']);
  }
  const compose = previewCompose(); // 只管理展示堆疊的命令。
  if (action === 'down') {
    compose('down');
    console.log('已關閉展示網址及容器，保留展示資料。');
    return;
  }
  if (action === 'up') {
    compose('up', '--build', '-d', '--wait', '--wait-timeout', '180');
  }
  console.log(compose('ps', '--format', '{{.Service}} {{.State}} {{.Health}}'));
  const deadline = Date.now() + (action === 'up' ? 90_000 : 1); // 啟動時等待通道可用的最後時間。
  do {
    const url = previewUrl(compose); // 目前通道回報的公開網址。
    if (url) {
      try {
        // 由外部入口傳回的 API 健康狀態。
        const res = await fetch(url + '/api/health', { signal: AbortSignal.timeout(6000), redirect: 'error' });
        if (res.ok && (await res.json()).status === 'ok') {
          console.log('展示站已就緒', url);
          console.log('員工登入資料請在本機查看 ' + staff);
          return;
        }
      } catch {
        // 新網域可能還在等 DNS 生效。
      }
    }
    if (Date.now() < deadline) {
      await delay(2500);
    }
  } while (Date.now() < deadline);
  throw new Error('暫時無法驗證 HTTPS 網址，請檢查 tunnel 服務或用 down 關閉。');
}

if (import.meta.main) {
  await main(process.argv[2]);
}
