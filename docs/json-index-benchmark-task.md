# JSON 索引基准测试

## 目标与范围
对比 Rust 原生与 Chrome Worker WASM，测试 400 MiB 合成数据和小文件分界。不接入数据库。
## 关键决策与进度

沿用 client/src/utils/jsonPages.ts 的 10 MiB 界限。原生在申请读缓冲区之前分流，浏览器在创建 Worker 之前分流。只测合法 UTF-8 对象数组，偏移量用 u32，限小于 4 GiB。每条记录存起点、长度、字段数、类型共 13 B。父节点和编号隐含。原始长度达到 64 KiB 的字符串另存起点、原始长度和解码后的 UTF-8 字节数、UTF-16 单元数、码点数，共 20 B。没有生成所有嵌套字段的路径索引。

## 复现

macOS arm64，Rust 1.100.1，Chrome 159.0.8154.113。需要 wasm32-unknown-unknown 标准库、rust-lld、Chrome 和可解析的 playwright-core。进入 benchmarks/json-index 后运行

```sh
D=$(mktemp -d)
rustc -O index.rs -o "$D/native"
rustc -O -C strip=symbols --crate-type cdylib --target wasm32-unknown-unknown index.rs -o "$D/index.wasm"
node bench.mjs "$D"
```

本机编译额外指定临时工具链的 --sysroot 和 -C linker。每组新生成同一份磁盘文件，先原生后 Web，未清空系统文件缓存。原生计时包含读取与索引，Worker 另含 WASM 实例化，不含启动和界面渲染。原生用 macOS time -l 记录进程峰值 RSS。Chrome 通过 CDP 获取隔离浏览器中的渲染进程，ps 每约 30 ms 采样，报告增长最大的单个渲染进程，可能漏掉瞬时尖峰。线性内存已包含在进程口径中，不能相加。有效索引字节不含容器预留空间。

## 分层索引与价格过滤
在原有独立基准上增加 500000 条订单的字段定位、位置复用和数值缓存测试。两端按同一批输入逐条比对，既有编辑器改动保留。

### 运行与结果

在上述目录和工具链中执行

```sh
rustc --cfg price_bench -O -C strip=symbols price.rs -o "$D/price"
rustc --cfg price_bench -O -C strip=symbols --crate-type cdylib --target wasm32-unknown-unknown price.rs -o "$D/price.wasm"
node bench.mjs "$D" price
```

样本精确 419430400 B，顶层 price 位置变化，另有嵌套 info.price 和包含字段文本的字符串。紧凑 JSON，普通非负数。JS 生成时逐条 JSON.parse 统计，Rust 原生及 WASM 在计时外按整数分核对每个命中编号，均为 249975，缓存值也逐个校验。直接比较 f64 > 100，未运行用户脚本。基准针对该样本，不能直接作为通用 JSON 解析器使用。

首次模式三轮，单位 ms。每轮含根索引和首次定位 price 并生成命中行号，两遍 400 MiB 顺序读。三轮总耗时取中位数。

| 环境 | 根索引 | 字段索引及过滤 | 总耗时中位数 | 最大内存 MiB |
|---|---|---|---:|---|
| Native | 441.91 / 441.17 / 439.59 | 114.56 / 113.06 / 112.13 | 554.23 | RSS 14.78 |
| Chrome | 808.60 / 802.30 / 886.40 | 134.50 / 142.40 / 224.50 | 944.70 | 渲染进程增量 36.77，线性 18.375 |

完整模式另跑三轮，先做上述两步，接着分别测复用位置、复用位置并填充价格缓存、仅使用数值缓存重新生成命中行号。前两项各顺序重读一遍 400 MiB，最后一项零文件读取。峰值覆盖完整五步。

| 环境 | 复用位置 ms | 填充缓存并过滤 ms | 复用数值 ms | 最大内存 MiB |
|---|---|---|---|---|
| Native | 28.89 / 31.92 / 27.90 | 29.24 / 33.36 / 28.70 | 0.164 / 0.183 / 0.183 | RSS 18.63 |
| Chrome | 110.40 / 148.40 / 110.80 | 109.10 / 166.90 / 108.20 | 0.70 / 1.00 / 0.90 | 渲染进程增量 62.94，线性 22.25 |

根记录 6500000 B，price 偏移和长度 4000000 B，f64 缓存 4000000 B，命中行号 999900 B。复用数值时只重新比较和写入已分配的行号缓冲区。未计 Worker 启动、脚本运行、结果跨线程传输、编辑器渲染。首次试跑复用已转移的 BYOB 缓冲区导致 Worker 等待，修正流末尾缓冲区回收及错误上报后重跑全部通过。

## 六语言实际过滤
沿用 400 MiB 订单，比较已打包的 Rust 脚本子进程和 Chrome Worker，逐项核对数据。只改独立基准。

### 六语言测试复现

在 benchmarks/json-index 下运行，使用本地发布目录中的 macOS super-toolbox-server，SUPER_TOOLBOX_WASI_DIR 指向已有官方项目版本的三个运行时，Node 可解析 playwright-core。six.mjs 通过项目清单核对 WASI 的 SHA-256。用一个新的临时目录 D，避免复用其他测试输入。

```sh
D=$(mktemp -d)
rustc --cfg price_bench --cfg scripts -O -C strip=symbols price.rs -o "$D/six"
rustc --cfg price_bench --cfg scripts -O -C strip=symbols --crate-type cdylib --target wasm32-unknown-unknown price.rs -o "$D/six.wasm"
node six-build.mjs "$D"
node six.mjs "$D" native
node six.mjs "$D" web
```

同一份 400 MiB 合成文件，先建立根索引，再按每条记录定位顶层 price，保留位置和数值。Rust 原生和 WASM 共用提取代码，关闭原先 Rust 直接比较的分支。为让脚本按语言实际创建 item 且避免整批传递对象树，基准将价格编码成每项 6 字节的定宽小数字符串，50 万条共 3000000 字节。这只适合本次样本的非负、两位小数和价格范围。脚本逐项转数字、构造对象、调用过滤函数，返回 50 万个 0 或 1。Node 以生成公式按整数分逐项独立核对。无通用 AST 识别、界面渲染、远程传输或全字段对象解析。

原生通过项目发布二进制的 --super-toolbox-mcp-quickjs 入口每批启动脚本子进程。JS 使用原生 QuickJS，TS 经 JavaScriptCore 转译后使用 QuickJS，Lua、Python、Ruby、PHP 走项目 macOS 引擎，含 WASM 运行时。Chrome Worker 直接调用项目 quickScript、luaScript 和 wasiScript，按需从本机回环加载脚本与 WASM。浏览器同一文件在一个 Worker 内按批调用，运行时的重复初始化行为以项目实现为准。两条路径均保留了实际解释器与运行时限制。基准直接调用内部接口，不走外层请求的总超时或 UI 自动取消。

单批 50 万条预试时，服务端 JS、TS、Lua 的 2 秒限时触发，正式测试这三种语言每批 2 万条，共 25 批。另三种每批 10 万条，共 5 批。脚本阶段包含各批运行时准备、传入数据、解码、创建对象、比较与输出。原生计时至读回子进程输出，Web 计至 Worker 内拼好结果，均不包含校验。原生每约 50 ms 采样基准父进程和脚本子进程 RSS 合计，可能重复计算共享内存。Chrome 每约 40 ms 采样隔离浏览器中增长最大的单一渲染进程，报告相对加载空白表单后的增量，包含索引和脚本。两个口径都可能遗漏瞬时尖峰。

### 实测结果

macOS arm64，super-toolbox-server 0.3.15，Chrome 159。每次 249975 个命中逐条一致。原生取首轮，Chrome 取三轮耗时中位数及最大内存增量。总时间为四阶段之和，原生未计 Node 解析回包，Web 计入批内结果解析。浏览器各轮的索引模块线性内存为 21.25 MiB，进程还包含脚本运行时和读写缓冲。

|语言|Rust 脚本 s|Rust 总 s|Rust RSS MiB|Web 脚本 s|Web 总 s|Web RSS 增量 MiB|
|---|---:|---:|---:|---:|---:|---:|
| javascript | 4.63 | 5.21 | 33.53 | 1.35 | 2.38 | 89.33 |
| typescript | 7.06 | 7.63 | 90.05 | 1.45 | 2.43 | 142.38 |
| lua | 25.57 | 26.15 | 55.52 | 0.65 | 1.64 | 121.00 |
| python | 25.60 | 26.18 | 181.98 | 0.94 | 1.90 | 243.88 |
| ruby | 20.58 | 21.16 | 456.83 | 0.87 | 1.86 | 706.69 |
| php | 9.66 | 10.25 | 186.22 | 0.53 | 1.48 | 241.00 |

|环境|语言|根索引 ms|字段提取 ms|打包 ms|脚本阶段 ms|采样峰值 MiB|
|---|---|---:|---:|---:|---:|---:|
| Rust | javascript | 459.47 | 117.08 | 0.87 | 4630.26 | 33.53 |
| Rust | typescript | 451.52 | 117.19 | 0.98 | 7059.47 | 90.05 |
| Rust | lua | 454.47 | 117.85 | 0.89 | 25574.23 | 55.52 |
| Rust | python | 457.62 | 117.44 | 0.89 | 25599.86 | 181.98 |
| Rust | ruby | 458.70 | 117.43 | 0.93 | 20581.61 | 456.83 |
| Rust | php | 462.83 | 118.95 | 0.91 | 9664.41 | 186.22 |
| Chrome 1 | javascript | 825.40 | 143.50 | 3.80 | 1409.20 | 87.70 |
| Chrome 1 | typescript | 813.00 | 136.20 | 4.00 | 1478.00 | 138.19 |
| Chrome 1 | lua | 813.80 | 135.30 | 3.90 | 635.20 | 101.31 |
| Chrome 1 | python | 807.70 | 135.20 | 3.70 | 958.30 | 242.92 |
| Chrome 1 | ruby | 816.20 | 147.80 | 3.90 | 890.00 | 706.69 |
| Chrome 1 | php | 808.70 | 136.10 | 3.80 | 529.50 | 228.08 |
| Chrome 2 | javascript | 867.30 | 198.40 | 3.80 | 1344.80 | 86.84 |
| Chrome 2 | typescript | 807.80 | 246.00 | 4.40 | 1451.60 | 142.38 |
| Chrome 2 | lua | 871.10 | 198.60 | 3.80 | 653.20 | 101.22 |
| Chrome 2 | python | 872.20 | 198.50 | 3.70 | 935.30 | 243.22 |
| Chrome 2 | ruby | 806.70 | 135.20 | 3.70 | 830.60 | 652.13 |
| Chrome 2 | php | 874.20 | 198.90 | 3.60 | 525.80 | 241.00 |
| Chrome 3 | javascript | 818.50 | 149.70 | 3.80 | 1352.80 | 89.33 |
| Chrome 3 | typescript | 809.60 | 136.30 | 3.80 | 1425.50 | 140.73 |
| Chrome 3 | lua | 819.40 | 149.10 | 3.80 | 665.70 | 121.00 |
| Chrome 3 | python | 806.40 | 137.60 | 3.80 | 942.30 | 243.88 |
| Chrome 3 | ruby | 876.70 | 199.10 | 3.80 | 866.30 | 704.73 |
| Chrome 3 | php | 809.90 | 138.70 | 3.70 | 527.70 | 227.64 |
| Rust 复测 | ruby | 466.69 | 120.14 | 0.92 | 20680.70 | 455.63 |

## 六语言优化对照
保留现有语言引擎。原始批次、列传输与复用、受限 AST 快速路径对比。保留已有工作区改动，使用相同 400 MiB 样本逐项验证。

### 本轮复现与解释

先按前节命令准备 D、six、six.wasm、Worker 和运行时。再执行以下命令。四组均使用同一份 419430400 B 样本。该文件和此前清理的测试文件由同一生成器确定性产生。实际运行时用临时工具链的 sysroot 和 rust-lld，原方案沿用之前编译的 six 与 six.wasm。

```sh
rustc --test price_ast.rs -o "$D/test-ast" && "$D/test-ast"
rustc --cfg price_bench --cfg scripts --cfg optimized -O -C strip=symbols price.rs -o "$D/opt"
rustc --cfg price_bench --cfg scripts --cfg optimized -O -C strip=symbols --crate-type cdylib --target wasm32-unknown-unknown price.rs -o "$D/opt.wasm"
node six-build.mjs "$D"
for variant in before compact reuse fast
do
  FILTER_MODE=$variant node six.mjs "$D" native
  FILTER_MODE=$variant node six.mjs "$D" web
done
```

- before 沿用每条 6 字节文本，按行创建对象，JS、TS、Lua 25 次调用，其余 5 次。
- compact 将样本价格转为整数分，校验无损后用连续 u16 列。实际存储为偏移 0x4e00 的码元，大小 1000000 B。原生到脚本 JSON 桥接时 UTF-8 为每条 3 字节另加少量分组开销，浏览器从 WASM 解码 UTF-16LE。未实现所有运行时直接共享二进制内存。手写与本例等价的标量函数，每 2048 条一组，每次引擎调用共用同一份已编译函数处理多组。根据上次调用耗时调整下次行数，限额约 1 MiB 输入估算。原生短时脚本超时会缩小重试。没有用 RSS 作硬限制。
- reuse 将输入预算调至 2 MiB，减少启动次数。浏览器整列一次调用，服务端 Lua 为保留既有限时而分批，其余尝试一次。未改动已有服务端引擎协议，每次原生外部调用仍是新进程。两组使用相同的每行标量比较与结果编码。
- fast 使用 Rust 受限语法解析器从六种返回语句生成比较表达式，直接扫描 f64 列并输出 62500 B 位图。合法输入约束为本次已知非负两位小数订单与非负整数阈值。拒绝其他表达式，未自动转换任意脚本或集成通用回退。计时到位图生成，未含宿主展开和校验。正式集成须先验证字段存在、类型和语义，不满足时交由脚本引擎处理。
- 每个组合本轮各一次。两端按整数分逐条核对 500000 位。脚本时间包括运行时初始化与输入输出相关开销，索引、列提取、打包单列。总时间为四阶段相加。内存为全过程采样峰值，原生为父子 RSS 合计，Web 为渲染进程增量，不能把差值解释为语言本身的内存消耗。无业务数据、数据库或编辑器界面改动。

|环境|组别|语言|调用数|根索引 ms|提取 ms|打包 ms|过滤 ms|总计 ms|峰值 MiB|
|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| native | before | javascript | 25 | 468.499 | 122.240 | 0.955 | 4916.822 | 5508.52 | 33.33 |
| native | before | typescript | 25 | 436.455 | 114.897 | 0.959 | 6968.323 | 7520.63 | 89.78 |
| native | before | lua | 25 | 461.345 | 122.193 | 0.914 | 25226.273 | 25810.73 | 55.67 |
| native | before | python | 5 | 484.877 | 121.459 | 1.103 | 25032.173 | 25639.61 | 182.03 |
| native | before | ruby | 5 | 479.236 | 115.462 | 0.975 | 20195.075 | 20790.75 | 458.38 |
| native | before | php | 5 | 459.883 | 118.188 | 0.959 | 9455.763 | 10034.79 | 183.00 |
| native | compact | javascript | 3 | 461.407 | 114.850 | 0.370 | 228.084 | 804.71 | 33.14 |
| native | compact | typescript | 3 | 454.789 | 121.042 | 0.392 | 537.445 | 1113.67 | 89.81 |
| native | compact | lua | 10 | 461.442 | 115.239 | 0.361 | 2464.976 | 3042.02 | 53.88 |
| native | compact | python | 3 | 1176.176 | 117.617 | 0.420 | 11626.223 | 12920.44 | 177.95 |
| native | compact | ruby | 3 | 455.056 | 118.043 | 0.534 | 11500.426 | 12074.06 | 452.72 |
| native | compact | php | 3 | 460.710 | 117.989 | 0.373 | 4065.373 | 4644.44 | 182.56 |
| native | reuse | javascript | 1 | 463.082 | 117.046 | 0.421 | 187.291 | 767.84 | 37.44 |
| native | reuse | typescript | 1 | 460.019 | 132.512 | 0.487 | 301.862 | 894.88 | 94.45 |
| native | reuse | lua | 3 | 462.280 | 116.644 | 0.378 | 2232.444 | 2811.75 | 78.20 |
| native | reuse | python | 1 | 455.860 | 115.939 | 0.420 | 9305.839 | 9878.06 | 187.88 |
| native | reuse | ruby | 1 | 468.072 | 117.077 | 0.389 | 8570.485 | 9156.02 | 467.11 |
| native | reuse | php | 1 | 455.014 | 117.677 | 0.386 | 3818.180 | 4391.26 | 215.45 |
| native | fast | javascript | 0 | 460.398 | 119.562 | 0.000 | 0.114 | 580.07 | 17.98 |
| native | fast | typescript | 0 | 458.721 | 117.595 | 0.000 | 0.110 | 576.43 | 18.23 |
| native | fast | lua | 0 | 461.007 | 117.787 | 0.000 | 0.143 | 578.94 | 17.84 |
| native | fast | python | 0 | 457.642 | 118.495 | 0.000 | 0.117 | 576.25 | 18.33 |
| native | fast | ruby | 0 | 456.575 | 116.451 | 0.000 | 0.150 | 573.18 | 18.39 |
| native | fast | php | 0 | 458.807 | 117.995 | 0.000 | 0.152 | 576.95 | 18.33 |
| web | before | javascript | 25 | 817.100 | 133.300 | 3.800 | 1325.200 | 2279.40 | 87.16 |
| web | before | typescript | 25 | 866.100 | 198.100 | 3.800 | 1484.100 | 2552.10 | 138.03 |
| web | before | lua | 25 | 802.900 | 132.900 | 3.700 | 659.700 | 1599.20 | 99.66 |
| web | before | python | 5 | 803.700 | 134.100 | 3.800 | 950.600 | 1892.20 | 244.11 |
| web | before | ruby | 5 | 809.900 | 146.300 | 3.800 | 866.500 | 1826.50 | 662.98 |
| web | before | php | 5 | 806.200 | 133.100 | 3.700 | 521.800 | 1464.80 | 244.45 |
| web | compact | javascript | 3 | 811.000 | 139.300 | 3.000 | 310.900 | 1264.20 | 75.72 |
| web | compact | typescript | 3 | 808.800 | 135.900 | 2.800 | 426.600 | 1374.10 | 119.95 |
| web | compact | lua | 3 | 807.600 | 133.600 | 3.000 | 126.200 | 1070.40 | 89.42 |
| web | compact | python | 3 | 808.000 | 144.700 | 2.900 | 623.400 | 1579.00 | 233.02 |
| web | compact | ruby | 3 | 806.500 | 134.900 | 2.900 | 515.800 | 1460.10 | 622.41 |
| web | compact | php | 3 | 809.400 | 137.500 | 3.000 | 473.100 | 1423.00 | 204.27 |
| web | reuse | javascript | 1 | 813.500 | 133.300 | 3.000 | 335.900 | 1285.70 | 71.72 |
| web | reuse | typescript | 1 | 806.100 | 134.200 | 2.800 | 442.200 | 1385.30 | 116.47 |
| web | reuse | lua | 1 | 808.600 | 134.400 | 2.900 | 160.600 | 1106.50 | 89.39 |
| web | reuse | python | 1 | 806.400 | 135.000 | 2.800 | 496.100 | 1440.30 | 204.45 |
| web | reuse | ruby | 1 | 807.900 | 133.600 | 2.900 | 395.600 | 1340.00 | 517.78 |
| web | reuse | php | 1 | 807.600 | 135.500 | 2.700 | 456.100 | 1401.90 | 194.83 |
| web | fast | javascript | 0 | 806.600 | 148.800 | 0.000 | 0.500 | 955.90 | 35.31 |
| web | fast | typescript | 0 | 810.500 | 133.300 | 0.000 | 0.500 | 944.30 | 31.08 |
| web | fast | lua | 0 | 874.700 | 196.500 | 0.000 | 0.400 | 1071.60 | 31.17 |
| web | fast | python | 0 | 872.300 | 196.300 | 0.000 | 0.500 | 1069.10 | 31.22 |
| web | fast | ruby | 0 | 809.000 | 133.500 | 0.000 | 0.500 | 943.00 | 31.30 |
| web | fast | php | 0 | 808.200 | 135.400 | 0.000 | 0.500 | 944.10 | 31.41 |

## 第一阶段 AST 过滤与排序
独立 Rust 和 Chrome WASM 共用受限表达式引擎，复用 400 MiB 订单生成器，使用原语言脚本独立验证过滤、键与排列。保留工作区已有改动。

## 第一阶段复现方法

在 benchmarks/json-index 目录执行，环境和运行时与上一节相同。D 指向新建临时目录。macOS 使用 /usr/bin/time -l 与 ps，Chrome 通过仅监听回环地址的本地服务器加载引擎。实际运行使用临时 sysroot 和 rust-lld。

```sh
D=$(mktemp -d)
node phase-prepare.mjs "$D"
node six-build.mjs "$D" phase-worker.js
node phase-test.mjs "$D" reference
rustc --edition=2021 --cfg price_bench --test phase.rs -o "$D/phase-tests" && "$D/phase-tests"
rustc --edition=2021 --cfg price_bench -O phase.rs -o "$D/phase"
rustc --edition=2021 --cfg price_bench -O -C strip=symbols --crate-type cdylib --target wasm32-unknown-unknown phase.rs -o "$D/phase.wasm"
for i in 1 2 3; do
  node phase-test.mjs "$D" native > "$D/phase-native$i.log" || exit 1
  node phase-test.mjs "$D" web > "$D/phase-web$i.log" || exit 1
done
```

### 脚本与核对方法

完整 36 条表达式见 phase-cases.mjs。参考程序 phase-prepare.mjs 用生成器定义的边界逐行 JSON.parse，检查重复字段后按字典编码，数量和价格列取自实际文件。phase-oracle.mjs 把同一组 return 语句交给项目已有 Chrome 端 QuickJS、TypeScript 转译器、Wasmoon、Python、Ruby、PHP WASI 模块。每行 4 个过滤结果、1 个三位整数、1 个字符串字典匹配标志。Node 根据原语言返回的键用稳定升序生成参考排列，相同键保留原始序号；并未调用六种语言自身的 sort。字符串字段恒为商品加表情，参考程序逐条检查该值，Rust 端核对相同字典值。

被测端使用共用的 Rust 解析器。第一遍建立根索引，第二遍按实际字节范围扫描字段集，记录 price、id 与字典编号，字典复用 name、valid、tags 数量和 info.shop。未按脚本单独裁剪字段，未缓存排序键。编译时间包含分配 7000000 B 对照输出缓冲区。四个过滤条件和两个排序任务各自独立作用于全部 50 万行，排序含取键和生成有序行号。每行校验 14 字节，遍历过滤掩码、数字键、字符串匹配及两组排列。核对和传出结果不计入执行时间，浏览器在对照前停止内存采样。

- F1 为 price > 100。
- F2 为 valid 且（id 为 7 的倍数或 price × 2 ≥ 250）。
- F3 判断 name 字符串类型、语言对应的字符串长度、tags 长度和包含「商品」。样本 name 为「商品😀」，JS/TS 计 4 个 UTF-16 单元，Python/Ruby 计 3 个码点，Lua/PHP 计 10 个 UTF-8 字节。
- F4 为 index < length 且 info.shop = 123 且 id 不是 5 的倍数。
- S1 的键为 (id % 97) × 2 + info.shop，有 97 种键。
- S2 的键为 name。全部相同，验证稳定性。补充单测验证不同名字、重复值、非有限数字、布尔及其他无效项置尾和降序。

解析器仅覆盖已验证字段、类型与表达式子集，无法安全处理的语法会拒绝，未接正式编辑器的解释器回退。无通用任意对象、任意精度、脚本副作用或复杂语言运行时语义保证。原生内存为进程最大 RSS，Web 为每约 35 ms 采样的单一渲染进程最大增量，可能低估瞬时峰值。Web 第一次扫描含本地加载和实例化 WASM，未包含页面渲染或远程网络。

### 三轮中位数（毫秒）与最高采样内存（MiB）

|端|语法|根索引|提取|编译及分配|F1|F2|F3|F4|S1|S2|六项耗时|总耗时|峰值|
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| native | javascript | 437.30 | 687.72 | 0.36 | 2.68 | 14.35 | 15.14 | 16.27 | 35.29 | 3.79 | 87.52 | 1217.79 | 38.70 |
| native | typescript | 442.13 | 688.95 | 0.37 | 2.71 | 14.49 | 15.37 | 16.76 | 35.44 | 3.79 | 88.38 | 1242.84 | 36.77 |
| native | lua | 430.58 | 694.50 | 0.34 | 2.71 | 14.49 | 13.93 | 16.49 | 35.48 | 3.78 | 87.00 | 1213.42 | 36.77 |
| native | python | 433.92 | 689.22 | 0.36 | 2.78 | 14.54 | 12.89 | 16.86 | 35.64 | 3.81 | 86.81 | 1208.66 | 36.77 |
| native | ruby | 436.83 | 691.63 | 0.36 | 2.72 | 14.66 | 12.55 | 16.66 | 36.01 | 3.82 | 86.00 | 1223.82 | 36.77 |
| native | php | 440.20 | 688.04 | 0.35 | 2.73 | 14.20 | 11.78 | 16.39 | 35.54 | 3.71 | 84.45 | 1238.92 | 36.77 |
| web | javascript | 791.90 | 808.90 | 0.90 | 5.90 | 21.30 | 30.70 | 24.50 | 49.70 | 6.80 | 138.40 | 1749.30 | 51.03 |
| web | typescript | 784.30 | 810.00 | 0.90 | 6.20 | 21.10 | 31.30 | 25.20 | 50.50 | 6.70 | 141.10 | 1735.60 | 51.59 |
| web | lua | 788.90 | 845.20 | 1.00 | 6.20 | 22.10 | 29.40 | 25.10 | 50.00 | 6.90 | 140.20 | 1775.30 | 51.42 |
| web | python | 791.20 | 809.70 | 0.90 | 6.10 | 21.50 | 26.60 | 25.30 | 50.10 | 6.90 | 136.10 | 1738.70 | 51.39 |
| web | ruby | 791.30 | 809.40 | 1.00 | 6.00 | 21.80 | 27.40 | 25.60 | 50.60 | 7.00 | 139.00 | 1740.80 | 51.36 |
| web | php | 793.70 | 808.30 | 0.90 | 6.10 | 21.90 | 25.40 | 25.60 | 50.00 | 6.90 | 136.50 | 1741.50 | 51.38 |

原语言六组分别命中 249975、232143、500000、400000。原生和浏览器共 36 轮组合均逐字节比对通过。分项与总计分别取中位数。

## 接入前通用化验收
目标为任意静态字段、对象与数组、异常保护、原语言执行回退、字符串排序专项验证。保持编辑器入口与已有工作区改动。现阶段为可运行的独立预验原型。

通用执行器按根成员扫描两遍，先校验并计数，再逐项计算。支持静态嵌套路径、下标、局部变量别名、JS/TS 简单对象解构、Unicode 转义及精确十进制排序。数组使用 item/index/length，对象使用 key/value 并按 key 排序。动态访问或不能安全推断的运算交给原语言处理，保留原语言错误，例如 PHP ExactDecimal 乘法。原生回退在测试中借助 Node 连接现有脚本引擎。

Rust 单测 20 项通过。原生和 Chrome 各通过 32 个小样本用例，覆盖六种语言的动态回退。以下每端每种语言各跑一次，耗时为三个阶段之和在六种语言间的范围，内存取最大值。大样本均为 400 MiB、50 万条，均未触发回退。

|场景|Rust 原生耗时|原生峰值 RSS|Chrome WASM 耗时|渲染进程峰值增量|
|---|---:|---:|---:|---:|
|订单过滤后按数字排序|2.535–2.633 s|28.1 MiB|3.535–3.580 s|71.0 MiB|
|10 万种多语言名称稳定排序|1.665–1.688 s|34.6 MiB|2.487–2.527 s|72.6 MiB|

原生用 time -l 记录 Rust 进程，不含 Node 和独立脚本进程。Chrome 每 40 ms 采样，可能漏掉瞬时峰值。两列不宜直接比较。订单使用 F4 条件和 S1 整数键，六种原语言生成的结果和两端输出逐项与同一参考序列比对，40 万个位置全部一致。名称使用 data.lines[0].name，按 UTF-8 字节和原位置与 Buffer.compare 参考顺序核对 50 万项，未验证各语言本地化排序。

接入边界包括单成员 8 MiB、嵌套深度 128、每成员 65536 节点、排序键 4096 字节及逻辑结果预算 64 MiB。超限报错。尚需验证真实编辑器的文件切换、取消、过期结果隔离、只读预览、应用修改及远程 Web 数据传输。单成员仍需解析，超限时应保留查看和导出。

复现时在 benchmarks/json-index 下使用已配置的 wasm32-unknown-unknown、Playwright、项目 WASI 资源和本机脚本引擎，D 指向独立空临时目录。

```sh
export CARGO_TARGET_DIR="$D/target"
cargo test --offline
cargo build --offline --release
cargo build --offline --release --lib --target wasm32-unknown-unknown
node preflight-data.mjs "$D"
node order-reference.mjs "$D"
node six-build.mjs "$D" preflight-worker.js
for mode in small orders large; do
  for host in native web; do node preflight.mjs "$D" "$host" "$mode"; done
done
ln "$D/orders.json" "$D/phase.json"
node phase-prepare.mjs "$D"
node six-build.mjs "$D" phase-worker.js
node phase-test.mjs "$D" reference
node verify-order-reference.mjs "$D"
```
