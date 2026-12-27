---
title: HyperSOYO Phase 7D Delivery
version: 0.1.0
status: verified
---

# Phase 7D 交付记录：Worker Thread 与 Child Process RPC 隔离

## 1. 交付范围与最重要边界

支持把符合约束的 `HyperPlugin` 放到 `worker_threads` 或独立 Node Child Process 中运行，宿主通过双向 RPC 管理其生命周期、路由、事件、日志和 HTTP Feature。真实插件代码在隔离端执行，不在宿主主线程直接运行。

**这不是不可信代码的安全沙箱。** Worker 和 Child 仍然可以 `import 'node:fs'`、`child_process` 或访问环境变量与网络：

- Worker 与宿主共享进程身份、内存空间（除显式传递的数据）和文件权限。
- Child Process 默认继承宿主 OS 用户和环境变量。
- 隔离提供的是**崩溃/死循环故障边界、Context 能力代理和资源生命周期边界**；抵御恶意第三方代码仍需容器、独立低权限 OS 用户、seccomp/SELinux、只读文件系统和网络策略。

## 2. 核心实现

| 模块 | 路径 | 职责 |
| --- | --- | --- |
| RPC 协议 | `packages/core/src/isolation/rpc.ts` | 请求/响应关联、通知、超时关闭通道、断连拒绝全部 pending、HttpError 状态还原 |
| 双传输 | `transport.ts` | WorkerThread 与 ChildProcess，关闭时终止进程并拒绝后续发送 |
| 线格式 | `wire.ts` | 路由/请求/身份序列化，RouteResponse 标记转换（Symbol 标记不能直接跨线程） |
| 隔离端运行时 | `worker-runtime.ts` | 动态加载真实插件、Context 代理、本地服务与事件订阅、中间件和 preHandler 执行 |
| 独立入口 | `src/isolation-entry.ts`（构建到 `dist/isolation-entry.js`） | 支持 `parentPort` 和 child IPC 两种入口通道 |
| 宿主桥接 | `host-bridge.ts` | 启动传输、RPC handler 映射到宿主 Context、故障上报和 terminate |
| Kernel 入口 | `CoreKernel.loadIsolated(directory, options)` | 读取插件 Manifest 并注册桥接实例 |

Core 的构建现在产出两个入口（含共享 chunk）：`dist/index.js` 和 `dist/isolation-entry.js`。默认入口路径解析会同时兼容源码测试和打包后的 dist。

## 3. RPC 可靠性

- 每次请求带 UUID ID；对端响应按 ID 关联。
- 默认 RPC 超时 10 秒，`loadIsolated` 可通过 `rpcTimeoutMs` 配置。
- **RPC 超时即关闭通道**：避免 handler 永久挂起而宿主插件仍误报 READY。超时触发插件失败清理、终止隔离端，状态进入 FAILED。
- Worker exit 或非主动断连通过 Context 的 `reportFailure` 上报 PluginManager，将状态置为 FAILED，移除路由并终止通道；宿主和其他插件继续运行。
- 失败或正常卸载后可通过 Phase 5A 的 `enable()` 恢复：创建新的桥接与隔离端实例。
- 错误跨 RPC 保留 `statusCode` 和 `responseCode`：Worker 抛出的 `HttpError(422, ...)` 在宿主还原为真实 HTTP 422 响应。
- 非结构化可克隆（structured clone）返回值会失败并进入错误路径，不会用 JSON.stringify 静默丢函数。

## 4. 隔离 Context 的支持范围

| 能力 | 支持情况 |
| --- | --- |
| `register / bootstrap / mount / ready / onEnable / onDisable / dispose` | 完整 RPC 转发；disable 会销毁当前隔离实例，re-enable 重新实例化 |
| `context.routes.register / replace / unregister` | 支持，宿主只注册带 Schema 的 RPC 包装路由，中间件在隔离端执行；权限 `route.register` 双端检查 |
| `context.routes.use` | 不支持，明确抛 `CAPABILITY_UNAVAILABLE`；请把 `middleware` 写在路由定义上 |
| `context.events.on/once/off/emit` | 支持宿主事件双向转发、once 注销和权限检查；事件 envelope 跨 RPC 保留 |
| `context.logger` | 转发到宿主插件 Logger，context 合并 |
| `context.http.onRequest/onSend` | 支持，权限 `http.register`；onSend 回传 header 修改 |
| `context.services` | **仅隔离端本地同步服务**。跨线程不能透明维持同步 `resolve()`，外部宿主服务解析返回 `SERVICE_NOT_FOUND` |
| `context.getPlugin` | 不支持同步跨进程获取，抛 `SERVICE_ACCESS` |
| `context.database` | 不支持，抛 `CAPABILITY_UNAVAILABLE`，需后续显式异步 DB RPC |
| `context.registerChild` | 不支持在 RPC 插件内注册子插件 |
| 请求 `signal` | 隔离端收到本地 AbortSignal，尚未实现宿主客户端断连跨 RPC 实时传递 |

## 5. 使用

先确保执行过 `pnpm build`，因为隔离端运行的是构建后的 `dist/isolation-entry.js`。

```ts
const kernel = createCoreKernel();

await kernel.loadIsolated('/path/to/plugin', {
  kind: 'worker',       // 或 'process'
  rpcTimeoutMs: 5000,
});
```

插件自身仍提供标准 `plugin.json` 和 ESM 入口，不需要修改成特殊 Worker 代码，但需遵守上表的可序列化/本地能力约束。

## 6. 验证结果

`tests/integration/plugin-isolation.test.ts` 5 项测试：

| 场景 | 结果 |
| --- | --- |
| Worker Thread 真实插件加载，`isMainThread=false`、线程 ID 存在、配置和本地服务正常 | 通过 |
| Child Process 真实插件加载，`isMainThread=true`、独立进程 PID | 通过 |
| 事件 envelope（含自定义 payload amount）跨 RPC 到 Worker 处理 | 通过 |
| Worker HTTP `onSend` 写 `x-isolated` 头与 `HttpError` 422 跨 RPC 还原 | 通过 |
| 禁用后路由 404，重新启用后新隔离实例恢复服务 | 通过 |
| 父进程带 `--input-type=module` 时过滤 execArgv 后文件 Worker 正常启动 | 通过 |
| Worker `process.exit(23)` 崩溃：插件进入 FAILED、路由清空、邻近健康插件继续 200，随后 enable 恢复 | 通过 |
| RPC 120ms 超时：挂起请求失败、隔离端终止、插件进入 FAILED、路由清空 | 通过 |

全量 `pnpm verify`（含零告警 oxlint）：**23 个测试文件通过、1 个跳过；99 项通过、3 项跳过**。`pnpm peers check` 无冲突。

覆盖率说明：隔离端代码运行在独立线程/进程中，主进程 V8 覆盖率不统计其内部行覆盖，因此 `coverage.exclude` 明确排除 `packages/core/src/isolation/**` 和入口文件，而不虚报覆盖率；该部分由上述真实 Worker/Process 集成测试专门验收。主进程覆盖率为 statements **81.00%**、branches **73.75%**、functions **82.64%**、lines **82.73%**，全部超过门槛。

打包产物冒烟：使用完全构建后的 dist `CoreKernel` 在 `node --input-type=module` 宿主中分别加载 Worker 和 Process，两者均 `READY` 且 HTTP 200（`isMainThread` 分别为 false / true）。

## 7. 后续隔离增强

- 显式异步 `context.bridge.resolveService()` / 数据库 RPC 代理与连接权限映射。
- 宿主客户端断连到隔离端 `AbortSignal` 的双向取消。
- 子进程低权限用户、环境白名单、只读目录、资源配额与 seccomp/容器部署配置。
