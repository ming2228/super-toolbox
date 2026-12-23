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

### 项目运行（Java / Maven）

本机 root 在「服务端设置 → 项目运行信任目录」中添加、编辑或删除授权，再进入「项目运行」查看配置。点击「选择目录」可从服务端主目录或磁盘根目录逐层展开，确认后回填路径。目录树仅加载当前层，不列出文件、点号开头的目录和符号链接。也可以手动输入绝对路径或 `~/`。单个项目需要根目录含 pom.xml。项目集合递归扫描，遇到 Maven 项目后不再深入其子模块。只有勾选并保存的项目会获得授权，新增项目需要重新扫描并勾选。

保存立即生效，清单加密保存在数据目录的 `java-trust.v1.enc`。撤销前需停止对应任务。撤销后隐藏运行配置，保留项目文件和加密快照。独立服务可选用 `SUPER_TOOLBOX_RUNNER_ROOTS` 初始化清单，多个绝对路径在 macOS / Linux 使用冒号、Windows 使用分号分隔。首次保存后仅使用已保存的清单，即使清空后重启也不会恢复初始授权。

```sh
# 在有 super-toolbox-server 和 web 的服务包目录执行，替换项目路径
SUPER_TOOLBOX_BIND=127.0.0.1:47981 \
SUPER_TOOLBOX_DATA="$HOME/.node-tools-java/data" \
SUPER_TOOLBOX_RUNNER_ROOTS="$HOME/work/my-service" \
./super-toolbox-server
```

登录独立服务的同源网页，服务地址填 `http://127.0.0.1:47981`。root 管理只允许本机访问。已获授权的下级账号可以连接服务端，按账号权限使用 root 已配置的项目。项目构建插件和应用以当前操作系统用户身份执行，只授权自己信任的代码。

#### 项目文件与本机密钥

第一次在「项目运行」打开授权的项目时，优先读取项目根目录的 `.super-toolbox`。没有配置时，从本机旧加密快照迁移，尚未转换的项目会自动读取 IDEA，保留工具内已有的同名配置。不会启动程序或写回 IDEA。后续用「导入 IDEA 配置」手动同步，覆盖前需确认。外部修改 JSON 后点击左侧刷新图标，替换活动配置前需先停止相关任务。无效配置或未刷新的外部变更会阻止启动。

切换 Git 分支后，本机 root 可在「项目运行」选择项目并点击刷新图标，或在对应提示中选择「重新扫描」。只会检查该受信任项目。已有启动配置时读取当前分支文件。若全部启动配置消失，保留服务端快照并暂停启动，确认需要沿用旧配置后选择「恢复之前的配置」。恢复不会自动启动，也不会覆盖已经出现的运行文件。若没有快照，重新扫描会尝试读取 IDEA 配置，仍为空时可手动新建。

| 位置 | 内容 |
| --- | --- |
| `.super-toolbox/project.json` | version 1，type 为 maven，公共 jdk 和 maven.settings、profile、env |
| `.super-toolbox/run/*.json` | version 1，name、module、mainClass、workingDirectory、springProfile、vmOptions、arguments、env 和可选共享 port。jdk、settings、profile、buildEnv 可覆盖项目默认值 |
| `.super-toolbox/local/overrides.json` | version 1，runs 以配置名为键，端口和本机路径覆盖共享配置。工具维护 `.super-toolbox/.gitignore` 中的 /local/ |
| 数据目录 `java-projects.v1.enc` | 原本机加密库，保存变量值和快照，不能随项目提交 |

工具生成的环境变量只保存同名引用，例如 `"JOOQ_URL": "${secret:JOOQ_URL}"`。本机密钥按项目、配置名和编译/启动阶段隔离。复制共享配置到其他机器后，编辑配置补齐缺失值。手写的普通环境变量允许使用字面量。启动类、JVM 选项及程序参数属于共享配置，切勿在这些字段写入敏感信息。提交前请检查差异。移除会删除对应运行 JSON 和本机配置，保留源码和 IDEA 文件。

#### 项目与启动配置

本机 root 可在「项目运行」左栏点击刷新旁的「+」，跳转至「服务端设置 → 项目运行信任目录」。左栏切换项目，右侧启动方案下拉框旁可「新建启动配置」或「导入 IDEA 配置」。各项目独立命名。

本机 root 在「用户与权限 → 项目授权」选择下级账号。勾选后默认「查询权限」，可切换为「完整权限」。权限统一覆盖所有已授权项目，包括以后由 root 新增的项目。旧版按项目授予的权限不会自动扩大，升级后需重新授权。撤权不终止已启动的共享实例。

- 查询权限可查看配置详情、状态、日志、源码和只读调试信息，也可在「项目运行」查看工具和下载新版本。敏感配置值会隐藏。查询不会执行配置迁移。
- 完整权限还可管理 JDK、Maven 和启动配置，执行编译、构建、启停、重启及调试。仅授予可信账号，项目代码以服务进程的系统身份运行。
- 只有本机 root 能扫描项目、增删项目信任目录和更改授权。下级账号不能通过 Web 或 MCP 扩大项目范围。

「复制配置」打开当前方案的可编辑副本。副本沿用原端口、环境变量和启动参数，保存前可修改。若要同时运行两个实例，请指定不同的端口。保存后切换到新方案。取消不会写入文件。原方案运行时允许复制，原进程、日志和断点不会复制。删除配置只影响所选方案。

#### 缩短命令行与启动参数

「编辑配置 → 缩短命令行」对应运行配置中的 `shortenCommandLine`。普通启动、Debug 启动、重启和 MCP 启动使用相同规则。新建和旧版缺省配置使用 `auto`。自动模式读取实际 JDK 的 release 或 version.txt，9 及以上选 `argfile`，8 及以下或无法识别时选 `manifest`，不按命令长度判断。日志显示实际使用的模式。手动选择 `none` 直接传入类路径，适用于需要读取完整 java.class.path 的框架。指定 `argfile` 要求识别到 JDK 9 或更高版本。

工具只缩短类路径。临时 JAR 的清单引用依赖和 classes 目录，临时参数文件只包含 -cp 和类路径。Java 进程结束后清理。导入 IDEA 时映射显式 NONE、MANIFEST、ARGS_FILE，依赖 IDEA 包装类的 CLASSPATH_FILE 回退至自动。不会改写 IDEA 文件。

每行一个参数，不需要为值里的空格手动添加引号。JVM 参数支持 -Xms、-Xmx、-Xss、常用 -D 系统属性、-XX:+ 或 -XX:- 开关及 -ea 等选项，禁止自定义代理和外部参数文件。程序参数由应用解析，例如 `--logging.level.root=INFO`。独立填写的 Spring Boot 端口和 Profile 优先于同名程序参数。两类参数都会写入共享配置，请将凭据放入环境变量。

#### 启停与并发

「运行」和「Debug运行」分别控制普通和调试实例。未运行时菜单仅提供「启动」。从启动触发的编译到启动完成，按钮显示加载动画，期间可从状态旁取消。运行后按钮带绿色圆点，菜单提供「重启」和「停止」。每个配置可同时运行一个普通实例和一个 Debug 实例。Debug 启动端口和 Debug Spring Profile 分别留空时继承普通启动设置。这里的端口是业务端口，调试连接仍由工具另行分配。工具允许提交相同端口，实际绑定冲突由应用报告。注意分开设置端口，避免重复执行定时任务或消费消息。同一项目的其他配置在编译或停止期间需等待，清除缓存或重新编译前须先停止该项目的其他配置。

从 0.3.12 起，同一配置的普通启动与 Debug 启动在编译输入和启动类一致时共享进行中的 Maven 编译。两边都能查看编译日志，成功后各自使用启动时的配置创建 JVM。单独取消只退出本次启动，全部取消才会终止编译。编译失败时两边都显示失败。手动编译、清理和构建仍然独占项目。调试页的源码和右侧调试信息分别滚动。

首次停止或重启会请求进程退出。macOS 和 Linux 向进程组发送 SIGTERM，不再超时强杀。等待期间可点击红色「强制停止」立即终止所属进程组，可能中断业务任务。重启将等待旧进程退出再启动。Windows 先尝试不带 /F 的 taskkill，控制台程序可能不支持正常退出，需手动强停。

从 0.3.8 起，项目运行随所属服务端或桌面 App 主进程退出。macOS 和 Linux 为每次 Java 或 Maven 执行创建独立进程组，守护进程等待管道关闭，主进程异常退出时强制终止该组。Windows 用 Job Object 随句柄关闭清理进程。主动脱离进程组或作业的后台服务不在保障范围内。关闭浏览器或隐藏到托盘不会终止项目。异常退出没有应用优雅关闭阶段，日常仍建议使用停止按钮。

检测到 Spring Boot 时，启动动画等到 Started 日志，最多 120 秒。普通 Java 程序没有统一的就绪信号，显示约 1 秒的启动动画。调试在启动时命中断点也可停止进程。动画结束只表示可操作进程，只有识别到启动完成日志才标记「已就绪」。

#### 服务端 JDK 与 Maven

「项目运行 → 管理 JDK 与 Maven」管理 Rust 服务所在机器的工具，即使还没有启动配置也能使用。浏览器所在电脑的工具与系统环境变量不会被修改。

| 账号 | 可执行的操作 |
| --- | --- |
| 项目查询权限 | 查看安装和匹配结果，下载新的官方版本，取消自己发起的下载 |
| 项目完整权限 | 另可扫描、手工输入路径添加工具、设置默认版本、绑定启动配置、移除记录、删除托管安装和取消任务 |
| 本机 root | 另可在「服务端设置 → JDK 与 Maven 下载目录」修改下载目录、浏览服务器目录树或在服务器上打开目录 |

「打开目录」仅对本机 root 显示。Web 的页面和服务地址必须都在回环地址，桌面 App 必须使用内置服务。工具由各项目共享。查询账号不能重复下载同一个已托管的发行版本。未获项目授权的账号和 MCP 客户端不能调用工具管理接口。

- 「快速扫描」从服务端环境变量、常用安装位置、IDEA 的 JDK 表和 Windows 注册表查找工具。不会遍历整块磁盘或执行扫描到的程序。也可手动添加安装目录，或扫描指定目录，最多深入 8 层。
- 默认保存在服务账号主目录的 `.jdks` 和 `.mavens` 中。Windows 对应 `%USERPROFILE%\.jdks` 和 `%USERPROFILE%\.mavens`。本机 root 可在服务端设置中分别修改或恢复默认目录。更改只影响后续下载。
- 「在线下载」依次选择主版本、下载源和具体发行版本。下载框显示所选站点的域名、服务端平台和保存目录。下载中的任务会显示来源、进度和速度。连接或校验失败时停止，不自动换源。可点「重新选择下载源」手动重试。同一页面内分别记住 JDK 和 Maven 上次提交的选择，刷新页面后重置。
- JDK 支持 8、11、17、21、25。服务端按自身操作系统和架构筛选 JetBrains 清单，清单在进程内缓存一小时。Alpine 等 musl 构建使用 Adoptium 的 Alpine 清单。下载源列同时标明站点与发行版，例如「阿里云 · Dragonwell」和「GitHub · Dragonwell」。镜像可能尚未同步某个版本，安装前按清单校验 SHA-256。
- Maven 在线下载按各站点目录动态列出 3.3.1 起的 Maven 3 稳定版 ZIP。首次打开默认选择最新版本，同版本按阿里云、腾讯云、上海交大、Maven Central 和 Apache 的顺序排列。只显示提供所选系列的源。Apache 历史版显示归档域名。完整目录缓存 30 分钟，部分站点不可用时缓存 1 分钟。安装前校验 Apache 发布的 SHA-512。五个未发布 SHA-512 的早期版本使用经 Apache 归档与 Maven Central 交叉核对的内置校验值。这项选择只影响 Maven 本身的下载，不会修改项目依赖仓库或 settings.xml。
- 缺少文件时，在列表中删除损坏的托管安装后手动下载。外部安装或归属标记异常时只移除记录，保留文件。「从列表移除」会清除相关的默认值和绑定，自动检测会跳过该路径。手动添加或再次执行能覆盖该路径的扫描可恢复记录。
- 删除托管安装前，服务端会检查内部运行、调试和编译任务，以及外部程序对该目录的占用。检测到占用、检测整体失败或超时都会阻止删除。弹窗会显示能识别的程序名和 PID。关闭相关程序或排除检测故障后，点「重新检查并删除」。服务不会终止外部程序。
- macOS 使用系统 `lsof`，Linux 检查 `/proc`，Windows 使用 Restart Manager 并检查目录是否允许删除。检测范围受服务账号和系统可见性限制。其他用户的受限进程和检查结束后新打开的文件可能无法识别。Windows 如果只能确认目录被锁定，会提示关闭相关终端或程序。
- 「项目运行」在导入和启动前显示匹配情况。优先读取 IDEA 启动配置启用的替代 JDK，再读取项目 JDK。JDK 和 Maven 按当前启动配置独立选择，默认自动匹配。完整权限用户和本机 root 可单独指定，也可选回「自动匹配」。下拉选择仅更新预览，「重新检测」保留草稿并刷新工具清单。「确认」一次保存两项，下一次启动生效。取消、关闭和离开页面均丢弃草稿。若其他页面已修改绑定，重新检测并核对后再确认。旧版项目级绑定不再生效。自动匹配优先考虑 IDEA 的 SDK 名称，再考虑服务端默认版本。明确要求主版本时只匹配同一主版本。默认版本由连接同一服务的项目共享。默认值和绑定只保存在服务端，不更改电脑的系统环境变量，也不把安装路径写回项目。运行时为子进程设置 `JAVA_HOME`、工具搜索路径和适用的 Maven 环境变量。

#### 编译与启动

- 没有 IDEA 文件时使用「新建启动配置」。从 pom.xml 识别模块，在标准 src/main/java 目录中查找常见 Java 入口，也支持手写完整类名。根模块填 `.`，其他模块填相对路径。编译、启动和运行期间均可「编辑配置」。保存保留进程、断点和日志。普通和 Debug 独立保留启动时的配置，已运行实例仍显示原配置端口，有变化时提示重启。下一次启动或重启使用点击时已保存的配置。仅修改启动选项可以复用上次的编译结果。本机 root 打开编辑窗口时会明文展示变量值和参数。请避免在共享屏幕时打开。配置列表不返回这些配置值。应用自行输出的内容可能出现在运行日志里。编译变量与启动变量分开管理。
- 支持读取项目的 `.idea/workspace.xml`、`.idea/misc.xml`、`.idea/runConfigurations` 和 `.run` 中的 Application / Spring Boot 配置。选择主类、确认模块、JDK、变量名和 Maven 设置。端口覆盖只适用于接收 `--server.port` 的 Spring Boot 服务。应用本身的环境配置、注册、消息消费和定时任务仍会生效。
- 首次编译需要服务端有匹配版本的 JDK 和 Maven。IDEA 中的复杂宏、插件参数、特殊类加载器不保证兼容。敏感参数请通过环境变量传入，不要填到 JVM 或程序命令行。
- Maven Runner 环境变量仅传给构建，应用运行配置中的环境变量仅传给 Java。不会继承服务进程的全部环境。使用项目内或用户默认 Maven settings 路径。多模块构建使用 `-pl 模块 -am`，存在 default 配置时选用它。执行 compile 和 Maven Dependency Plugin 3.1.2 的 build-classpath，保留 generate-sources。按项目内 POM、选中 Profile 和 activeByDefault 静态推断编译变量。只对当前模块中能确认在编译阶段或之前执行的 Maven Enforcer requireEnvironmentVariable 强制规则做必填校验。普通 ${env.NAME} 引用列为可能需要的变量，是否需要由 Maven 实际执行决定。仅用于激活条件、已跳过的插件或有默认值的变量列为可选。两类均可留空，留空时不传入。未解析外部父 POM、settings.xml 激活条件或完整 Maven 有效模型，可能包含其他模块的变量。切换 Profile 可恢复本次编辑的草稿，保存仅保留选中 Profile 的编译变量。构建产物和 node-tools-classpath.txt 写入各模块的 target。
- 启动、Debug 启动、重启和 MCP 调试启动优先复用本工具上次成功编译或构建的结果。服务重启后仍可复用。每个项目根目录保留最近一次成功构建的记录。0.3.4 及更早版本的记录需要重新编译一次。启动日志会提示是否命中缓存和未命中原因。
- 编译缓存比较模块、JDK 配置及解析出的安装路径和版本、Maven 程序路径、Maven settings 路径、Maven Profile、编译环境变量。缓存文件只保存摘要和缺少输出目录的类路径序号。端口、名称、启动变量、JVM 参数、程序参数、Spring Profile、工作目录和缩短命令行方式不影响复用。切换启动类仍需确认目标 class 文件存在。
- 成功编译后，Maven 可能为无输出的子模块列出未生成的 target/classes。工具仅对项目内具有 pom.xml 且当次编译后就没有输出目录的模块记录此状态。原有输出目录丢失、空模块状态变化、JAR 缺失、主类文件缺失或类路径变化会触发重新编译。从 0.3.15 起，Git 分支或 HEAD 提交变化会触发下一次启动重新编译。Git 仓库升级后旧缓存首次失效，无法确认 Git 状态时跳过复用。同一提交内未提交的源码、pom.xml 或表结构变化仍需手动选择「编译 → 重新编译」。
- 展开「编译」菜单时检查当前配置，无有效缓存时显示「编译」，有有效缓存时显示「重新编译」。即使缓存检查失败，仍可手动清理。「清除编译缓存」执行 Maven clean，通常会删除选中模块及其依赖模块 target 下的类、生成代码和已打好的包。「重新编译」先清除编译记录，再依次执行 Maven clean 和 compile。清理前先停止同一项目中的其他进程。
- 「构建」执行 Maven package，可选择跳过测试或运行测试。测试范围由项目的 Maven 生命周期和插件配置决定。成功后列出当前模块 target 下的 JAR、WAR、EAR 文件，可能包含之前生成的文件。自定义产物目录请查看 Maven 日志。Spring Boot 可执行 JAR 通常由 spring-boot-maven-plugin 的 repackage 目标生成。构建不会启动应用或执行 deploy。
- 已就绪依据 Spring Boot 启动日志判断，不代替业务健康检查。编译期间取消启动只退出当前实例，最后一个使用者取消时直接终止 Maven 进程树。应用正常运行后停止仍走优雅停止流程。停止只针对本工具启动的子进程。
- 重新导入同名配置并确认后会覆盖快照，移除不会删除源码。快照以 root 工作区密钥加密保存在数据目录 java-projects.v1.enc。新版兼容旧快照，升级写入后旧程序无法读取新格式。项目和 Maven 自行写入的文件不受控制台脱敏保护。

#### 运行日志显示

可在编辑配置中分别选择编译日志编码和运行日志编码。默认自动按行尝试 UTF-8，Windows 遇到无效字节时回退到 GB18030。也可指定 UTF-8、GBK 或 GB18030。设置在下次执行时生效，不改变 JVM 输出和编译缓存。日志文件统一使用 UTF-8，旧日志中的乱码无法通过更改编码恢复。

普通和 Debug 启动分别在项目根目录写入明文文件 `.super-toolbox/logs/run-0.log`、`.super-toolbox/logs/debug-run-0.log`，每约 100 MiB 按完整行分片，序号递增。日志可能包含密钥，工具会在项目的 `.super-toolbox/.gitignore` 忽略 logs 和 local 目录。请限制文件访问，避免对外共享原始日志。停止保留分片，重新启动和重启只清理本模式的数字分片，并重置内存、页面与 local 下的索引和脱敏差异文件。单独编译或构建仅显示内存日志，不删除上次启动文件。同一项目同一模式下，最新启动的配置占用磁盘日志，其他活动实例继续保留内存尾部。

每个实例保留最近 3000 行。控制台虚拟滚动并向前后按页读取，每页最多 1000 行，搜索结果沿用原始行号，搜索覆盖本次启动的所有分片。单行不再按 16 KiB 截断，极长行会增加内存开销。分片没有总容量上限，长期运行时应留意磁盘空间。

本机 root 可在「运行日志」工具栏切换模式，切换后立即重新读取。关闭自动滚动可停留在当前行，重新开启可跟随最新输出。服务重启后仍可按索引查看上一次启动的日志。

停止和重启先等待进程优雅退出，界面显示等待时长。普通和 Debug 实例均可手动选择「强制停止」或「强制停止并重启」。重启会在旧进程结束后再清理对应日志并启动新进程。

- 默认「不脱敏」显示子进程输出，去除终端颜色和控制字符。日志可能包含明文凭据。
- 「仅敏感信息」识别密码、令牌、部分密钥、常见认证头和配置中的凭据值，尽量保留 SQL、计数和普通访问地址。
- 「严格脱敏」额外匹配配置值、用户名、连接地址和内网 IP 等，命中后可能隐藏整行剩余内容。MCP 读取运行日志始终使用严格模式。调试变量的脱敏规则独立于工具栏。

规则可能误判或漏判。共享屏幕、复制或发给其他人前请切换模式并人工核对。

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

### 导入旧版 HTTP 客户端备份

已有 `.ntshare` 文件和分享密钥时，直接从第 3 步开始。当前版本保留导入功能，已移除旧 Node.js 数据库的命令行导出工具。

1. 若仅有旧库，保留 `app-store.db` 及同目录文件。在安装好依赖的历史版本（如提交 `fc62149`）源码根目录运行 `pnpm run backup:http "/完整路径/app-store.db"`。该命令只读打开旧库，无需启动旧服务。
2. 若旧库启用了 Vault，按提示输入旧密钥。另设备份分享密钥，核对终端输出的数量。加密备份保存到 `~/Downloads/node-tools-http-*.ntshare`。文件包含认证、Cookie、环境变量和历史响应，请与密钥分开保管。
3. 在当前版本保存编辑、停止运行中的任务，打开左下角「导入」，选择文件，输入分享密钥并核对预览。已有 HTTP 数据时默认跳过。选择「整体覆盖」会替换整个 HTTP 工作区，建议先单独导出目标工作区。存在已发布资源或回收站内容时，需使用独立工作区导入。恢复后 Mock 保持关闭。

后续从「导出」手动勾选「HTTP 客户端」即可备份。未保存的编辑、运行状态和请求引用的本地附件文件不包含在备份内。

## 已接入功能与兼容范围

- JSON 编辑器、脑图、字符串与代码转换、配置导入导出均由 Rust 服务提供。构建时打包 `rust-server/scripts/core/` 下的 TypeScript 业务逻辑和 `shared/` 下的共用模块，运行时由 Rust 调用 QuickJS 执行。
- MySQL 支持直连、TLS、Unix 下的 SSH、固定公钥、结构和数据浏览、SQL 工作台、事务、DDL、数据迁移及 MCP 权限检查。单表直接字段查询支持字段重排、别名和条件筛选。InnoDB 编辑按主键、唯一索引或全部基础列定位，在事务中锁定候选行，记录变化或匹配多行时回滚。联表、临时表、表达式及无法定位来源的结果保持只读。同一批次的多条 SELECT 分别保存编辑上下文。包含其他指令的混合批次仅显示只读结果。查询标签的 DDL、字段提示和跳转通过当前连接读取临时表，并检查会话有效性。
- Redis 支持概览、扫描、详情、常见类型读写、TTL 和批量操作。快速 SQL 支持自定义 DDL 和数据库导入。MCP 支持字符串、日志、数据库、Redis 和 HTTP 工具。
- 日志分析在网页中通过 Web Worker 按完整行并行检索，最多 6 个 Worker。App 使用本机 Rust 服务，单文件或目录均由系统选择器授权，支持 .log 和 .txt。即使登录远程服务，也仅向远端验证会话和功能权限。日志路径、内容及搜索词留在本机。桌面缓存保存在应用数据目录的 log-cache 子目录，按服务、用户及所选来源区分，网页原有目录缓存不变。
- 隐藏 App 窗口后，已提交的搜索和时间定位会继续运行，恢复窗口即可读取结果。停止任务、切换日志来源或退出 App 会中止原任务。系统休眠时任务也会暂停。磁盘缓存仅保存命中行号区间，清除缓存会重新读取该来源。
- Git 使用系统 git。下载、图片批处理、SVG 字体包和文字转 SVG 可在本地执行。桌面包未附带项目私有字体，可上传字体或指定 SUPER_TOOLBOX_FONTS。旧版 DOC 以提取文本为主，复杂排版不保留。
- 腾讯 COS 使用原账户配置，支持存储桶、对象、预览和静态站点部署。单次上传上限 128 MiB。上传目录标记时显式发送零长度。部署时只对指定前缀启用清理，先确认该目录没有其他文件。
- 局域网共享默认关闭。桌面管理服务仅监听回环地址，启用共享项目或接收后，另在私有 IPv4 地址提供分享页、接收页和访客接口。Unix 下枚举可用网卡并跳过回环及点对点隧道。只在可信网络启用共享。独立服务通过 SUPER_TOOLBOX_BIND 设置监听范围。支持分片上传、ZIP、媒体范围读取和进度。封面和转封装按 SUPER_TOOLBOX_FFMPEG、包内 media/ffmpeg、系统 ffmpeg 的顺序查找。

## Git 工作区

在 Web 打开 Git，添加服务所在电脑上的受信任仓库。Git 命令使用运行服务的系统身份，提交会运行仓库的钩子。合并、跨分支恢复 Stash 和 Cherry-pick 需要支持对应 `merge-tree --write-tree` 和 `--merge-base` 参数的 Git。本次使用 macOS Git 2.50.1 验证。

- **当前仓库** 可以搜索、切换、添加或克隆仓库，选择工作树，复制仓库路径或从列表移除仓库。移除时保留磁盘文件。本机直连的 root 可打开当前工作树目录。
- **当前修改** 在工作区干净时显示最近提交和历史入口。有修改时显示提交表单，支持逐个勾选和全选。存在暂存文件时默认勾选已暂存版本，提交后保留该文件随后的编辑。改选工作区版本后需要重新勾选文件。提交之前会核对分支、HEAD、暂存区和工作区版本，有变化时需要刷新。提交钩子改写所选内容时会取消提交。
- **放弃** 会同时恢复该文件的暂存区和工作区。对新增文件执行放弃会删除磁盘文件，操作前请核对确认框。合并冲突处理完毕后只提交已暂存的解决结果。
- **当前分支** 可搜索、切换、创建、合并、重命名及安全删除本地分支。
- **当前修改** 旁的更多菜单可管理 Stash。保存时包含未跟踪文件，恢复时还原暂存状态并保留原记录。恢复前请保持工作区干净。
- **提交历史** 可以切换到所有分支，按说明或作者搜索。清空搜索可查看分支连线。通过更多提交操作或右键菜单设置比较起点，选择另一条提交后点击「与所选提交比较」。普通提交可执行单条 Cherry-pick。出现冲突时，可在当前修改中保存解决结果，再继续或中止。
- **拉取、推送和远端管理** 仅支持本机直连的 root。拉取旁的数字表示落后数量，推送旁表示领先数量。可克隆、添加远端、抓取、快进拉取、推送和管理跟踪分支。领先与落后数量依据本地远程跟踪引用计算，先抓取可更新。推送需要确认目标，分叉时请自行处理合并。删除远程分支前检查目标版本。
- 支持 HTTPS、SSH 和本机裸仓库绝对路径。请先在系统中配置 SSH Agent 或 HTTPS 凭据管理器，并核对 SSH 主机指纹。工具仅在仓库本地配置中记录认证方式，不接收私钥、密码或令牌。不要把凭据嵌入 URL。

## HTTP 客户端与 QuickJS

本机浏览器访问 `/http-client` 或使用桌面内嵌服务。独立服务的 HTTP 工作区要求登录并持有 HTTP 客户端权限。只运行可信脚本，脚本可以向网络发出请求，也可以访问工作区变量和已保存的关联请求。

集合、文件夹、请求、用例、环境变量、Cookie 和已保存请求的最近响应写入 app-store.db。关联请求限同一集合，自动 Cookie 在请求链结束后写回。新日志不保留明文请求快照。本地 Mock、Swagger 导入同步、ZIP 导入导出、循环执行、压测和统计已接入。压测复用原版调度计算、变量池、内存 Cookie 和报告存储。虚拟用户数可以超过 16，最多同时调度 24 个隔离执行任务，超出部分排队。高并发吞吐与原服务可能不同。

构建时 `build.rs` 使用 Node.js 和 esbuild 将已有 TypeScript 步骤、变量、继承、Mock、HeaderList 及断言逻辑打入二进制。运行时由 Rust 的 reqwest 发送请求，rquickjs 在每次主请求独立的 QuickJS 运行时内执行前后置脚本和脚本断言。支持 pm.environment、pm.request、pm.response、pm.test、pm.sendRequest、console.log、定时器及 Promise。require 仅提供 crypto-js 的 SHA1 十六进制签名兼容接口。Docker 构建使用打包脚本生成的 target/package/http.js。

单个脚本限时 3 秒，嵌套脚本共用外层时限。主请求链最多 150 秒、64 次请求、5 层关联，最多同时执行 4 条链。QuickJS 堆上限 96 MiB，发送接口载荷上限 32 MiB，响应正文保留前 4 MiB 并通过 truncated 标识截断。请求预览隐藏认证与 Cookie 头，响应或脚本日志仍可能包含敏感数据。

在仓库根目录验证，需要允许本机回环监听。测试使用临时目录与随机端口。设置 SUPER_TOOLBOX_PG_BIN 指向含 initdb、pg_ctl 和 postgres 的目录可运行 PostgreSQL 集成测试。设置 SUPER_TOOLBOX_FFMPEG 指向 FFmpeg 可执行文件可检查封面和视频转换。二进制 Word 对照测试使用 macOS textutil。

```sh
pnpm --filter app-client run server
# 需要本机可执行的 mysqld、redis-server、redis-cli 和 git
SUPER_TOOLBOX_TEST_BIN=rust-server/target/package/super-toolbox-server node --test --test-concurrency=1 rust-server/tests/{server-version,compat,http,local,connections,redis-performance,git-selection,git-operations,git-remote}.mjs
pnpm test
```

## HTTP 客户端协作

1. 在 HTTP 客户端打开「协作」，从「待发布」选择要公开的内容，核对请求体、脚本和地址中是否包含私人凭据，再点「发布所选变更」。
2. 在「用户与权限 → 数据共享」勾选合集、文件夹或单条请求，指定下级或角色模板。接收人须有 HTTP 客户端功能权限。使用者可以保存个人改动、新增示例，编辑者还可在获授权的目录内新增请求。允许转共享时，下游权限受原授权链限制。
3. 接收人可提交合并申请。原持有人按字段合入工作区，核对后另行发版。接收人自行接受更新，也可以恢复至个人基准。个人环境变量和 Cookie 不随授权传递。
4. 删除与恢复立即变更公共状态，仅涉及目标已发布内容。软删除按同合集规范化地址限制重建，忽略方法、查询串和片段。永久删除后释放限制。下架不撤回已经发出的请求。
5. 普通 HTTP 备份不包含协作历史和授权。存在已发布资源或回收站内容时，避免用覆盖式导入替换工作区。

隔离验收脚本为 `rust-server/tests/http-collaboration-ui.mjs`。只在全新测试目录使用，以独立服务提供 Web 页面，设置 NT_URL 和 NT_PASSWORD，准备 Playwright 和 Chrome 后运行。测试会创建账号及测试合集。

## Java 调试与 MCP

在本机以 root 打开「项目运行」，选定项目和启动方案。进入「调试」的源码树，点击行号切换断点，右键设置条件、日志或快照。点击「Debug 启动」后，服务优先复用有效的编译缓存。缺少调试符号时可能看不到局部变量。
源码树会合并连续单包目录。调试面板内按 Ctrl+P 查文件、Ctrl+Shift+F 搜索代码、Ctrl+F 在当前文件按行查找。支持按当前启动模块或已声明的 Maven 模块搜索 src/main/java 中不超过 1 MiB 的 UTF-8 Java 文件。每行显示首个匹配，最多展示 400 行，超出扫描限制请缩小范围。点击搜索结果的行号开关断点，右键编辑，点击代码打开标签页。断点按类名和行号保存，未加载的类会在加载后尝试绑定。

暂停时默认定位到当前线程栈顶；手动浏览其它标签不会恢复执行。调用栈可切换查看位置。「返回暂停位置」回到暂停线程栈顶。调试设置可调整跟随、定位和单步过滤。「强制单步进入」只对本次操作关闭过滤。过滤使用常见 JDK 包前缀和项目 target/classes 目录判断，不屏蔽显式断点。

调试时自动查找运行 JDK 的 lib/src.zip 或 src.zip，以及类路径上同名依赖的 -sources.jar，直接在内存中读取。依赖源码缺失时，服务端从调试实例的类路径查找包含当前类的 JAR，并核对 Maven 坐标。具备完整项目权限时可以点击「下载源码」，沿用运行配置的 JDK、Maven、settings.xml、Profile 及编译环境，执行 dependency:get 获取对应版本的 sources，不执行项目编译或下载传递依赖源码。首次运行时 Maven 可能需要额外获取插件。源码由 Maven 保存在本地仓库，后续直接读取。

调试设置中「暂停时自动下载缺失的依赖源码」默认关闭，开启后当前面板对同一坐标自动尝试一次，失败可手动重试。「下载后自动定位到源码」默认开启，仍停在同一位置时自动展示并定位。切换栈帧、恢复运行或关闭此设置时可稍后重新读取。下载不会延长 JVM 暂停时限。JDK 源码、坐标不明确的依赖或未发布源码的库需手动补齐源码包。没有行号的原生方法无法定位到具体代码行。只有当前模块的项目类允许在界面执行热替换。

- 条件 `i == 2 && order.amount > 0` 成立时才触发断点。日志点可以填 `当前金额 ${order.amount}`。日志点和快照点采集后继续执行，暂停断点最多停留 120 秒。暂停会影响同一 JVM 的其他请求和定时任务。
- 在调用栈中选中一帧，用监视计算 `order.amount + i`。支持只读字段、数组下标、比较、逻辑与算术，不执行 Java 方法或赋值。对象展开和 JSON 深度有限，快照记录当时的变量摘要与栈，最近 40 条事件在内存中保留。断点按配置写入 `.super-toolbox/local/`，请勿在条件、日志或源码里硬编码密钥。
- 热替换前先将修改后的类编译到当前模块的 `target/classes`，再在调试页替换已加载的类。通常只改方法体，旧栈帧可能继续执行原方法。修改类结构请重新编译并重启。
- JVM 主动连接服务端在本机临时监听的随机回环端口。仅支持本工具启动的进程。不要将调试服务通过代理转发出去。
- 下级账号需要「MCP 设置」和项目授权。在「MCP 设置」为客户端勾选项目查询（`project.query`）或完整权限（`project.full`），重新连接客户端刷新工具列表。已有密钥不会自动获得新权限。每次调用受所属账号当前权限约束，降级或撤权即时生效。旧版 `project.debug` 仍限本机 root。
- 用 `project_list` 分页查看项目（下一页传入返回的 nextOffset 作为 offset），用 `project_details` 查看配置。不要将隐藏值写回配置。完整权限可调用 `project_start` 后用 `project_wait` 等待目标状态，单次最多等待 30 秒。等待超时不会终止进程。
- AI 可依次调用 `debug_list_projects`、`debug_set_breakpoint`、`debug_start`、`debug_wait_event`、`debug_get_stack`、`debug_get_variables`、`debug_evaluate`、`debug_resume`，完成后用 `debug_stop` 结束。等待事件时传入上次返回的 seq 作为 after。线程、栈帧和对象 ID 均为字符串，恢复后重新获取。
