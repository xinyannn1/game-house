學習遊戲屋「描字」國字筆畫資料

hz/00.json ～ hz/63.json：依字的 Unicode 碼位除以 64 的餘數分檔。每個字是 [外框路徑陣列, 筆畫陣列]，
筆畫＝[外框編號, x0, y0, x1, y1, …]（1024×1024 格、y 往下的中心線；外框座標 y 往上，需 translate(0,900) scale(1,-1)）。

來源與授權：
- 字形外框與中心線來自 Make Me a Hanzi 的 graphics.txt（經 hanzi-writer-data 2.0.1 發布），
  由文鼎 AR PL UKai／KaitiM 字型衍生，依「文鼎公眾授權書 Arphic Public License」散布，全文見 LICENSE-ARPHICPL.txt。
- 本資料已修改：筆畫順序依中華民國教育部《常用國字標準字體筆順》重新排列，部分筆畫依台灣寫法拆成兩筆。
  只有筆順先後（事實資料）參考教育部標準，沒有使用教育部的字形資料。
- 修改後的本資料同樣依 Arphic Public License 提供。
