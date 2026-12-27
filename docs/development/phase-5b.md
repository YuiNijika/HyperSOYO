---
title: HyperSOYO Phase 5B Delivery
version: 0.1.0
status: verified
---

# Phase 5B 交付记录：候选 Generation 热重载

## 1. 交付边界

支持普通独立业务插件的在线 `reload()` 和认证管理端点 `POST /system/plugins/:name/reload`。候选实例在隔离暂存区完成代码加载、register、bootstrap、mount、ready 和 onEnable，通过预检并排空旧请求后，一次性切换路由、服务、事件订阅和 HTTP Feature，然后释放旧实例。

不做包下载或版本安装，不开放 `/update`（属于 Phase 5C），不强行热更新基础设施或存在外部依赖者的插件。

## 2. 核心实现

| 模块 | 实现 |
| --- | --- |
| 延迟激活事件 | `PluginEventBus` 可在 inactive 状态注册；激活前不接收线上事件，emit 直接丢弃，提升时同步激活候选订阅 |
| 延迟激活 HTTP Feature | `BoundHttpFeatures` / `DefaultHttpFeatures` 按 owner 保存 active 状态，提升时原子激活 |
| `StagedRouteRegistry` | 暂存前缀路由与中间件；候选失败只清暂存；成功后切换委托到线上 `PluginRouteRegistry` |
| `CandidateServiceContainer` | 内部优先解析暂存服务，外部依赖回落到线上容器；成功后提升为线上 BoundServiceContainer |
| 服务提升 | ServiceContainer 预检同名服务所有者；同步删除旧所有者定义并写入候选定义，保持新 instanceId |
| 路由提升 | 预检构建完整候选 Router；提交时再次原子替换路由表与插件中间件 |
| 生命周期 | 候选使用独立临时 LifecycleManager 与独立 instanceId/generation；全局记录只在提交时更新 |
| 请求切换 | 切换前进入 UPDATING 并暂停新请求，排空旧请求后同步切换；超时回退旧实例 READY |

## 3. 可安全热重载的条件

以下任一项不满足都会明确拒绝，旧实例保持运行：

1. 插件当前为 `READY`，且不是受保护插件或 `database`。
2. 插件没有子插件。
3. 没有其他非 DISCOVERED / DISABLED / FAILED / DISPOSED 的外部依赖者。
4. 实例 factory 返回新实例，不复用旧实例。
5. 候选完整生命周期成功。
6. 候选路由不与其他插件冲突，候选服务名不与其他所有者冲突。
7. 旧请求在 `drainTimeoutMs` 内完成排空。

## 4. 失败与回滚

| 失败点 | 行为 |
| --- | --- |
| 候选 factory / register / bootstrap / mount / ready / onEnable 失败 | 清理候选 Context、暂存服务、未激活订阅、未激活钩子和候选实例；旧实例不 dispose、不改 generation |
| 路由或服务冲突 | 预检阶段拒绝，旧路由表与服务 Map 不变 |
| 旧请求排空超时 | 恢复请求接收，旧实例回 READY；清理候选并抛 `PLUGIN_DRAIN_TIMEOUT` |
| 提交成功后旧实例 dispose 报错 | 不为了旧实例清理失败切回已承接流量的路由；记录错误并保留新版本 READY |

注意：候选 `register/bootstrap/mount` 中的外部副作用（例如主动发 HTTP、写文件）由插件自身负责；框架只能隔离框架内资源，不能撤销任意业务副作用。

## 5. 管理 API 与编程入口

```ts
await kernel.plugins.reload('business-plugin');
```

带一次性自定义候选工厂（不会替换后续默认 factory）：

```ts
await kernel.plugins.reload('business-plugin', { instanceFactory: createCandidate });
```

```http
POST /system/plugins/:name/reload
Authorization: Bearer <manager-token>
```

Manager 现在包含 10 条路由，包括 reload。Manager 自身热重载被自保护规则拒绝，返回 409。

## 6. 验证矩阵

`tests/integration/plugin-reload.test.ts` 共 6 项测试：

| 场景 | 结果 |
| --- | --- |
| 候选 bootstrap 未完成期间，旧路由继续 200、旧事件监听生效、新订阅未激活 | 通过 |
| 提升后响应、服务值、x-code-version HTTP 钩子与事件订阅一起切到新版本 | 通过 |
| 旧实例 dispose 恰好一次、旧 Context 永久失效、generation 递增 | 通过 |
| 候选失败只 dispose 候选，旧实例 ID、generation、路由、服务和钩子保持 | 通过 |
| 候选路由与第三方插件冲突，预检失败且旧插件不受影响 | 通过 |
| 活动外部依赖者拒绝 reload | 通过 |
| 真实磁盘 ESM 文件 v1 改 v2 后 reload，无需重启 | 通过 |
| reload 排空超时保留旧 Generation | 通过 |
| Manager `/reload` 认证成功并返回新 generation；Manager 自 reload 409 | 通过 |

全量 `pnpm verify`：**17 个测试文件通过、1 个跳过；83 项通过、1 项跳过**。打包产物真实网络修改 ESM 文件冒烟完成 `v1 → reload → v2`，进程未重启。

## 7. 当前限制

- 有外部依赖者的插件不能在线 reload；需要先升级所有依赖者，或进入后续多代协调流程。
- 外部代码如果绕过 `ServiceResolver` 长期缓存旧服务引用，框架无法自动改写；允许范围内的业务依赖者在 5B 被直接拒绝。
- 不支持父子插件树在线整体热重载。
- 没有版本包下载、包哈希验证、staging 目录和数据库 Schema 迁移；这是 Phase 5C 范围。
