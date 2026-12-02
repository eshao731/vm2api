# New API 渠道 53 的会话排队

`session FIFO queue wait timed out` 发生在 vm2api 的 Rust 调度器：同一池、模型族和根会话的上一条请求没有释放，下条请求在自己的截止时间前没拿到租约。它与上游配额 429 是两类故障，切备用渠道不是这项修复的前提。

## New API：只调渠道设置

对 **53 / vm2api-a** 备份已有的 `header_override`，将[六个请求头](../deploy/new-api/channel-53-headers.json)合并进去。原生 `{client_header:...}` 仅在客户端传入对应头时复制它。不要覆盖原有设置，也不要使用通配符。无需更改、编译或重启 New API；启用渠道缓存时要等下次同步。后台「渠道测试」不会转发客户端请求头，请用普通的 Responses 请求验证。

保留现有的 `pass_through_body_enabled:false`。渠道 53 也提供图片模型；整包透传会跳过渠道的请求体转换、部分参数覆盖及 `service_tier`、`safety_identifier` 等字段的过滤。在该配置下，原生消息体中的 `client_metadata`、`prompt_cache_key` 与 `previous_response_id` 可以保留，但不能依赖顶层 `stream_id`、`thread_id`、`session_id` 穿过 New API 的请求结构。

## vm2api：同账号调度

一起发布 vm2api Node 服务和同版本 Rust `kin-scheduler`。保持 `codex.skip_session_gate:false`，仅把渠道 53 的**独享托管密钥记录 ID** 加入 `codex.execution_lane_key_ids`。不填写 Bearer 密钥。两个执行通道名单均默认空；只改 New API 的设置不会启用新版调度器。

- 渠道 53 使用标准转换：不同的明确线程可以共享同一个根会话；同一线程串行，只有缓存键、没有明确线程时仍然排队。客户端不能通过自己添加某个请求头把请求声明为原始请求。
- 仅对另行验证为完整原始请求体的直连入口，可以把其独享密钥 ID 同时加入 `codex.execution_lane_raw_body_key_ids`。这才允许使用顶层流 ID，以及只有缓存键的独立请求在等候两秒后借用同账号的另一个槽。不要将当前使用标准转换的渠道 53 加入这个名单。
- 两种模式都要求 HTTP Responses、显式 `store:false`、不超过 4 MiB 的完整文本输入。续写、工具结果、turn state、WS 重放、身份冲突及无法确认的输入保留严格 FIFO。不同的线程不会改变根会话的上游缓存键。调度器只允许队首请求借同一已绑定账号的一个槽，最多两条在途；账号不足或有其他限额时继续排队。

## 验证与回滚

验证普通请求从渠道 53 到达 vm2api 后是否带有原生线程头。启用新版调度后，在同一根会话用两个不同的线程发送独立请求，检查 `hop_meta.codex_execution` 的 `lane`、`sibling`、`wait_ms`；同一线程、工具回复和带 `previous_response_id` 的请求不得重叠。按该渠道独享密钥统计 `session_queue_timeout / 请求数`，与上游配额错误分开统计。

如需回滚 New API，只恢复变更前的 `header_override`，保留其他渠道字段并等待缓存同步。若已在 vm2api 启用了名单，先移除相应密钥 ID，使新请求恢复严格队列；无需清除缓存或粘性绑定。
