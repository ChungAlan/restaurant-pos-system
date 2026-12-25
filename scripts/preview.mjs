import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const secrets = '.env.preview.local';
const staff = '.env.preview-staff.local';

async function createOnce(name, variables) {
  const contents = variables.map(key => key + '=' + randomBytes(24).toString('base64url')).join('\n') + '\n';
  try {
    await writeFile(root + name, contents, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') {
      throw error;
    }
  }
}

export function previewCompose() {
  // 排除開發環境的變數。Compose 的 shell 變數優先於 --env-file。
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(POS_|PREVIEW_|COMPOSE_)/i.test(key)));
  const args = [
    'compose', '-p', 'restaurant-pos-preview', '--env-file', secrets, '--env-file', staff,
    '-f', 'docker-compose.yml', '-f', 'compose.preview.yml',
  ];
  return (...command) => execFileSync('docker', [...args, ...command], {
    cwd: root, encoding: 'utf8', env, windowsHide: true, timeout: 600_000,
  }).trim();
}

export async function previewPasswords() {
  const vars = parseEnv(await readFile(root + staff, 'utf8'));
  return { boss: vars.PREVIEW_BOSS, chef: vars.PREVIEW_CHEF, cashier: vars.PREVIEW_CASHIER };
}

export function previewUrl(compose) {
  const logs = compose('logs', '--no-color', 'tunnel');
  return logs.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/g)?.at(-1);
}

async function main(action) {
  if (!['up', 'status', 'down'].includes(action)) {
    throw new Error('用法為 node scripts/preview.mjs up、status 或 down');
  }
  if (action === 'up') {
    await createOnce(secrets, ['POS_MYSQL_ROOT_PASSWORD', 'POS_DB_PASSWORD', 'POS_JWT_SECRET']);
    await createOnce(staff, ['PREVIEW_BOSS', 'PREVIEW_CHEF', 'PREVIEW_CASHIER']);
  }
  const compose = previewCompose();
  if (action === 'down') {
    compose('down');
    console.log('已關閉展示網址及容器，保留展示資料。');
    return;
  }
  if (action === 'up') {
    compose('up', '--build', '-d', '--wait', '--wait-timeout', '180');
  }
  console.log(compose('ps', '--format', '{{.Service}} {{.State}} {{.Health}}'));
  const deadline = Date.now() + (action === 'up' ? 90_000 : 1);
  do {
    const url = previewUrl(compose);
    if (url) {
      try {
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
