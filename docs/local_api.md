# 本地行情 API

服務由 Electron 啟動，綁定 `127.0.0.1` 隨機連接埠。只接受同一 Host 與 Origin 的 GET。所有資料來自本機 SQLite；本地查詢不會呼叫 GNJOY。

| 路徑 | 內容 |
| --- | --- |
| `GET /api/health` | 服務健康狀態 |
| `GET /api/market/summary` | 商品、掛單、待確認候選與同步摘要 |
| `GET /api/items?q=&limit=&cursor=` | 商品名稱模糊搜尋；分別回傳有效觀測、最近觀測與歷史最低開價，依可用價格排序；`limit` 最大 100 |
| `GET /api/items/:id/listings?limit=&cursor=` | 規格指紋下的掛單、來源、觀測時間與驗證座標 |
| `GET /api/items/:id/history?range=7d` | 1、7 或 30 天的每日最低／中位開價、賣家及來源；成交資料獨立列出 |
| `GET /api/alerts?q=&status=&order=newest&limit=&cursor=` | 可依商品、狀態與時間排序的警報及待確認候選 |
| `GET /api/sync/status` | IDLE、SYNCING、PAUSED_CHALLENGE、AUTH_REQUIRED 等狀態 |
| `GET /api/sources` | 來源類型、授權與啟用狀態，不包含授權依據文字 |
| `GET /api/coverage` | 已知索引與掃描覆蓋數量；不代表全市場覆蓋 |

`cursor` 是從零開始的排序偏移。錯誤輸入回傳 400；未公開路徑回傳 404；非 GET 回傳 405。API 不包含 Cookie、Webhook 或登入資料。舊資料未保存完整規格欄位時，`specification` 會是 `null`，仍以原有規格指紋區分。`VERIFIED_ACTIVE_OBSERVATION` 只表示本地暫存的完整頁組觀測尚在有效期限內，不保證商品仍可購買。`RECENT_OBSERVATION` 也不是即時掛單；`STALE_OBSERVATION` 只供歷史參考。歷史曲線採用 `observedAt`，不採用匯入時間。

V2.1 遷移在單一 SQLite 交易內執行，保留原有掛單、歷史及警報。新增 `listings.location_verified_at`、`listings.location_version_key` 與可恢復的 `observation_events`。使用 `MarketStore.backupTo(destination)` 可在線上建立一致的 SQLite 備份；目的檔已存在時會拒絕覆寫。備份應保存到另一個安全位置，再做版本升級。

匯入檔案的授權依據只代表 `USER_DECLARED`，不是系統驗證。官方 API 缺少正式端點文件及授權，保持停用。匯入事件在提交成功後分析；若分析失敗，事件維持 `PENDING`，下次啟動會重試。正式 Discord Outbox 只接納仍在有效完整頁組內、規格完整、具備足夠獨立賣家與已驗證座標的候選。發送結果不明仍需人工處理，無法保證絕對只送一次。

正式 GNJOY 登入、驗證流程及 Discord 真實送達仍為 `LIVE_UNVERIFIED`。
