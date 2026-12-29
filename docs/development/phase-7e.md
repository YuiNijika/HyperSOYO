---
title: HyperSOYO Phase 7E Delivery
version: 0.1.0
status: verified
---

# Phase 7E 交付记录：隔离异步桥、数据库代理、取消信号与进程沙箱

## 1. 交付范围

承接 Phase 7D 第 7 节列出的后续隔离增强，本轮补齐：

- 显式异步宿主服务桥 `context.bridge.resolveService()` / `hasService()` / `listServices()`，本地与隔离 Context 使用同一契约。
- 隔离端数据库 RPC 代理 `context.database`，按 `IsolatedPluginOptions.database` 的连接读写映射授权，健康检查结果按授权连接过滤。
- 宿主客户端断连的 `AbortSignal` 跨 RPC 传播到隔离端 `request.context.signal`，隔离端关闭时中止在途请求。
- 隔离端 `context.routes.use()` 插件级中间件支持，移除 Phase 7D 的 `CAPABILITY_UNAVAILABLE` 限制。
- Worker / Child Process 沙箱配置项：环境变量白名单与显式环境、子进程工作目录与 uid/gid、内存与 Worker 资源限制；Child Process IPC 改为高级序列化。
- 可重复执行的路由 / 隔离 / 故障混沌基准脚本 `pnpm bench`。

明确不包含：把 Worker/Child 变成不可信代码的安全沙箱。Node 代码仍可访问 `node:fs`、网络与继承的 OS 权限，容器、seccomp 与只读文件系统仍需部署侧配置。隔离端 SQL 事务与迁移回调、同步 `getPlugin()`、`registerChild()` 依然不支持并继续显式报错。

## 2. 实现模块

| 模块 | 路径 | 职责 |
| --- | --- | --- |
| 契约 | `packages/contracts/src/services.ts`、`context.ts` | 新增 `AsyncService<T>`、`ServiceBridge`，`PluginContext` 增加 `bridge` |
| 本地上下文 | `packages/core/src/plugin/plugin-context.ts` | 本地插件 `bridge` 门面，复用现有服务容器权限与依赖校验 |
| 宿主桥接 | `packages/core/src/isolation/host-bridge.ts` | `host.bridge.resolve/invoke/has/list`、`host.database.call`、请求中断通知、沙箱参数校验与归一化 |
| 隔离端运行时 | `packages/core/src/isolation/worker-runtime.ts` | 服务代理、数据库代理、按请求 `AbortController`、插件中间件链 |
| 线格式 | `packages/core/src/isolation/wire.ts` | 数据库连接授权信息跨 RPC 传递、请求上下文注入真实 `AbortSignal` |
| 传输层 | `packages/core/src/isolation/transport.ts` | Worker/Child 环境变量、cwd、uid/gid、resourceLimits、堆上限与高级序列化 |
| 基准脚本 | `scripts/benchmark.mjs`、`package.json` | 普通路由与 Worker/Process RPC 吞吐、崩溃检测/恢复与 RPC 挂起计时 |

## 3. 能力语义

### 3.1 异步服务桥

- 宿主插件自定义的服务方法在本地可直接同步返回；跨隔离时统一通过 `context.bridge.resolveService(name)` 获取对象，每个可调用方法返回 Promise。
- 解析阶段由宿主服务容器执行原有依赖、所属插件状态、`internal` 标记与 `ServiceOptions.permissions` 校验，不新增旁路权限。
- `resolveService()` 在宿主侧快照方法名并拒绝 `then` / `constructor`；代理对象只暴露可调用方法，属性访问未知名称返回 `undefined`。
- 方法调用前宿主再次解析服务并检查插件上下文仍活跃；返回值必须可被结构化克隆，否则 RPC 返回错误。`hasService` / `listServices` 同样受服务容器可见性约束。
- 本地插件也实现 `context.bridge`，`resolveService()` 直接返回服务实例本身，便于业务代码不区分运行形态。

### 3.2 数据库 RPC 代理

- 仅在 `IsolatedPluginOptions.database` 中显式列出的连接可被隔离插件访问，值 `read` 或 `write` 表示该连接的上限；`write` 同时允许读。未列出的连接返回 `SERVICE_ACCESS`。
- 隔离插件 Manifest 仍需声明 `database` 依赖与 `database.read` / `database.write` 权限，宿主 Database Provider 继续按插件身份绑定连接，映射与权限同时满足才放行。
- `context.database.health()` 只返回被授权连接的健康结果，避免泄露未授权连接名；`migrations(name)` 返回当前插件的迁移历史。
- SQL 事务与 `migrate(name, migrations)` 依赖回调或函数对象，无法跨进程序列化，调用时抛出 `CAPABILITY_UNAVAILABLE`，需在宿主插件或服务中执行；Mongo 集合方法按读写映射逐项校验。
- 隔离注册阶段会预先解析每个授权连接的驱动类型，配置不存在的连接或缺少数据库权限会使插件初始化直接失败。

### 3.3 请求取消传播

- 宿主路由包装器监听 `request.context.signal`，中断时向隔离端发送 `worker.request.abort` 通知；隔离端为每个在途请求维护独立 `AbortController`，`request.context.signal` 真实反映宿主断连。
- 隔离端只通知、不强行终止 handler：业务插件应监听 `signal` 主动清理；不响应的 handler 仍由 RPC 超时机制兜底终止 Worker 并标记 `FAILED`。
- 插件卸载或隔离端 `finalize` 时中止所有未完成请求的控制器，避免关闭期间残留等待。

### 3.4 隔离端插件中间件

- `context.routes.use()` 在隔离端记录中间件列表，路由调用顺序为：宿主全局中间件 → RPC → 隔离端插件中间件 → 路由 `middleware` → `preHandler` → handler。
- 支持 `next()` 洋葱模型、短路返回与重复调用 `next()` 报错；中间件与 handler 共享同一 `RouteRequest` 与请求上下文状态。

### 3.5 沙箱配置项

| 选项 | Worker | Child Process | 说明 |
| --- | --- | --- | --- |
| `env` | 支持 | 支持 | 显式环境变量表，覆盖宿主环境；子进程自动保留 `HYPERSOYO_CHILD_ISOLATION=1` |
| `envAllowlist` | 支持 | 支持 | 仅从宿主环境复制列出的变量；与 `env` 同时提供时先复制白名单再合并 `env` |
| `cwd` | 不支持 | 支持 | 子进程工作目录，Worker 传入时在注册阶段抛 `TypeError` |
| `uid` / `gid` | 不支持 | 支持 | 低权限 OS 用户/组，需宿主具备权限；Worker 传入时抛 `TypeError` |
| `resourceLimits` | 支持 | 不支持 | 透传 Worker `ResourceLimits`；子进程传入时抛 `TypeError` |
| `maxOldSpaceSizeMb` | 支持 | 支持 | Worker 折算为 `maxOldGenerationSizeMb`，子进程折算为 `--max-old-space-size` |

Child Process IPC 使用 `serialization: 'advanced'`，与 Worker 一致支持可结构化克隆类型（如 BigInt、Date、Map）并保持错误对象跨 RPC 还原语义。所有选项在创建传输前校验，非法值使插件初始化失败且不注册路由。

## 4. 验证结果

新增 `tests/integration/plugin-isolation-extensions.test.ts` 共 12 项用例：

| 场景 | 结果 |
| --- | --- |
| Worker / Process 服务桥解析、方法调用、权限拒绝与未知服务错误 | 通过 |
| 本地插件 `context.bridge` 门面 | 通过 |
| Worker / Process 数据库代理读写映射、未授权连接、health 过滤、事务不可用 | 通过 |
| Worker / Process 真实 HTTP 客户端断开传播到隔离端 `AbortSignal` | 通过 |
| Worker / Process 插件中间件注册与短路响应 | 通过 |
| Worker / Process `envAllowlist` + `env` 环境隔离 | 通过 |
| 不适用于隔离类型的沙箱参数校验失败且无路由残留 | 通过 |

全量验证：`pnpm verify` 通过，**27 个测试文件通过、1 个按环境跳过；135 项通过、3 项跳过**（含第 5 节自检回归）。`pnpm test:coverage` 通过门槛：lines 86.60%、statements 84.36%、functions 86.62%、branches 75.36%（隔离端代码由真实 Worker/Child 集成测试验收，不计入主进程覆盖率）。

基准脚本在本地 Windows 11 / Node v22.23.4 的完整运行（`node scripts/benchmark.mjs`）结果如下，仅作回归对比基线：

| 场景 | 请求数 | ops/sec | p50 ms | p95 ms |
| --- | --- | --- | --- | --- |
| 普通路由（inject） | 3000 | 19913.9 | 0.035 | 0.105 |
| Worker RPC 路由 | 800 | 6514.7 | 0.125 | 0.271 |
| Child Process RPC 路由 | 400 | 5524.2 | 0.157 | 0.270 |

混沌场景：Worker 进程退出到状态变为 `failed` 约 40.3 ms，`enable()` 恢复到首个 200 响应约 33.2 ms；RPC 挂起在 200 ms 超时配置下返回 500 并进入 `failed` 约 212.4 ms。`--quick` 可用约四分之一请求量快速冒烟。

## 5. 全局自检修复

交付后对框架全部包与官方插件做了一轮代码自检，修复以下问题并补充回归测试：

- `plugins/database` 只读 SQL 守卫：拒绝 MySQL 可执行注释 `/*!...*/`；`--` 仅在后面为空白或输入结束时按行注释处理，与 MySQL 语义一致，避免注释前缀与实际执行差异绕过只读校验。
- `plugins/security` CORS：`origins` 数组包含 `*` 时同样视为通配来源并回显请求 Origin；`credentials: true` 与字符串或数组通配组合在解析配置阶段直接抛 `TypeError`。
- `plugins/config` 快照脱敏：递归处理数组内对象，避免嵌套在数组中的密码、令牌明文出现在 `snapshot()`。
- `plugins/openapi` 与 `plugins/telemetry` Bearer 认证：令牌头改为大小写不敏感的 `Bearer <token>` 精确匹配，拒绝多余空白与多段值。
- 隔离宿主桥：`host.bridge.invoke` 仅允许调用 `resolveService` 时快照出的宿主服务方法，不再放行 `Object.prototype` 上的继承方法；路由请求在派发前已中断时通过 `aborted` 线字段让隔离端 `signal` 立即处于中止状态。
- 路由注册：`preHandler` / `middleware` 数组元素非函数时在注册阶段抛 `RouteRegistrationError` 且不提交路由表。
- `FastifyAdapter` 新增 `trustProxy` 选项透传 Fastify，用于可信反向代理后让 `request.ip` 读取 `X-Forwarded-For`；默认关闭，避免伪造来源头影响限流与审计。
- `BaseService.installExtension` 与 `extend` 一致校验方法名、保留 `then` 与重复方法拒绝，防止公开内部方法绕过校验覆盖内置响应方法。

验证更新：`pnpm verify` 27 个测试文件通过、1 个按环境跳过；**135 项通过、3 项跳过**；覆盖率为 lines 86.60%、statements 84.36%、functions 86.62%、branches 75.36%。

## 6. 仍不支持与后续

- 隔离端同步 `getPlugin()`、`registerChild()`、SQL 事务回调与 `migrate()` 回调继续显式拒绝。
- Worker 不支持 `cwd`、`uid`、`gid`；`resourceLimits` 不适用于子进程，配置时直接报错而不是静默忽略。
- 子进程低权限、环境白名单、只读目录与资源配额只是基础配置项；seccomp/SELinux、只读文件系统、网络出口控制和容器编排仍需部署侧落实。
- 完整业务生态与更多官方插件不在本轮范围。
