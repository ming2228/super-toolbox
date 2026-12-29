# 本地存储对照

独立目录，使用 Node 24、内置 node:sqlite 和 @tursodatabase/database/compat 原生同步绑定。在此目录运行。脚本只使用系统临时目录下新建的随机目录和一次性随机密钥。不要将任何业务库交给基准。主套件按 ABCD、DCBA、BDAC 三轮串行跑，每个测点独立进程，完成后关闭、重开核对并清理临时库。异常退出时临时库可能保留。建议保留至少 5 GiB 可用磁盘空间。

```sh
npm ci --prefix . --ignore-scripts --no-audit --no-fund
node run.mjs main > new-main.jsonl
node run.mjs scale > new-scale.jsonl
node run.mjs large > new-large.jsonl
node run.mjs layout > new-layout.jsonl
node run.mjs soak > new-soak.jsonl
node recovery.mjs > new-recovery.jsonl
node summary.mjs main scale large layout soak
```

最后一条汇总随附的结果。新一轮可用独立目录复制脚本与 package*.json，输出去掉 new- 前缀后再汇总。单测示例为 `node bench.mjs D loop 100000 8`，参数依次为方案、负载、写行数及逻辑任务数。cluster 要求行数能整除任务数。soak 使用运行器配置，持续 600 秒。

## 口径

- A 和 C 分别使用 SQLite WAL、Turso WAL，单个串行工作线程。B 使用 SQLite WAL 单写，混合负载另设读线程。D 是 Turso MVCC，每个逻辑任务独占一个线程和连接，显式 BEGIN CONCURRENT。四组均读回校验 synchronous=2，各有一个闲置建库连接。预编译参数化语句，不计启动和建库。
- rows 每事务 100 行，128 字节内容。A、B 在此同构，作为重复对照。scale 只调整 D 的实际写线程数，其他组改变逻辑任务数。100000 行在部分并发档有尾批。
- loop 每条结果含摘要、1 KiB 详情载荷及独立任务的快照更新。三份内容分别 AES-256-GCM 随机 IV 加密并编码为 Base64。各任务交错整数键，重开后逐条认证解密，核对快照与终值。fixed 改用相近长度固定文本。cluster 按任务分配连续整数键。each 强制每轮独立提交。未复刻生产复合主键、外键、密钥管理、QuickJS 或 Rust 调度。
- mix90 与 mix50 均共 10 万操作，分别读 90% 和 50%。读 256 行预置数据，插入新键。B 的读线程独立运行，D 每个线程交替读写，不能据此推断同一热点行的竞争或持续排队延迟。
- json 每块为同一段 256 KiB 合成合法 JSON 文本，测分块入库，未计解析、校验、索引及传输。100、500、1024 MiB。除 rows、each 外，A/C 每次一条，B/D 每批至多 32 条，JSON 每批至多 4 块。批量提交改变未提交窗口。
- soak 四个独立进程同时运行，每组目标 2048 行/秒，反复覆盖 256 条记录，检查最后一轮内容。用于稳定性观察，不能用作峰值排序。recovery 强制终止本脚本创建的子进程，再检查已提交结果、快照与未提交写入。单连接进程崩溃不等价于并发崩溃或硬件断电。

## 指标

ops 为每秒读写业务条数或块数，tx 为写事务总数。ms 从发出启动信号到收到所有线程统计结果，含统计传回，不含关库、最终检查点及回读。p50、p95、p99 是写事务服务时间（毫秒），含当批加密、重试，未计排队及凑批。readP99 和 maxRead 为单条点读毫秒数。cpuMs 为计时区间内进程 CPU 时间，rssKiB 是至计时结束时进程峰值 RSS（含运行时与线程），bytes 是关库前目录文件逻辑大小快照，均非引擎独占资源或累计写盘量。retries 只统计应用显式重试。三轮以各指标中位数汇总。
