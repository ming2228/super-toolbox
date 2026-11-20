# HTTP 客户端循环执行实施计划

> **For agentic workers:** 按本文任务与接口逐项实施；使用 Superpowers 的执行、TDD 与独立审查流程。用户已明确要求开始，无需再次确认实施方式；不提交、不推送。

**Goal:** 实现单请求循环配置、类型化变量与索引、条件停止、SQLite 单例保存、底部逐轮列表及 HTTP 详情抽屉。

**Architecture:** 以共享类型固定前后端接口，后台循环顺序调用正常发送管线。发送管线接受独立运行变量上下文，保留原接口前后置与断言；新表只保存加密配置，内存任务保存有界结果。界面采用现有 Ant Design 组件。

**Tech Stack:** TypeScript、Fastify、better-sqlite3、React 19、Ant Design 6、node:test。

**Spec:** `/Users/b27/work/myProjects/node-tools/2026-11-17-http-client-loop-design.md`。

## Global Constraints

- 保留已有图片工具修改；只修改本任务文件。过程文档位于项目根目录，不创建工作流规则文件。
- 用户要求开始实现，按当前目标目录 `/Users/b27/work/myProjects/node-tools` 执行，保留热更新路径，不创建分支或提交。
- 固定次数/条件判断；自增/随机索引；不增加额外次数上限或随机条件提醒；手动终止中断请求与等待。
- Path 无参数时隐藏；Query、Body、Headers、Auth 可修改，前置/后置/断言仅继承。
- 全局单行 `http_loop_config`，`id=1`；配置整份加密，接入密钥重加密与清除。
- 底部结果列表始终可见，右侧详情复用正常 HTTP 响应展示；变量记录不可变。

## Review Focus

- JSON 字符串含引号、换行与 @，未加引号模板保留类型；传统字符串插值不回归。
- 自增越界停止先于参数读取，空数组条件零次完成；随机值同轮一致且不设置防死循环限制。
- 收起/切换弹窗、轮询刷新与新结果不重置正在查看的详情；停止能中断当前 HTTP 或等待。
- 初始化变量覆盖环境同名变量时不把其本地变动自动写回环境；显式源操作的写入按既有规则。
- 单例覆盖、源用例归属、失效环境与 Vault 换密钥/重置；错误行保留真实状态而不伪造响应。

## 类型与分工

`shared/httpClientLoop.ts` 是唯一 wire contract，供下述任务引用。类型包括 `LoopConfig`、`LoopSavedConfig`、`LoopValue`、`LoopVariable`、`LoopIndexRule`、`LoopConditionExpr`、`LoopResult`、`LoopRunSnapshot`。

### Task 1: 变量与 JSON 模板

**Files:** 新建 `shared/httpClientLoopValues.ts`；修改 `server/src/utils/httpClientVars.ts`；新增对应 `server/tests/httpClientLoopValues.test.ts`。

**Interfaces:** `markJsonVariables(vars: Record<string,string>, keys: Iterable<string>): void`；`hasJsonVariables(vars): boolean`；`readVariable(path, vars): LoopValue`；`interpolateJsonTemplate(text, vars, transformText?): string`；`formatJsonTemplate(text, indent): string`；`listArrayPaths(variables): string[]`；`listLoopVariableHints(variables,indexRules): string[]`。

- [x] 先测嵌套动态索引、数组 length、缺失/越界/非法索引、原型路径禁止、旧完整变量名优先、JSON 类型与引号/换行转义、Mock 输入文本处理，观察失败。
- [x] 实现安全路径解析；保持现有字符串变量映射，对 JSON 类型使用外部元数据标记，不改变原有存储结构。
- [x] 升级现有 interpolateTemplates 的路径读取，但保留精确变量名、递归引用和旧错误行为；不修改发送管线文件。
- [x] 运行 `node --import tsx --test server/tests/httpClientLoopValues.test.ts server/tests/httpClientVars.test.ts server/tests/httpClientMockJs.test.ts`。

### Task 2: 单例配置保存

**Files:** 新建 `server/src/utils/httpClientLoopStore.ts`、`server/tests/httpClientLoopStore.test.ts`；修改 `vaultDb.ts`、`vaultService.ts`。

**Interfaces:** `validateLoopConfig(input: unknown): LoopConfig`；`getLoopConfig(): LoopSavedConfig | null`；`saveLoopConfig(config: LoopConfig): LoopSavedConfig`；`reencryptLoopConfig(fromKey,toKey): void`；`clearLoopConfig(): void`。

- [x] 先测 SQLite 始终一行、配置往返与真实密文、保存失败、源接口/用例归属、环境失效、拒绝处理器覆盖、换密钥/清除，观察失败。
- [x] 新增 schema 和 store；引用现有 Vault helper，幂等初始化；对配置递归条件结构与所有字段进行校验。
- [x] 保存与运行验证区别：配置可保留未选择文件元数据，启动必须验证当前文件；无效 JSON/来源标识等不得保存。
- [x] 接入密钥生命周期，运行 `node --import tsx --test server/tests/httpClientLoopStore.test.ts` 及相关 Vault 既有测试。

### Task 3: 后台任务、发送上下文与路由

**Files:** 新建 `server/src/utils/httpClientLoopEngine.ts`、`server/src/routes/httpClientLoop.ts` 和对应测试；修改 `httpClientSend.ts`、`httpClientOps.ts`（必要时）、`routes/httpClient.ts`。

**Interfaces:** `startLoop(config, files?): LoopRunSnapshot`；`currentLoop(requestId?,caseId?): LoopRunSnapshot|null`；`getLoopRun(id): LoopRunSnapshot`；`stopLoop(id): LoopRunSnapshot`；`getLoopResult(id,iteration): LoopResult`。发送输入新增 `runtimeVars`、`runtimeTempKeys`、`onPrepared`、`onPartialResult`，不改变普通发送调用约定。

- [x] 真实本地 HTTP 测试固定 3 次、自增条件 3 次、空数组 0 次、随机同轮一致、前后置与断言、局部变量不污染环境、停止慢请求与间隔，观察失败。
- [x] 源处理器启动时从 inputFromSaved 获取；headers 仅替换请求层，继承集合/目录，参数覆盖只限配置字段。
- [x] 每轮共享字符串运行映射与 JSON 元数据，轮首生成索引，停止条件先于发送；记录发送前变量快照与后置值、完整/部分结果及错误。
- [x] 任务采用 AbortController；按用户后续要求保留本次运行全部轮次，列表服务端分页。每轮响应正文/实际请求正文/打印累计限制 256KiB，标注截断；运行本身不设次数上限。
- [x] HTTP 超时由每轮信号实现；当前请求每次启动使用独立快照。服务端关闭时取消任务，显式无环境不回退到全局环境。
- [x] API：`GET/PUT /loop/config`；`POST /loop/start`（JSON 或 multipart）；`GET /loop/current?requestId=&caseId=`；`GET /loop/runs/:id`；`POST /loop/runs/:id/stop`；`GET /loop/runs/:id/results/:iteration`，均在 `/httpClient` 前缀内并使用 Result。
- [x] 路由测试拒绝伪造处理器、非法配置/源和未解锁访问；主结果有 HTTP 状态码与独立断言状态。

### Task 4: 弹窗、列表与详情

**Files:** 新建 `client/src/components/httpClient/LoopExecutionModal.tsx`、相关配置/结果组件及 CSS、客户端纯函数测试；提取 `HttpResponsePanel.tsx`；修改 `HttpClientPage.tsx`、`client/src/http/httpClient.ts`、`JsonBodyEditor.tsx`。

**Interfaces:** 弹窗 props 为 `open, source: HttpRequest & {caseId?:string|null}, environments, environmentId, onClose, beforeStart:()=>Promise<void>, onRunningChange?`；初始 source 是接口/用例当前有效草稿。API 与 Task3 路径保持一致，导入共享 wire types。

- [x] 先测配置初始化/恢复、Path 同步/隐藏、变量提示路径与断言状态映射等真实客户端状态转换，观察失败。
- [x] 增加 URL 行次级按钮，轮询恢复运行，单次发送与循环启动互斥；历史快照不显示入口。使用 source 快照初始化独立表单，加载仅匹配同一来源的单例配置。
- [x] 配置区两个一级页签；变量/索引选择数组路径；条件支持 AND/OR 和变量左右值；请求参数复用现有编辑器，包含所有现有 Auth 模式与文件表单。
- [x] 前后置/断言只读预览；底部结果区域常驻、独立滚动、可调整高度；固定保存/开始/终止栏，收起不终止。
- [x] 普通 HTTP 与循环详情共用响应面板，保留原来的保存示例操作；循环抽屉只读，不写回源接口。新结果不替换正在查看的轮次。
- [x] 模板 JSON 格式化与提示适配共享 helper，`JsonBodyEditor` 允许循环专用 templateMode，不改变普通模式。
- [x] 运行客户端纯函数测试、`npm run build`，用本地浏览器检查配置、结果列表、抽屉、终止与收起恢复。

### Task 5: 整体验证与交付

- [x] 运行 `npm test`，区分已有失败与本次失败；修复本次问题。
- [x] 独立审查新增文件与发送/密钥生命周期改动；修正审查发现并补回归测试。
- [x] 核对差异范围、更新任务记录；交付真实检查结果与剩余限制，不提交或推送。

## 执行记录与裁定

- 2026-11-17：用户两次要求“开始”，视为设计获批并授权实现；本轮持续执行到验证，不再次请求批准。
- Ruling: 在当前 checkout 实现，限定改动文件并保护既有差异 — 用户使用当前目录本地服务，未要求切分支或隔离副本；不执行提交或破坏性 Git 操作。
- Ruling: 分离变量模板、单例存储、客户端界面三个互不写同一文件的实现范围并行工作，根代理负责后台引擎、路由及整体验证 — 共享类型先固定，避免并发文件冲突。
- 早期缓存选择已被用户后续要求覆盖：取消最近 100 轮详情淘汰，保留全部结果并服务端分页；单条 256KiB 展示截断继续保留，不限制循环执行次数。
- 2026-11-17：Task1–5 全部完成；1183 项全套测试通过，客户端构建通过，独立复核无剩余阻塞，隔离浏览器验证真实请求/列表/抽屉/终止通过。后端全量类型检查的 5 处既有错误与未修改 HEAD 日志一致，具体证据见 task 文档。不提交或推送，临时服务已停止。
