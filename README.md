# Solana 鏈上新項目／聰明錢跟單 即時模擬盤

純 Node.js（v18+，零外部套件、免 API 金鑰）即時模擬交易系統，整合三大數據源、25 個 Solana 聰明錢錢包跟單、RugCheck 進場前掃雷安檢，以及實時 AMM 動態滑價與手續費扣除。

## 核心功能
- **三數據源並行掃描**：`GeckoTerminal`（新池／熱門池）+ `DexScreener`（最新熱門與新池）+ `Pump.fun`（官方即時榜、內盤池、PumpSwap 外盤池）。
- **25 個 Solana 聰明錢跟單**：透過 Solana 公開節點監聽指定錢包買賣動態，偵測新買單自動跟單、聰明錢賣出自動跟隨平倉。
- **RugCheck 進場前掃雷安檢**：老鼠倉／關聯倉 > `5%`、單一大戶 > `12%`、前 10 大持倉 > `40%`、或未放棄增發／凍結權限自動攔截。安檢服務連不上或逾時時預設**不買**（`securityCheck.blockOnCheckFailure`，改為 `false` 可恢復放行）。
- **實時手續費與動態滑價**：每筆進出場與每輪淨值計算皆即時扣除 `1%` DEX 手續費 + 依池子流動性計算的 AMM 動態滑價；並內建撤池殘值防灌水保護。持倉連續 `10` 分鐘查無報價（`exit.missingPriceTimeoutMinutes`，設 `0` 可關閉）視為歸零結算，避免以舊價虛增淨值。
- **動態複利倉位**：依總淨值自動縮放單筆金額（`10%`／跟單 `14%`）與最大同時持倉檔數（`5～10` 檔）。

## 風控與績效統計
以下項目都在 `live-config.json` 設定，刪掉或設為 `0` 即關閉該項：
- **跟單防釣魚**：只有聰明錢「自己簽名且真的付出 SOL／穩定幣」才算買進，被空投或轉入的代幣不跟單（`smartMoney.minSolFlowForCopy`）。賣出同理，單純轉出不跟賣；減碼比例低於 `smartMoney.copySellMinFraction`（預設 `0.5`）也不跟賣。
- **進場過濾**：池子建立未滿 `filters.minPoolAgeMinutes` 分鐘、或 1 小時漲跌超出 `filters.minH1ChangePct`～`filters.maxH1ChangePct` 不進場。
- **出場冷卻**：任何平倉後 `risk.reentryCooldownMinutes` 分鐘內不再買同一個代幣。
- **依池子深度限制單筆金額**：單筆不超過池子流動性的 `risk.maxPctOfPoolLiquidity`（預設 `0.5%`）。
- **整體煞車**：單日（UTC）虧損達 `risk.maxDailyLossPct`、或連續虧損 `risk.maxConsecutiveLosses` 筆後暫停**新進場**（持倉照常管理與出場），後者暫停 `risk.pauseMinutesAfterLosses` 分鐘。
- **績效統計**：戰情室與 `report.md` 會依進場來源、出場原因、跟單錢包拆解勝率、平均賺賠、賺賠比與每筆期望值，並記錄最大回撤。每筆交易會標上當時的策略設定版本，方便比較調參前後的成績。
- 跟單買賣現在與一般買賣使用同一套手續費與動態滑價計算。

執行自動測試：`node --test`

## 快速使用
1. **看即時戰情室與歷史戰績**：直接雙擊 **`index.html`**（不需安裝任何環境即可查看現有紀錄與互動曲線；運行中每 1 秒自動刷新）。
2. **純背景啟動模擬盤（無黑視窗）**：確認電腦已安裝 Node.js（v18+），雙擊 **`start-background.bat`**。
3. **帶終端機視窗啟動**：雙擊 **`start-live.bat`**。
4. **停止背景模擬盤**：雙擊 **`stop-background.bat`**。
5. **調整策略與錢包名單**：直接編輯 **`live-config.json`** 存檔，下一輪掃描（約 8 秒）即自動套用。
6. **歸零重新起跑**：停止模擬盤後刪除 `live-state.json`，再重新啟動即可。
