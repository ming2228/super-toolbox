# JSON 字符串序列化与反序列化对照

## 范围

沿用之前的单线程版本，保留已有 JSON 索引、排序和解析优化。输入为 444,150,242 字节的订单数组，500 个分块、500,000 条。只读打开原库，复制到独立运行的临时服务，先预览，再点击「应用到新文档」。每次在隔离的普通 Chrome 配置里打开，退出时清理测试文档。脚本按 quantity 等于 1 过滤，按 amount 降序排序，解析 properties 再序列化写入 propertiesCopy。451,435 条命中，全部生成字符串。

```js
try {
  item.propertiesCopy = JSON.stringify(JSON.parse(item.properties))
} catch (error) {}
return item
```

六语言脚本在 [json-catch-cases.mjs](../client/json-catch-cases.mjs) 的 stringifyCases 中。旧路径使用修改前的服务端和索引 WASM，Web 已包含本次新开放的 Lua stringifyJson 函数，保证两组能执行相同脚本。Lua 内层对象键按 UTF-8 字节排序，数组顺序保持不变。Python 使用 json.dumps 默认分隔符和 ASCII 转义，PHP 使用项目的精确数值编码，JS/TS 沿用项目的 QuickJS 精确数值实现。

## 完整执行实测

每门语言按顺序运行，主表使用每组第一次成功完成校验的结果。时间从点击到弹窗关闭，另行检查新文档、编辑器和全量摘要。每 200 毫秒采样 Chrome 进程树和服务端同一时刻 RSS 之和，增量取采样峰值减点击前基线，最低记为 0。会受到缓存、垃圾回收、共享页、短时峰值漏采的影响，不能等同于分配量或进程总内存。未计入最终摘要校验、操作系统磁盘缓存或临时文件空间。

|语言|原语言秒|优化秒|倍速|原增量 MiB|优化增量 MiB|
|---|---:|---:|---:|---:|---:|
|JavaScript|195.279|5.266|37.1|1160.6|18.5|
|TypeScript|192.638|5.402|35.7|1336.0|16.8|
|Python|189.677|6.084|31.2|1103.4|38.6|
|Ruby|52.532|5.451|9.6|1253.4|0.0|
|PHP|87.050|4.135|21.1|1335.9|39.0|
|Lua|79.287|3.950|20.1|1422.8|10.9|
|均值|132.744|5.048|26.3|1268.7|20.6|

倍速合计按两组均值相除。Ruby 首次采样期间合计 RSS 未超过起始基线。单独复测 Ruby 得到 5.033 秒、5.6 MiB，行摘要再次匹配。内存约束下 Chrome 可能释放预览时的内存，因此小幅增量不能代表所有运行环境。

## 结果核验

原语言路径每次请求了 498 个源分块并回传建索引一次。新版六次均使用服务端流式响应，没有再次请求源分块或回传结果建索引。单次编译的脚本使用有界缓存，输入和结果各不超过 1 KiB，最多 256 个槽，命中时逐字节确认输入。重复键、动态 replacer、部分小数、转义键等无法静态保证一致的情形保留原语言回退。整批静态计划不能完成时，服务端可交给 Web 处理，WASM 对支持的独立转换仅回退有歧义的行。该成绩只适用于本次脚本和数据。

对输出按数组顺序逐行计算 SHA-256。仅规范化外层对象键顺序和编码，保留数字原文以及 propertiesCopy 字符串值内所有字符。包括空白、反斜杠及转义的内层内容均参与比较。六语言各自与原语言摘要一致。

- Python 为 `35cf6e636e79bb0e8a323c773e001f67a20d96f030e4161e7b08a792c9bf4cab`。
- 其余五种语言均为 `f820ab9d37bea8c9ffdccf9814a8ec28bd5229501a72484f33a3ce9739b50651`。

完整文件的字节摘要有差异。对原库全部命中行独立统计，原始成员包含 51,407 字节字符串外空白，去除后逐条与紧凑编码一致。新版保留这部分空白，Lua 的外层对象键还可能因原运行时遍历顺序而异。Python 输出从 584,306,769 字节变为 584,358,176 字节，其他五种从 543,597,273 字节变为 543,648,680 字节。

## 其他检查与复现

共享 Rust 两种配置各 52 项、服务端 JSON 26 项、前端 JSON 163 项通过，前端包含 32 项序列化专项。额外验证 Lua 运行时与补全。样本的内层 JSON 已紧凑，专项测试另覆盖非紧凑空白、字符串内空格、中英文、转义、缩进、异常恢复和动态回调。

在项目根目录按[原基线说明](json-pipeline-memory.md)设置 SOURCE_DB、SUPER_TOOLBOX_WASI_DIR 和 playwright-core。使用普通临时浏览器配置，设置 TEST_PACKAGE 和 TEST_DIST 可指定留存的旧版服务端及支持 Lua 函数的旧版 Web，此时去掉 REQUIRE_STREAM。旧版输出文件在 Worker 中产生，首次采集未捕获该文件，修复测试脚本后重跑，主表已排除该次无效采集。

```sh
export CASES=javascript-stringify,typescript-stringify,python-stringify,ruby-stringify,php-stringify,lua-stringify
DISK_PROFILE=1 REQUIRE_STREAM=1 node client/json-catch-bench.mjs
node --import tsx --test client/src/utils/jsonStringify.test.ts
```
