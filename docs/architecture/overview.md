---
title: HyperSOYO Architecture
version: 0.7.0-d
status: phase-7d
---

# HyperSOYO 架构与模块边界

## 1. 边界先行

当前实现 Core Kernel、独立动态路由、进程内 Event Bus、官方基础与安全/OpenAPI/Auth/Database 插件、认证 System Manager API、SDK/CLI、签名包上传与可观测性；插件可通过 Worker Thread 或 Child Process 隔离运行（Phase 7D/7E）。容器级安全沙箱与完整业务生态仍属后续范围。

核心入口为 `packages/core/src/kernel/core-kernel.ts`，公共类型唯一来源为 `packages/contracts/src/index.ts`。

```text
@hypersoyo/contracts
        ↑
@hypersoyo/core
        ↑
@hypersoyo/fastify             MySQL / PostgreSQL / MongoDB Adapters
        ↑                      ↑（仅 Database 插件使用）
        └──────────────────────┘
Official & Third-party Plugins（公开 Context / Contracts / 服务类型）
```

| 模块 | 可以依赖 | 禁止依赖 |
| --- | --- | --- |
| Contracts | TypeScript 标准类型 | Core、Fastify、数据库驱动、业务插件 |
| Core | Contracts、Node.js、find-my-way、semver、Pino | Fastify 请求/响应、具体插件实现 |
| Fastify Adapter | Contracts、Core 公开入口、Fastify、TypeBox | 插件内部实现、管理业务逻辑 |
| Plugin | Contracts、其他插件公开服务类型 | Core 内部状态、其他插件私有实现 |

官方插件与第三方插件使用同一接口。System Manager 只能通过受 `system.manage` 保护的 Core Service 解析 `PluginManager` 和 `RouteManager`。

## 2. 当前目录

```text
packages/
├── contracts/src/          # 公共接口与类型化错误
├── core/src/
│   ├── kernel/             # CoreKernel 组合入口与 Core Service
│   ├── plugin/             # 发现、加载、注册、上下文、管理器
│   ├── lifecycle/          # 受控状态转换
│   ├── dependency/         # SemVer、拓扑排序、循环检测
│   ├── container/          # 服务作用域与访问控制
│   ├── routing/            # Route Manager 与插件绑定 Registry
│   ├── events/             # 进程内 Event Bus 与插件绑定视图
│   └── runtime/            # Pino Logger Adapter
└── adapters/fastify/src/   # HTTP 接入、动态网关、输入输出校验
plugins/
├── base/                   # 统一响应与 HTTP 异常
├── logger/                 # 插件日志、脱敏、有界历史
├── config/                 # 配置读取、内存更新、变更通知
├── event/                  # 公开 Event Service
├── manager/                # 认证 System Manager REST API
├── openapi/                # 动态 OpenAPI 与文档 UI
├── auth/                   # Verifier 认证与权限中间件
└── security/               # CORS、安全头、限流
examples/basic/
├── plugins/example/        # 真实 plugin.json + ESM 插件
└── src/server.ts           # 可启动服务
tests/
├── unit/
└── integration/
```

`sdk`、`cli` 和数据库适配器不以空目录或占位包提前创建。

## 3. HTTP 与动态路由

真实请求链路：

```text
HTTP Request
    │
    ▼
Fastify 5
    │
    ▼
ALL /*（唯一动态接入路由）
    │
    ▼
DynamicRouteGateway
    │
    ▼
DefaultRouteManager.match()
    │
    ▼
TypeBox 参数/查询/请求体校验
    │
    ▼
创建 Request Context（含请求级服务与 AbortSignal）
    │
    ▼
Global → Plugin → Route Middleware（洋葱 next()）
    │
    ▼
Legacy preHandler → Plugin Route Handler
    │
    ▼
RouteResponse 解包（状态码、响应头、body）
    │
    ▼
响应 Schema 校验与 Fastify Response
```

Fastify 不保存业务或管理插件路由表，也不硬编码健康检查。插件 Handler 只接收框架 `RouteRequest`，不接触 Fastify 对象。

`RouteResponse<T>` 是 Contracts 中的传输无关响应载体，包含 `statusCode`、`headers` 和 `body`。网关先解包再执行响应 Schema 校验；JSON 只序列化 body。Base 插件通过它提供真实的 200/201/202/204 及错误状态，不依赖 Fastify 类型。

`schema.responses` 按真实 HTTP 状态选择 Schema，未匹配时回退 `schema.response`。普通返回对象默认按 200 处理，`undefined` 按 204 处理；`RouteResponse` 使用自身状态码。

### Request Context 与中间件

- `request.context` 包含请求元数据、日志、`services`、状态 Map、可选身份 `principal` 和 `AbortSignal`。
- 请求状态和 Request Scoped 服务实例使用请求级 Map 与 WeakMap 隔离，不以插件 Generation 全局缓存。
- `RequestContext.services` 通过原插件 `BoundServiceContainer.forRequest()` 创建，仍执行依赖声明、服务权限和所有者 READY 检查。
- `setPrincipal()` 只保存认证结果，不验证凭据；认证逻辑必须由 Auth 插件/中间件完成。
- 客户端触发 `aborted` 或未正常完成响应即关闭连接时，网关中止 signal；正常结束会移除事件监听器。
- 全局中间件通过 `new FastifyAdapter(kernel, { middleware })` 注册，只进入已匹配 HyperSOYO 路由的请求；404 不经过它。
- 插件中间件通过 `context.routes.use()` 注册，权限与路由注册一致为 `route.register`；Context 清理时连同插件路由一起移除。
- 中间件可返回 `RouteResponse` 短路请求，或对 `await next()` 的结果继续处理。`next()` 调用超过一次会抛错。

### 请求级服务与指标

`ServiceScope.REQUEST` 只能通过 `provideFactory()` 定义。工厂第二个参数是 Request Context；同一请求内相同服务名复用同一实例，不同请求不同实例。全局或插件生命周期内直接解析 Request 服务会抛出 `SERVICE_ACCESS`，防止意外捕获。

Core 提供受 `system.manage` 保护的 `request.metrics`。`/system/metrics` 返回请求总量、活动量、成功完成量、异常量及按 `METHOD + URL 模板` 聚合的平均耗时。当前不导出的内容：Prometheus 格式、OpenTelemetry trace 和 HTTP 状态码分桶。

### HTTP Feature 通道

`context.http` 提供传输无关的 `onRequest` 与 `onSend` 钩子，访问要求 `http.register`。它与业务路由中间件的区别是：**在 Fastify 路由匹配前执行，覆盖 OPTIONS 预检、404、401、429 和 500**。

- `onRequest` 可以返回 `HttpFeatureResponse` 提前结束请求，Fastify Adapter 负责发送状态、头和 body。
- `onSend` 收到 `HttpResponseControl`，只能写状态头，不接触 Fastify 对象。
- 钩子按插件归属存储，Context 清理时整体移除；插件重新启用后可重新注册。
- 不存在的 `http.register` 权限在插件初始化期拒绝，错误钩子不会进入运行队列。

### OpenAPI、Auth 与 Security 边界

OpenAPI 插件只要求 `route.read` 和 `route.register`，通过受权限保护的 `route.reader` 服务读取文档。它不把只读文档需求提升为 `system.manage`。每次请求实时生成文档，因此无需监听路由事件即可避免缓存失效问题。

Auth 只提供中间件和 verifier 契约，不内置用户模型。第三方 `documentation.security` 仍只是文档，除非业务插件显式挂上 `auth.bearer()` 或 `auth.require()`，不会形成鉴权假象。

Security 默认开启响应头与 CORS 特性，但 CORS 默认 origins 为空，因此不会默认跨域放行。CORS 预检由 HTTP Feature 在业务路由匹配前处理；限流在其后执行。固定窗口计数按 IP 保存在插件实例内，多进程部署需要 Redis 等共享适配器。

### 路由提交

`DefaultRouteManager` 使用 find-my-way 作为独立匹配器：

1. 复制当前插件路由表并应用变更。
2. 检查 Method + URL 冲突。
3. 构建完整候选 Router。
4. 候选构建成功后一次性替换当前 Router。

注册、替换失败不会留下半张路由表。`replace()` 会移除旧 URL；`unregister()` 幂等移除插件全部路由。

### 生命周期联动

插件第一次访问 `context.routes` 时，Context 登记清理回调。初始化失败、禁用或卸载都会调用 `unregister()`。访问路由能力必须声明 `route.register`，否则抛出 `PERMISSION_DENIED`。

- `RouteRegistry`：插件绑定接口，由 Kernel 固定所有者。
- `RouteManager`：内核管理接口，供动态网关和授权管理插件使用。
- 插件元数据 `routes.prefix` 优先于 Kernel 默认前缀 `/api`；插件内 URL 必须以 `/` 开头。

`RouteManager.document()` 从 HyperSOYO 路由表输出 method、最终 URL、schema 和 documentation（含 security 元数据）。后续 OpenAPI 插件必须从这里读取，不能使用只扫描 Fastify 路由表的插件。security 字段仅用于生成文档，不会自动挂载认证中间件；实际鉴权使用官方 Auth 服务或自定义中间件。

## 4. 请求处理与异常隔离

| 场景 | HTTP 行为 |
| --- | --- |
| 路由不存在或插件已禁用 | `404 / NOT_FOUND` |
| 参数、查询或请求体校验失败 | `400 / VALIDATION_ERROR` |
| 插件 Handler 或 Middleware 抛错 | `500 / PLUGIN_ROUTE_ERROR`，不影响其他插件 |
| 插件响应不符合 Schema | `500 / RESPONSE_VALIDATION_ERROR` |
| Handler 返回 `undefined` | `204 No Content` |
| Manager 未认证或 Token 错误 | `401 / UNAUTHORIZED` |
| Manager 目标插件不存在 | `404 / PLUGIN_NOT_FOUND` |
| Manager 生命周期或依赖冲突 | `409 / PLUGIN_STATE_CONFLICT` |
| Manager 启用插件初始化失败 | `422 / PLUGIN_INITIALIZATION_FAILED` |

查询参数和请求体支持 TypeBox 转换；路径参数始终保持字符串。生产错误响应不返回插件堆栈。

## 5. Event Bus

Core 提供进程内 `DefaultEventBus`，每个插件通过 `PluginEventBus` 获取绑定身份的视图。

```text
Plugin A: emit('user.created', payload)
    │ source = A, timestamp, name, payload
    ▼
DefaultEventBus
    ├── Plugin B listener
    ├── Plugin C once listener
    └── Plugin D failing listener → 记录错误，不阻断 B/C
```

| 约束 | 实现 |
| --- | --- |
| 命名空间 | 至少两段小写名称，例如 `user.created` |
| 发布权限 | `event.publish` |
| 订阅、once、off 权限 | `event.subscribe` |
| 来源追踪 | `EventEnvelope.source` 固定为发布插件名 |
| 异常隔离 | 监听器异常写入日志，`emit()` 继续执行其他监听器 |
| 生命周期 | Context 清理时移除该插件全部订阅 |

当前仅支持单进程交付，不包含 Redis、NATS、持久化或跨进程顺序保证。

## 6. 官方基础插件

| 插件 | 服务名 | 当前能力 |
| --- | --- | --- |
| Base | `base.service` | 统一响应、真实 HTTP 状态/响应头、分页、隔离的自定义方法 |
| Logger | `logger.service` | 级别过滤、插件上下文、敏感键脱敏、最多 500 条默认历史 |
| Config | `config.service` | 路径读取、插件配置、set/update、变更监听、快照脱敏 |
| Event | `event.service` | 为调用方 Context 返回绑定 Event Bus |
| OpenAPI | 文档路由 | 动态 OpenAPI 3.1 JSON 与自包含文档 UI |
| Auth | `auth.service` | TokenVerifier、bearer 与 principal 权限中间件 |
| Security | HTTP Feature 钩子 | CORS、安全头、固定窗口内存限流 |
| System Manager | 无独立业务服务 | 认证管理 API |

服务仍受全局唯一名称、依赖声明、所有者 READY 和权限检查约束。Config 的更新目前只改变服务内状态，不会自动改写其他插件已冻结的 `context.config`。

### 统一响应扩展

`BaseService` 内置 `respond`、`ok/success`、`created`、`accepted`、`noContent`、`error` 和 `paginate`。`created()` 支持 Location 响应头；`error()` 只允许 400–599；分页参数和总数必须为非负/正整数。

`extend(name, handler)` 返回带完整参数与返回值类型的增强副本。自定义方法通过 `this` 调用内置方法，可链式继续扩展；共享 `base.service` 不被修改。内置方法、已有扩展、非法标识符和 `then` 均禁止覆盖，避免 Promise 同化及跨插件全局污染。

## 7. System Manager

真实入口为 `plugins/manager/src/index.ts`，路由前缀为 `/system`。

| Method | Endpoint | 行为 |
| --- | --- | --- |
| GET | `/plugins` | 插件快照列表 |
| GET | `/plugins/:name` | 单个插件详情 |
| POST | `/plugins/:name/enable` | 启用插件 |
| POST | `/plugins/:name/disable` | 禁用插件并清理其路由与订阅 |
| DELETE | `/plugins/:name` | 卸载插件并进入 `DISPOSED` |
| GET | `/plugins/:name/logs?limit=100` | 查询指定插件日志，limit 为 0–500 |
| GET | `/routes` | 当前动态路由清单 |
| GET | `/health` | 插件失败状态、插件数与路由数 |
| GET | `/metrics` | 进程 uptime、RSS、插件状态计数与路由数 |

九个端点全部要求 `Authorization: Bearer <token>`。Token 至少 16 字符，并使用长度检查后的恒定时间比较。生产环境禁止关闭认证；TLS 与凭据轮换由部署层负责。

`reload` 和 `update` 端点刻意留到 Phase 5，与 Generation、请求排空和回滚一起实现。

## 8. 插件初始化、依赖与服务

```text
DISCOVERED → RESOLVING → REGISTERING → BOOTSTRAPPING → MOUNTING → READY
```

- 任一初始化钩子失败都会进入 `FAILED`，并执行上下文、路由、事件、服务和 `dispose()` 清理。
- 批量加载时，失败插件及其依赖者进入 `FAILED`，无关插件继续初始化。
- `disable()` 递归处理子插件；存在活动的外部依赖者时拒绝操作。
- `unload()` 最终进入 `DISPOSED`，上下文永久失效。
- 服务支持 `singleton`、`plugin`、`request`、`transient`；跨插件解析要求直接依赖声明、所有者 READY 和所需权限。
- Generation 字段当前只标识实例代际，尚未实现新旧实例并行、请求排空和回滚。

## 9. 排查路径

| 现象 | 检查 |
| --- | --- |
| `/system/*` 返回 401 | Authorization 是否为唯一 Bearer 值；Token 是否与启动配置一致 |
| Manager 进入 `FAILED` | `manager.token` 是否存在且至少 16 字符；是否声明 Base/Logger 依赖和两项权限 |
| 服务解析抛出 `SERVICE_ACCESS` | 调用方是否声明直接依赖；服务所有者是否 READY；是否需要 `system.manage` |
| 事件没有监听器 | 事件名是否符合命名空间；是否声明 `event.subscribe`；订阅插件是否已禁用 |
| `/system/health` 返回 404 | Manager 是否 READY；其路由是否因禁用或初始化失败被移除 |
| 解析 Request 服务报 `SERVICE_ACCESS` | 是否通过 `request.context.services` 解析；是否在 `provideFactory` 中定义且 scope 为 request |
| 请求返回 500 且报 `next()` | 检查中间件是否多次调用 next，或是否在短路时没有返回响应 |

## 10. Database 架构边界

Database 插件独占连接池和驱动生命周期，`context.database` 由 Core Host 将内部 Provider 转换为绑定插件身份的服务视图。Provider 在 Service Container 中标记 `internal: true`，业务插件不能解析或调用 `forPlugin` 伪造身份。使用 `context.database` 同时要求 Manifest 依赖 `database` 和 `database.read|write` 权限。

SQL 与 Mongo 暴露不同访问接口：

- MySQL/PostgreSQL：`query` 读、`execute` 写、参数数组绑定、`transaction` 提交或回滚；占位符由业务按驱动使用 `?` 或 `$n`。
- MongoDB：独立集合 CRUD、默认 limit 保护、更新包装为 `$set`，不伪造 JOIN 或 SQL 事务。通用 `transaction()` 对 Mongo 明确返回 `DATABASE_UNSUPPORTED`。
- 迁移记录只把 `applied` 视为已完成；失败记录为 `failed`，重跑使用 upsert。当前迁移列表由调用方显式传入，不做目录自动执行和回滚。
- Database 插件关闭只关闭自身创建的连接，业务插件没有 close 方法；存在活动依赖者时 Plugin Manager 禁止禁用 Database。

直接适配器连接对象额外提供 Drizzle `.orm`；跨插件 `context.database` 保持稳定 SQL 抽象。真实连接验收状态见 [Phase 4 交付记录](../development/phase-4.md)。

## 11. Phase 5A 生命周期正确性

- 每次激活使用唯一 `instanceId`，路由、服务、事件和 HTTP Feature 均按实例归属清理；逻辑插件名只用于路由、快照和访问控制。
- `instanceFactory` 可重建实例；FilePluginLoader 使用带随机 query 的 ESM URL 避免入口缓存。`enable()` 对 `FAILED` 执行新实例重试，generation 递增。
- `DRAINING` 期间停止接受新请求并返回 503，在途请求完成后才进入 `DISABLING` 与清理。普通超时恢复 READY，不调用 dispose；shutdown 超时强制清理以防进程无法退出。
- 默认保护 Manager 不被自身 API 禁用或移除；`remove()` 只移除运行时注册，不删除文件。
- 可选 RuntimeStateStore 通过原子写持久化 desired enabled 状态，写失败返回真实 `currentState`。

## 12. Phase 5B 候选 Generation

候选实例在 `StagedRouteRegistry`、`CandidateServiceContainer`、inactive EventBus 订阅和 inactive HTTP Feature 中执行生命周期。预检冲突与请求排空完成后，路由表、服务 Map 和激活开关在同步段内一次性切换，再 dispose 旧实例。任一前置失败只清理候选，不动旧实例。

为避免共享服务缓存引用失效，5B 拒绝热重载拥有活动外部依赖者、子插件、受保护身份或 database 的插件。候选支持覆盖本次 `instanceFactory`，但持久默认重载仍使用实例注册时的 factory（FilePluginLoader 每次查询最新 ESM）。

## 13. Phase 5C 包安装与更新事务

PluginPackageManager 使用 `<store>/<name>/<version>` 不可变版本目录与原子 `index.json` active 索引。源包与 staging 分别计算 SHA-256，目标版本存在时不覆盖，包内 symlink 和特殊文件被拒绝。运行 reload 成功后才更新 active 索引；失败则删除未激活版本目录。启动 `load()` 优先加载 active 版本并补载 active 独有插件。HTTP `/update` 只接受受信管理员提供的本地目录。

## 14. Phase 6 SDK 与 CLI

SDK 只做公共类型与辅助函数，插件生成物采用类型导入避免运行时依赖。CLI 的 `runCli` 通过依赖注入执行，提供项目/插件生成、打包、SHA-256 校验及远程生命周期命令。Manager 新增 `/install`，当前 12 条路由。

## 15. Phase 7A 生产基线与包安全

`pnpm verify` 纳入零警告 oxlint；`test:coverage` 强制执行核心覆盖率门槛。包管理支持 Ed25519 签名并要求公钥来自服务端 `packageTrustedKeys`，`requirePackageSignatures` 可强制签名；active 版本目录在启动加载前重算 SHA-256。CI 配置 lint/覆盖率与三类数据库 Service Containers 实测；Dockerfile 以非 root 用户运行。

## 16. Phase 7B 可观测性

Core 的 `DefaultTelemetry` 不依赖 OTel 包即可累计 HTTP 计数器和路由模板耗时直方图。DynamicRouteGateway 同时创建 `http.request` Span，Telemetry 插件通过 `attachTelemetry` 注入 OTel 后端（OTLP HTTP Batch 或测试 Simple processor），并仅在配置 `telemetry.token` 时开放认证 `/telemetry/metrics`。禁用插件只解绑自身后端并关闭 Provider，Core 本地指标继续运行。

## 17. 热重载提交后激活与路由规范化补充

`DefaultRouteManager` 开启 `ignoreTrailingSlash` 与 `ignoreDuplicateSlashes` 以对齐旧 Fastify 路由语义。`HyperPlugin` 新增可选 `prepareReloadCandidate()` 与 `onReloadCommit()`：reload 在创建候选实例后先调用前者，候选的预提交 `onEnable` 由插件自行决定延迟副作用；候选切换并排空后，先等待旧实例 `onDisable` 和资源清理完成，再调用新实例 `onReloadCommit`，最后才将状态置 READY 并恢复请求。提交后激活失败会将新实例标记 FAILED 并清理，不会恢复已销毁的旧实例。这让持有共享服务、定时器或模块级开关的插件能够安全热重载。用于 `api-next` 24 个原生业务子插件迁移验证。

## 18. Phase 7D Worker/Process RPC 隔离

`IsolatedPluginBridge` 在 Worker Thread 或 Child Process 启动 `dist/isolation-entry.js` 并通过双向 RPC 转发生命周期和 Context 能力。宿主路由只是 RPC 包装，业务 handler 与 middleware 在隔离端执行；事件、日志和 HTTP Feature 通过代理回到宿主。Worker exit 或 RPC 超时通过 `reportFailure` 将宿主插件置为 FAILED 并清理路由，其他插件不受影响。

## 19. Phase 7E 隔离能力增强与基准

隔离端 `context.services` 只解析本地服务，宿主服务通过 `context.bridge.resolveService()` 返回的异步方法代理访问，解析阶段复用宿主服务容器的依赖、内部标记与权限校验。`context.database` 由 RPC 代理实现，需在 `IsolatedPluginOptions.database` 中按连接映射 `read` 或 `write` 权限，`health()` 结果按授权连接过滤；SQL 事务与迁移回调因不可序列化继续抛出 `CAPABILITY_UNAVAILABLE`。宿主 `request.context.signal` 中断通过 `worker.request.abort` 通知隔离端对应请求的 `AbortController`，插件卸载时中止全部在途请求；隔离端 `context.routes.use()` 记录插件中间件并在路由调用前执行。`IsolatedPluginOptions.sandbox` 提供环境变量白名单/显式环境、子进程 `cwd`/`uid`/`gid`、Worker `resourceLimits` 与堆上限配置，非法组合在注册阶段报 `TypeError`。`pnpm bench` 提供路由、Worker/Process RPC 吞吐与崩溃恢复、超时混沌基准。隔离仍是故障边界而非不可信代码安全沙箱。

## 20. 后续生产扩展

容器级部署策略（seccomp/SELinux、只读文件系统、网络出口与资源配额）需运维侧配合；隔离端同步 `getPlugin()`、`registerChild()` 与回调型数据库事务仍属限制；完整业务生态与更多官方插件作为后续专项。
