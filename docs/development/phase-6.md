---
title: HyperSOYO Phase 6 Delivery
version: 0.1.0
status: verified
---

# Phase 6 交付记录：SDK 与 CLI

## 1. 交付范围

新增 `@hypersoyo/sdk` 与 `@hypersoyo/cli` 两个工作区包。SDK 面向第三方插件作者；CLI 提供项目/插件生成、本地检查、打包、哈希验证和远程生命周期管理。另补齐 Manager 包安装接口，使 CLI `plugin install` 操作真实运行进程。

## 2. SDK

真实入口 `packages/sdk/src/index.ts`：

- 重新导出 Contracts 公共类型和运行时值。
- `definePlugin`、`definePluginFactory`、`defineRoutes`、`defineMigration`、`defineMetadata` 类型辅助函数。
- SDK 是编译期开发入口，不是插件运行时容器；生成器生成的插件只使用 `import type` 引用 SDK，构建产物运行时不依赖 `@hypersoyo/sdk` 包解析。

## 3. CLI 命令

可执行入口：`packages/cli/bin/hypersoyo.mjs`。根脚本：

```bash
pnpm cli -- info
```

| 命令 | 行为 |
| --- | --- |
| `info` | 输出框架、版本、Node、平台与 cwd JSON |
| `create <name> [--directory <parent>]` | 生成最小项目骨架（package.json、tsconfig、src/server.ts、.env.example） |
| `dev` / `start` | 使用 pnpm 在当前目录运行对应脚本 |
| `plugin create <name>` | 生成 `plugin.json`、严格 tsconfig、package.json 和 `src/index.ts` |
| `plugin inspect [name]` | 本地扫描 Manifest；加 `--server` 时查询远端详情 |
| `plugin pack <dir>` | 检查 dist/main 存在，复制构建产物到独立目录并计算 SHA-256 |
| `plugin verify <artifact>` | 从伴随 JSON 或 `--sha256` 核对包哈希 |
| `plugin list` | 远程插件列表 |
| `plugin install <dir>` | 调用 Manager `/system/plugins/install` 安装本地包目录 |
| `plugin enable/disable/reload <name>` | 调用对应远程生命周期接口 |
| `plugin update <name> <dir>` | 调用远程 `/update`，可附 `--sha256` |
| `plugin uninstall <name>` | 调用 DELETE，移除运行时注册；不删除服务端磁盘版本目录 |

远程参数使用 `--server`、`--token`，或环境变量 `HYPERSOYO_SERVER`、`SYSTEM_MANAGER_TOKEN`。Token 至少 16 字符。CLI 成功退出码为 0，运行错误为 1，参数/未知选项错误为 2。

`runCli(argv, context)` 支持注入 fetch、spawn、stdout/stderr、env 和 cwd，不在测试中调用 `process.exit`。

## 4. Manager `/install`

新增 `POST /system/plugins/install`，请求体为 `sourceDirectory` 和可选 `expectedSha256`。底层调用 `PluginManager.install()`：包 staging 校验后注册实例，插件 READY 才写 active 索引；注册失败时清理失败实例与未激活目录。

Manager 路由总数为 **12**。此接口只接受服务器本地目录路径，必须只向受信管理员开放。

## 5. 验证结果

`tests/integration/cli.test.ts` 3 项测试：

1. `create` 项目与插件生成、调用真实 TypeScript `tsc` 编译生成插件、pack/verify、本地 inspect，篡改产物后 verify 返回 1；无 node_modules 的打包产物可直接 `installPackage` 并 READY。
2. 注入 fake fetch 验证远程 list、inspect、enable、reload、install、update、uninstall 的 HTTP 方法、路径、JSON body 和 Bearer Token；顺序与字段均符合预期。
3. 启动真实 Fastify Adapter 和 Manager，使用 CLI 环境变量远程安装本地包，再 disable/enable，最后验证 `/api/cli-ok` 返回正常。

全量 `pnpm verify`：**19 个测试文件通过、1 个跳过；90 项通过、1 项跳过**。真实执行 `node packages/cli/bin/hypersoyo.mjs info` 与 `pnpm cli info` 均成功。

## 6. 已知边界

- `@hypersoyo/sdk`、`@hypersoyo/contracts`、`@hypersoyo/cli` 当前仍是仓库内 `private` 包，尚未发布 npm。工作区外使用时需要 file/link 安装或先发布包。
- `plugin pack` 生成目录型制品和伴随哈希 JSON，不是 `.tgz` 或签名归档。
- CLI 的 `uninstall` 对应运行时移除注册，不删除服务端包存储目录。
- CLI 远程安装/更新通过本地目录路径传输，不是跨主机文件上传；跨机器部署需共享存储或后续包上传接口。
