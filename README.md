# Memos on Cloudflare

将 [Memos](https://github.com/usememos/memos) 笔记应用完整迁移到 Cloudflare 边缘平台，使用 Workers + D1 + R2 替代原有的 Go + SQLite + 本地存储架构。

前端基于 [Memos 26.11.2](https://github.com/usememos/memos/releases/tag/26.11.2)，使用该版本的官方 REST 路径及 Protobuf JSON 数据格式。已有客户端仍可使用 `/api/v1/*`。

Worker 的实例配置通过 API 写入 D1。原版基于服务器配置目录的声明式管理（plan/apply）在 Cloudflare 运行时不可用。
ZIP 导入上限为 24 MiB，解压上限为 48 MiB。附件缩略图请求返回原图。

## 技术栈

| 层级 | 技术 |
|------|------|
| 运行时 | Cloudflare Workers |
| 后端框架 | Hono |
| 数据库 | Cloudflare D1 (SQLite) |
| 文件存储 | Cloudflare R2 |
| AI | Cloudflare Workers AI (Whisper) |
| 前端 | React + Vite + TailwindCSS |
| 认证 | JWT (HS256) + bcrypt |

## 前置要求

- [Node.js](https://nodejs.org/) >= 24 和 Corepack（用于运行前端锁定的 pnpm 版本）
- [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/) >= 4.14
- Cloudflare 账号（已开通 Workers、D1、R2）

## 快速部署

### 1. 克隆仓库

```bash
git clone https://github.com/jkjoy/memos-on-cloudflare.git
cd memos-on-cloudflare
```

### 2. 安装依赖

```bash
npm ci
cd web && corepack pnpm install --frozen-lockfile && cd ..
```

### 3. 创建 Cloudflare 资源

```bash
# 创建 D1 数据库
wrangler d1 create cfmemos-db

# 创建 R2 存储桶
wrangler r2 bucket create cfmemos
```

### 4. 配置 wrangler.toml

将第 3 步创建 D1 时返回的 `database_id` 填入 `wrangler.toml`：

```toml
[assets]
directory = "./web/dist"
binding = "ASSETS"
not_found_handling = "single-page-application"
run_worker_first = ["/api/*", "/file/*", "/u/*", "/explore/rss.xml"]

[[d1_databases]]
binding = "DB"
database_name = "cfmemos-db"
database_id = "你的实际数据库ID"
```

### 5. 设置生产密钥

```bash
# 设置 JWT 密钥（务必使用强随机字符串）
wrangler secret put JWT_SECRET
```

### 6. 初始化数据库

```bash
npm run db:migrate:remote
```

### 7. 构建并部署

```bash
npm run deploy
```

部署完成后，访问 Workers 分配的域名，首次访问会进入管理员注册页面。

## 邮件通知

部署配置包含 Cloudflare 原生 `EMAIL` 发信绑定。要为评论和 `@提及` 启用邮件通知，在 Cloudflare 的 **Email Service → Email Sending** 中接入使用 Cloudflare DNS 的发件域名。Workers 免费计划只能向账户中已验证的收件地址发信，向其他收件地址发信需要 Workers Paid。 [Cloudflare 配置步骤](https://developers.cloudflare.com/email-service/get-started/send-emails/)

在 Memos 管理员的个人资料中填写收件邮箱，再到「设置 → 通知」填写该域名下的发件地址。点击「发送测试邮件」验证配置，之后可启用并保存。邮件发送到用户个人资料中填写的邮箱。

从旧版本升级时，可保留原来的发件人名称和回复地址。发件地址需属于已接入 Cloudflare Email Sending 的域名。

## GitHub Actions 自动部署

推送到 `main` 分支会自动触发部署。需要在 GitHub 仓库 Settings → Secrets and variables → Actions 中添加：

| Secret | 说明 |
|--------|------|
| `CLOUDFLARE_API_TOKEN` | Cloudflare API Token（需要 Workers Scripts:Edit、D1:Edit、R2:Edit 权限） |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare Account ID（在 Dashboard 右侧栏可找到） |

工作流会自动完成：安装依赖 → 构建前端 → 执行数据库迁移 → 部署 Worker。

## 本地开发

需要两个终端窗口：

```bash
# 终端 1：启动 Worker 后端（端口 8787）
npm run db:migrate   # 首次运行需要初始化本地数据库
npm run build:web    # Worker 静态资源首次构建
npm run dev

# 终端 2：启动前端开发服务器（端口 3001，自动代理 API 到 8787）
npm run dev:web
```

浏览器访问 `http://localhost:3001`。

本地开发时在仓库根目录的 `.dev.vars` 中配置 `JWT_SECRET`。
默认情况下，`wrangler dev` 在控制台记录模拟发信结果。 [Cloudflare 本地发信测试](https://developers.cloudflare.com/email-service/observability/local-development/sending/)

## 项目结构

```
├── wrangler.toml          # Cloudflare 配置（D1、R2、AI 绑定）
├── package.json           # 根 package，部署脚本
├── migrations/
│   └── 0001_initial.sql   # D1 数据库 schema
├── worker/
│   └── src/
│       ├── index.ts       # Hono 入口，路由挂载
│       ├── types.ts       # Env 绑定类型定义
│       ├── routes/        # API 路由
│       │   ├── auth.ts    # 登录/注册/刷新令牌
│       │   ├── memos.ts   # 备忘录 CRUD + 评论/反应/分享
│       │   ├── users.ts   # 用户管理 + 设置/PAT/通知
│       │   ├── attachments.ts  # 文件上传（R2）
│       │   ├── files.ts   # 文件下载服务
│       │   ├── instance.ts # 实例配置
│       │   ├── ai.ts      # Workers AI 转写
│       │   ├── idp.ts     # SSO 身份提供商
│       │   ├── shortcuts.ts # 快捷过滤器
│       │   └── sse.ts     # 实时更新
│       ├── auth/          # JWT、密码哈希、PAT
│       ├── db/            # D1 查询模块
│       └── middleware/    # 认证中间件
└── web/
    └── src/
        ├── connect.ts     # 基于上游服务定义的客户端
        ├── api/           # 官方 REST 请求与响应编解码
        ├── contexts/      # React Context（实例、认证）
        ├── components/    # UI 组件
        ├── pages/         # 页面路由
        ├── locales/       # i18n 翻译文件
        └── types/proto/   # 上游 Protobuf 服务与数据定义
```

## 环境变量

| 变量 | 说明 | 必填 |
|------|------|------|
| `JWT_SECRET` | JWT 签名密钥，生产环境必须使用强随机字符串 | 是 |
| `INSTANCE_NAME` | 实例名称，显示在页面标题 | 否 |
| `R2_PUBLIC_URL` | 附件直连使用的 HTTPS 自定义域名，默认指向 `BUCKET` | 否 |

生产环境通过 `wrangler secret put` 设置敏感变量，非敏感变量在 `wrangler.toml` 的 `[vars]` 中配置。

## Cloudflare 资源绑定

| 绑定名 | 类型 | 用途 |
|--------|------|------|
| `DB` | D1 Database | 存储用户、备忘录、设置等所有结构化数据 |
| `BUCKET` | R2 Bucket | 存储附件文件（图片、音频、文档） |
| `PUBLIC_BUCKET` | R2 Bucket | 可选。存放公开备忘录的图片、音频和视频副本 |
| `AI` | Workers AI | 音频转写（@cf/openai/whisper） |
| `ASSETS` | Static Assets | 托管前端构建产物 |

## 自定义域名

在 Cloudflare Dashboard 中为 Worker 添加自定义域名：

1. Workers & Pages → cfmemos → Settings → Domains & Routes
2. 添加自定义域名（需要域名已在 Cloudflare DNS 中）

### 公开附件直连 R2

在 `BUCKET` 的「设置 → 自定义域名」添加域名，在 `wrangler.toml` 的 `[vars]` 中设置 `R2_PUBLIC_URL = "https://files.example.com"`，应用 D1 迁移并部署 Worker。公开 Memo 的图片、音频和视频会使用原件对象键。已有私有 Memo 改为公开时，原件就地可用，API 会补上直链。应用内的私有附件仍由 Worker 鉴权并读取。

R2 自定义域名按桶提供访问。单桶模式下，知道对象路径的人可以读取该桶的原件或上传分片。Memo 改回私有或归档后，Memos 停止返回直链，已经发出的 URL 仍按 R2 域名的规则访问。

需要随 Memo 权限撤回直链的部署可以用独立副本桶。保持原件桶私有，把自定义域名绑定到独立桶，并在 `wrangler.toml` 中启用 `PUBLIC_BUCKET` 绑定指向该桶。应用 D1 迁移 `0011` 后，Worker 会按需为公开 Memo 生成副本。副本响应带 `Cache-Control: no-store`，域名的缓存规则应遵循此响应头。首次复制会产生额外的 R2 读取、写入和存储用量。

如果权限变更遇到正在生成的公开副本，Worker 返回 `409`，待生成完成后可重试。如果发布异常中断，先禁用公开域名并移除 `R2_PUBLIC_URL`，确认发布已停止后，再清理对应的 R2 对象和 D1 记录。

停用直连时，先移除 `R2_PUBLIC_URL` 并保留 `PUBLIC_BUCKET`，让 Worker 可以继续撤回已有副本。彻底拆除公开桶时，先关闭该桶的公开域名，在停用直连后清理副本及对应的 `public_attachment` 记录，再移除桶绑定。

## 功能特性

- Markdown 备忘录（支持标签、代码块、任务列表、Mermaid 图表）
- 多用户支持（管理员/普通用户）
- 备忘录可见性（私有/工作区/公开）
- 文件附件上传（最大 100MB）
- 备忘录分享链接（可设过期时间）
- 备忘录评论和表情反应
- 音频录制 + AI 转写
- SSO 单点登录
- 多语言支持（中文、英文等 30+ 语言）
- 暗色/亮色主题
- 日历热力图
- 标签管理
- Webhook 通知

## 与原版 Memos 的区别

| 项目 | 原版 Memos | 本项目 |
|------|-----------|--------|
| 后端 | Go + gRPC | Cloudflare Workers + Hono |
| 数据库 | SQLite (本地文件) | Cloudflare D1 (托管 SQLite) |
| 文件存储 | 本地/S3 | Cloudflare R2 |
| AI | OpenAI/Gemini API | Cloudflare Workers AI |
| 部署 | Docker/二进制 | `wrangler deploy` |
| 运维 | 需要服务器 | 无服务器，零运维 |
| 前端通信 | Connect RPC (protobuf) | 官方 REST API (Protobuf JSON) |

## 常见问题

**Q: 部署后访问显示空白页？**

确认 `npm run build:web` 已执行且 `web/dist/` 目录存在。`wrangler deploy` 会自动上传该目录。

**Q: 访问 `/api/*` 返回前端 404 页面？**

确认 `wrangler.toml` 的 `[assets]` 配置包含：

```toml
run_worker_first = ["/api/*", "/file/*", "/u/*", "/explore/rss.xml"]
```

否则 Cloudflare 静态资源层可能会先处理请求，并把不存在的 API 路径回退到 SPA 的 `index.html`，最终显示前端 404 页面，而不是进入 Worker API 路由。

**Q: 数据库报错 "table not found"？**

执行 `npm run db:migrate:remote` 初始化远程数据库 schema。

**Q: 如何备份数据？**

```bash
# 导出 D1 数据库
wrangler d1 export cfmemos-db --remote --output=backup.sql

# R2 文件可通过 rclone 或 Cloudflare Dashboard 下载
```

**Q: 上传大小限制？**

附件上传硬编码为 100MB。Workers 免费版单次请求体限制为 100MB，付费版无此限制。

**Q: 免费额度够用吗？**

Cloudflare Workers Free Plan 包含：每天 10 万次请求、D1 5GB 存储、R2 10GB 存储 + 每月 1000 万次读取。个人使用完全足够。

## Star History

<a href="https://www.star-history.com/?repos=jkjoy%2Fmemos-on-cloudflare&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=jkjoy/memos-on-cloudflare&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=jkjoy/memos-on-cloudflare&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=jkjoy/memos-on-cloudflare&type=date&legend=top-left" />
 </picture>
</a>

## License

MIT

</content>
</invoke>
