# Node Tools Rust 服务和桌面端

在仓库根目录执行。需要 Node.js、pnpm、Rust stable。打包桌面端另需 Tauri 3 平台工具链、CMake 和 Ninja。首次构建需要联网下载 CEF。依赖版本见两个 Cargo.lock 和 pnpm-lock.yaml。

- 安装项目依赖：`pnpm install --frozen-lockfile`
- 测试：`cargo test --locked --manifest-path rust-server/Cargo.toml`
- 独立服务包：`pnpm --filter app-client run server`
- 完整打包：`pnpm --filter app-client run package`

完整打包先生成宿主平台服务端和 React 静态资源，再由 Tauri 将同一 Rust 库链接进桌面程序。macOS 默认打包将 DMG 保存到 app-client/release/，新包通过 hdiutil 校验并就位后，将发布目录、previous 子目录和默认构建目录里的旧版 Node Tools DMG 移到废纸篓。同版本重打包也保留旧包到废纸篓。桌面应用不启动独立服务端子进程，不携带 Node 运行时。打包时优先使用 NODE_TOOLS_FFMPEG 指定的目标平台可执行文件，其次使用项目 ffmpeg-static 二进制。若两者均缺失，运行时需另行提供 FFmpeg。

## 桌面后台运行

macOS 关闭窗口后可从状态栏恢复，Windows 可从任务托盘恢复。选择「启动界面」会显示原窗口。菜单「退出」直接退出整个应用。macOS 的 ⌘Q 会询问要在后台运行、取消还是退出 App。

「启用 MCP」默认勾选，和 MCP 设置页同步。关闭后本机和局域网的 MCP 请求都被拒绝，既有密钥与局域网偏好保留，其他桌面功能继续运行。已交给外部系统执行的操作不会被撤回。

「开机启动」默认关闭，勾选后在当前用户登录时以 `--background` 启动。macOS 使用用户 LaunchAgent，Windows 使用当前用户的 Run 注册表项。请先将应用安装到固定位置，移动应用后需在新位置重新勾选。系统的登录项权限也需要允许应用启动。

## macOS 图标与本机签名

桌面端使用 `app-client/src-tauri/icons/toolbox.png` 作为图标原稿。使用项目内 Tauri CLI 的 `icon` 命令生成 `icon.icns`、`icon.ico` 和 `icon.png`。

本机打包可在 `app-client/.macos-signing-identity` 保存一行 40 位十六进制代码签名身份指纹。该文件不提交。运行 `pnpm --filter app-client run package` 时优先使用这个身份，格式错误会停止构建。没有该文件时沿用 Tauri 的签名配置。使用 Apple Development 构建的版本用于本机开发验证，未做分发公证。

## 构建空间管理

- 项目根目录的 Cargo 配置让独立服务和桌面端共用 `rust-server/target`。调试与测试配置关闭调试符号和增量缓存。需要断点调试时，可用 `CARGO_PROFILE_DEV_DEBUG=1` 或 `CARGO_PROFILE_TEST_DEBUG=1` 临时开启。
- CEF 默认按版本和平台复用 `app-client/.cef/` 下的文件。已有 CEF 缓存可以通过 `CEF_PATH` 指定。
- 默认 macOS 打包成功后保留 DMG，移除临时 .app 和 Release 编译中间文件。完整打包耗时会增加。连续打包可用 `NODE_TOOLS_KEEP_BUILD=1 pnpm --filter app-client run package` 保留编译缓存。需要独立 .app 时用 `pnpm --filter app-client run package --bundles app`，使用 --bundles app dmg 时 DMG 同样进入发布目录，独立 .app 保留在 `rust-server/target/release/bundle/`。
- 单独运行 `pnpm --filter app-client run server` 保留服务端编译缓存。默认清理不会删除 `rust-server/target/package`。独立服务的默认数据目录位于该包内，勿直接删除整个 target 或执行无范围限制的 cargo clean。建议用 NODE_TOOLS_DATA 把长期使用的数据放到构建目录之外。
- 执行 `node --test app-client/scripts/artifacts.test.mjs` 可验证安装包归档、失败保留和清理范围。

## 独立部署

把 rust-server/target/package 里的 node-tools-server 和 web 目录一起部署到相同操作系统和架构的机器，运行 ./node-tools-server。默认监听 127.0.0.1:3000，可通过 NODE_TOOLS_BIND 改端口，NODE_TOOLS_WEB 和 NODE_TOOLS_DATA 可设置静态目录和可写数据目录。GET /healthz 供探活。不要把未鉴权的服务直接暴露到公网。

也可在生成独立服务包后运行以下命令。镜像在 Linux 内重新编译二进制，复用 web 资源和构建好的 HTTP、存储、图片和字体 QuickJS 脚本包。

```sh
docker build -t node-tools-rust ./rust-server
docker run --rm -p 127.0.0.1:3000:3000 -v node-tools-data:/opt/node-tools/data node-tools-rust
```

## 桌面运行

并行启动隔离测试实例时，设置 NODE_TOOLS_DATA 并将 NODE_TOOLS_CEF_CACHE 指向独立的绝对路径，避免与已运行实例争用浏览器缓存。内置服务优先监听 `127.0.0.1:47863`。启动时若端口已被占用，系统自动分配空闲端口，本次运行期间保持不变。下次启动重新尝试 47863。MCP 默认地址为 `http://127.0.0.1:47863/mcp`，请以「MCP 设置 → MCP 地址」显示的地址为准。局域网 MCP 默认关闭。在可信网络中打开「允许局域网访问」后，下拉列表会显示已监听的私网 IPv4 地址。局域网使用明文 HTTP，需要提供 MCP 密钥。文件共享开关独立控制。发生切换时，外部 MCP 客户端需要同步更新地址，局域网分享链接需重新复制。应用使用独立数据目录和每次启动生成的会话令牌。可设置 NODE_TOOLS_REMOTE 为可信 HTTPS 服务根地址或 HTTP 回环地址。这种模式直接加载远程网页，不启动本地服务。需对方同时提供页面和 API。例如已在本机启动原 Node Web 服务时，macOS 可运行：

```sh
NODE_TOOLS_REMOTE=http://127.0.0.1:3000 "/Applications/Node Tools.app/Contents/MacOS/node-tools"
```

## SQLite 数据

桌面端默认使用应用数据目录下的 data，macOS 上为 ~/Library/Application Support/local.nodetools.rust/data。独立服务默认使用可执行文件旁的 data。两者均支持 NODE_TOOLS_DATA。请勿让多个进程同时管理同一份密钥库。远程模式使用远端数据。

已有 app-store.db 时直接使用，不需要导入参数。要在空目录导入旧库，首次启动可以执行以下命令。

```sh
NODE_TOOLS_DATA="$HOME/node-tools-copy" NODE_TOOLS_IMPORT_SQLITE="$PWD/.sqlite/app-store.db" rust-server/target/package/node-tools-server
```

再次启动保留 NODE_TOOLS_DATA，去掉 NODE_TOOLS_IMPORT_SQLITE。导入使用 SQLite 在线备份，包含已提交的 WAL 数据，检查完整性和关键表，拒绝覆盖同名目标。源库以只读方式打开，结构升级在副本执行。原用户密钥继续使用。设备密钥绑定原机，换机前建议在原系统设置用户密钥。导入参数可指向 .sqlite 目录或其中的 app-store.db。程序同时备份同目录中存在的 cache.db、media-meta.db、reading-progress.db，原始密文无需解密。SQLite 会从 WAL 读取已提交记录，不要单独拷贝正在写入的 db 文件，也不用手工迁移 shm 和 wal。导入不会合并已有库。每个库单独建立快照，如需跨库一致，先停止原服务。

旧 cache.db 用于数据库元数据缓存，rust-cache.db 保存 Rust 自身派生缓存。媒体索引和阅读进度沿用旧表。共享配置 configs.json、共享文件、封面等位于 SQLite 外，导入不会复制这些文件。切换前请保留原数据目录备份，并检查共享路径。

## 已接入功能与兼容范围

- 密钥库、JSON 编辑器、脑图、字符串与代码转换、配置导入导出使用本地 Rust 服务。构建期复用原 TypeScript，运行期使用 QuickJS 和 Rust，保留原 Node.js 服务以便核对行为。
- MySQL 支持直连、TLS、Unix 下的 SSH、固定公钥、结构和数据浏览、SQL 工作台、事务、DDL、数据迁移及 MCP 权限检查。单表直接字段查询支持字段重排、别名和条件筛选。InnoDB 编辑按主键、唯一索引或全部基础列定位，在事务中锁定候选行，记录变化或匹配多行时回滚。联表、临时表、表达式及无法定位来源的结果保持只读。同一批次的多条 SELECT 分别保存编辑上下文。包含其他指令的混合批次仅显示只读结果。查询标签的 DDL、字段提示和跳转通过当前连接读取临时表，并检查会话有效性。
- Redis 支持概览、扫描、详情、常见类型读写、TTL 和批量操作。快速 SQL 支持自定义 DDL 和数据库导入。MCP 支持字符串、日志、数据库、Redis 和 HTTP 工具。
- Git 使用系统 git。下载、图片批处理、SVG 字体包和文字转 SVG 可在本地执行。桌面包未附带项目私有字体，可上传字体或指定 NODE_TOOLS_FONTS。旧版 DOC 以提取文本为主，复杂排版不保留。
- 腾讯 COS 使用原账户配置，支持存储桶、对象、预览和静态站点部署。单次上传上限 128 MiB。上传目录标记时显式发送零长度。部署时只对指定前缀启用清理，先确认该目录没有其他文件。
- 局域网共享默认关闭。桌面管理服务仅监听回环地址，启用共享项目或接收后，另在私有 IPv4 地址提供分享页、接收页和访客接口。Unix 下枚举可用网卡并跳过回环及点对点隧道。只在可信网络启用共享。独立服务通过 NODE_TOOLS_BIND 设置监听范围。支持分片上传、ZIP、媒体范围读取和进度。封面和转封装按 NODE_TOOLS_FFMPEG、包内 media/ffmpeg、系统 ffmpeg 的顺序查找。

## HTTP 客户端与 QuickJS

本机浏览器访问 `/http-client` 或使用桌面内嵌服务。独立服务的 HTTP 工作区仅允许回环连接和本机同源页面，暂不支持远程或容器端口转发访问。只运行可信脚本，脚本可以向网络发出请求，也可以访问工作区变量和已保存的关联请求。

集合、文件夹、请求、用例、环境变量、Cookie 和已保存请求的最近响应写入 app-store.db。关联请求限同一集合，自动 Cookie 在请求链结束后写回。新日志不保留明文请求快照。本地 Mock、Swagger 导入同步、ZIP 导入导出、循环执行、压测和统计已接入。压测复用原版调度计算、变量池、内存 Cookie 和报告存储。虚拟用户数可以超过 16，最多同时调度 24 个隔离执行任务，超出部分排队。高并发吞吐与原服务可能不同。

构建时 `build.rs` 使用 Node.js 和 esbuild 将已有 TypeScript 步骤、变量、继承、Mock、HeaderList 及断言逻辑打入二进制。运行时由 Rust 的 reqwest 发送请求，rquickjs 在每次主请求独立的 QuickJS 运行时内执行前后置脚本和脚本断言。支持 pm.environment、pm.request、pm.response、pm.test、pm.sendRequest、console.log、定时器及 Promise。require 仅提供 crypto-js 的 SHA1 十六进制签名兼容接口。Docker 构建使用打包脚本生成的 target/package/http.js。

单个脚本限时 3 秒，嵌套脚本共用外层时限。主请求链最多 150 秒、64 次请求、5 层关联，最多同时执行 4 条链。QuickJS 堆上限 96 MiB，发送接口载荷上限 32 MiB，响应正文保留前 4 MiB 并通过 truncated 标识截断。请求预览隐藏认证与 Cookie 头，响应或脚本日志仍可能包含敏感数据。

在仓库根目录验证，需要允许本机回环监听。测试使用临时目录与随机端口。设置 NODE_TOOLS_PG_BIN 指向含 initdb、pg_ctl 和 postgres 的目录可运行 PostgreSQL 集成测试。设置 NODE_TOOLS_FFMPEG 指向 FFmpeg 可执行文件可检查封面和视频转换。二进制 Word 对照测试使用 macOS textutil。

```sh
pnpm --filter app-client run server
# 需要本机可执行的 mysqld、redis-server、redis-cli 和 git
NODE_TOOLS_TEST_BIN=rust-server/target/package/node-tools-server node --import tsx --test --test-concurrency=1 rust-server/tests/*.mjs
node --import tsx --test server/tests/httpClientScript.test.ts server/tests/cosStaticSite.test.ts server/tests/imageBatchProcess.test.ts server/tests/imageBatchJobs.test.ts
```
