## Global Constraints

- 杩涘害/灏侀潰瀛樻湇鍔＄锛屽眬鍩熺綉璁惧鍏辩敤锛涗笉鍐欑敤鎴峰獟浣撶洰褰曪紝涓嶆妸鍥剧墖濉炶繘 JSON/SQLite BLOB
- 涓婚敭璇箟锛歚(project_id, content_md5)`锛涘皝闈㈡枃浠跺悕锛歚{content_md5}.jpg`
- 璺緞蹇呴』缁?`resolveProjectLocation` 鏍￠獙锛岀姝㈣秺鏉冭鐩?
- 鍒楄〃 `batch` 鍙寜 `last_path` 鍖归厤锛屼笉绠?MD5锛涙墦寮€瑙嗛鏃?`resolve` 鎵嶅搱甯岋紙璺緞+size+mtime 鍛戒腑鍒欒烦杩囷級
- 缁挱锛歚position > 5` 涓?`position < duration - 15`锛堟棤 duration 鏃朵粎瑕佹眰 `position > 5`锛?
- 杩涘害涓婃姤鑺傛祦绾?5s锛涙殏鍋?鍗歌浇鍐嶅啓涓€娆?
- 鍝嶅簲缁熶竴 `Result<T>`锛汚PI 鎸傚湪鐜版湁鍓嶇紑 `/localFiles`
- 娴嬭瘯鐢?`node --import tsx --test`锛涘彲鐢?`CONFIG_STORE_DIR` 闅旂鏁版嵁鐩綍
