# Super Toolbox Rust 服务和桌面端

使用 `./super-toolbox-server --version` 查看独立服务端版本，无需启动服务或解锁钥匙串。启动日志和 MCP 初始化响应也会显示服务端版本。

桌面应用名称为 Super Toolbox，独立服务程序为 `super-toolbox-server`。原仓库、桌面应用标识 `local.nodetools.rust`、数据路径、钥匙串标识、MCP 地址和认证方式保持不变。服务端优先读取 `SUPER_TOOLBOX_*`，未设置时回退到对应的 `NODE_TOOLS_*`。保留已配置的 MCP 客户端名称和令牌变量即可。迁移时沿用原数据目录，勿同时启动两份服务写入同一目录。macOS 可能要求重新授权钥匙串，应用路径更改后请重新勾选开机启动。

在仓库根目录执行。需要 Node.js、pnpm、Rust stable。打包桌面端另需 Tauri 3 平台工具链、CMake 和 Ninja。首次构建需要联网下载 CEF。依赖版本见两个 Cargo.lock 和 pnpm-lock.yaml。

- 安装项目依赖：`pnpm install --frozen-lockfile`
- 测试：`cargo test --locked --manifest-path rust-server/Cargo.toml`
- 独立服务包：`pnpm --filter app-client run server`
- Windows 桌面端默认交付 NSIS 安装包（`*-setup.exe`）。在 Windows 上执行 `pnpm --filter app-client run package`，在 `rust-server/target/release/bundle/nsis/` 查找安装程序。交付前验证安装、启动和卸载。
- macOS 桌面端默认交付 `.dmg`。在 macOS 上执行 `pnpm --filter app-client run package`，在 `app-client/release/` 查找磁盘映像。

Windows 默认先用 Tauri 编译桌面程序，再由 `app-client/scripts/windows.nsi` 生成当前用户安装包。需要 NSIS 3，可用 `MAKENSIS` 指定 makensis.exe，或使用 Tauri 本地 NSIS 缓存、系统 PATH。建议在 Visual Studio 开发者终端运行，脚本会从 `VCINSTALLDIR` 查找 VC143 运行库，也可用 `SUPER_TOOLBOX_VC_CRT` 指定对应架构的 CRT 目录。

仅在明确要求时交付其他格式。Windows 的独立主程序和免安装 ZIP、macOS 的独立 `.app` 均不能替代默认安装包。

完整打包先生成宿主平台服务端和 React 静态资源，再由 Tauri 将同一 Rust 库链接进桌面程序。macOS 默认打包将 DMG 保存到 app-client/release/，新包通过 hdiutil 校验并就位后，将发布目录、previous 子目录和默认构建目录里的旧版 Super Toolbox DMG 移到废纸篓。同版本重打包也保留旧包到废纸篓。桌面应用不启动独立服务端子进程，不携带 Node 运行时。打包时优先使用 SUPER_TOOLBOX_FFMPEG 指定的目标平台可执行文件，其次使用项目 ffmpeg-static 二进制。若两者均缺失，运行时需另行提供 FFmpeg。

## 桌面后台运行

macOS 关闭窗口后可从状态栏恢复，Windows 可从任务托盘恢复。选择「启动界面」会显示原窗口。菜单「退出」直接退出整个应用。macOS 的 ⌘Q 会询问要在后台运行、取消还是退出 App。

「启用 MCP」默认勾选，和「服务端设置」同步。关闭后本机和局域网的 MCP 请求都被拒绝，既有密钥与局域网偏好保留，其他桌面功能继续运行。已交给外部系统执行的操作不会被撤回。

App 的 Web 服务默认关闭。root 可在「服务端设置」中开启，默认地址为 `http://127.0.0.1:47865`。端口被占用时，App 会自动分配可用端口，请使用页面实际显示的地址。局域网访问需要另外开启。关闭 Web 会注销浏览器会话，保留局域网开关偏好，不影响桌面会话及 MCP。浏览器与 App 使用同一份账号和工作区，浏览器必须使用密码登录，包括本机的 root。免密 root 请先在 App 内设置密码。Web 服务随 App 退出而停止。

「开机启动」默认关闭，勾选后在当前用户登录时以 `--background` 启动。macOS 使用用户 LaunchAgent，Windows 使用当前用户的 Run 注册表项。请先将应用安装到固定位置，移动应用后需在新位置重新勾选。系统的登录项权限也需要允许应用启动。

## macOS 图标与本机签名

桌面端使用 `app-client/src-tauri/icons/toolbox.png` 作为图标原稿。使用项目内 Tauri CLI 的 `icon` 命令生成 `icon.icns`、`icon.ico` 和 `icon.png`。

本机打包可在 `app-client/.macos-signing-identity` 保存一行 40 位十六进制代码签名身份指纹。该文件不提交。运行 `pnpm --filter app-client run package` 时优先使用这个身份，格式错误会停止构建。没有该文件时沿用 Tauri 的签名配置。使用 Apple Development 构建的版本用于本机开发验证，未做分发公证。

## 构建空间管理

- 项目根目录的 Cargo 配置让独立服务和桌面端共用 `rust-server/target`。调试与测试配置关闭调试符号和增量缓存。需要断点调试时，可用 `CARGO_PROFILE_DEV_DEBUG=1` 或 `CARGO_PROFILE_TEST_DEBUG=1` 临时开启。
- CEF 默认按版本和平台复用 `app-client/.cef/` 下的文件。已有 CEF 缓存可以通过 `CEF_PATH` 指定。
- 默认 macOS 打包成功后保留 DMG，移除临时 .app 和 Release 编译中间文件。完整打包耗时会增加。连续打包可用 `SUPER_TOOLBOX_KEEP_BUILD=1 pnpm --filter app-client run package` 保留编译缓存。需要独立 .app 时用 `pnpm --filter app-client run package --bundles app`，使用 --bundles app dmg 时 DMG 同样进入发布目录，独立 .app 保留在 `rust-server/target/release/bundle/`。
- 单独运行 `pnpm --filter app-client run server` 保留服务端编译缓存。默认清理不会删除 `rust-server/target/package`。独立服务的默认数据目录位于该包内，勿直接删除整个 target 或执行无范围限制的 cargo clean。建议用 SUPER_TOOLBOX_DATA 把长期使用的数据放到构建目录之外。
- 执行 `node --test app-client/scripts/artifacts.test.mjs` 可验证安装包归档、失败保留和清理范围。

## 独立部署

把 rust-server/target/package 中的 super-toolbox-server（Windows 为 super-toolbox-server.exe）和 web 目录部署到相同系统和架构的机器。运行 ./super-toolbox-server，默认访问 http://127.0.0.1:47864 。GET /healthz 可用于探活。

首次运行会在程序旁生成带注释的 config.toml。若程序目录只读，请预先放置配置文件。更新时仅替换程序及 web，保留配置与完整数据目录。

```toml
[server]
host = "127.0.0.1"
port = 47864
data_dir = "./data"
web_enabled = true
web_dir = "./web"
web_origins = []
```

- 修改后重启生效。SUPER_TOOLBOX_BIND（主机:端口）、SUPER_TOOLBOX_DATA、SUPER_TOOLBOX_WEB 优先于配置文件，其次使用内置默认值。相对路径从程序所在目录解析。Windows 可写 D:/node-tools/data。数据目录要可写且不能放在公开的 web 下。
- 端口范围 1 到 65535。端口占用或配置错误会终止启动，不会换端口。桌面内置模式保持原端口策略，不读取该文件。
- 首次运行先在服务器终端设置 root 密码。选 1 随机生成，保存成功后仅在当前终端显示一次。选 2 手动输入并确认，输入不回显。取消后退出，下一次启动继续初始化。完成后浏览器提供账号密码登录和密钥找回，重启不会再次提示或显示密码。
- 桌面与独立服务端统一要求新密码为 8 至 128 个 Unicode 码点，区分大小写，禁止空格、制表符、换行等空白字符。已有密码仍可用于登录或验证当前密码。仅桌面内置服务的 root 可免密。
- 在“用户与权限 → 数据共享”中向已有对应功能权限的下级共享 MySQL、Redis、腾讯 COS 连接。详见[连接共享与撤销](../docs/2026-12-18-用户与权限.md#连接共享)。
- 使用“用户与权限”创建下属、分配功能和角色。Web 和远程连接登录默认有效 7 天。页面打开时，剩余不足 24 小时会自动续期至 7 天。关闭页面期间不会自动续期。服务重启后可继续使用有效会话。重置密码、禁用和删除会使对应会话失效。桌面局域网分享监听与系统下载管理不在独立服务中启用。MCP 使用独立的个人密钥。独立服务按 TCP 对端地址判断是否为本机，局域网访问还需监听对应网卡并启用局域网开关。反向代理经回环地址转发时会被视为本机，请在代理端单独限制 /mcp 的访问来源。

### Web 登录时指定其他服务

Web 登录页优先使用网址中的 `?server=` 参数预填服务地址，例如 `https://web.example.com/?server=https%3A%2F%2Fapi.example.com`。缺少该参数时优先使用上次选择的地址，再使用前端构建变量 `VITE_API_ORIGIN`。参数无效时输入框留空。留空时需手动填写服务地址，同源部署可填写当前网页的 `location.origin`。登录前请核对服务地址。

Web 自动将登录令牌和到期时间写入 localStorage，按服务的协议、主机和端口隔离。在当前用户菜单选择「切换服务」即可复用已有登录。相同网页来源的标签页共享同一服务的已保存凭证。浏览器、App 和其他设备可同时使用同一账号，各自登录、续期和退出。共享设备用完请主动退出。服务端在 accounts.db 中只保存令牌摘要、账号 ID 和到期时间。升级前的内存会话需重新登录一次。

若网页位于 `https://web.example.com`，登录时填写 `https://api.example.com`，请在 **API 所在独立服务** 的 config.toml 中配置并重启。

```toml
[server]
web_origins = ["https://web.example.com"]
```

已有 `[server]` 时只添加配置项。每项填写前端页面的 `location.origin`，包含协议和非默认端口，不带路径或通配符。缺省或空数组仅允许同源。只添加可信前端，远程访问请使用 HTTPS。反向代理需透传 Origin、OPTIONS 预检和响应中的跨域头。账号权限仍然生效，跨域授权不包含桌面服务连接、系统下载或 /mcp。

### 前后端分开部署

1. 在独立服务的 `config.toml` 的 `[server]` 下设置 `web_enabled = false`，重启后只提供 API，无需部署 web 目录。旧配置未写此项时仍提供页面。以下示例让 Rust 监听同机的 `127.0.0.1:47864`。
2. 将 `rust-server/target/package/web/` 的内容复制到 Nginx 的 `/srv/node-tools/web/`，确保该目录直接包含 `index.html` 和 `bundled/`。配置、程序和数据都放在该目录之外。
3. 将以下内容放进 Nginx 的 `http` 块，替换域名和证书路径，确认已加载 `mime.types`。用 `nginx -t` 检查后重载。浏览器只访问 `https://tools.example.com/`，前端直接使用同源接口路径，不加 `/api` 前缀。

```nginx
map "$request_method:$http_accept" $node_tools_page {
    default 0;
    ~*^GET:.*text/html 1;
}

server {
    listen 443 ssl;
    server_name tools.example.com;
    ssl_certificate /etc/nginx/tls/tools.fullchain.pem;
    ssl_certificate_key /etc/nginx/tls/tools.key;
    root /srv/node-tools/web;
    client_max_body_size 128m;
    proxy_read_timeout 180s;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;

    location = /mcp {
        # 按需增加可信客户端地址。代理通过回环连接后端，须在此限制来源。
        allow 127.0.0.1;
        allow ::1;
        deny all;
        proxy_pass http://127.0.0.1:47864;
    }
    location = /healthz {
        proxy_pass http://127.0.0.1:47864;
    }
    location /localFiles/ {
        proxy_pass http://127.0.0.1:47864;
    }
    location = /index.html {
        add_header Cache-Control no-store;
    }
    location /bundled/ {
        try_files $uri =404;
    }
    location / {
        # GET /accounts、/redis 等页面导航与同名接口共用路径。
        if ($node_tools_page) { rewrite ^ /index.html last; }
        try_files $uri @node_tools_api;
    }
    location @node_tools_api {
        proxy_pass http://127.0.0.1:47864;
    }
}
```

验证时访问 `/healthz` 应得到 JSON，在浏览器直接刷新 `/accounts` 应能加载页面。登录请求和 `/mcpSettings` 等接口应返回后端响应。请保留外部 Host 及非默认端口，否则同源校验可能拒绝请求。

### 服务端设置与 MCP 权限

- App 和独立服务中只有 root 可以使用「服务端设置」，管理 MCP 服务、局域网访问和「授权访问目录」。托盘开关要求本地 root 处于登录状态。退出登录不改变全局开关，已启用的密钥仍可用于后台服务。
- 可通过直接授权、角色或全体下级授权分配「MCP 设置」。用户只能管理自己的密钥。每次调用使用密钥所属账号的工作区，工具权限取密钥配置与账号当前功能权限的交集。「授权访问目录」涉及服务所在设备的文件，仅对 root 开放。
- 账号或上级被冻结、删除，或者账号失去「MCP 设置」时，密钥暂停使用。恢复有效授权后自动恢复，手动停用的密钥保持停用。单项业务权限丢失只暂停对应工具。永久删除账号同时删除密钥和归属索引。
- 远程部署应通过可信 HTTPS 反向代理并保留外部 Host（含非默认端口）。建议同源提供网页和 API，跨域时按上文配置可信前端。仅向可信成员开放，Git、下载、文件浏览等功能使用服务进程的主机权限，账号数据隔离不能代替系统文件和网络隔离。请使用专用系统用户和受限挂载。

在「MCP 设置」创建个人密钥，按需选择工具权限。客户端使用 Streamable HTTP，地址为服务根地址加 `/mcp`，请求头为 `Authorization: Bearer <个人密钥>`。以下示例从环境变量读取密钥，查询独立服务允许使用的工具。请把 `SUPER_TOOLBOX_MCP_KEY` 设为刚创建的密钥，避免将明文写入脚本或提交到仓库。

```sh
curl -sS http://127.0.0.1:47864/mcp \
  -H "Authorization: Bearer ${SUPER_TOOLBOX_MCP_KEY:?请先设置个人密钥}" \
  -H 'Content-Type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

### 恢复密钥与找回密码

App 和网页均可在“用户与权限 → 我的恢复密钥”生成、重新生成或撤销自己的密钥。已有登录密码时需要验证当前密码。密钥只显示一次，可复制或下载为明文 TXT，请妥善保存。重新生成或撤销会立即作废上一把密钥，普通修改密码不作废。服务端只保存与账号绑定的摘要，业务备份不包含密钥。

在登录或切换账号时选择“忘记密码”，输入用户名、恢复密钥和新密码，确认后重新登录。成功后该密钥失效，目标账号的旧会话全部注销，业务数据和权限保留。请重新生成并备份新密钥。被冻结或停用的账号须先恢复正常状态。

下级用户同时丢失密码与密钥时，可联系上级重置密码。root 无上级，也没有命令行强制重置功能。若 root 无法登录且无可用密钥，只能停止服务，移走实际配置的整个数据目录，重新初始化，按需导入之前单独导出的业务备份。不要只删除账号库。

### 首次无交互启动

systemd、Docker 等可用 SUPER_TOOLBOX_ROOT_PASSWORD_FILE 指定密码文件路径，或用 SUPER_TOOLBOX_ROOT_PASSWORD 提供密码。只设置其中一个，优先使用受权限保护的文件。文件内容须为 UTF-8 纯密码，不能有 BOM、引号包裹或末尾换行。写入时可用 printf '%s' "$password"，不要用自动追加换行的 echo。未提供密码且没有交互终端时，未设密的独立服务会报错退出。

已设置 root 密码的工作区会忽略这两个变量。初始化成功后请移除临时配置，后续通过“用户与权限”修改密码。

### Docker

也可在生成独立服务包后运行以下命令。镜像在 Linux 内重新编译二进制，复用 web 资源和构建好的 HTTP、存储、图片和字体 QuickJS 脚本包。

```sh
docker build -t super-toolbox-server ./rust-server
docker run --rm -it -p 127.0.0.1:47864:47864 -v node-tools-data:/opt/node-tools/data super-toolbox-server
```

## 桌面运行

并行启动隔离测试实例时，设置 SUPER_TOOLBOX_DATA 并将 SUPER_TOOLBOX_CEF_CACHE 指向独立的绝对路径，避免与已运行实例争用浏览器缓存。内置服务优先监听 `127.0.0.1:47863`。启动时若端口已被占用，系统自动分配空闲端口，本次运行期间保持不变。下次启动重新尝试 47863。MCP 默认地址为 `http://127.0.0.1:47863/mcp`，请以界面显示的 MCP 地址为准。局域网 MCP 默认关闭。root 可在可信网络中通过「服务端设置」打开「允许局域网访问」后，下拉列表会显示已监听的私网 IPv4 地址。局域网使用明文 HTTP，需要提供 MCP 密钥。文件共享开关独立控制。发生切换时，外部 MCP 客户端需要同步更新地址，局域网分享链接需重新复制。应用使用独立数据目录和每次启动生成的会话令牌。

### App 服务连接

在登录页或侧栏下方打开「服务连接」，添加服务名称和地址，测试后保存。切换前请保存正在编辑的内容。切换将重载工具，其他服务的登录状态保留到退出登录或服务端会话过期。连接名称和地址保存在本机数据目录的 service-connections.json。此文件不含密码或登录令牌。新版 WebView 将远程凭证按连接 ID 分开保存，修改服务地址会分配新的 ID。桌面本地账号仍沿用原有登录流程。

- 连接其他 App 时，请让对方的 root 开启 Web 和局域网访问，填写对方「服务端设置」中的 Web 局域网地址，不能填桌面内部地址或 MCP 地址。独立服务可使用纯 API 模式。支持 HTTPS 根地址，回环及私网 IPv4 可使用 HTTP。明文 HTTP 只适合可信网络。
- App 始终运行内置服务并加载随附的前端。切换后 MCP 设置和服务端设置属于选中的服务，系统托盘控制本机服务。本地 MCP、Web 和文件共享继续运行。
- 桌面导出文件保存到当前设备下载目录，记录按服务及用户隔离。指定服务端目录的批量任务仍在对应服务端执行。修改连接地址或删除连接会清除该连接在本机的登录状态和偏好，不会删除远端账号及业务数据。
- 环境变量 SUPER_TOOLBOX_REMOTE 兼容旧启动方式，启动时添加或选择对应连接。例如：

```sh
SUPER_TOOLBOX_REMOTE=http://127.0.0.1:47864 "/Applications/Super Toolbox.app/Contents/MacOS/super-toolbox"
```

## SQLite 数据

桌面端默认使用应用数据目录下的 data，macOS 上为 ~/Library/Application Support/local.nodetools.rust/data。独立服务默认使用可执行文件旁的 data。两者均支持 SUPER_TOOLBOX_DATA。请勿让多个进程同时管理同一份密钥库。远程模式使用远端数据。

账号库 accounts.db、隐藏的主密钥记录和 root 工作区在数据目录下，下属的工作区位于 user-data/<UUID>/。请停止服务后整体备份，保留隐藏文件。macOS 和 Windows 还依赖原系统账号的钥匙串或 DPAPI。Linux 应限制数据目录为服务用户独占，保留主密钥文件权限。跨机器迁移业务数据请用导出和导入。

未使用用户级加密的旧工作区不能直接打开。请保留旧目录，选择新数据目录初始化后导入 .ntshare 备份。独立端不再接受 SUPER_TOOLBOX_IMPORT_SQLITE。

### 从旧 Node.js 版恢复 HTTP 客户端

1. 保留旧数据库及其同目录文件。在新版源码根目录运行 `pnpm run backup:http`，默认只读打开 `.sqlite/app-store.db`。旧库位于其他目录时运行 `pnpm run backup:http "/完整路径/app-store.db"`。无需启动旧服务。
2. 若旧库启用了 Vault，按提示输入旧密钥。另设备份分享密钥，核对终端输出的数量。加密备份保存到 `~/Downloads/node-tools-http-*.ntshare`。文件包含认证、Cookie、环境变量和历史响应，请与密钥分开保管。
3. 在支持 HTTP 备份的新版中保存编辑、停止运行中的任务，打开左下角「导入」，选择文件，输入分享密钥并核对预览。已有 HTTP 数据时默认跳过。选择「整体覆盖」会替换整个 HTTP 工作区，建议先单独导出目标工作区。恢复后 Mock 保持关闭。

后续从「导出」手动勾选「HTTP 客户端」即可备份。未保存的编辑、运行状态和请求引用的本地附件文件不包含在备份内。

## 已接入功能与兼容范围

- 密钥库、JSON 编辑器、脑图、字符串与代码转换、配置导入导出使用本地 Rust 服务。构建期复用原 TypeScript，运行期使用 QuickJS 和 Rust，保留原 Node.js 服务以便核对行为。
- MySQL 支持直连、TLS、Unix 下的 SSH、固定公钥、结构和数据浏览、SQL 工作台、事务、DDL、数据迁移及 MCP 权限检查。单表直接字段查询支持字段重排、别名和条件筛选。InnoDB 编辑按主键、唯一索引或全部基础列定位，在事务中锁定候选行，记录变化或匹配多行时回滚。联表、临时表、表达式及无法定位来源的结果保持只读。同一批次的多条 SELECT 分别保存编辑上下文。包含其他指令的混合批次仅显示只读结果。查询标签的 DDL、字段提示和跳转通过当前连接读取临时表，并检查会话有效性。
- Redis 支持概览、扫描、详情、常见类型读写、TTL 和批量操作。快速 SQL 支持自定义 DDL 和数据库导入。MCP 支持字符串、日志、数据库、Redis 和 HTTP 工具。
- 日志分析在网页中通过 Web Worker 按完整行并行检索，最多 6 个 Worker。App 使用本机 Rust 服务，单文件或目录均由系统选择器授权，支持 .log 和 .txt。即使登录远程服务，也仅向远端验证会话和功能权限。日志路径、内容及搜索词留在本机。桌面缓存保存在应用数据目录的 log-cache 子目录，按服务、用户及所选来源区分，网页原有目录缓存不变。
- 隐藏 App 窗口后，已提交的搜索和时间定位会继续运行，恢复窗口即可读取结果。停止任务、切换日志来源或退出 App 会中止原任务。系统休眠时任务也会暂停。磁盘缓存仅保存命中行号区间，清除缓存会重新读取该来源。
- Git 使用系统 git。下载、图片批处理、SVG 字体包和文字转 SVG 可在本地执行。桌面包未附带项目私有字体，可上传字体或指定 SUPER_TOOLBOX_FONTS。旧版 DOC 以提取文本为主，复杂排版不保留。
- 腾讯 COS 使用原账户配置，支持存储桶、对象、预览和静态站点部署。单次上传上限 128 MiB。上传目录标记时显式发送零长度。部署时只对指定前缀启用清理，先确认该目录没有其他文件。
- 局域网共享默认关闭。桌面管理服务仅监听回环地址，启用共享项目或接收后，另在私有 IPv4 地址提供分享页、接收页和访客接口。Unix 下枚举可用网卡并跳过回环及点对点隧道。只在可信网络启用共享。独立服务通过 SUPER_TOOLBOX_BIND 设置监听范围。支持分片上传、ZIP、媒体范围读取和进度。封面和转封装按 SUPER_TOOLBOX_FFMPEG、包内 media/ffmpeg、系统 ffmpeg 的顺序查找。

## HTTP 客户端与 QuickJS

本机浏览器访问 `/http-client` 或使用桌面内嵌服务。独立服务的 HTTP 工作区要求登录并持有 HTTP 客户端权限。只运行可信脚本，脚本可以向网络发出请求，也可以访问工作区变量和已保存的关联请求。

集合、文件夹、请求、用例、环境变量、Cookie 和已保存请求的最近响应写入 app-store.db。关联请求限同一集合，自动 Cookie 在请求链结束后写回。新日志不保留明文请求快照。本地 Mock、Swagger 导入同步、ZIP 导入导出、循环执行、压测和统计已接入。压测复用原版调度计算、变量池、内存 Cookie 和报告存储。虚拟用户数可以超过 16，最多同时调度 24 个隔离执行任务，超出部分排队。高并发吞吐与原服务可能不同。

构建时 `build.rs` 使用 Node.js 和 esbuild 将已有 TypeScript 步骤、变量、继承、Mock、HeaderList 及断言逻辑打入二进制。运行时由 Rust 的 reqwest 发送请求，rquickjs 在每次主请求独立的 QuickJS 运行时内执行前后置脚本和脚本断言。支持 pm.environment、pm.request、pm.response、pm.test、pm.sendRequest、console.log、定时器及 Promise。require 仅提供 crypto-js 的 SHA1 十六进制签名兼容接口。Docker 构建使用打包脚本生成的 target/package/http.js。

单个脚本限时 3 秒，嵌套脚本共用外层时限。主请求链最多 150 秒、64 次请求、5 层关联，最多同时执行 4 条链。QuickJS 堆上限 96 MiB，发送接口载荷上限 32 MiB，响应正文保留前 4 MiB 并通过 truncated 标识截断。请求预览隐藏认证与 Cookie 头，响应或脚本日志仍可能包含敏感数据。

在仓库根目录验证，需要允许本机回环监听。测试使用临时目录与随机端口。设置 SUPER_TOOLBOX_PG_BIN 指向含 initdb、pg_ctl 和 postgres 的目录可运行 PostgreSQL 集成测试。设置 SUPER_TOOLBOX_FFMPEG 指向 FFmpeg 可执行文件可检查封面和视频转换。二进制 Word 对照测试使用 macOS textutil。

```sh
pnpm --filter app-client run server
# 需要本机可执行的 mysqld、redis-server、redis-cli 和 git
SUPER_TOOLBOX_TEST_BIN=rust-server/target/package/super-toolbox-server node --import tsx --test --test-concurrency=1 rust-server/tests/*.mjs
node --import tsx --test server/tests/httpClientScript.test.ts server/tests/cosStaticSite.test.ts server/tests/imageBatchProcess.test.ts server/tests/imageBatchJobs.test.ts
```

## HTTP 客户端协作

1. 在 HTTP 客户端打开「协作」，从「待发布」选择要公开的内容，核对请求体、脚本和地址中是否包含私人凭据，再点「发布所选变更」。
2. 在「用户与权限 → 数据共享」勾选合集、文件夹或单条请求，指定下级或角色模板。接收人须有 HTTP 客户端功能权限。使用者可以保存个人改动、新增示例，编辑者还可在获授权的目录内新增请求。允许转共享时，下游权限受原授权链限制。
3. 接收人可提交合并申请。原持有人按字段合入工作区，核对后另行发版。接收人自行接受更新，也可以恢复至个人基准。个人环境变量和 Cookie 不随授权传递。
4. 删除与恢复立即变更公共状态，仅涉及目标已发布内容。软删除按同合集规范化地址限制重建，忽略方法、查询串和片段。永久删除后释放限制。下架不撤回已经发出的请求。
5. 普通 HTTP 备份不包含协作历史和授权。存在已发布资源或回收站内容时，避免用覆盖式导入替换工作区。

隔离验收脚本为 `rust-server/tests/http-collaboration-ui.mjs`。只在全新测试目录使用，以独立服务提供 Web 页面，设置 NT_URL 和 NT_PASSWORD，准备 Playwright 和 Chrome 后运行。测试会创建账号及测试合集。
