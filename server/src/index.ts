import { server } from './app.js';

const PORT = process.env.PORT || 4000; // 服務監聽的連接埠，未設定時使用 4000。
// 啟動完成後輸出實際監聽位置。
server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
