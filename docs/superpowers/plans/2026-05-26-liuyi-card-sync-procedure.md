# 六一卡牌 JSON 同步存储过程 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver `sp_sync_liuyi_cards` — a parameterless MySQL procedure with embedded JSON that deletes old rows by `cards[].flag` and re-inserts three related tables.

**Architecture:** `temp/sp_sync_liuyi_cards.sql` embeds minified JSON from `temp/六一卡牌信息.json`. Temp tables + explicit `WHERE` DELETE (rule → group → type), then WHILE loops over `cards[]` and `synthesis_rules[].rules[]`.

**Tech Stack:** MySQL 8.0+, JSON functions, temporary tables, transactions.

**Spec（权威文档，后续 SQL 变更先改 spec）：** `docs/superpowers/specs/2026-05-26-liuyi-card-sync-procedure-design.md`

**Status（2026-05-26）：** 首版 SQL **已实现并暂停迭代**。开发其他功能时以 spec §9 维护流程为准；JSON/表结构再有变动时回到本 plan 的「后续变更」章节。

---

## File Map

| File | Status | Responsibility |
|------|--------|----------------|
| `docs/superpowers/specs/2026-05-26-liuyi-card-sync-procedure-design.md` | **当前权威** | JSON 结构、字段映射、删除/插入、维护脚本 |
| `temp/六一卡牌信息.json` | 维护中 | 格式化 JSON 源 |
| `temp/六一卡牌信息.min.json` | 自动生成 | 嵌入 SQL 用 |
| `temp/sp_sync_liuyi_cards.sql` | 已实现 | 存储过程 |
| `temp/sql.md` | 参考 | 表 DDL |

---

## 已完成（首版）

- [x] `temp/六一卡牌信息.min.json`
- [x] `temp/sp_sync_liuyi_cards.sql`（内嵌 JSON、按 flag 删除、三表插入）
- [x] `synthesis_rules` 对象结构：`name`, `type`, `exchange_id`, `three_dimensional_img`, `rules[]`
- [x] DELETE 显式 `WHERE … IN (SELECT …)`
- [x] `SIGNAL` 错误信息经 `v_msg` 变量

---

## 后续变更（JSON / SQL 再有改动时执行）

### Step 1: 更新 JSON 源

编辑 `temp/六一卡牌信息.json`。

### Step 2: 同步内嵌 JSON 到 SQL

```bash
node -e "
const fs=require('fs');
const json=JSON.stringify(JSON.parse(fs.readFileSync('temp/六一卡牌信息.json','utf8')));
fs.writeFileSync('temp/六一卡牌信息.min.json', json);
const sql=fs.readFileSync('temp/sp_sync_liuyi_cards.sql','utf8');
const next=sql.replace(/SET v_json = CAST\\('.*?\\' AS JSON\\);/s, \"SET v_json = CAST('\"+json.replace(/'/g,\"''\")+\"' AS JSON);\");
fs.writeFileSync('temp/sp_sync_liuyi_cards.sql', next);
console.log('updated, json bytes', json.length);
"
```

### Step 3: 若 JSON **结构**变化

1. 修改 `temp/sp_sync_liuyi_cards.sql`（DECLARE、JSON 路径、INSERT 列）
2. 更新 `docs/superpowers/specs/2026-05-26-liuyi-card-sync-procedure-design.md` §3–§4、§11
3. 部署：`mysql … < temp/sp_sync_liuyi_cards.sql`
4. 验证：spec §10 清单

### Step 4: 若仅 JSON **数据**变化（结构不变）

Step 2 + 重新部署即可，无需改过程逻辑。

---

## 部署与验证（备忘）

```bash
mysql -h <host> -u <user> -p <database> < temp/sp_sync_liuyi_cards.sql
```

```sql
CALL sp_sync_liuyi_cards();

SELECT id, name, type, exchange_id, three_dimensional_img
FROM card_synthesis_rule_group
ORDER BY id DESC LIMIT 2;
```

---

## Spec Coverage（当前实现）

| Spec 章节 | 实现位置 |
|-----------|----------|
| §3 JSON 结构 | 内嵌 JSON + `六一卡牌信息.json` |
| §4 字段映射 | `card_loop` / `group_loop` / `rule_loop` |
| §5 DELETE | `tmp_sync_*` + 显式 WHERE |
| §7 事务 / SIGNAL | `START TRANSACTION` + `v_msg` |
| §9 维护脚本 | 见上文 Step 2 |

**Placeholder scan:** 无 TBD；后续工作以 spec 变更记录为准。
