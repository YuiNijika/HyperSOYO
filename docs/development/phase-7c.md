---
title: HyperSOYO Phase 7C Delivery
version: 0.1.0
status: verified
---

# Phase 7C 交付记录：远程签名 Bundle 上传

## 1. 交付范围

在 Phase 7A 签名验证基础上实现跨机器 Bundle 编码、远程上传和受信签名安装。解决此前 `install/update` 只能读取服务端本地目录、跨机器无法推送包的问题。

不实现压缩 tar 解压、公开匿名上传或插件市场仓库；上传仍要求 System Manager 管理员 Bearer Token。

## 2. Bundle 格式

`hypersoyo-bundle-v1` 是不压缩的 JSON envelope：

```json
{
  "format": "hypersoyo-bundle-v1",
  "name": "my-plugin",
  "version": "1.2.0",
  "files": [
    { "path": "plugin.json", "contentBase64": "..." },
    { "path": "dist/index.js", "contentBase64": "..." }
  ],
  "signature": "<optional base64 Ed25519>",
  "keyId": "<optional key id>"
}
```

选择 JSON 文件映射而不是直接解压 tar/zip，是为了避免归档绝对路径、`..`、链接和流式解压竞态。`signature` 绑定的仍是物化后文件目录的规范 SHA-256，而不是 JSON envelope 字节，所以 envelope 附带签名字段不会改变签名目标。

## 3. 物化安全

`materializePackageBundle` 在写文件前完成以下检查：

- 格式必须为 `hypersoyo-bundle-v1`，文件数不超过 2000。
- 解码后总字节默认不超过 8 MiB（可传 `maxBundleBytes` 调整）；先做 base64 长度预筛，再逐文件精确累计。
- base64 必须符合规范编码且可逆，拒绝非法字符和非规范填充。
- 文件路径必须是正斜杠相对路径；拒绝反斜杠、绝对路径、`C:` 盘符、空段、`.` 和 `..`。
- 规范化后路径不允许重复。
- 必须包含合法 `plugin.json`，其 name/version 必须与 envelope 一致。
- 使用 `randomUUID()` 在 `<store>/uploads/` 下创建独立临时目录；文件以 `wx` 标志创建，绝不覆盖同名文件，写入权限 0600。
- 安装结束无论成功失败都在 `finally` 清理上传临时目录。包管理器仍复制到不可变版本目录后再运行。

## 4. 接口与命令

Manager 新增：

```http
POST /system/packages/upload
Authorization: Bearer <manager-token>
Content-Type: application/json

{ "bundle": { "format": "hypersoyo-bundle-v1", ... } }
```

- 无认证返回 401，缺 bundle 返回 400。
- 包无效、路径违规、超限或签名失败映射为包错误（422 或安装错误映射）。
- Manager 当前共有 **13 条路由**。
- Fastify Adapter 默认 `bodyLimit` 提升至 16 MiB（可通过 `bodyLimit` 或示例服务 `HTTP_BODY_LIMIT` 配置）。8 MiB 原始文件经 base64 后约 10.7 MiB，位于默认 HTTP bodyLimit 内。

CLI：

```bash
# 已签名目录转 Bundle 时自动携带 <dir>.sig.json 中的签名与 keyId
pnpm cli -- plugin bundle ./my-plugin --output my-plugin.bundle.json

# 推送到远端签名信任库安装
pnpm cli -- plugin push my-plugin.bundle.json \
  --server http://127.0.0.1:3000 \
  --token "$SYSTEM_MANAGER_TOKEN"
```

服务端配置 `requirePackageSignatures: true` 和 `packageTrustedKeys` 时，上传的 envelope 签名必须通过服务端公钥验证；签名文件或 envelope 中附带的 `keyId` 不能引入未信任公钥。

## 5. 验证结果

| 项目 | 结果 |
| --- | --- |
| 路径逃逸测试：`../`、绝对路径、`C:`、反斜杠 | 全部在写盘前拒绝 |
| 重复路径、非法/非规范 base64 | 拒绝 |
| 解码字节超限（使用 64 字节测试上限） | 拒绝且不创建目标目录 |
| 无认证上传 | 401 |
| 签名 Bundle `sign → bundle → push` 到真实 Fastify Manager | 安装成功，业务路由 HTTP 200 |
| 上传临时目录清理 | `<store>/uploads` 为空 |
| 去掉签名的 Bundle 上传（服务端强制签名） | CLI 返回失败，现有已安装实例数量不变 |
| 打包 dist CLI `push` + dist Kernel 安装冒烟 | 通过，HTTP 200 |

全量 `pnpm verify`（含零告警 oxlint）：**22 个测试文件通过、1 个跳过；94 项通过、3 项跳过**。`pnpm test:coverage` 通过门槛：statements **80.94%**、branches **73.73%**、functions **82.52%**、lines **82.68%**。

## 6. 当前限制

- Bundle 是 JSON base64，传输开销约 33%，无压缩；适用于小型构建插件包，不适合几十/几百 MB 大型资源包。大文件场景仍需对象存储或分片上传与压缩流扫描。
- 上传端点属于高权限管理员操作；生产建议在反向代理层额外限制管理 API 来源网络。
