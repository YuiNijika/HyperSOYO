---
title: HyperSOYO Phase 7A Delivery
version: 0.1.0
status: verified-locally-with-external-ci-pending
---

# Phase 7A 交付记录：生产工程基线、包签名与 CI 实测

## 1. 本轮范围

完成严格 lint、覆盖率门槛、GitHub Actions CI、Ed25519 包签名与受信公钥策略、active 包落盘哈希复核、三类数据库真实测试扩展、Fastify 请求限制参数与 Docker 部署文件。

不宣称已完成：Worker/Process 强隔离、远程包仓库/上传、OpenTelemetry 导出、完整用户 OAuth/RBAC 生态、性能基准报告。

## 2. Lint、覆盖率与 CI

- 新增 `oxlint`，`pnpm lint` 执行 `oxlint packages plugins examples tests --deny-warnings`。当前 **0 errors、0 warnings**。
- `pnpm verify` 顺序更新为 `lint → typecheck → build → test`。
- 新增 `@vitest/coverage-v8` 和 `pnpm test:coverage`，范围为核心 Contracts/Core 和官方插件。
- 实测覆盖率：statements **79.96%**、branches **72.92%**、functions **81.22%**、lines **81.66%**。
- 强制门槛：statements 78%、branches 70%、functions 80%、lines 80%。

`.github/workflows/ci.yml` 包含两个独立 Job：

1. `verify`：Node 22 + pnpm 12.4.2，安装冻结 lockfile，运行 `pnpm verify` 和 `pnpm test:coverage`。
2. `live-databases`：启动 PostgreSQL 16、MySQL 8.4、MongoDB 7 服务容器及健康检查，构建后设置三个测试 URL 并运行真实连接测试。

CI 配置已写入仓库，但本会话没有向 GitHub 推送，因此远端 Job 执行结果尚未产生。

## 3. Ed25519 包签名与公钥信任

新增 `packages/core/src/plugin/package-signing.ts`：

- `generatePackageKeyPair()`：生成 Ed25519 PKCS8 私钥和 SPKI 公钥 PEM。
- `signPackage(metadata, sha256, privateKey, keyId)`：对规范字符串签名：`HYPERSOYO_PACKAGE_V1\n<name>\n<version>\n<sha256>`。
- `verifyPackageSignature()`：验证 base64 签名。

PackageManager 配置：

```ts
const kernel = createCoreKernel({
  packageStoreDirectory: './.hypersoyo/packages',
  packageTrustedKeys: {
    ci: process.env.PACKAGE_PUBLIC_KEY_PEM ?? '',
  },
  requirePackageSignatures: true,
});
```

安全规则：

- 公钥只从服务端 `packageTrustedKeys` 配置读取。HTTP 请求可以传 `keyId` 或 `signature` 字符串，但传自带 `publicKey` 不会参与信任。
- 签名文件位于 `<package-directory>.sig.json`，在目录外部，因此不会改变包自身内容哈希。CLI `sign` 自动生成该文件。
- `requirePackageSignatures: true` 时无签名直接拒绝；若配置 false，但提供了签名文件或签名参数，也会执行验证且不允许坏签名静默通过。
- 签名绑定插件名、版本和 SHA-256，防止签名被挪用到其他插件或版本。
- 激活后的 `index.json` 保存版本和 SHA-256。每次 `kernel.load()` 从 active 版本目录加载前都重新计算落盘哈希，若目录文件被修改则拒绝启动。

CLI：

```bash
pnpm cli -- plugin keygen --directory ./keys
pnpm cli -- plugin sign ./dist-packages/my-plugin-0.1.0 \
  --private-key ./keys/package-signing.private.pem --key-id prod
pnpm cli -- plugin verify ./dist-packages/my-plugin-0.1.0 \
  --public-key ./keys/package-signing.public.pem
```

私钥模式为 0600，`.gitignore` 忽略 `*.private.pem`，且拒绝覆盖已有密钥文件。

## 4. 三类数据库真实测试

`tests/integration/postgres-live.test.ts`（历史文件名保留，内部已含三库）包含：

- PostgreSQL：URI 连接、参数化 `SELECT $1`、事务回滚和 health。
- MySQL：新增 `config.uri` 支持、参数化 `SELECT ?`、事务回滚和 health。
- MongoDB：ping、独立集合插入/查询/更新/删除和关闭。

环境变量分别为 `HYPERSOYO_TEST_PG_URL`、`HYPERSOYO_TEST_MYSQL_URL`、`HYPERSOYO_TEST_MONGODB_URL`。本机未配置三库测试凭据且 MySQL/Mongo 端口未运行，因此本地 **3 项全部跳过**；它们将在 CI 的 Service Containers 中执行。

## 5. Docker 与 HTTP 限制

- `Dockerfile` 使用 Node 22 两阶段构建，生产阶段以 `node` 非 root 用户运行，创建可写 `/app/.hypersoyo`，默认 `HOST=0.0.0.0`、`PORT=3000`。
- 本机 Docker 服务端不可用，因此 Dockerfile **尚未在本机实际 build 或启动容器**，需在 CI/服务器上执行 `docker build -t hypersoyo .` 验证。
- 运行容器必须显式传入 `SYSTEM_MANAGER_TOKEN`（至少 16 字符），推荐同时配置 `OPENAPI_TOKEN` 和 TLS 终止代理。
- `FastifyAdapterOptions` 新增可选 `bodyLimit` 和 `requestTimeoutMs`，直接传给 Fastify 原生限制参数。

## 6. 验证矩阵

| 项目 | 结果 |
| --- | --- |
| oxlint `--deny-warnings` | 0 errors / 0 warnings |
| `pnpm verify`（含 lint） | 通过 |
| 全量测试 | **20 个测试文件通过、1 个跳过；91 项通过、3 项跳过** |
| `pnpm test:coverage` | 通过全部覆盖率门槛 |
| Ed25519 无签名拒绝、错误私钥拒绝、正确签名安装/更新 | 通过 |
| active 目录文件篡改后重启加载拒绝 | 通过 |
| 打包 CLI keygen/sign/verify + dist Kernel 受信公钥安装冒烟 | 通过 |
| 真实三库测试 | 本地跳过；CI 服务容器配置就绪，未在本会话远端执行 |
| Docker 镜像构建 | 文件就绪，本机无 Docker daemon 未实测 |

## 7. Phase 7 后续未完成项

| 项目 | 原因与下一步 |
| --- | --- |
| Worker Threads / Child Process 隔离 | PluginContext 包含函数回调与服务对象，不能简单跨线程结构化克隆；需独立 RPC bridge 与背压协议 |
| 远程包上传与仓库源 | 当前仍依赖服务端本地目录；需要分片上传、配额、病毒扫描和对象存储 |
| OpenTelemetry 指标/Tracing | 需要引入 OTel SDK、采样器、exporter 和跨异步资源上下文传播 |
| 性能与混沌测试 | 需建立目标吞吐/延迟 SLO，运行 k6/autocannon 与节点故障注入 |
| 完整业务身份生态 | OAuth/OIDC、Session、RBAC 管理、用户/邮件/存储插件仍属业务生态而非核心运行时 |
