# HyperSOYO

Plugin-first RESTful API framework. Everything is a Plugin.

当前完成 **Phase 1–6 与 Phase 7A–7E 核心生产专项**：插件运行时、多数据库、热重载、签名包与远程上传、OTel/Prometheus、Worker Thread / Child Process 双向 RPC 隔离，以及隔离异步服务桥、数据库 RPC 代理、取消信号传播、插件中间件与进程沙箱配置项，并提供性能/混沌基准脚本。剩余主要是容器级安全部署（seccomp、只读文件系统、网络策略）、业务生态与运维集成。

## 环境

- Node.js >= 22
- pnpm 12
- TypeScript 6（`tsup` 声明打包兼容版本）
- Fastify 5
- ESM

## 启动示例

System Manager 强制要求至少 16 字符的管理 Token。不要使用文档示例值部署生产环境。

```bash
pnpm install
export SYSTEM_MANAGER_TOKEN=replace-with-a-long-random-token
pnpm dev
```

默认监听 `127.0.0.1:3000`，可通过 `HOST`、`PORT`、`LOG_LEVEL` 环境变量覆盖。

```bash
curl http://127.0.0.1:3000/api/hello
curl -H "Authorization: Bearer $SYSTEM_MANAGER_TOKEN" http://127.0.0.1:3000/system/health
curl -H "Authorization: Bearer $SYSTEM_MANAGER_TOKEN" http://127.0.0.1:3000/system/plugins
```

`/api/hello` 返回：

```json
{
  "code": 200,
  "message": "Hello HyperSOYO",
  "data": {
    "framework": "HyperSOYO"
  }
}
```

生产模式：

```bash
pnpm build
SYSTEM_MANAGER_TOKEN=replace-with-a-long-random-token pnpm start
```

可通过 `POST /system/plugins/example/disable` 和 `POST /system/plugins/example/enable` 验证 Example Plugin 路由的移除与恢复。两个请求都必须携带上述 Bearer Token。

## 统一响应与扩展

Base 插件统一输出 `{ code, message, data }`，并通过传输无关的 `RouteResponse` 携带真实 HTTP 状态和响应头。普通对象及 `undefined` 的旧式 Handler 返回仍然兼容。

| 方法 | 默认 HTTP 状态 | 用途 |
| --- | --- | --- |
| `ok(data)` / `success(data)` | 200 | 成功响应 |
| `created(data, { location })` | 201 | 创建资源，可同时返回 Location |
| `accepted(data)` | 202 | 已接受异步任务 |
| `noContent()` | 204 | 无响应体 |
| `paginate(items, total, page, pageSize)` | 200 | 分页数据 |
| `error(message, code)` | 400–599 | 统一错误 body 与真实状态 |
| `respond(code, data, message)` | 自定义 | 其他响应语义 |

插件声明 `base` 依赖后，可以创建带自定义方法的独立响应工厂：

```ts
import type { BaseService } from '@hypersoyo/plugin-base';

const base = context.services.resolve<BaseService>('base.service');
const responses = base.extend('cached', function (value: string) {
  return this.success({ value, cached: true });
});

// HTTP 200；body 为 { code: 200, message: 'success', data: ... }
return responses.cached('soyo');

// HTTP 201 + Location；响应 Schema 只校验最终 body
return responses.created({ id: 1 }, { location: '/api/users/1' });
```

`extend()` 返回类型安全的增强副本，保留参数和返回值推断，支持链式扩展，不修改共享 `base.service`，并拒绝覆盖内置方法或注册 `then` 等危险名称。

## Request Context、中间件与请求级服务

每个业务请求都会获得独立 `request.context`，包含：

- `id`、`method`、`path`、`url`、`ip` 和 `plugin`；响应头返回 `x-request-id`。
- `logger`：自动携带插件名和 requestId。
- `services`：绑定调用插件身份的请求级服务解析器。
- `get/require/set`：请求内状态，跨请求隔离。
- `principal` / `setPrincipal()`：可保存认证主体；该接口本身不代替认证校验。
- `signal`：真实客户端断连时触发 AbortSignal。

中间件采用 `next()` 洋葱模型，顺序为 **FastifyAdapter 全局 → 插件 `context.routes.use()` → 路由 `middleware` → 旧式 `preHandler` → handler**。支持短路响应、后置修改和 try/catch 错误恢复；重复调用 `next()` 会报错并返回 500。全局中间件目前只处理匹配到 HyperSOYO 路由的请求。

`ServiceScope.REQUEST` 只支持 `provideFactory()`，工厂第二个参数可读取当前 Request Context。非请求环境直接解析会抛出 `SERVICE_ACCESS`；插件禁用后，旧请求持有的服务解析器也会失效。

```ts
import { ServiceScope } from '@hypersoyo/contracts';

context.services.provideFactory(
  'request.scope-id',
  (_services, request) => ({ id: request?.id }),
  { scope: ServiceScope.REQUEST },
);

await context.routes.use([async (request, next) => {
  request.context.set('trace-label', 'checked');
  return next();
}]);
```

路由还支持 `schema.responses` 按 HTTP 状态选择响应 Schema，以及 `documentation`（summary、operationId、tags、security 等）元数据。官方 OpenAPI 插件直接读取这些信息；**security 元数据只用于描述，实际鉴权由 Auth 中间件执行**。

`/system/metrics` 新增 `requests`：累计请求、活动请求、完成/异常计数、按路由模板统计的请求量、异常数和平均耗时。

## OpenAPI、Auth 与安全插件

| 插件 | 默认入口/服务 | 行为 |
| --- | --- | --- |
| OpenAPI | `GET /openapi.json`、`GET /docs` | 动态生成 OpenAPI 3.1 与自包含文档 UI；配置 `openapi.token` 后要求 Bearer Token |
| Auth | `auth.service` | `bearer(verifier, requirements)` 与 `require(requirements)` 中间件；支持角色和权限校验 |
| Security | 无业务路由 | CORS 预检、CORS 响应头、安全响应头、固定窗口内存限流；配置见插件接口 |

示例服务加载全部八个官方插件和 Example。配置 `OPENAPI_TOKEN` 后，访问：

```bash
curl -H "Authorization: Bearer $OPENAPI_TOKEN" http://127.0.0.1:3000/openapi.json
```

文档 UI 被 Token 保护时，首次请求返回 401 会提示输入 Token，请求头方式鉴权，不把 Token 放入 URL。OpenAPI 每次请求从 `route.reader` 实时读取 HyperSOYO 路由表，插件上下线会立即反映。

Auth 的 `TokenVerifier` 接收 Token 和 Request Context，返回 `RequestPrincipal` 或 `undefined`，因此可接入外部 JWT、Session 或 API Key 校验器。权限不足返回 403，认证失败返回 401。Auth 插件本身不声称内置 JWT 签发或用户数据库。

Security 配置示例：

```json
{
  "cors": { "origins": ["https://app.example.com"], "credentials": false },
  "headers": { "enabled": true, "hsts": false },
  "rateLimit": { "enabled": true, "limit": 100, "windowSeconds": 60 }
}
```

CORS 预检不进入业务 Handler，也不消耗限流配额；安全头覆盖 401/404/429/500。凭据模式下配置通配 origin 会在启动时拒绝。限流为**单进程内存固定窗口**，不是分布式限流。第三方插件调用 `context.http` 需要 `http.register` 权限，禁用后钩子自动移除。

## Phase 5A 生命周期管理语义

- 每次插件激活具有唯一 `instanceId`，路由、服务、事件订阅和 HTTP Feature 清理只针对该实例。
- `enable()` 可以重试 `FAILED` 插件：通过 `instanceFactory` 创建新实例、重新走完整生命周期并递增 generation。FilePluginLoader 自带防 ESM 缓存的 factory。
- 普通 disable 先进入 `DRAINING`：在途请求继续完成，新请求得到 `503 PLUGIN_DRAINING` 和 `Retry-After`；排空完成后才清理 Context 和路由。
- 排空超时且不是 shutdown 时，插件恢复 `READY` 且不 dispose Context。`drainTimeoutMs` 和 `shutdownDrainTimeoutMs` 可配置。
- Manager 默认属于 `protectedPlugins`，自身 disable 或 DELETE 返回 409；内部进程 shutdown 仍可正常退出。
- `unload()` 保留 `DISPOSED` 注册记录；`remove()` 移除 Registry 记录但保留磁盘文件。Manager 的 `DELETE /system/plugins/:name` 使用 `remove()`，响应状态仍为 `disposed`，之后可重新注册同名插件。

可选启停持久化默认关闭：

```ts
const kernel = createCoreKernel({
  runtimeStatePath: './runtime-state.json',
  drainTimeoutMs: 5000,
  shutdownDrainTimeoutMs: 1000,
});
```

状态文件原子写入并覆盖 Manifest 初始启停意图。持久化失败返回 `RUNTIME_STATE_PERSISTENCE`，错误详情 `currentState` 是插件真实状态。示例服务设置 `RUNTIME_STATE_PATH` 即可开启。

### 本地包安装与更新（Phase 5C）

```ts
const kernel = createCoreKernel({ packageStoreDirectory: './.hypersoyo/packages' });
await kernel.installPackage('/incoming/plugin-v1');
await kernel.plugins.update('my-plugin', '/incoming/plugin-v2', { expectedSha256 });
```

- 包复制到 staging 并核对源/目标 SHA-256 后，rename 到 `<store>/<name>/<version>`，不覆盖运行中的旧版本目录。
- 候选更新失败会删除失败版本目录，旧实例与 active 索引不变；运行切换成功后才原子更新 `index.json`。
- 重启 `kernel.load()` 会优先使用 active 索引中的版本，也会补载只通过包安装存在的 active 插件。
- 更新默认要求 SemVer 严格高于当前版本、包名一致；包内拒绝 symlink 和特殊文件。
- `expectedSha256` 只提供完整性校验，不是发布者签名。HTTP `/update` 仅接收服务器本地目录，必须只向受信管理员开放。
- **哈希格式安全升级（不自兼容旧分隔格式）**：`computePackageHash` 改为排序后的 `[相对路径, 文件SHA-256]` 规范 JSON 再哈希，修复了 NUL 分隔变长内容造成的构造性哈希碰撞。旧版分隔算法生成的 `expectedSha256` 和 Ed25519 签名需要重新打包、计算并重新签名；服务端不会回退接受有碰撞风险的旧哈希。

HTTP 更新：

```bash
curl -X POST \
  -H "Authorization: Bearer $SYSTEM_MANAGER_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"sourceDirectory":"/srv/incoming/plugin-v2"}' \
  http://127.0.0.1:3000/system/plugins/<name>/update
```

Manager 在 Phase 6 有 12 条路由，加入 Phase 7C 的 `/packages/upload` 后当前共 13 条。详见 [Phase 5C 交付记录](docs/development/phase-5c.md)。

### 普通业务插件热重载（Phase 5B）

```bash
curl -X POST \
  -H "Authorization: Bearer $SYSTEM_MANAGER_TOKEN" \
  http://127.0.0.1:3000/system/plugins/<name>/reload
```

编程调用为 `await kernel.plugins.reload(name)`。候选在暂存区运行完整生命周期，通过路由/服务冲突预检并排空旧请求后同步切换路由、服务、事件订阅和 HTTP 钩子，最后 dispose 旧实例。候选失败或排空超时不会 dispose 旧实例，也不会改变旧 generation。

5B 仅支持无子插件、无活动外部依赖者、非受保护且非 database 的插件；Manager 自身不可热重载。包下载和 `/update` 属于 Phase 5C。详情见 [Phase 5B 交付记录](docs/development/phase-5b.md)。

## 生产基线、包签名与 Docker（Phase 7A）

Ed25519 签名与受信公钥安装：

```bash
pnpm cli -- plugin keygen --directory ./keys
pnpm cli -- plugin sign ./dist-packages/my-plugin-0.1.0 \
  --private-key ./keys/package-signing.private.pem --key-id prod
pnpm cli -- plugin verify ./dist-packages/my-plugin-0.1.0 \
  --public-key ./keys/package-signing.public.pem
```

服务端只信任自己配置的公钥：

```ts
import { readFileSync } from 'node:fs';

const kernel = createCoreKernel({
  packageStoreDirectory: './.hypersoyo/packages',
  packageTrustedKeys: {
    prod: readFileSync('./keys/package-signing.public.pem', 'utf8'),
  },
  requirePackageSignatures: true,
});
```

签名绑定 `name + version + package SHA-256`，签名文件位于包目录外（`<dir>.sig.json`）。`kernel.load()` 每次加载 active 版本前还会重新计算落盘哈希，发现版本目录被篡改会拒绝启动。

CI 配置位于 `.github/workflows/ci.yml`：一个 Job 跑 lint/类型/构建/测试/覆盖率，另一个 Job 用 PostgreSQL 16、MySQL 8.4、MongoDB 7 Service Containers 执行三库真实测试。Dockerfile 已提供非 root 运行配置；本机没有 Docker daemon，尚未本地构建镜像。

Docker 部署：

```bash
docker build -t hypersoyo .
docker run --rm -p 3000:3000 \
  -e SYSTEM_MANAGER_TOKEN=replace-with-a-long-random-token \
  hypersoyo
```

详见 [Phase 7A 交付记录](docs/development/phase-7a.md)。

## Worker / Process RPC 隔离（Phase 7D）

```bash
pnpm build
```

```ts
const kernel = createCoreKernel();

// 插件仍是标准 plugin.json + HyperPlugin 目录
await kernel.loadIsolated('/path/to/plugin', {
  kind: 'worker', // 或 'process'
  rpcTimeoutMs: 5000,
});
```

运行机制与故障边界：

- 隔离端真实加载插件模块并运行生命周期；路由、中间件、事件 envelope、日志和 HTTP 钩子通过双向 RPC 执行。Worker 的 `HttpError` 会还原为宿主真实 HTTP 状态。
- **Worker exit 或 RPC 超时**会将插件置为 `FAILED`、移除路由并终止隔离端，其他插件不受影响；修复后可 `enable()` 重新实例化。
- 隔离端在 Worker 内 `isMainThread=false`、独立 Child Process 内 `isMainThread=true`；`pnpm verify` 与打包 dist 在 `node --input-type=module` 父进程下均验证通过。
- 能力约束：隔离端 `context.services` 只解析本地服务，访问宿主服务使用 `context.bridge.resolveService()` 异步代理；`context.database` 需在 `IsolatedPluginOptions.database` 中映射连接读写权限后可用；`getPlugin` 和子插件注册仍不支持。
- **故障隔离不等于安全沙箱**：Worker/Child 仍可访问 Node fs/process/env。恶意代码防护必须配合容器、低权限 OS 用户、只读文件系统和网络限制。不可序列化结果或永久挂起的 handler 会失败或触发超时。

## 隔离能力增强与基准（Phase 7E）

```ts
await kernel.loadIsolated('/path/to/plugin', {
  kind: 'process',
  rpcTimeoutMs: 5000,
  database: { main: 'read', audit: 'write' },
  sandbox: {
    envAllowlist: ['NODE_ENV', 'TZ'],
    env: { SERVICE_NAME: 'isolated-plugin' },
    cwd: '/srv/plugins',
    uid: 1000,
    gid: 1000,
    maxOldSpaceSizeMb: 256,
  },
});
```

- `context.bridge.resolveService(name)` 返回仅含可调用方法的异步代理，解析时复用宿主服务容器依赖、所属插件状态与权限校验；本地插件同样提供该门面。
- 隔离端 `context.database` 通过 RPC 代理访问授权连接，`write` 隐含读权限，`health()` 只返回授权连接；SQL 事务与迁移回调抛 `CAPABILITY_UNAVAILABLE`，需在宿主执行。
- 客户端断连的 `AbortSignal` 通过 `worker.request.abort` 通知隔离端，隔离端 `request.context.signal` 真实触发；插件卸载时中止全部在途请求。隔离端 `context.routes.use()` 已支持，顺序为宿主全局中间件 → 隔离端插件中间件 → 路由中间件 → preHandler → handler。
- `sandbox.env` / `envAllowlist` 同时适用于 Worker 与 Child Process；`cwd`、`uid`、`gid` 仅子进程，`resourceLimits` 仅 Worker，误用会在注册阶段报 `TypeError`；`maxOldSpaceSizeMb` 两者通用。Child Process IPC 使用高级序列化。
- `pnpm bench` 运行普通路由、Worker/Process RPC 吞吐以及 Worker 崩溃检测/恢复、RPC 挂起超时场景；`--quick` 为约四分之一请求量的冒烟模式。
- 以上仍是故障边界与基础配置项组合，不是不可信代码安全沙箱：seccomp/SELinux、只读文件系统、网络策略和容器编排需部署侧实现。

详见 [Phase 7D 交付记录](docs/development/phase-7d.md) 与 [Phase 7E 交付记录](docs/development/phase-7e.md)。

## 远程签名 Bundle 上传（Phase 7C）

跨机器推送插件包（不需要服务端预先存在源目录）：

```bash
# 1. 本地签名（已有 .sig.json 会被 bundle 自动收进 envelope）
pnpm cli -- plugin sign ./my-plugin \
  --private-key ./keys/package-signing.private.pem --key-id prod

# 2. 编码为 hypersoyo-bundle-v1 JSON 并推送
pnpm cli -- plugin bundle ./my-plugin --output my-plugin.bundle.json
pnpm cli -- plugin push my-plugin.bundle.json \
  --server http://127.0.0.1:3000 \
  --token "$SYSTEM_MANAGER_TOKEN"
```

安全边界：

- `POST /system/packages/upload` 必须带 Manager Bearer Token；Manager 当前共 **13 条路由**。
- 不使用 tar/zip 解压，而是写入受限文件集合：拒绝 `..`、绝对路径、盘符、反斜杠、重复路径、特殊 base64，默认解码总大小不超过 8 MiB、文件数不超过 2000。
- 临时文件写入 `<store>/uploads/<uuid>/`，安装成功或失败都在 `finally` 清理；随后由版本目录与候选 Generation 流程接管。
- 签名验证使用服务端 `packageTrustedKeys`，envelope 内 `keyId` 只能索引服务端受信公钥。默认 HTTP `bodyLimit` 为 16 MiB，可通过 `FastifyAdapter` 选项 `bodyLimit` 调整。
- JSON base64 有约 33% 体积开销且不压缩，适合构建后的小型插件包，不适合超大资源包。

详见 [Phase 7C 交付记录](docs/development/phase-7c.md)。

## 可观测性（Phase 7B）

示例服务配置环境变量：

```bash
export TELEMETRY_TOKEN=replace-with-a-long-random-token
# 可选，指向 OTLP HTTP trace 接收端（例如 Collector /v1/traces）
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318/v1/traces
pnpm dev

curl -H "Authorization: Bearer $TELEMETRY_TOKEN" \
  http://127.0.0.1:3000/telemetry/metrics
```

- 每个请求创建 `http.request` Span，包含 method、route 模板和真实 status，异常记录为 OpenTelemetry ERROR Span。
- 指标始终由 Core 本地聚合：请求计数 `hypersoyo_http_requests_total` 和耗时直方图 `hypersoyo_http_request_duration_seconds`，标签使用路由模板避免高基数爆炸。
- 未设置 `TELEMETRY_TOKEN` 时不注册 `/telemetry/metrics` HTTP 端点；设置后强制 Bearer 认证，无 Token 返回 401。
- 禁用 Telemetry 插件会注销指标路由并解绑其 Trace Backend，Core 本地指标采集继续运行。OTel 依赖已精确对齐（API 1.10.0、sdk-trace 3.2.0、OTLP exporter 0.303.0），`pnpm peers check` 无冲突。

详见 [Phase 7B 交付记录](docs/development/phase-7b.md)。

## SDK 与 CLI（Phase 6）

```bash
pnpm build
node packages/cli/bin/hypersoyo.mjs info
# 或
pnpm cli -- info

pnpm cli -- plugin create user-profile --directory ./plugins
pnpm cli -- plugin pack ./plugins/user-profile --output ./dist-packages
pnpm cli -- plugin verify ./dist-packages/user-profile-0.1.0

# 远程管理（Token 至少 16 字符）
export HYPERSOYO_SERVER=http://127.0.0.1:3000
export SYSTEM_MANAGER_TOKEN=replace-with-a-long-random-token
pnpm cli -- plugin list
pnpm cli -- plugin install ./dist-packages/my-plugin-0.1.0
pnpm cli -- plugin reload my-plugin
```

支持的生成与检查命令包括 `create <project>`、`plugin create/inspect/pack/verify`；远程命令支持 `list/install/enable/disable/reload/update/uninstall`。生成插件只使用 `import type` 引用 SDK，因此构建和安装运行时不依赖 `@hypersoyo/sdk` 包目录。

CLI 远程 `uninstall` 调用 DELETE 移除运行时注册，**不会删除服务端包版本目录**。SDK/CLI 当前是仓库内私有包，跨仓库安装需使用 file/link 或先发布 npm 包。详见 [Phase 6 交付记录](docs/development/phase-6.md)。

## 多数据库、事务与迁移

Database 插件管理连接池和生命周期。业务插件必须声明依赖与权限：

```json
{
  "dependencies": { "database": "^0.1.0" },
  "permissions": ["database.read", "database.write"]
}
```

示例连接配置（`${NAME}` 会从环境变量读取，缺失会明确报错）：

```json
{
  "database": {
    "connections": {
      "default": {
        "driver": "postgres",
        "host": "127.0.0.1",
        "port": 5432,
        "database": "hypersoyo",
        "username": "postgres",
        "password": "${DB_PASSWORD}"
      },
      "documents": {
        "driver": "mongodb",
        "uri": "${MONGODB_URI}",
        "database": "documents"
      }
    }
  }
}
```

| 接口 | 说明 |
| --- | --- |
| `context.database.connection(name)` | 返回 SQL 或 Mongo 受控连接；SQL 用 `query`/`execute`，Mongo 用 `collection` |
| `context.database.transaction(name, fn)` | SQL 事务；Mongo 返回 `DATABASE_UNSUPPORTED`，不静默模拟 |
| `context.database.health()` | 每个命名连接的健康布尔值 |
| `context.database.migrate(name, migrations)` | 按插件与连接执行和记录迁移 |
| `context.database.migrations(name)` | 当前插件在该连接上的迁移历史 |

SQL 参数用数组绑定：MySQL 使用 `?`，PostgreSQL 使用 `$1`。直接适配器连接对象还提供类型化 Drizzle `.orm`，但跨数据库业务 API 不强求共享 ORM 模型。

迁移按 ID 排序并跳过 `applied` 记录；失败写 `failed`，修复重跑会 upsert 为 `applied`。当前需要显式传入 `Migration[]`，未自动扫描目录，也没有 `down`。

本机验证状态：MySQL 3306 与 MongoDB 27017 未运行，因此这两类未完成真实服务读写验收；本机 PostgreSQL 5432 开放但未提供测试凭据。可用授权测试库后执行：

```bash
HYPERSOYO_TEST_PG_URL='postgresql://user:your-password@127.0.0.1:5432/db' pnpm vitest run tests/integration/postgres-live.test.ts
```

## 验证

```bash
pnpm verify
pnpm test:coverage
```

`pnpm verify` 依次执行 `clean:check`（禁止源码目录残留编译 JS）、零告警 oxlint、严格类型检查、全部包构建和测试；`pnpm bench` 输出普通路由、Worker/Process RPC 路由的吞吐与分位耗时，以及 Worker 崩溃恢复、RPC 超时等混沌场景耗时；`test:coverage` 强制核心/官方插件覆盖率门槛（statements 78%、branches 70%、functions 80%、lines 80%）。当前基线为 **27 个测试文件通过、1 个按环境跳过；135 项通过、3 项跳过**；主进程本地实测覆盖率 lines 86.60%、statements 84.36%、functions 86.62%、branches 75.36%（隔离端子进程代码由真实子进程测试验收，不计入主进程行覆盖率）。基准数值基线记录在 [Phase 7E 交付记录](docs/development/phase-7e.md)。

## 包边界

| 包 | 职责 | 当前状态 |
| --- | --- | --- |
| `@hypersoyo/contracts` | 插件与内核公共类型、类型化错误 | 已实现 |
| `@hypersoyo/core` | 插件运行时、生命周期、服务容器、Route Manager、Event Bus | 已实现 |
| `@hypersoyo/fastify` | Fastify 5 接入、动态网关、TypeBox 校验 | 已实现 |
| `@hypersoyo/plugin-base` | 统一响应、真实 HTTP 状态/响应头、分页及类型安全扩展 | 已实现 |
| `@hypersoyo/plugin-logger` | 日志级别、插件上下文、脱敏及有界历史 | 已实现 |
| `@hypersoyo/plugin-config` | 插件配置、内存动态更新与变更通知 | 已实现 |
| `@hypersoyo/plugin-event` | 公开事件服务入口 | 已实现 |
| `@hypersoyo/plugin-manager` | 认证后的插件、路由、日志、健康和指标 API | 已实现 |
| `@hypersoyo/plugin-openapi` | 动态 OpenAPI 3.1 JSON 与自包含文档 UI | 已实现 |
| `@hypersoyo/plugin-auth` | Verifier 可插拔认证与权限中间件 | 已实现 |
| `@hypersoyo/plugin-security` | CORS、安全头与单进程固定窗口限流 | 已实现 |
| `@hypersoyo/database-mysql` | mysql2 连接池、事务与 Drizzle | 已实现 |
| `@hypersoyo/database-postgres` | pg 连接池、事务与 Drizzle | 已实现 |
| `@hypersoyo/database-mongodb` | MongoDB 原生驱动集合访问 | 已实现 |
| `@hypersoyo/plugin-database` | 多连接、权限视图、迁移和连接释放 | 已实现 |
| `@hypersoyo/plugin-telemetry` | OpenTelemetry Tracing、OTLP HTTP 导出与认证 Prometheus 指标 | 已实现 |
| `@hypersoyo/example-basic` | 真实插件与可启动示例服务 | 已实现 |
| `@hypersoyo/sdk` | 第三方插件公共类型与 definePlugin 等辅助函数 | 已实现 |
| `@hypersoyo/cli` | `hypersoyo` 项目/插件生成、打包、校验与远程管理 CLI | 已实现 |

`contracts` 不依赖 `core`。Core 不依赖 Fastify 或具体插件；业务 Handler 不接触 Fastify 请求或响应类型。官方插件通过同一 `PluginContext` 注册服务和路由，不持有 Core 内部引用。

## 编程入口

```ts
import { createCoreKernel } from '@hypersoyo/core';
import { FastifyAdapter } from '@hypersoyo/fastify';

const token = process.env['SYSTEM_MANAGER_TOKEN'];
if (token === undefined || token.length < 16) {
  throw new Error('SYSTEM_MANAGER_TOKEN must contain at least 16 characters');
}

const kernel = createCoreKernel({
  capabilityGrants: { manager: ['system.manage'], security: ['http.security'] },
  config: { manager: { token } },
});
// trustProxy 默认关闭，仅在可信反向代理后按需开启 以让 request.ip 读取 X-Forwarded-For
const http = new FastifyAdapter(kernel, { trustProxy: false });

await kernel.load(['./plugins']);
await http.listen({ port: 3000, host: '127.0.0.1' });

await http.close();
```

插件入口必须是 `plugin.json` 中 `main` 指向的 ESM 文件，并默认导出实现 `HyperPlugin` 的类或对象。注册业务路由需要 `route.register`，发布/订阅事件分别需要 `event.publish` / `event.subscribe`，解析 Core 管理服务需要 `system.manage`。

### 权限与隔离边界

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `capabilityGrants` | `{}` | 宿主授予的特权权限（`system.manage`、`http.security`、`config.secrets`）。插件 manifest 自声明一律拒绝，必须按插件名显式授权 |
| `config.manager.allowedSourceRoots` | 未限制 | 限制 `/system/plugins/install`、`/update` 的 `sourceDirectory` 必须位于指定根目录内；生产环境建议配置并开启 `requirePackageSignatures` |
| `loadIsolated(dir, { bridgeServices })` | `[]` | 隔离插件可跨 RPC 访问的宿主服务白名单；`plugin.manager`、`route.manager`、`route.reader`、`request.metrics` 永远不可跨隔离边界访问 |
| `loadIsolated(dir, { sandbox })` | 最小环境白名单 | 默认仅传递运行 Node 所需的基础环境变量（不继承宿主密钥）；可用 `sandbox.envAllowlist` 或 `sandbox.env` 显式扩展 |
| `http.onRequest/onSend(handler, { priority, phase })` | `0` / normal | `priority` 钳制在 `[-100, 100]`；`phase: 'security'` 为内核保留通道（需 `http.security` 授权）：onRequest 最先执行，onSend 最后执行，业务无法抢占或覆盖安全头 |

若启用 Auth 插件并通过中间件设置 `request.context.principal`，System Manager 同时要求 Principal 具备 `system.manage`（或 `*`）权限。

## 文档

- [架构与模块边界](docs/architecture/overview.md)
- [Phase 1 交付记录](docs/development/phase-1.md)
- [Phase 2 交付记录](docs/development/phase-2.md)
- [Phase 3 交付记录](docs/development/phase-3.md)
- [Phase 4 交付记录](docs/development/phase-4.md)
- [Phase 5A 交付记录](docs/development/phase-5a.md)
- [Phase 5B 交付记录](docs/development/phase-5b.md)
- [Phase 5C 交付记录](docs/development/phase-5c.md)
- [Phase 6 交付记录](docs/development/phase-6.md)
- [Phase 7A 交付记录](docs/development/phase-7a.md)
- [Phase 7B 交付记录](docs/development/phase-7b.md)
- [Phase 7C 交付记录](docs/development/phase-7c.md)
- [Phase 7D 交付记录](docs/development/phase-7d.md)
- [Phase 7E 交付记录](docs/development/phase-7e.md)

## 当前限制

- 数据库的三种真实授权连接尚未在本机全部验收；MySQL/MongoDB 服务未运行，PostgreSQL 未提供凭据。迁移目录自动发现和分布式迁移锁未实现。
- 已支持本地包更新、SHA-256、Ed25519 签名和远程 JSON Bundle 上传；远程包仓库下载、压缩大文件上传、依赖群体热升级和父子插件树热重载仍属于后续阶段。
- 三库真实连接测试与 GitHub Actions 已配置，但本会话未在本地凭据服务或远端 CI 上执行；Docker 镜像也未在本机 daemon 构建。
- Config 当前是进程内动态配置服务，不包含配置文件监听、持久化或全量 Schema 校验；Logger 尚未提供独立文件适配器。
- 管理 Token 在启动时注入；生产部署需自行提供 TLS、Token 保管和轮换机制。
- Auth 提供校验与授权接口，不内置 JWT 签发、用户注册、Session 存储或 OAuth；生产身份提供方需要独立插件。
- 插件可运行在宿主进程、Worker Thread 或 Child Process；Worker/Child 仅提供故障隔离与基础沙箱配置项，不是不可信代码安全沙箱，容器、seccomp 与只读文件系统需部署侧配置。
- 隔离端同步 `getPlugin()`、`registerChild()`、SQL 事务回调与迁移回调不支持；`context.bridge` 与 `context.database` 为异步代理。
- 隔离端 `context.database` 的 SQL 事务与迁移必须在宿主插件执行；Mongo 集合方法可用。
- 请求指标、OpenTelemetry 与 Prometheus 由官方 Telemetry 插件按配置启用，未配置 `telemetry.token` 时不暴露 `/telemetry/metrics`。
