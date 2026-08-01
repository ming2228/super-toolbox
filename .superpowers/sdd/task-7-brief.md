### Task 7: 鍥炲綊娴嬭瘯涓庢敹灏?

- [ ] **Step 1: 璺戝叏閮ㄦ湇鍔＄娴嬭瘯**

Run: `npm test`  
Expected: 鍏ㄩ儴 PASS锛堝惈鏂板 MD5 / mediaMeta 娴嬭瘯锛?

- [ ] **Step 2: 纭 `.gitignore` 蹇界暐杩愯鏃跺簱鏂囦欢锛堣嫢闇€瑕侊級**

鑻?`server/data/` 宸插拷鐣ュ垯鏃犻渶鏀癸紱纭 `*.db` / `localFiles/covers` 涓嶄細琚彁浜ゃ€?

- [ ] **Step 3: 瀵圭収 spec 娓呭崟**

- [x] SQLite + 灏侀潰鏂囦欢  
- [x] MD5 涓婚敭锛堥」鐩唴锛? 
- [x] resolve / progress / cover / batch / recent  
- [x] 缁挱涓庤妭娴佷笂鎶? 
- [x] 棣栨鎾斁鎴抚  
- [x] 鍒楄〃灞曠ず涓庢渶杩戞挱鏀? 

---

## Self-Review (plan author)

1. **Spec coverage:** 杩涘害銆佸皝闈€丮D5銆乥atch銆乺ecent銆佺画鎾槇鍊笺€佷笉鍐欏獟浣撶洰褰?鈥?鍧囨湁瀵瑰簲 Task銆? 
2. **Placeholder scan:** 鏃?TBD锛汿ask 3/5 鍚叧閿€昏緫涓庢帴鍙ｅ舰鐘躲€? 
3. **Type consistency:** DB 鐢?`project.id`锛汬TTP 鍙紶 id 鎴?route锛汚PI 瀛楁 `contentMd5`锛涘皝闈㈣矾寰?`/localFiles/meta/cover/:contentMd5`銆?
