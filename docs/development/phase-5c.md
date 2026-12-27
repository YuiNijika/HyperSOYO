---
title: HyperSOYO Phase 5C Delivery
version: 0.1.0
status: verified
---

# Phase 5C 交付记录：包安装与更新事务

## 1. 本轮范围

实现本地包目录安装、staging 复制、SHA-256 完整性核对、不可变版本目录、包更新复用 Generation reload、active 版本索引原子持久化，以及重启时优先加载 active 版本。Manager 新增认证 `POST /system/plugins/:name/update`。

不实现远程插件市场、HTTP 下载、发布者数字签名、数据库迁移或依赖者群体升级。

## 2. 目录与事务流程

包存储目录通过 `packageStoreDirectory` 指定，默认 `<cwd>/.hypersoyo/packages`：

```text
<store>/
├── index.json                         # active 版本与 sha256（原子写）
├── .staging/                          # 临时复制目录，失败自动清理
└── <plugin-name>/
    ├── 1.0.0/                         # 旧版本目录，更新时不覆盖
    └── 1.1.0/                         # 新版本目录，验证后 rename 产生
```

安装和更新顺序：

1. 校验源目录不是 symlink，插件 Manifest Schema 合法，包内无 symlink 或特殊文件。
2. 校验可选 `expectedSha256`；哈希覆盖排序后的相对路径和文件内容，忽略 `node_modules` 与 `.git`。
3. 更新要求版本 SemVer 高于当前版本（编程 API 显式 `allowSameVersion` 可放行同版本重建），并核对包名一致。
4. 复制到 `.staging/<name>-<version>-<uuid>`；复制后再次计算哈希并与源哈希比对，防复制过程变更。
5. 原子 rename 到 `<store>/<name>/<version>`。已存在的版本目录绝不覆盖。
6. 从新版本目录加载定义并执行 Phase 5B 候选 Generation reload。
7. 候选初始化、冲突预检或排空失败：删除新失败版本目录，active 索引与旧实例不变。
8. 运行更新成功后才原子更新 `index.json` 的 active 版本。旧版本目录保留用于审计或后续离线处理。

## 3. 启动恢复

`kernel.load(directories)` 会初始化包索引：

- 对发现的插件，如果 active 索引存在更新版本，则加载 active 版本目录而不是发现目录中的旧代码。
- 对只通过 `installPackage()` 安装、不在发现目录中的 active 插件，也会补充加载。
- `installPackage()` 在插件达到 READY 后才写入 active 索引；失败则清理新版本目录。

## 4. 入口与接口

```ts
const kernel = createCoreKernel({
  packageStoreDirectory: '/srv/hypersoyo/packages',
});

await kernel.installPackage('/incoming/plugin-v1', { expectedSha256 });
await kernel.plugins.update('plugin-name', '/incoming/plugin-v2', { expectedSha256 });
```

Manager HTTP：

```http
POST /system/plugins/:name/update
Authorization: Bearer <manager-token>
Content-Type: application/json

{
  "sourceDirectory": "/srv/incoming/plugin-v2",
  "expectedSha256": "<optional 64-char hex>"
}
```

- 缺少合法 `sourceDirectory` 返回 400。
- 包校验、哈希不匹配、降版本、包名不一致返回 422 `PLUGIN_PACKAGE_REJECTED`。
- 自保护插件或不满足热重载条件的插件按原状态/依赖错误映射返回 409 等状态。
- Manager 路由总数为 11（含 enable、disable、reload、update、DELETE 及查询端点）。

## 5. 安全边界

- `expectedSha256` 证明包内容与调用方预期哈希一致，但**不证明发布者身份**。发布者数字签名/公钥信任链仍未实现。
- HTTP `/update` 接收服务器本地目录路径，因此 Bearer Token 持有者可间接让进程读取包目录。只应授予受信运维管理员，不能暴露给普通租户。
- 包内不允许 symlink 或特殊文件；`node_modules` 不复制，包必须是自包含构建产物或依赖宿主已提供的依赖。
- 失败自动清理只发生在 active 索引写入前。如果运行更新已提交但 `index.json` 持久化失败，不会删除正在运行的新代码目录；接口抛出 `PLUGIN_PACKAGE`，并返回详情 `activeVersion` 供运维处理。

## 6. 验证结果

`tests/integration/plugin-package-update.test.ts` 4 项集成测试：

| 场景 | 结果 |
| --- | --- |
| 安装 1.0.0、更新 1.1.0，HTTP 响应 v1→v2，版本目录与源文件不被覆盖 | 通过 |
| 重启时只传旧 v1 发现目录，active 索引仍加载 1.1.0 | 通过 |
| 错误 SHA-256、降版本、包名不一致被拒绝且无残留版本目录 | 通过 |
| 新版本候选 bootstrap 失败，失败版本目录删除、active 1.1.0 与旧实例不变 | 通过 |
| HTTP `/update` 缺参数 400、合法更新 200 | 通过 |

全量 `pnpm verify`：**18 个测试文件通过、1 个跳过；87 项通过、1 项跳过**。打包产物完成安装 1.0.0 → 更新 1.1.0 → 重启加载 active 1.1.0 冒烟。

## 7. 后续边界

- Phase 6 提供 SDK、CLI、插件生成、打包与哈希计算命令，避免运维手工拼目录。
- 生产包更新还需远程包下载校验、发布者签名、依赖解析与数据库迁移计划。
- 已提交版本的主动回滚到旧 SemVer 不属于默认 update；需要独立的版本切换接口并重新做依赖检查。
