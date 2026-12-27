---
title: HyperSOYO Phase 7B Delivery
version: 0.1.0
status: verified
---

# Phase 7B 交付记录：OpenTelemetry Tracing 与 Prometheus 指标

## 1. 交付范围

实现 Core 传输无关 Telemetry 接口、HTTP 网关 Span 记录、按路由模板聚合的计数器和耗时直方图，以及官方 `@hypersoyo/plugin-telemetry` 的 OpenTelemetry TracerProvider、OTLP HTTP Exporter 和受 Token 保护的 Prometheus 文本端点。

未实现 OTLP Logs、跨 Worker 上下文传播或业务自定义指标 API；这些不应伪装成已包含。

## 2. 依赖与配置版本

OpenTelemetry 曾出现 peer 冲突：API 1.9 与 SDK 3.2 不兼容，旧 `sdk-trace-node` 已废弃。最终精确对齐：

- `@opentelemetry/api`: `1.10.0`
- `@opentelemetry/sdk-trace`: `3.2.0`
- `@opentelemetry/exporter-trace-otlp-http`: `0.303.0`（依赖 `sdk-trace@3.2.0`）

`pnpm peers check` 输出 `No peer dependency issues found`。`protobufjs` 在 `pnpm-workspace.yaml` 中明确配置 `allowBuilds.protobufjs: false`，避免隐式构建脚本执行。

## 3. 架构与生命周期

- Contracts 定义 `TelemetryController`、`TelemetryTraceBackend`、`TelemetryAwarePlugin` 和 `TraceSpanHandle`，不依赖 OpenTelemetry 包。
- Core 的 `DefaultTelemetry` 始终在本地维护 HTTP 计数器和直方图，即使 Telemetry 插件未安装或已禁用。
- `DefaultPluginManager.register()` 对实现 `attachTelemetry(controller)` 的插件注入 Core 的 TelemetryController，因此官方插件从文件目录加载或使用 installPackage 安装都能连接。
- Telemetry 插件通过公共契约 `attachTelemetry` 接收控制器，不读取 Core 私有字段。
- 禁用 Telemetry 时通过 `detachTraceBackend(thisBackend)` 仅移除当前插件自己的 Trace 后端；不会影响后来绑定的新后端。Provider 随后 `shutdown()` 并关闭路由。
- Telemetry 插件属于基础设施，列入 5B 热重载拒绝名单，避免 tracing 状态与 Collector 连接热替换冲突。

## 4. Trace 与指标内容

DynamicRouteGateway 每个请求创建 `http.request` Span：

- 属性：`http.request.method`、结束后补充 `http.route`、`http.response.status_code`。
- Handler、中间件、验证或授权抛错时记录异常并设置 OTel SpanStatusCode.ERROR（数值 2）。
- 状态码按真实结果记录（含 HttpError/GatewayHttpError 的 4xx、默认 500、正常响应 reply.statusCode）。
- Span 创建和结束即使无 Trace Backend 也安全走 no-op 实现。

Prometheus 输出：

- `hypersoyo_http_requests_total{method,route,status}` Counter
- `hypersoyo_http_request_duration_seconds_bucket{method,route,le}` Histogram（10 个有限桶加 `+Inf`）
- 对应 `_count` 和 `_sum`
- label 对反斜杠、换行、双引号进行转义

路由标签使用 `METHOD + 路由模板`（例如 `GET /api/users/:id`），不会用每个 ID 拼接标签造成高基数爆炸；未匹配路由归入 `UNMATCHED`。

## 5. 配置与访问

示例服务读取 `TELEMETRY_TOKEN` 和 `OTEL_EXPORTER_OTLP_ENDPOINT`。

- 设置 `telemetry.token`（至少 16 字符）才注册 `GET /telemetry/metrics`；未设置时不暴露指标 HTTP 端点。
- Token 不足 16 字符时插件初始化失败，不开放无认证指标。
- 设置 `telemetry.otlpEndpoint`（或示例服务中的 `OTEL_EXPORTER_OTLP_ENDPOINT`）时使用 `BatchSpanProcessor` + `OTLPTraceExporter`。
- 编程测试可传 `spanExporter` 使用 SimpleSpanProcessor，或使用导出的 `createInMemoryTelemetry()` 获取插件和内存 Exporter。

## 6. 验证结果

| 项目 | 结果 |
| --- | --- |
| `pnpm verify`（含零告警 oxlint） | 通过 |
| `pnpm test:coverage` | 通过门槛；statements 80.69%、branches 73.06%、functions 82.25%、lines 82.29% |
| 全量测试 | **21 个测试文件通过、1 个跳过；92 项通过、3 项跳过** |
| OpenTelemetry InMemorySpanExporter | 捕获到 `http.request`、route 属性、500 状态与 ERROR 状态码 |
| Prometheus 端点 | 无 Token 401、有效 Token 200，包含精确计数与 histogram |
| 禁用 Telemetry | 指标端点 404；Trace 后端解绑；后续请求不再导出旧 Provider Span；Core 本地指标继续累计 |
| 打包目录加载冒烟 | telemetry READY，`/telemetry/metrics` 401 → 200，Prometheus 内容存在 |
