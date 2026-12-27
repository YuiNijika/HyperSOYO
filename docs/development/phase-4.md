---
title: HyperSOYO Phase 4 Delivery
version: 0.1.0
status: verified-with-live-service-caveat
---

# Phase 4 交付记录

## 1. 本轮边界

完成 Database Service、MySQL/PostgreSQL/MongoDB 独立适配器、多连接、SQL 事务、健康检查、参数绑定、连接关闭和按插件/连接隔离的迁移记录。

不将 MongoDB 强行走入 SQL 事务或关系模型，不暴露原生 Pool/MongoClient 给业务插件，不在插件之间共享可关闭的全局连接句柄。

## 2. 真实入口

| 模块 | 路径 | 职责 |
| --- | --- | --- |
| 公共类型 | `packages/contracts/src/database.ts` | 配置、SQL/Mongo、事务、迁移、内部驱动契约 |
| MySQL Adapter | `packages/adapters/database-mysql/src/index.ts` | mysql2 Pool、参数化查询、事务、Drizzle 客户端 |
| PostgreSQL Adapter | `packages/adapters/database-postgres/src/index.ts` | pg Pool、事务、Drizzle 客户端、URI |
| MongoDB Adapter | `packages/adapters/database-mongodb/src/index.ts` | MongoClient、集合 CRUD、`$set` 更新、ping |
| Database 插件 | `plugins/database/src/index.ts` | 连接生命周期、环境变量注入、提供内部 Provider |
| DatabaseManager | `plugins/database/src/manager.ts` | 权限受控视图、事务包装、迁移与关闭 |

## 3. 安全与权限

业务插件访问 `context.database` 必须同时满足：

1. Manifest 声明依赖 `database`。
2. 至少声明 `database.read` 或 `database.write`。
3. 具体查询、写入、事务、迁移和迁移历史操作再检查对应权限。

`database.service` Provider 使用新的 `internal: true` 服务标记。普通业务容器即使声明依赖或自行添加权限也不能解析它；Core Host 内部取出后返回绑定插件名和权限的 `DatabaseService`。这防止第三方插件调用 Provider 伪造其他插件身份执行迁移。

- SQL `query()` 检查 `database.read`，`execute()` 检查 `database.write`。
- 事务入口要求 `database.write`；事务内 `query()` 仍检查读权限，`execute()` 检查写权限。
- Mongo `findOne/findMany/count` 检查读，写入方法检查写；update 统一转换为 `$set`。
- SQL 参数通过驱动数组绑定；文档必须明确 MySQL 用 `?`、PostgreSQL 用 `$1`。
- 错误和配置异常不会输出密码。

## 4. 迁移语义

- 迁移 ID 仅允许字母数字、点、下划线和连字符，按字典序执行。
- 按 `connection + plugin + migration` 记录；不同插件不会互相跳过同名迁移。
- 只有 `result = 'applied'` 的记录算已完成。
- 失败记录写入 `failed` 并抛错；修复后重跑用 upsert 覆盖同一记录为 `applied`，不会主键冲突。
- 记录包含执行时间和连接名。支持 SQL 表 `_hypersoyo_migrations` 与 Mongo 同名集合。
- 当前 API 接收显式 `Migration[]`，尚未自动扫描插件 `migrations/` 目录，也不提供 `down` 或自动回滚。

## 5. 验证矩阵

| 检查 | 结果 |
| --- | --- |
| 严格类型检查（含所有驱动和测试） | 通过 |
| 全部包 ESM/d.ts 构建 | 通过 |
| `pnpm verify` | **15 个测试文件通过，1 个跳过；67 项通过，1 项跳过** |
| `context.database` 依赖与权限 | 通过 |
| 内部 Provider 不可直接解析或伪造身份 | 通过 |
| SQL 参数透传、事务提交/回滚 | 通过（受控模拟驱动） |
| Mongo 读写权限、非 SQL 事务拒绝 | 通过（受控模拟驱动） |
| 多连接 health 和关闭计数 | 通过 |
| 迁移排序、跳过、失败记录、重跑 upsert | 通过（内存迁移存储） |
| 环境变量 `${NAME}` 注入和缺失报错 | 通过 |
| 启动半途失败关闭已开连接 | 通过 |
| 打包后 Database 零配置 READY、PG 错误凭据释放 | 通过 |

## 6. 真实服务验证状态

本机检查结果：3306（MySQL）关闭，27017（MongoDB）关闭，5432（PostgreSQL）端口开放。环境没有配置 `HYPERSOYO_TEST_PG_URL` 或数据库用户名/密码。

因此：

- 未声称 MySQL 与 MongoDB 已完成真实服务连接验收。
- PostgreSQL 完成真实端口上的错误凭据拒绝与连接释放验证，但没有完成已授权数据库上的读写验收。
- `tests/integration/postgres-live.test.ts` 在设置 `HYPERSOYO_TEST_PG_URL` 后执行健康检查、参数化查询和事务回滚，无永久表写入。

## 7. 已知限制与后续

| 项目 | 边界 |
| --- | --- |
| Mongo 事务 | 通用 `transaction()` 是 SQL 接口，Mongo 调用返回 `DATABASE_UNSUPPORTED`；原生 session 需独立能力接口 |
| Drizzle ORM | 直接适配器连接对象暴露类型化 `.orm`；跨数据库 `context.database` 保持参数化 SQL 抽象，不强塞 ORM 类型 |
| 目录迁移发现 | 未实现，当前显式传 `Migration[]` |
| 分布式迁移锁 | 未实现，多实例并发跑同一迁移需外部协调或数据库锁 |
| 数据库配置热更新 | 未实现，连接配置在 Database 插件启动时建立 |

下一阶段为 Phase 5：Generation、reload/update、请求排空与回滚，不得把当前连接池热替换伪装成已完成。
