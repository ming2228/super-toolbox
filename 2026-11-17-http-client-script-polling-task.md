# HTTP 脚本兼容与空闲轮询修复

## 目标与范围

- 项目：node工具集，当前 checkout `/Users/b27/work/myProjects/node-tools`，分支 master。
- 用户已确认方案并授权修复、类型检查及相关测试；沿用当前包含未提交循环功能的工作区，保留其他已有改动，不提交或推送。
- 根因：脚本没有 request.body / HeaderList API；循环组件关闭时仍挂载，轮询无条件再次调度。
- SQLite 仅用于只读诊断，不修改配置，不发送业务接口，不将业务脚本或密钥写入记录。

## 设计与实施计划

采用 systematic-debugging、test-driven-development、writing-plans、executing-plans、verification-before-completion 流程；需求及方案已在对话确认，本轮直接执行。

- [x] 脚本兼容：在 `httpClientScript.ts` 及独立请求适配模块提供 body.mode/raw/formdata/urlencoded、可变 headers.all()/add()，保留字典式 headers；限定提供当前需要的 crypto-js SHA1，其他 require 继续拒绝。通过 `httpClientOps.ts`、`httpClientSend.ts` 写回实际请求。
- [x] 请求体在脚本首次读取时解析变量/Mock，未读取时在发送前解析；处理后的内容不再重复渲染。保留 JSON 类型、表单禁用项、文件 ID、嵌套请求隔离及原有环境变量行为。
- [x] 轮询：将生命周期封装为 `LoopPolling.ts`，选中/打开查询一次；只有 running/stopping 重复查询；结束/空任务停止，收起时继续运行，启动立即跟踪，卸载取消调度，旧响应不可覆盖新任务。
- [x] 先增加 `httpClientScript.test.ts` 与 `LoopPolling.test.ts` 回归测试，记录 RED→GREEN；本地模拟服务验证签名和发送正文一致。
- [x] 运行后端 tsc、前端 tsc/build、HTTP 相关及项目完整测试（并发4），检查最终差异。

## 验证重点

- JSON 变量与随机 Mock 不发生二次解析；无脚本时行为保留。
- Headers 条目更新、禁用、添加及字典赋值均生效，API 不泄漏到请求头。
- urlencoded/multipart 文本修改、文件 ID 保留；后置脚本读取实际正文。
- 空闲/终态不反复查询，活跃任务及瞬时网络错误可继续跟踪。
- 打开弹窗、启动、停止、切换来源时的异步响应竞争。

## 进度与验证

- 已完成只读根因复现与方案确认；本轮重新检查工作区及规则，目标路径各层无额外 Codex 规则。
- RED：4个初始脚本回归复现 body.mode/raw 缺失、require 缺失；轮询新控制器初始尚未实现。后续针对停止后旧状态回流、HEAD、JSON 类型、字典存在性检查、表单启用的测试均观察到对应失败后修复。
- 独立只读审查发现并已修复4项问题：变量副本 WeakMap 类型丢失、HEAD 提前解析正文、终态在途页/详情覆盖最终结果、Header Proxy 存在性检查；均增加回归测试。
- 表单启用边界同时修复：原始模板值按有效字段首次读取解析，跨脚本复制保留准备状态；脚本赋值视为最终文本。无待处理审查项。
- 最终针对性测试（脚本/轮询/结果状态）39/39；较早 HTTP 全范围检查475/475，后续新增的补充回归包含在完整项目测试中。
- 后端 `npx tsc --noEmit --pretty false`：退出0，无类型错误。
- 前端 `npx tsc -b --pretty false`：退出0；最终 `npm run build` 同时包含 tsc 与 Vite，退出0，仅现有 chunk >500kB 提示。
- 按 package.json 完整测试清单运行 `node --import tsx --test --test-concurrency=4 server/tests/**/*.test.ts client/src/layout/*.test.ts client/src/components/httpClient/*.test.ts client/src/components/git/*.test.ts client/src/utils/*.test.ts client/*.test.ts`：1206/1206，0失败、0跳过，约65秒。临时日志 `/tmp/node-tools-script-polling-full-tests.log`。
- `git diff --check` 通过。无提交、推送、业务接口调用、运行中服务重启或业务数据库写入。
