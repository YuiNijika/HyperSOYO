---
title: HyperSOYO Phase 5A Delivery
version: 0.1.0
status: verified
---

# Phase 5A 交付记录：生命周期正确性与请求排空

## 1. 边界

Phase 5A 处理单激活实例的实例资源归属、失败重建、请求排空、自保护、运行时移除注册和可选启停持久化。它不并行运行新旧 Generation，不实现 update/reload 包替换，也不删除磁盘插件文件。

## 2. 已交付变更

| 模块 | 真实实现 | 行为 |
| --- | --- | --- |
| `instanceId` | `plugin-record.ts`、`plugin-registry.ts` | 每次实例使用 UUID；重试生成新 instanceId |
| 路由资源 | `route-manager.ts` | RouteRegistry 按实例 ID 注销或替换；旧实例清理不会删新实例路由 |
| 服务资源 | `service-container.ts` | ServiceDefinition 保存 instanceId，`clearInstance` 只清理对应实例 |
| 事件资源 | `event-bus.ts` | PluginEventBus 订阅与清理绑定 instanceId，事件 envelope.source 仍是插件名 |
| HTTP Feature | `http-features.ts` | 钩子归属 instanceId，Context 清理只移除本实例钩子 |
| 实例重建 | `file-plugin-loader.ts` | FileLoader 提供 instanceFactory，通过带随机 query 的 ESM URL 获取最新代码并创建实例 |
| FAILED 重试 | `plugin-manager.ts` | `enable(FAILED)` 调用 `retry`；factory 必须返回新实例；generation 加 1 |
| 请求排空 | `request-tracker.ts`、DynamicRouteGateway | `READY→DRAINING`；在途请求完成；新请求 503 + Retry-After |
| 排空超时 | PluginManager | 普通 disable 超时恢复 `accepting` 和 READY，不 dispose Context；shutdown 超时记录日志后强制清理 |
| 自保护 | PluginManager、System Manager | 默认 `protectedPlugins=['manager']`，自禁用和自移除返回 409；内部 shutdown 不受阻 |
| 移除注册 | `PluginManager.remove`、Manager DELETE | 运行时卸载并删除 Registry 记录；返回 `disposed` 快照；磁盘文件不变 |
| 状态持久化 | `runtime-state-store.ts` | 可选 JSON 状态文件、串行写、临时文件 + rename 原子替换、启动协调启停 |

## 3. 状态与恢复语义

```text
READY → DRAINING → DISABLED
  ↑         │
  └─────────┘ 普通排空超时：未清理资源，恢复服务

FAILED → RESOLVING → REGISTERING → … → READY
  └── enable/retry：新实例、新 Context、新 instanceId、generation+1
```

- `enable()` 可处理 `DISABLED` 和 `FAILED`。未提供有效 `instanceFactory`、仍复用已 dispose 实例时拒绝重试。
- 普通并发 `disable()` 通过 operation map 复用同一 Promise，不重复执行清理。
- `kernel.shutdown()` 走内部 shutdown 分支，超时后也保证退出；外部受保护插件列表不阻止进程关闭。
- `PluginManager.remove()` 会卸载整个子树并移除运行注册记录；它不是磁盘包卸载。

## 4. 持久化规则

通过 `createCoreKernel({ runtimeStatePath: '/path/state.json' })` 开启，默认关闭。也可通过自定义 `RuntimeStateStore` 注入测试或其他存储实现。

- 只保存插件 `enabled` 和 `updatedAt`，不保存配置、密码或 Token。
- 启动时加载文件；已持久化的 `enabled:false` 覆盖 Manifest 的 `enabled:true`。
- 显式 `enable()` 成功后持久化 true；`disable()` 完成后持久化 false。
- 持久化失败抛出 `RUNTIME_STATE_PERSISTENCE`，`details.currentState` 给出真实运行状态。运行时已变化，不用错误响应谎称已回滚。
- 文件以 0o600 写入唯一临时文件后 rename，失败时清理临时文件。

## 5. 验证结果

`tests/integration/phase-5a.test.ts` 新增 10 项测试，覆盖计划 A1–A12：

| 验收组 | 结果 |
| --- | --- |
| 实例归属：路由、服务、事件、HTTP 钩子互不清理 | 通过 |
| FAILED 两次失败第三次重建成功、generation 3、旧路由清理 | 通过 |
| 在途请求排空、新请求 503 + Retry-After、最终路由 404 | 通过 |
| 排空超时恢复 READY、Context 与路由可用 | 通过 |
| Manager 自禁用/自移除 HTTP 409 | 通过 |
| shutdown 排空超时强制退出、不永久挂起 | 通过 |
| Manager DELETE 移除注册并可同名重装 | 通过 |
| 修改 ESM 文件后 factory 加载到新代码 | 通过 |
| 跨 Kernel 重启恢复禁用与再启用 | 通过 |
| 状态写盘失败返回真实 currentState | 通过 |

全量 `pnpm verify`：**16 个测试文件通过、1 个跳过；77 项通过、1 项跳过**。真实 PG 测试仍因未提供 `HYPERSOYO_TEST_PG_URL` 跳过。

打包产物真实 HTTP 冒烟：慢请求在排空中正常返回 200，期间新请求返回 503，随后 DELETE 返回 200，Manager 自禁用返回 409。

## 6. 下一阶段边界

Phase 5B 才能开始候选 Generation 暂存与原子切换。届时虽然已具备实例级清理基础，但仍需解决：

- 路由表候选暂存，避免候选实例挂载时覆盖或冲突当前运行路由。
- 同名服务定义隔离和外部依赖插件服务引用指向。
- 共享服务替换时的调用方引用迁移。
- 切换失败回滚到旧实例并清理候选实例资源。
