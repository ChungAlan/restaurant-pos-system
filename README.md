# Restaurant POS & QR Ordering System

整合「顧客 QR Code 點餐、廚房內場 KDS、外場收銀 POS、老闆營運報表」的即時連動餐廳管理系統。

## 技術棧
- **Frontend**: React, TypeScript, Vite, Tailwind CSS, Recharts, Socket.IO Client
- **Backend**: Node.js, Express, TypeScript, Socket.IO, Sharp
- **Database & Infra**: MySQL 8.0, Nginx, Docker Compose

## 用 Docker Compose 啟動完整系統

在專案根目錄執行。此模式使用獨立的 `restaurant-pos-stack` 專案與資料卷，可以和下方的 Vite 開發環境同時使用。

第一次先建立本機環境設定。以下指令會為 MySQL 管理員、應用程式帳號與 JWT 分別產生隨機密鑰。已存在的 `.env` 會保留原樣。

```powershell
node scripts/init-compose-env.mjs
```

若只安裝了 Docker Desktop，可以在 PowerShell 改用以下指令產生同一份設定。

```powershell
docker run --rm --mount "type=bind,source=$($PWD.Path),target=/project" --workdir /project node:24-bookworm-slim node scripts/init-compose-env.mjs
```

設定完成後，用一行指令建置映像並啟動全部服務。Docker Compose 會等三個服務都健康才回報成功。

```powershell
docker compose up -d --build --wait
```

開啟 [容器版首頁](http://127.0.0.1:8080/) 或 [三端展示](http://127.0.0.1:8080/demo)。登入 [外場](http://127.0.0.1:8080/pos) 的 `cashier`，選桌後按「開啟點餐頁」。另兩個入口為 [廚房](http://127.0.0.1:8080/kitchen) 的 `chef` 和 [營運後台](http://127.0.0.1:8080/admin) 的 `boss`。本機示範密碼均為 `123456`。

| 啟動順序 | 服務 | 健康檢查 |
| --- | --- | --- |
| 1 | `mysql` 保留交易資料，只有 API 能透過資料庫網路連線 | 使用應用程式帳號連入指定資料庫並執行 `SELECT 1` |
| 2 | `api` 先升級資料表，再啟動編譯後的 Express 和 Socket.IO | [健康檢查](http://127.0.0.1:8080/api/health) 會讀取餐桌資料表，連線失敗回傳 503 |
| 3 | `web` 由 Nginx 提供 React 靜態檔案及分頁路由 | 同時檢查首頁及代理後的 API 健康狀態 |

只有 Nginx 對主機開放連接埠。它會保留原始 Host，將 `/api/` 和 `/socket.io/` 代理到 `api:4000`，支援 HTTP polling 和 WebSocket 升級。顧客、內場、外場及老闆都使用相同來源。[Nginx 設定](client/nginx.conf)與[服務設定](docker-compose.yml)可直接查看。

### 環境變數與資料保存

根目錄的 [範本](.env.example)用於完整容器版。`server/.env` 用於下方的本機開發模式。兩份實際設定均列入 Git 忽略清單，請保留與資料卷匹配的密碼。

| 根目錄變數 | 用途 |
| --- | --- |
| `POS_HTTP_PORT` | 預設 8080。更換後重新執行啟動指令 |
| `POS_DB_NAME`、`POS_DB_USER` | 預設資料庫 `restaurant_pos` 和專用帳號 `restaurant_app` |
| `POS_DB_PASSWORD`、`POS_MYSQL_ROOT_PASSWORD` | 兩組資料庫密碼。只有 MySQL 服務取得 root 密碼。已有資料卷時，修改環境檔不會同步修改資料庫帳號 |
| `POS_JWT_SECRET` | API 簽章用金鑰，換發後原有登入會失效 |
| `POS_NODE_ENV` | 預設 `development`，供本機 HTTP 體驗。前端仍使用 Vite 正式建置 |

本機版只綁定 `127.0.0.1`，手機無法直接掃碼連入。對外部署前需設定 HTTPS、正式員工帳號及 `POS_NODE_ENV=production`。正式模式會要求 Secure Cookie 並拒絕短密碼。只有明確提供三組不同的初始密碼時，才會在空資料庫建立展示帳號。

容器版啟動時只在空的展示資料庫建立基本帳號、桌位和菜單，不會匯入歷史訂單。停止並移除容器後，具名資料卷 `restaurant-pos-stack_mysql_data` 仍會保留。避免對有需要保留的交易資料執行帶 `--volumes` 的刪除指令。

```powershell
docker compose ps
docker compose logs --tail 50 api web
docker compose down
```

## 用臨時 HTTPS 網址展示手機點餐

使用 Node.js 24、Docker Compose 2.24.4 以上及能連到網際網路的 Docker 主機。先確認可以公開展示站，再從專案根目錄啟動。

```powershell
node scripts/preview.mjs up
```

[啟動程式](scripts/preview.mjs) 以 [Compose 展示設定](compose.preview.yml) 建立獨立的 `restaurant-pos-preview` 專案，再透過 [Cloudflare Quick Tunnel](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) 對外提供 HTTPS 網址。任何知道網址的人都可以開啟首頁和公開菜單。請只使用展示資料，勿輸入真實客戶資訊。

- 前後端與 MySQL 在本機 Docker 執行。請保持電腦開機、連網並避免休眠。隧道停止後網址失效，重新建立時會換網址。
- 只有隧道服務可以對外連線。Nginx、API 與 MySQL 使用內部網路，沒有發佈主機連接埠。原本的開發資料庫和 8080 展示環境均保留。
- `.env.preview-staff.local` 內的 `PREVIEW_CASHIER`、`PREVIEW_CHEF`、`PREVIEW_BOSS` 分別是 `cashier`、`chef`、`boss` 的密碼。首次啟動時隨機產生，資料庫只存 bcrypt 雜湊。請保留此檔和 `.env.preview.local`，兩者均已排除於 Git。修改檔案不會重設資料庫內既有密碼。
- 從同一個 HTTPS 網址進入 `/pos`、`/kitchen`、`/admin` 或 `/demo`。在收銀台選桌並按「顯示點餐碼」。換網址或清桌後，請重新取得圖碼。

查看網址及服務狀態，或在展示結束後關閉外部存取。關閉會保留展示站資料卷。

```powershell
node scripts/preview.mjs status
node scripts/preview.mjs down
```

### 首次公開驗收

在**尚無訂單的獨立展示站**可手動執行 `npm --prefix client run test:preview`。請先安裝前端套件及 Playwright 瀏覽器。此操作會新增測試紅茶、夏日特調分類、兩個客製群組、限定奶茶、五筆合計 788 元的有效結帳訂單（含一筆全額折抵）、五筆取消單、一筆全額退款、停用的測試員工及薯條食材配方，並驗證 HTTPS 導向、WSS、登入 Cookie、掃碼、送餐、結帳、報表、CSV 和清桌。已有訂單時測試會停止，以免重複入帳。一般 CI 只測試隔離容器，不開啟公開隧道。

## 本機開發

以下以 Node.js 24、npm、Docker Compose v2 和 PowerShell 為例。先啟動 Docker，所有指令都從專案根目錄執行。

### 1. 首次安裝

```powershell
npm --prefix server ci
npm --prefix client ci
if (-not (Test-Path -LiteralPath server/.env)) {
  Copy-Item -LiteralPath server/.env.example -Destination server/.env
  node -e "const fs = require('node:fs'), key = require('node:crypto').randomBytes(32).toString('hex'), path = 'server/.env'; fs.writeFileSync(path, fs.readFileSync(path, 'utf8').replace(/^JWT_SECRET=$/m, 'JWT_SECRET=' + key))"
}
```

首次安裝會在本機產生獨立的 `JWT_SECRET`。請勿提交 `server/.env`。開發環境未設定金鑰或沿用舊版範例值時，API 會使用暫時金鑰，重啟後須重新登入。

### 2. 啟動資料庫

```powershell
docker compose --env-file server/.env -f compose.dev.yml up -d --wait mysql
```

這個指令沿用原本的 `restaurant-pos-system_mysql_data` 開發資料卷與 3306 連接埠。第一次使用空資料卷時，MySQL 會依序執行 [init.sql](server/sql/init.sql) 和 [seed.sql](server/sql/seed.sql)，建立系統資料表、3 個員工帳號、4 張餐桌、3 個分類、6 道餐點及 4 個客製群組。歷史訂單 `demo_history.sql` 不會自動匯入。

**若已有舊資料卷**，Docker 會沿用原資料。更新程式後，先確認 `server/.env` 指向正確的資料庫，再於啟動 API 前執行一次結構更新。

```powershell
npm --prefix server run db:migrate
```

`db:migrate` 可重複執行，會補建員工登入紀錄表、送單識別碼、扣庫存紀錄與唯一索引。若同一張訂單已有多筆付款，程式會停止並提示核對帳務，不會刪除交易。需要一併補齊初始資料時，可執行 `npm --prefix server run db:init`，它會先更新結構，再執行 `seed.sql`。兩個指令都不需要刪除資料卷。

升級會將舊版示範帳號尚未設定的密碼欄位轉成 bcrypt 雜湊，並替仍用舊版固定連結的空桌產生隨機桌次。已設定的密碼、用餐中的桌次、歷史訂單與付款保持原樣。升級後請重新登入，從外場工作台取得最新的點餐連結。

### 3. 啟動前後端

開兩個終端機，分別執行後端與前端指令。

```powershell
npm --prefix server run dev
```

```powershell
npm --prefix client run dev
```

開啟 [首頁](http://localhost:5173/) 或 [三端展示](http://localhost:5173/demo)。[API 健康檢查](http://localhost:4000/api/health) 應回傳 `status: ok`，再開啟 [透過前端代理取得的菜單](http://localhost:5173/api/menu)，確認 API 能讀取 MySQL。

前端預設將 `/api` 與 `/socket.io` 轉送到 `http://localhost:4000`。若更改後端的 `PORT`，請在啟動前端的終端機設定對應的 `$env:API_TARGET`，例如 `$env:API_TARGET = 'http://localhost:4100'`。

## 建置與本機預覽

```powershell
npm --prefix server run lint
npm --prefix server run typecheck
npm --prefix server run build
npm --prefix client run lint -- --max-warnings 0
npm --prefix client run build
```

保持資料庫運行，先停止同一連接埠上的開發伺服器。分別在兩個終端機執行 `npm --prefix server start` 和 `npm --prefix client run preview`。後端執行 `server/dist/index.js`，前端預覽 `client/dist`，預設網址為 [http://localhost:4173](http://localhost:4173/)。

### 前端載入與效能檢查

[路由](client/src/App.tsx)使用 React.lazy 分開載入顧客點餐、廚房、收銀、後台與三端展示。員工通過登入驗證才載入相應工作台。React 和路由套件共用可快取的檔案，跨頁共用的圖示由 [Vite](client/vite.config.ts) 合併。三端展示包含三個 iframe，各自載入對應的頁面。

後台只在所選期間有交易時載入 [Recharts 圖表](client/src/pages/admin/SalesChart.tsx)。等待圖表時仍能查閱營收、展開明細及匯出 CSV。若部署後舊檔案已失效，畫面會提供重新載入按鈕，保留原本的網址和桌次參數。

```powershell
npm --prefix client run test:bundle
```

這個指令會建置前端，依 Vite manifest 加總各頁未快取時需要的 JavaScript，包含預載框架和共用檔案。同一檔案只算一次，另列逐檔 gzip 後的合計。專案的回歸檢查限制每個 JS 檔案最多 500 kB、首頁合計最多 300 kB、各頁載入圖表前最多 450 kB。展示外框與各 iframe 分開計算。以上數字不含 CSS、API 回應或網路延遲。

## 登入與權限

本機示範帳號的初始密碼為 `123456`。每個帳號只可使用自己的工作台。首頁不會公開所有餐桌的點餐連結。

### 顧客用手機掃碼

1. 外場從手機可連線的 HTTPS 網址登入 `/pos`，選擇桌位並按「顯示點餐碼」。在本機 `localhost` 或 `127.0.0.1` 示範時，請用「開啟點餐頁」。
2. 請顧客用相機掃描畫面上的 QR Code，確認桌號後送單。圖碼由收銀台直接產生，內含此次用餐的憑證，請只出示給同桌顧客。
3. 結帳後收銀台會隱藏點餐碼。完成清桌後，舊碼失效，請重新出示新碼。這種圖碼不適合印成永久桌貼。

瀏覽器測試會擷取畫面上的 QR Code，從像素解碼並用行動版視窗開啟，再檢查清桌前後的連結。實體手機的相機辨識與網路連線需要另外驗收。

### 角色與權限

| 身分 | 入口 | 示範帳號 | 允許的操作 |
| --- | --- | --- | --- |
| 顧客 | 桌上 QR Code | 免員工登入 | 查看菜單、客製點餐、同桌加點、查進度及呼叫服務員 |
| 廚房 | [廚房看板](http://localhost:5173/kitchen) | `chef` | 分站接單、逐項製作、彙總備餐及標記售完 |
| 外場 | [收銀工作台](http://localhost:5173/pos) | `cashier` | 開桌、移併桌、處理待辦、逐項送餐、分帳、退款、交班與清桌 |
| 老闆 | [營運後台](http://localhost:5173/admin) | `boss` | 管理菜單、食材、配方及員工，查閱操作紀錄、營運分析和 CSV |

### 面試展示

1. 在 [三端展示](http://localhost:5173/demo) 登入 `cashier`，再於中間的廚房畫面登入 `chef`。同一個瀏覽器可同時保留各角色的登入。
2. 左側顧客送單，中間廚房依序按「開始製作」與「製作完成」，右側外場按「確認送餐」，輸入實收金額後結帳。收據會顯示實際登入的收銀員。
3. 清桌後點「重新掃碼」取得新的顧客頁。連續換桌或掃碼時，展示頁會取消前一次查詢，只採用最新的桌次憑證。
4. 開啟老闆後台登入 `boss`，在「收銀人員紀錄」核對各收銀員的已結帳訂單數和營收。CSV 會列出每筆收銀帳號與姓名。升級前沒有記錄收銀員的付款會標為「未記錄」。
5. 各工作台分別登出。若使用共用電腦，離開前請確認所有已開啟角色都已登出。

### API 與即時連線

- 瀏覽器登入使用 `POST /api/auth/login`，同源請求帶入 `X-Staff-Role` 選擇工作台。伺服器核對職務後設定分角色的 HttpOnly、SameSite=Strict Cookie。後續操作帶入 `X-Staff-Session` 核對原登入，避免換班後舊頁面以新同事身分收款。Cookie 屬性可參考 [OWASP 工作階段管理指引](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)。
- API 工具可用 JSON 傳入 `username`、`password` 登入，省略工作台標頭以取得 Bearer token。以 `Authorization: Bearer <token>` 呼叫受保護的 API。`GET /api/auth/me` 查看目前登入，`POST /api/auth/logout` 撤銷當次登入。未登入或憑證失效回傳 401，職務不符回傳 403。
- 員工登入有效期為 8 小時。API 與 [Socket.IO 連線中介層](https://socket.io/docs/v4/middlewares/) 都會檢查 JWT、登入紀錄、帳號啟用狀態和職務。廚房可訂閱 `kitchen` 或單一工作站 `kitchen:HOT`、`kitchen:FRY`、`kitchen:DRINK`，切換時會離開舊站。收銀只可加入 `pos`。顧客須以桌號及桌次識別碼驗證，只能訂閱該次用餐。登出會關閉當次登入的即時連線，作法可參考 [OWASP WebSocket 指引](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html)。
- 新付款的 `payments.cashier_id` 取自伺服器驗證過的收銀員。同桌合併結帳時每筆付款都會記錄同一人，客戶端提供的收銀員欄位不會被採用。

本專案預設供本機展示。正式環境請設定 `NODE_ENV=production`、獨立的隨機 `JWT_SECRET`（至少 32 字元），透過 HTTPS 同源代理並保留原始 Host。正式模式會啟用 Secure Cookie、拒絕舊版範例金鑰和短於 8 字元的密碼。部署前請更換示範帳號的密碼或停用這些帳號，並更換資料庫預設密碼。

## 菜單管理與餐點客製化

老闆登入 `/admin` 選「菜單與庫存」。[菜單編輯器](client/src/pages/admin/MenuManager.tsx)會在首次切換時載入。各項設定存檔後會通知點餐端更新菜單。

1. **分類管理**可新增、改名或調整順序，數字較小者在前。刪除前須先移走包含已停售在內的所有餐點。
2. **客製群組**可建立甜度、熟度或加料等共用規則。例如甜度的最少和最多都設為 1，顧客就必須選一種甜度。加料設成最少 0、最多 2，顧客可自由選擇最多兩種配料。每個選項可設加價和供應狀態。菜單起價包含仍可供應的最便宜必選組合。若供應中的選項不足以滿足最低選擇數，顧客暫時不能點購該餐點。
3. **餐點管理**可編修名稱、分類、廚房工作站、簡介、標籤、照片、價格和限量庫存，勾選群組後儲存即可套用。搜尋支援名稱、簡介和標籤，也能依分類或供應狀態篩選。停售會從顧客菜單隱藏，重新上架後恢復。不同規格共用該餐點的限量庫存，加料由供應開關控制。
4. **手機點餐**可搜尋、篩選標籤，點餐點名稱查看詳細資料並填寫單品備註。規格和備註相同的品項會合併計量，不同內容會分行。購物車可回頭編輯每一行，送出前還能加上整筆訂單備註。已點紀錄顯示本桌未結帳小計，排除已取消訂單。

新建的示範資料庫可直接試點「鮮奶冬瓜檸檬」，選微糖、少冰和珍珠，兩杯合計 **(85 + 10) × 2 = 190 元**。也可試點「經典日式唐揚雞定食」加小菜。既有資料庫升級會保留原菜單與歷史訂單，並補上工作站。Docker Compose 重建時會自動升級，本機開發請在更新後執行 `npm --prefix server ci` 和 `npm --prefix server run db:migrate`。

若要在保留原本 8080 環境的同時試用新範例，先完成上方的本機 Compose 設定，然後在 PowerShell 執行以下指令。這份展示版使用獨立資料卷，入口為 [8090 三端展示](http://127.0.0.1:8090/demo) 和 [8090 後台](http://127.0.0.1:8090/admin)。

```powershell
$previousPort = $env:POS_HTTP_PORT
try {
  $env:POS_HTTP_PORT = '8090'
  docker compose --project-name restaurant-pos-menu up -d --build --wait
} finally {
  $env:POS_HTTP_PORT = $previousPort
}
```

展示結束可使用 `docker compose --project-name restaurant-pos-menu stop` 停止該組服務，使用 `docker compose --project-name restaurant-pos-menu start` 重新啟動。

### 資料保存與計價

- `/api/admin/categories`、`/api/admin/groups` 與 `/api/admin/menu` 限老闆操作。`GET /api/menu` 只回傳上架餐點與套用的群組。單一餐點最多綁定 12 個群組，每個群組最多 24 個選項。共用群組修改時會檢查版本，使用中的群組需先從所有餐點解除套用才能刪除。
- 照片接受 5 MB、2500 萬像素以內的 JPG、PNG、WebP 靜態圖片。伺服器使用 Sharp 解碼、校正方向、移除中繼資料、縮至長邊最多 960 px 並轉成 WebP。影像存在 MySQL `menu_photos`，菜單僅傳送網址，更新照片會更換網址。
- `POST /api/orders` 的每個 `items[]` 送出 `menuItemId`、`quantity`、`choiceIds`、單品 `note` 及含加價的 `expectedUnitPrice`。後端鎖定餐點和適用群組，依資料庫重新計算每份單價。選項重複、跨餐點、已停售、未達選擇數或價格不符時，整筆交易回滾。重試同一筆送單時，互換選項順序不會重複扣庫存，修改單品備註則視為不同內容。
- `order_items` 保存原價、含加價單價、當時的群組與選項名稱、每項加價及單品備註。內場、外場、收據和顧客紀錄都讀取同一份快照。之後調價不會改動已點餐點。

## 廚房分站與備餐

老闆在「菜單與庫存 → 餐點管理」設定工作站。可在不同裝置登入廚房，也可以同一個帳號開多個分頁。每個分頁各自訂閱一站，重新整理時沿用網址的選擇。

| 8090 展示入口 | 示範餐點 |
| --- | --- |
| [全部工作站](http://127.0.0.1:8090/kitchen) | 跨站訂單、全廚房備餐量 |
| [熱台](http://127.0.0.1:8090/kitchen?station=HOT) | 牛排丼、義大利麵 |
| [炸台](http://127.0.0.1:8090/kitchen?station=FRY) | 唐揚雞定食、薯條 |
| [飲料站](http://127.0.0.1:8090/kitchen?station=DRINK) | 美式咖啡、冬瓜檸檬 |

1. **訂單看板**依明細進度分欄，同一張單可以同時出現在不同欄位。每次操作以一行餐點的全部份數為單位。僅在「全部」、未搜尋且整單進度一致時提供整單按鈕。餐點下單後保留當時的工作站，老闆改站只影響新單。
2. **計時**從送單起算，未完成餐點等滿 10 分鐘時標紅。開工與完成時間由資料庫記錄，可查看製作耗時與備妥後等待時間。舊單缺少的時間保留空值。
3. **備餐彙總**列出待做、製作中及各桌份數。工作站、品項、規格、單品或整單備註不同時分開計算。完成或取消的明細會移出彙總。
4. **售完控管**只列出老闆上架的品項。廚房標記售完時，顧客菜單及購物車同步停止接受該餐點，既有訂單仍可製作。恢復供應只解除廚房標記，庫存為零時仍無法點餐。

舊資料庫首次升級時，飲品分類分配到飲料站，示範唐揚雞定食及松露薯條分配到炸台，其餘先歸熱台。舊訂單以升級時的餐點工作站補值。若自訂過菜單，請在後台核對分站。

| 廚房 API | 用法 |
| --- | --- |
| `GET /api/orders/active?station=FRY` | 略過 `station` 取得全部，指定時只回傳該站明細。整單狀態仍依所有站的進度決定。 |
| `PATCH /api/orders/:id/items/:itemId/status` | 傳入明細的 `expectedStatus` 和下一個 `status`。同一明細重複開工會回傳 409。 |
| `PATCH /api/kitchen/menu/:id/availability` | 只接受 `soldOut` 布林值及 `expectedRevision` 品項版本。與老闆編輯同時操作時，過期版本回傳 409。 |

## 外場待辦與桌邊服務

1. 收銀員選擇桌位、輸入用餐人數並開桌。最多可登記該桌座位數。掃碼直接下第一筆單也會自動開桌，外場可在待辦補登人數。每個桌次只記錄一次人數。
2. 用餐中可在手機按「呼叫服務員」，選加水、餐具、其他協助或結帳。按下即送出，同桌同類需求一次只保留一件待處理。外場接手前可以撤回，接手後由外場標記完成。帳務仍由收銀員核對收款。
3. 外場待辦可篩選呼叫、送餐、桌務，等候五分鐘會標紅。每個待送品項包含數量與客製備註。按「送達」會送出一整行的份數。全單都備齊時可按「確認送餐」一次送完剩下的餐點。
4. 任何一項已送達就不能取消整單。全部送達才可結帳，結帳自動結束待處理呼叫。清桌會更換桌次識別碼並中斷舊手機連線，新客人看不到前一桌紀錄。

[外場整合測試](server/test/service.test.mjs)可用 `npm --prefix server run test:service` 單獨執行，包含兩台收銀機同時開桌、舊人數覆寫、呼叫重送、跨桌隔離、重複送餐和結帳檢查。

## 多人點餐與移併桌

- 同桌可用多支手機掃碼，各自保留購物車。送出前可填點餐人或座位，稱呼會顯示給同桌、廚房和外場。「只看我的」依此瀏覽器分頁本次成功送出的訂單識別碼篩選，金額仍顯示全桌未結小計。
- 外場在用餐中桌位展開「移桌與併桌」，選空桌移桌或選用餐中的桌位併桌。兩桌人數或未結訂單改變時需重新確認。目標桌需容納全員，未知人數須補登。
- 移動後原桌釋出，目標桌沿用較早的開桌時間並集中所有訂單與呼叫。兩桌舊碼都會失效，請讓所有人重新掃描新碼。未送出購物車不跨桌次搬移。新桌次可查看合併紀錄，個人篩選從重新掃碼後開始。
- [移併桌測試](server/test/tables.test.mjs)涵蓋同桌多人、重複操作、權限、座位上限、換碼和金額核對。

## 點餐與結帳規則

本專案採用餐後整桌付款。每次加點都建立一張新訂單，同一桌次可以合併結帳。

| 操作 | 狀態變化 | 庫存與帳務 |
| --- | --- | --- |
| 顧客送單 | 建立 `PENDING` | 依送單當下的資料庫售價記錄明細。限量餐點扣庫存，任一品項售罄、停售或改價時整單不成立。 |
| 廚房接單、完成製作 | `PENDING → PREPARING → READY` | 第一項開工時整單進入製作中，單一品項備妥即可由外場送餐，不必等待其他工作站。 |
| 外場取消整單 | `PENDING` 或 `PREPARING` 轉為 `CANCELLED` | 只回補未開工明細已扣的限量庫存，已開工或備妥的份數視為耗用。取消單保留在顧客紀錄，不計入帳單。 |
| 確認送餐 | `READY → SERVED` | 全桌未結訂單都已上菜後才能收款。 |
| 外場合併結帳 | `SERVED → PAID` | 每張訂單只記一次付款，明細保留 `SERVED`。現金找零只記在第一筆付款，桌況改為待清潔。 |
| 清桌 | 桌況改為 `AVAILABLE` | 確認沒有未付款訂單，換發新桌次識別碼，舊點餐連結立即失效。全桌訂單都取消時可直接清桌，也能留在原桌次重新點餐。 |

舊版訂單沒有記錄當時是否扣庫存，取消舊版待接單時依餐點目前是否限量判斷。信用卡和 LINE Pay 只記錄付款方式與金額，尚未串接外部金流。

### 多人操作與重試

- 送單帶入同桌次唯一的 `requestId` 和每項的 `expectedUnitPrice`。逾時重試沿用同一識別碼與內容，伺服器回傳原單。主動加點使用新識別碼。
- 同桌操作先鎖定桌位，再核對桌次、訂單及餐點。狀態更新帶入 `expectedStatus`，逐項製作及取消時必填。收銀取消另外傳入 `expectedPendingIds` 比對未開工明細，避免確認期間發生新的接單。老闆調整庫存需帶入原值 `expectedStock`，不限量傳 `null`。
- 收銀端送出 `sessionToken`、`orderIds`、`expectedTotal`、`method`、`amountPaid`。伺服器以分為單位比對最新帳單，現金不得少收，非現金須等於應付金額。清桌也必須帶入 `sessionToken`。
- 若操作期間有人加點、結帳、改價或變更庫存，資料衝突會回傳 HTTP 409。請重新核對最新畫面。Socket.IO 在交易成功後通知各端，重連時重新讀取目前狀態。

## 食材、配方與庫存異動

1. 老闆進入「食材與配方」，建立食材時選好最小計量單位（例如 g、ml、顆），填寫整數存量、安全存量與每單位成本。存量低於或等於安全存量會標示「需補貨」。盤點時填入新的總量和原因，並保留異動紀錄。
2. 選餐點、輸入每份需要的食材數量並儲存。用量填零可移除該原料。顧客可購買份數同時受食材、餐點限量及廚房供應狀態約束。配方套用在基本餐點，客製選項不額外扣料。
3. 下單與扣料在同一個交易完成。不同餐點共用食材時會先合計需求，任何一項不足皆整單退回。未開工取消時以當時扣料明細回補，改配方、調成本不影響舊單。已製作或退款的餐點保留耗用。異動紀錄列出最近 60 筆。

## 員工與紀錄

老闆在「員工與紀錄」新增員工、調整職務、停用或重新啟用帳號，或設定至少八字的新密碼。系統會撤銷受異動員工的所有登入，包含即時連線。管理員不能異動自己，收銀員須先交班才能調職或停用。

可搜尋最近 100 筆員工異動、取消訂單、開班、交班、收款與退款紀錄，核對操作時間、帳號、對象與內容。紀錄隨業務交易共同提交，不寫入密碼或登入憑證。

## 分帳、交班與收據

- 外場可在「交班與收據」以備用金開班。選桌結帳時能整桌折抵、均分或指定各筆金額，支援現金、刷卡和 LINE Pay。整桌收足才一次入帳。折抵及付款會按分攤結果記入訂單，尾差以分為單位處理。
- 同一收銀員可重印最近 30 張收據，在原班次內填原因整張退款。退款不回補已製作食材，不重新開桌。此專案只記錄收付款，沒有串接實際金流。
- 交班核對應有現金（備用金加上未退款的實收現金扣找零），填入實際盤點金額並記錄差異。未開班仍可結帳，這些收據不計入班次，僅能在無開班時由原收銀員退款。
- 同一收銀帳號的裝置會同步開班、收款、退款和交班。若盤點期間應有現金改變，畫面會清空舊金額並提示重新盤點。若通知還沒送達就提交，後端仍會核對盤點時的應有現金，拒絕過期資料。帳務讀取失敗時，請先按「重新讀取帳務」再操作。

## 營運報表與對帳

老闆後台的數字、圖表與 CSV 都以台灣時間（UTC+8）的付款時間為準。近 7 天包含今天及往前 6 天，近 30 天和近 90 天同理。起始日從 00:00:00 算起，截止到畫面顯示的查詢時間。跨日訂單歸在結帳日。日期與時段沒有付款時以零補齊，展開圖表下方的明細即可查詢各列。

| 指標 | 計算方式 |
| --- | --- |
| 區間總營收 | 排除已整張退款的原銷售，計入有付款紀錄的 `PAID` 訂單，每筆加總一次 `payments.amount_due`。現金找零不會增加營收。 |
| 客製加價 | 折抵前的加價。按每份含加價單價減原價，乘上數量後彙總。舊訂單缺少原價快照時視為無加價。CSV 另列餐點原價、客製加價與折抵。 |
| 已結帳訂單數、平均每筆訂單金額 | 合併付款仍按訂單逐筆計算。零元單列入筆數，平均金額用總營收除以筆數並四捨五入至分。 |
| 累計售出餐點、熱銷排行 | 排除取消明細，依品項 ID 統計份數和當時單價乘以數量的金額。前八名依份數、銷售金額及品項 ID 排序。 |
| 結帳時段分布 | 同一區間按結帳小時分為 24 組，圖上顯示筆數，明細另列營收。 |
| 付款方式、收銀人員 | 分帳按實際分攤金額統計，同一訂單可能涉及多種付款方式。付款方式佔比依營收計算並保留一位小數，有營收時加總為 100%。 |

已登入的老闆工作台收到收款通知、重新連線或跨過台灣午夜後會重新查詢。若匯出前帳務已變動，系統會拒絕匯出舊版本並更新報表，請確認後再按一次匯出。

CSV 含 UTF-8 BOM，每筆訂單一列。核對各列的「應付金額」是否等於「實收金額」減「找零金額」，並比對「訂單金額」與「餐點小計」。有差異時畫面會提示異常筆數，CSV 另列應付加回折抵後與餐點的差額。歷史資料不會因查詢而被修改。

### 進階分析

API 連線池以 UTC 讀寫 MySQL 的時間戳記，廚房用實際經過時間判斷逾時。營運報表仍依台灣時間切日，主機時區不影響計時或報表歸屬。[廚房測試](server/test/kitchen.test.mjs)會刻意使用 UTC 主機搭配台灣時區資料庫驗證這個情境。

從「進階分析」選近 7、30 或 90 天，按「匯出分析 CSV」下載畫面當次查詢的摘要及工作站明細。數字取自同一次資料庫讀取。收款與退款會觸發刷新，開啟分頁時每分鐘也會更新。比較區間往前平移相同天數，截止於相同時刻。上期營收為零時不計成長率。

| 項目 | 統計方式 |
| --- | --- |
| 淨營收 | 以付款日計，折抵前銷售額減折抵與全額退款。例行瀏覽器測試的資料為 1,028 − 140 − 100 = 788 元。全額折抵的 120 元同時計入銷售原價與折抵。 |
| 人均消費 | 同桌次加點只計一次人數。只加總有登記人數的有效桌次消費及用餐人數。 |
| 食材毛利 | 顯示有完整扣料紀錄的有效訂單數。以這些訂單的折抵後營收扣除下單當時的食材成本，未計人事、租金或其他費用。沒有完整紀錄時留空。 |
| 廚房與送餐 | 以有效結帳單的餐點明細為單位，各站分別計算送單至開工、開工至備妥、備妥至送達的平均秒數，排除缺少時間的樣本。 |
| 外場與取消 | 服務依呼叫建立日統計，接手秒數只計有接手紀錄的呼叫，完成秒數只計已完成的呼叫。取消與送單數按訂單建立日計算。 |

[進階分析測試](server/test/operations.test.mjs)包含已知成本、缺少配方、同桌多單、未知人數及退款沖回。[跨角色測試](client/test/roles.mjs)也會核對圖表、切換區間與下載 CSV。

## GitHub Actions 持續整合

[CI 工作流程](.github/workflows/ci.yml)會在每次 push 以及 PR 開啟、更新提交或重新開啟時執行。已有 PR 的分支再次 push 時會看到兩筆紀錄，分別檢查分支提交與 PR 合併後的版本。可在 [Actions](https://github.com/ChungAlan/restaurant-pos-system/actions/workflows/ci.yml) 或 PR 的 Checks 查看各步驟結果。

工作流程在 Ubuntu 24.04 上執行，使用 Node.js 24 和唯讀的儲存庫權限。兩份 `package-lock.json` 決定 npm 下載快取，前後端各用 `npm ci` 安裝。任何一步失敗都會讓本次檢查失敗。

| 檢查 | 執行內容 |
| --- | --- |
| 程式碼 | 前端 ESLint、後端 Oxlint，涵蓋原始碼及測試，並執行後端 TypeScript 型別檢查 |
| 建置 | 後端編譯到 `server/dist`，前端 `test:bundle` 執行 TypeScript、Vite 建置和 JS 大小檢查 |
| 整合測試 | 預先下載 `mysql:8.0`，以暫存資料庫驗證訂單、權限、即時通知、報表與對帳 |
| 瀏覽器測試 | 安裝 Playwright 對應的 Chromium，執行 `test:browser`，直接測試前一步產生的 `client/dist` 和 manifest |
| 容器測試 | `test:compose` 另建暫存環境，驗證映像、反向代理、角色操作與資料保存 |

測試會產生暫時的資料庫密碼與 JWT 金鑰，無須設定 GitHub Secrets 或建立 `.env`。本機重跑時，先完成前後端安裝並啟動 Docker，再執行以下指令。`test:e2e` 會依序執行 `test:bundle` 和 `test:browser`。

```powershell
npm --prefix client run lint -- --max-warnings 0
npm --prefix server run lint
npm --prefix server run typecheck
npm --prefix server run build
npm --prefix server test
npm --prefix client run test:e2e
npm --prefix client run test:compose
```

## 整合測試

安裝前後端依賴並啟動 Docker 後，在專案根目錄執行以下指令。無須先開啟開發伺服器。

```powershell
npm --prefix server test
```

[訂單整合測試](server/test/orders.test.mjs)與[報表整合測試](server/test/analytics.test.mjs)各自建立獨立的 `mysql:8.0` 暫存容器，以隨機本機連接埠啟動 API 和 Socket.IO，結束後移除容器。測試涵蓋重複送單、搶最後一份、整單回滾、取消與接單競爭、調整庫存、合併收款、加點與結帳競爭、清桌和斷線重連。測試資料不會寫入開發資料庫。

報表測試將 MySQL 時區設為 UTC，以固定時間驗證台灣午夜、閏日與跨年邊界，並逐筆比對營收、圖表、收銀明細、歷史示範資料及 CSV 內容。

[帳務整合測試](server/test/finance.test.mjs)涵蓋混合收款、重複退款、拒絕過期盤點與零元結帳。[角色瀏覽器測試](client/test/roles.mjs)會用兩台收銀裝置模擬一邊盤點、一邊退款，也會將原本各收 50 元的現金與信用卡分帳改成全額折抵，核對收據、交班差額與分析 CSV。

[廚房整合測試](server/test/kitchen.test.mjs)可單獨執行 `npm --prefix server run test:kitchen`。涵蓋分站快照、多人接同一品項、跨站並行製作、部分開工後取消、換站通知及售完權限。[分站瀏覽器測試](client/test/kitchen.mjs)用炸台和飲料站處理 B2 桌的薯條與咖啡，另用 A2 桌驗證跨桌彙總及取消。B2 結帳 210 元，收 250 元找 40 元。

[菜單整合測試](server/test/menu.test.mjs)可單獨執行 `npm --prefix server run test:menu`。[客製點餐瀏覽器測試](client/test/menu.mjs)涵蓋老闆建立分類、上傳照片、綁定群組，顧客編輯兩種規格及重新核對調價，直到廚房出餐、外場結帳與老闆下載 CSV。三杯原價共 180 元，加價 48 元，收 300 元找 72 元。測試還會中斷第一次送單回應，確認重整後重送只成立一筆，並延遲收銀端桌況更新，確認顯示收據時舊帳單及點餐碼已消失。

權限測試涵蓋各角色的允許與拒絕情境、跨桌訂閱、登出、過期、停用、換班、收銀員歸屬及報表匯出。

### 正式建置的瀏覽器測試

安裝前後端依賴後，啟動 Docker 並執行以下指令。Windows 預設使用已安裝的 Microsoft Edge。可用 `$env:PLAYWRIGHT_CHANNEL = 'chrome'` 改用已安裝的 Chrome。其他平台預設使用 Playwright 的 Chromium，可先在 `client` 目錄執行 `npx playwright install chromium`。

```powershell
npm --prefix client run test:e2e
```

指令會先執行 `test:bundle`，再以 Vite 預覽正式產物，將 API 與 Socket.IO 指向獨立的 MySQL 測試環境。[瀏覽器測試](client/test/production.test.mjs)會核對各角色實際請求的分頁檔案，操作手機尺寸的點餐頁、廚房、收銀、老闆後台及三端展示。測試結束後會關閉瀏覽器與測試服務並移除暫存容器。

### 容器端對端測試

安裝前端依賴與上述瀏覽器後，執行以下指令。只需要 Docker 運行，不必先啟動展示環境或建立根目錄的 `.env`。

```powershell
npm --prefix client run test:compose
```

[容器測試](client/test/compose.test.mjs)會建立隨機命名的 Compose 專案、連接埠、金鑰與資料卷，經 Nginx 執行[相同的角色操作](client/test/roles.mjs)。另外驗證深層連結、WebSocket、停止 MySQL 後的 503 回應及重建容器後的帳務、庫存和登入。結束時只清除該次測試的容器、網路、映像與資料卷。
