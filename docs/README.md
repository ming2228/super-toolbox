# Node Tools 项目文档

本地工具集 Web 应用：Fastify 后端 + React 前端，在浏览器中集中使用 JSON、对象存储、Redis、图标字体、数据库迁移等能力。

## 快速开始

```bash
# 安装依赖（根目录 + client）
npm install
npm install --prefix client

# 开发：API :3000，Vite :5173（直连 API，无代理）
npm run dev

# 仅后端 / 仅前端
npm run dev:server
npm run dev:client

# 测试
npm test

# 生产：先构建前端，再启动服务（托管 SPA）
npm run build
npm start
```

端口占用时可设 `PORT=3001`。

## 技术栈

| 层级 | 技术 |
|------|------|
| 后端 | Node.js、Fastify 5、TypeScript（tsx）、better-sqlite3、ioredis、cos-nodejs-sdk-v5 |
| 前端 | React 19、Vite 8、Ant Design 6、react-router-dom 7 |
| 存储 | `.sqlite/app-store.db`（Vault / Redis / COS 账号、`json_edit` 等）、`server/data/configs.json`（局域网共享等本地配置） |

前端主题为暗色（`theme.darkAlgorithm`）。UI 统一使用 Ant Design 组件。

## 功能一览

| 功能 | 前端路由 | API 前缀 | 说明 |
|------|----------|----------|------|
| 字符串工具 | `/json-tools` | `/json` | JSON 格式化（缩进 `0` 为压缩）、Base64、Unix 时间戳 |
| JSON 编辑器 | `/json-editor` | `/jsonEditor` | 树/文本双模式；文件存 `.sqlite/app-store.db`（`json_edit`） |
| 腾讯 COS | `/tencent-cos` | `/tencentCos` | 多账号；Secret 存 Vault；按连接浏览桶/对象；自定义域名按桶配置 |
| 图片处理 | `/image-tools` | （无 API） | 本地图片裁剪/变换/调色/导出 |
| SVG → Iconfont | `/iconfont` | `/iconfont` | SVG 批量转字体包；文字 → path SVG（opentype.js） |
| Redis 管理 | `/redis` | `/redis` | 多连接；凭据 Vault 加密；Key 树（类型/TTL/体积）；DB 带 key 数；服务信息；五类编辑；同库多选删除；跨连接批量删写 |
| 代码转换 | `/code-convert` | `/codeConvert` | Java 源码 → TypeScript `.d.ts` |
| 数据库迁移 | `/db-migrate` | `/dbMigrate` | MySQL 架构/数据迁移，后台任务与进度；迁数据支持可选自定义 SELECT（校验后内部分页；写入按目标表列交集过滤） |
| 局域网共享 | `/lan-share`、`/share/:project/*` | `/localFiles` | 本地目录挂路由，浏览与媒体播放元数据 |
| 文档阅读 | `/document-viewer` | `/documentViewer` | PDF/DOCX 客户端预览；DOC 服务端转 HTML |
| 快速 SQL | `/quick-sql` | `/quickSql` | 按项目收纳 SQL 与表结构；CodeMirror 补全；本地静态校验；连库只同步结构 |
| HTTP 客户端 | `/http-client` | `/httpClient` | 集合/环境/请求工作台；发送与 Mock；Postman zip 导入导出 |
| Vault | 侧栏底部按钮 | `/vault` | 「设置密钥 / 输入密钥」弹窗：启停、解锁、修改、失败擦除 |
| 数据分享 | 侧栏底部导出/导入 | `/dataShare` | 按类别导出加密 `.ntshare`；导入预览冲突并跳过/覆盖/改名后提交 |

## 架构

```
node-tools/
├── client/                 # Vite React SPA
│   └── src/
│       ├── pages/          # 各工具页面
│       ├── components/     # 含 VaultUnlockModal、Redis 编辑器等
│       ├── http/           # Axios 封装与 API 模块
│       └── types/          # 前端类型
├── server/src/
│   ├── index.ts            # 入口：CORS、multipart(1GB)、路由、静态资源
│   ├── routes/             # 按前缀注册的路由插件
│   ├── utils/              # 业务与存储（vault*、*AccountStore、iconfont 等）
│   ├── entity/Result.ts    # 统一响应 { code, message, result }
│   └── assets/             # fonts、构建后的 html/dist 等
├── .sqlite/                # 本地 SQLite（gitignore）
├── docs/                   # 本目录：可入库的项目说明
└── docs/superpowers/       # 本地设计/计划草稿（不入库，见下文）
```

### 请求约定

- 成功/失败统一经 `Result` 包装；前端按 `code === 200` 判断。
- 开发时前端访问 `http://localhost:3000`；生产由同一端口提供 API 与 SPA。
- SPA 与 API 前缀冲突时，服务端按白名单路径回退到前端路由。

### 腾讯 COS 静态网站上传

在「上传文件」右侧点击「上传静态网站」，选择 `dist` 等打包输出文件夹。上传的是文件夹内的内容，保留子目录及文件名；目标目录默认使用当前 COS 目录，也可修改。

统一 Headers 默认设置 `Cache-Control: no-cache` 与 `Content-Disposition: inline`，`Content-Type` 由 SDK 根据文件类型自动推断。表格支持添加、编辑和删除 Headers；选中文件可查看内容并单独设置，同名参数覆盖统一值，删除单独项后恢复继承，「不设置此头」可取消继承项。

「全部上传成功后删除旧网页资源」默认关闭。开启后，先分页读取目标目录及子目录的旧对象，全部新文件成功上传后，仅删除旧列表中不在本次上传清单的对象；同名对象直接覆盖。有文件上传失败或在上传阶段取消时，不执行旧资源清理。清理范围内应只存放该网站的文件，已完成的覆盖或删除不会回滚；清理失败会单独显示。

普通「上传文件」保留原流程，与静态网站上传独立。

### HTTP 客户端自定义认证

在请求的 `Auth` 页签选择「自定义」，填写认证前缀，Token 可以直接输入，也可以使用变量引用。例如调试安装授权接口：

- 方法：`POST`
- URL：`https://bi.bzgteam.com/api/electronic-menu/installation-grants`
- 认证前缀：`MenuIntegration`
- Token：`{{MENU_INTEGRATION_KEY}}`

Token 可直接填写真实密钥，或先在工具内的环境变量或集合变量中保存 `MENU_INTEGRATION_KEY`，再引用 `{{MENU_INTEGRATION_KEY}}`；使用环境变量时需选择对应环境。直接输入的自定义 Token 和变量均使用 Vault 加密存储，并支持 Vault 密钥更换和重置清除。发送时会生成 `Authorization: MenuIntegration 密钥值`，无需填写尖括号，也不会添加 Bearer 前缀。

自定义认证的请求预览和发送历史会隐藏密钥。使用变量引用的历史记录可重新解析变量后回放；直接填写密钥的记录脱敏后无法直接回放，需回到原请求重新发送。原生和 Postman 格式的导入导出保留自定义认证配置。该密钥仅供服务端使用，不应写入 APK、ADB 命令或共享日志。

### Vault 与敏感配置

- 数据库：`.sqlite/app-store.db`
  - `app_config` / `cipher_store`：用户密钥状态、提示词、通用密文；`app_config` 含 `json_editor_active_file_id`
  - `json_edit`：JSON 编辑器文件（`name` UNIQUE）
  - `redis_account`：Redis 连接元数据 + 加密用户名/密码
  - `cos_account`：COS 连接名、加密 SecretId/SecretKey、按桶的 `custom_domain` JSON
- 启用用户密钥后：列表类接口可不解锁；创建/更新/删除连接及实际连接/调 COS SDK **需要解锁**。
- 擦除/重置用户密钥会清空 Redis/COS 账号表与密文。
- 编辑连接时用户名/密码留空表示保持原值（通过解密再写回实现）。
- 腾讯 COS 凭据走 Vault / 账号表，不依赖环境变量中的 `COS_*`。Redis **不再**使用 `configs.json` 中的 redis 段。

### 环境变量

可通过系统/壳层环境变量配置（无需 `.env` 文件）：

- `CONFIG_ENCRYPTION_KEY`：历史/通用配置相关；局域网共享等仍可能依赖本地配置文件。
- 可选：`PORT`、`SQLITE_DIR`、`CONFIG_STORE_DIR`（测试或自定义路径时使用）。

## 常用命令速查

| 命令 | 作用 |
|------|------|
| `npm run dev` | 前后端同时开发 |
| `npm run build` | 前端构建到 `server/src/assets/html/dist` |
| `npm start` | 生产模式启动后端（含静态站） |
| `npm test` | `server/tests/**/*.test.ts` 与 `client/src/layout/keepAlivePaths.test.ts` |

## 扩展新工具

1. 新增 `server/src/routes/<tool>.ts`，导出 `async function xxxRoutes(fastify)`
2. 在 `server/src/index.ts` `register`，并视需要把路径加入 SPA/API 区分列表
3. 新增 `client/src/pages/<Tool>Page.tsx` 与 `http` 模块
4. 在 `keepAlivePaths.ts` 白名单、`toolMenu.tsx`、`keepAlivePages.tsx` 各加一项；`server/src/index.ts` 的 `SPA_ROUTES` 同步加路径

## 本地文档目录约定

| 路径 | 是否入库 | 用途 |
|------|----------|------|
| `docs/README.md`（本文） | 是 | 项目总览与维护说明 |
| `docs/superpowers/` | **否** | Agent/人工产生的规格说明、实现计划等过程文档，体积会持续增长，仅保留在本地 |

请勿将设计草稿、任务拆解、大段 diff 说明提交进仓库；需要跨机器共享时，单独拷贝或使用其它渠道，不要依赖 git 历史堆积。

## 相关文件

- 给编码助手的仓库指引：根目录 `CLAUDE.md`（偏实现约定，可与本文互补）
