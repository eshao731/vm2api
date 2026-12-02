# New API 渠道 53 的会话排队

`session FIFO queue wait timed out` 发生在 vm2api 的 Rust 调度器：同一池、模型族和根会话的上一条请求没有释放，下条请求在自己的截止时间前没拿到租约。它与上游配额 429 是两类故障，切备用渠道不是这项修复的前提。

## New API：只调渠道设置

对 **53 / vm2api-a** 备份已有的 `header_override`，将[六个请求头](../deploy/new-api/channel-53-headers.json)合并进去。原生 `{client_header:...}` 仅在客户端传入对应头时复制它。不要覆盖原有设置，也不要使用通配符。无需更改、编译或重启 New API；启用渠道缓存时要等下次同步。后台「渠道测试」不会转发客户端请求头，请用普通的 Responses 请求验证。

保留现有的 `pass_through_body_enabled:false`。渠道 53 也提供图片模型；整包透传会跳过渠道的请求体转换、部分参数覆盖及 `service_tier`、`safety_identifier` 等字段的过滤。在该配置下，原生消息体中的 `client_metadata`、`prompt_cache_key` 与 `previous_response_id` 可以保留，但不能依赖顶层 `stream_id`、`thread_id`、`session_id` 穿过 New API 的请求结构。

## vm2api：同账号调度

对渠道 53 的 HTTP Responses 请求，将渠道的**独享托管密钥记录 ID** 加入 `codex.concurrent_http_key_ids`（默认为空）。保留 `codex.skip_session_gate:false`。此设置优先于旧的 `execution_lane_key_ids`，可以通过面板路由 API 热更新。

同一会话、同一线程的每个 HTTP 请求分别申请账号租约，并通过独立的 HTTP 请求访问上游。历史消息 ID、工具结果和 `previous_response_id` 都可并发提交。请求保留原有的缓存键、会话关联和续写引用。调用方如果需要引用上一条响应，必须先取得其 ID。账号并发上限、额度、可用节点和其他资源限制照常生效。原生 WebSocket 连接继续按其协议处理帧。

## 验证与回滚

使用同一账号、同一会话、同一线程，让第一条请求保持在途并发送后续请求，检查它们能否同时到达上游。对渠道独享密钥检查 `hop_meta.codex_execution.lane=account_capacity`。将 `session_queue_timeout`、`pool_exhausted` 和上游返回的 429 分别统计。

从 `concurrent_http_key_ids` 移除该密钥后，新请求立即恢复原有路由策略。若该密钥仍在 `execution_lane_key_ids` 中，旧策略只允许特定的独立请求借用同一账号的第二个槽，带历史消息 ID 的请求仍会进入 FIFO。
