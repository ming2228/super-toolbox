# 六一卡牌 JSON 同步存储过程设计

**日期：** 2026-05-26  
**最后更新：** 2026-05-26  
**状态：** 已实现（当前版本暂停迭代；后续 SQL 变更以本文档为准同步）  
**实现文件：** `temp/sp_sync_liuyi_cards.sql`  
**数据来源：** `temp/sql.md`（表结构）、`temp/六一卡牌信息.json`（业务 JSON）

---

## 1. 目标

无参 MySQL 存储过程 `sp_sync_liuyi_cards`：内嵌一行 JSON，每次执行时：

1. 按 JSON 中 `cards[].flag` **删除**关联旧数据（不全表清空）
2. **插入** `card_type`、`card_synthesis_rule_group`、`card_synthesis_rule`

避免应用层做重复数据合并。

## 非目标

- 存储过程参数传递 JSON
- MySQL 读取服务器本地 JSON 文件
- 全表 TRUNCATE / 按 `activity_id` 整批删除
- 集成到 node-tools Web 应用

---

## 2. 表关系

| 子表 | 外键 | 父表 |
|------|------|------|
| `card_synthesis_rule` | `card_type_id` | `card_type.id` |
| `card_synthesis_rule` | `synthesis_group_id` | `card_synthesis_rule_group.id` |

`card_type.flag` ↔ JSON `cards[].flag`（删除与规则映射均依赖 flag）

表 DDL 见 `temp/sql.md`。

---

## 3. JSON 结构（当前版本）

```json
{
  "type": "material",
  "activity_id": 1,
  "group_id": 5,
  "series": "2026",
  "is_enable": 1,
  "time_type": "limit",
  "start_time": "2026-05-26 00:00:00",
  "end_time": "2026-06-26 00:00:00",
  "is_draw": 1,
  "probability": "0.2",
  "cards": [
    {
      "name": "…",
      "flag": "S1",
      "card_img": "…",
      "mask_img": "…",
      "reversal_mask_img": "…",
      "mini_img": "…",
      "rank": 0,
      "star_level": 2
    }
  ],
  "synthesis_rules": [
    {
      "name": "游乐园门票",
      "three_dimensional_img": "https://…",
      "type": "physical",
      "exchange_id": "1",
      "rules": [
        { "flag": "S3", "quantity": 1 }
      ]
    }
  ]
}
```

**说明：**

- 根级 `type` 为卡牌活动类型（如 `material`），写入 `card_type.type`
- `synthesis_rules[].type` 为合成组类型（如 `physical`），写入 `card_synthesis_rule_group.type`，与根级 `type` **不是同一字段**

---

## 4. 字段映射

### 4.1 `card_type`

| 来源 | JSON 路径 | 表列 |
|------|-----------|------|
| 根字段（同名） | `$.type`, `$.activity_id`, `$.group_id`, `$.series`, `$.is_enable`, `$.time_type`, `$.start_time`, `$.end_time`, `$.is_draw`, `$.probability` | 同名列 |
| 卡字段（同名） | `$.cards[i].*` | `name`, `flag`, `card_img`, `mask_img`, `reversal_mask_img`, `mini_img`, `rank`, `star_level` |
| 默认 | — | `create_time = NOW()` |
| 不写入 | — | 其余列用表默认 / NULL |

### 4.2 `card_synthesis_rule_group`

每个 `synthesis_rules[i]` 对象 → 一条记录。

| JSON 路径 | 表列 | 缺失时默认 |
|-----------|------|------------|
| `$.synthesis_rules[i].name` | `name` | — |
| `$.synthesis_rules[i].type` | `type` | `'exchange'` |
| `$.synthesis_rules[i].exchange_id` | `exchange_id` | `''` |
| `$.synthesis_rules[i].three_dimensional_img` | `three_dimensional_img` | `''` |
| — | `create_time` | `NOW()` |
| — | `enable` | `1` |
| 未在 JSON 中 | `compose_product_img`, `enable_end_time` 等 | 不写入 |

### 4.3 `card_synthesis_rule`

每个 `synthesis_rules[i].rules[j]` → 一条记录。

| JSON 路径 | 表列 |
|-----------|------|
| `flag` | 查 `tmp_sync_flag_id` → `card_type_id` |
| `quantity` | `quantity` |
| 当前组 `id` | `synthesis_group_id` |
| — | `enable = 1`, `create_time = NOW()` |

---

## 5. 删除流程

**范围：** 仅 JSON 中 `cards[].flag` 列表（如 S1–S6），不删其他 flag。

**顺序：** `card_synthesis_rule` → `card_synthesis_rule_group` → `card_type`

**步骤：**

1. `tmp_sync_flags` ← `$.cards[*].flag`
2. `tmp_sync_card_ids` ← `card_type.id WHERE flag IN tmp_sync_flags`
3. `tmp_sync_group_ids` ← `DISTINCT synthesis_group_id FROM card_synthesis_rule WHERE card_type_id IN tmp_sync_card_ids`
4. DELETE（显式 `WHERE`，避免 SQL 客户端误报无 WHERE）：

```sql
DELETE FROM card_synthesis_rule
WHERE card_type_id IN (SELECT id FROM tmp_sync_card_ids)
   OR synthesis_group_id IN (SELECT id FROM tmp_sync_group_ids);

DELETE FROM card_synthesis_rule_group
WHERE id IN (SELECT id FROM tmp_sync_group_ids);

DELETE FROM card_type
WHERE flag IN (SELECT flag FROM tmp_sync_flags);
```

---

## 6. 插入流程

1. 循环 `cards[]` → INSERT `card_type`，记录 `tmp_sync_flag_id(flag, card_type_id)`
2. 循环 `synthesis_rules[]` → 读 `name/type/exchange_id/three_dimensional_img` → INSERT `card_synthesis_rule_group`
3. 循环 `rules[]` → INSERT `card_synthesis_rule`；`flag` 不在 `tmp_sync_flag_id` 则 `SIGNAL` 报错

---

## 7. 事务与错误

- `START TRANSACTION` … `COMMIT`
- `SQLEXCEPTION` → `ROLLBACK` + `RESIGNAL`
- 错误信息先拼到变量 `v_msg`，再 `SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = v_msg`（不可在 `SIGNAL` 内直接写 `CONCAT(...)`）

---

## 8. 技术约束

- MySQL **8.0+**
- JSON 内嵌于过程：`SET v_json = CAST('…一行 JSON…' AS JSON);`
- **无参数**；改 JSON 后需重新部署过程

---

## 9. 文件与维护流程

| 文件 | 用途 |
|------|------|
| `temp/六一卡牌信息.json` | 人工编辑的 JSON 源（格式化） |
| `temp/六一卡牌信息.min.json` | 压缩一行 JSON（嵌入 SQL 用） |
| `temp/sp_sync_liuyi_cards.sql` | `DROP/CREATE PROCEDURE` + 内嵌 JSON |
| `temp/sql.md` | 三张表 DDL |

**JSON 变更后同步 SQL（在仓库根目录执行）：**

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

若 JSON **结构**变更（新增路径、新表列），除上述脚本外还需改 `sp_sync_liuyi_cards.sql` 中的解析/INSERT 逻辑，并**更新本文档 §3–§4**。

**部署：**

```bash
mysql -h <host> -u <user> -p <database> < temp/sp_sync_liuyi_cards.sql
mysql -e "CALL sp_sync_liuyi_cards();"
```

---

## 10. 验证清单

| 检查项 | 期望 |
|--------|------|
| `card_type` where flag S1–S6 | 6 行 |
| `card_synthesis_rule_group` | 2 行；name / type / exchange_id / three_dimensional_img 与 JSON 一致 |
| `card_synthesis_rule` | 6 行；组 1：S3,S5,S6；组 2：S1,S2,S4 |
| 二次 `CALL` | 无重复 flag |

---

## 11. 变更记录

| 日期 | 变更 |
|------|------|
| 2026-05-26 | 初版：内嵌 JSON、按 flag 删除、三表插入 |
| 2026-05-26 | `synthesis_rules` 改为对象数组 `{ name, rules[] }` |
| 2026-05-26 | 组增加 `three_dimensional_img` |
| 2026-05-26 | 组增加 `type`、`exchange_id`（不再写死 exchange/exchange） |
| 2026-05-26 | DELETE 改为显式 `WHERE … IN (SELECT …)`；`SIGNAL` 使用 `v_msg` 变量 |

**后续迭代：** 先改 JSON → 跑 §9 脚本 → 按需改过程 SQL → 更新 §3–§4 与 §11 → 重新部署验证。
