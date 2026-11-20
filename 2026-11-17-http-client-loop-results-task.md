# 循环全部结果与分页

## 目标与范围

- 项目：`/Users/b27/work/myProjects/node-tools`；用户要求移除最近 100 条淘汰，能查看本次循环全部结果，列表支持分页。
- 保留现有全部未提交改动。改动限循环结果引擎/API/共享类型、客户端列表/API/状态测试及相关说明，不改变索引和循环停止条件。
- 旧版本已移出的记录无法恢复；本次保证新执行任务从第 1 轮完整保留。结果继续属于当前服务进程中的本次运行，不增加历史持久化或改变配置表。

## 实现决策

- 删除 RESULT_CAP 与 shift 淘汰，保留每一轮记录及详情；已有单条正文截断规则不在本次调整范围。
- 新增服务端分页 `GET /httpClient/loop/runs/:id/results?page=1&pageSize=20`，返回共享 `LoopResultsPage`（runId/page/pageSize/total/rows）。
- 状态轮询不返回完整结果数组，只返回统计和 resultCount；列表只加载当前页，详情仍按 runId/iteration 获取。
- 默认每页 20，可切换 50/100；这些是单页大小，不是结果保留上限。新运行重置第 1 页，运行增长不强制跳页；翻页不清空正在查看的详情。

## 验收与步骤

- [x] 真实本地接口执行 141 次，第一轮 i=0 和第 141 轮 i=140 均可读取，所有页拼接无丢失/重复。
- [x] 分页接口校验参数、空页、范围、Vault 访问，状态不重复传送全部变量快照。
- [x] 客户端页码/页大小切换、新任务重置、运行中增长和迟到响应不覆盖当前页；旧详情保持稳定。
- [x] 后端/客户端类型检查、相关回归、构建和独立审查。
- [x] 更新正式说明和原设计中最近 100 条的现行规则，交付实际结果。

## 实际验证

| 检查 | 结果 |
| --- | --- |
| 修复前新增回归 | 确实失败：运行 141 次却只保留 100 行，分页/轻量状态字段尚不存在 |
| 引擎/路由组合测试 | 16 项通过，包括 141 次真实本机 HTTP、首末详情、页拼接、空页/非法参数与 Vault |
| HTTP 客户端全部相关回归 | 465 项通过，0 失败/取消；`node --import tsx --test --test-concurrency=4 server/tests/httpClient*.test.ts client/src/components/httpClient/*.test.ts` |
| 客户端分页状态测试 | 13 项通过，新增 4 条先失败后实现；覆盖慢请求去重、错误重试、迟到响应、页大小/新运行重置、空页刷新 |
| 后端类型检查 | `npx tsc --noEmit --pretty false` 退出 0 |
| 客户端构建 | `npm run build --prefix client` 退出 0；保留已有大 bundle 提示 |
| 独立审查 | 无阻塞或重要问题，可交付 |
| 隔离浏览器联调 | 141 条全部可查看；第一页第 1 轮 i=0，末页第 141 轮 i=140；首轮详情可打开；切到每页 50 条总数仍为 141 |
| 最终差异检查 | `git diff --check` 通过，现行代码已无 RESULT_CAP/shift/retainedFrom 或最近 100 条提示 |

测试仅使用临时 SQLite 和本机回声服务，未执行用户的业务接口；无提交/推送，保留全部既有改动。旧版本已淘汰的记录不能补回，需要重新执行。

相关日志：`/private/tmp/node-tools-loop-pages-tests.log`、`/private/tmp/node-tools-loop-pages-tsc.log`、`/private/tmp/node-tools-loop-pages-final-build.log`。浏览器截图：`/private/tmp/node-tools-loop-all-results.jpg`。
