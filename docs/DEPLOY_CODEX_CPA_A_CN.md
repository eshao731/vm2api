# CPA-A 节点上的 vm2api Codex 部署方案

状态：已部署空账号池，管理面与基础隔离验收通过；官方推理待导入测试账号后验收。核验日期：2026-10-12。实际部署记录见 `DEPLOY_CODEX_CPA_A_STATUS_CN.md`。

## 目标与结论

在 CPA-A 所在的 Rise 节点 `15.235.42.210` 增加 vm2api，作为 New API 的独立 Codex 上游。首期只接入 Codex OAuth 账号，入口使用 Responses HTTP/SSE，上游验收重点是 Codex WebSocket，采用独立测试账号池。

推荐在该节点上建立一台专用 KVM 虚拟机，将整个 vm2api、Docker Engine 和账号槽位放进虚拟机。宿主机只运行受限的 QEMU 进程及回环端口转发。vm2api 接触的是客体内的 Docker Socket。

这一层虚拟机用于隔离 vm2api 与既有生产服务。vm2api 当前 Codex 内核仍在它自己的控制面中运行；账号并不会因此获得彼此独立的操作系统、TLS 指纹或公网 IP。

## 已核验的环境

- CLIProxyAPI 约束来源：`/Users/eshao/code/CLIProxyAPI/AGENTS.md`。
- New API 拓扑和发布约束来源：`/Users/eshao/code/new-api/AGENTS.md`。
- 参考聊天：`codex://threads/01a12ed8-f720-7c10-9b93-d18b5fe83d0e`。
- 参考聊天实机检查：Ubuntu 24.04.4、x86_64、Ryzen 5900X（24 线程）、62 GiB 总内存、约 44 GiB 可用内存、195 GiB 剩余磁盘。
- 本次只读复核：`/dev/kvm` 可用；`cpa`、`new-api`、`codex2api` 均 active；38887、38822、8787 未发现 TCP 监听。
- 尚未检测到 Docker、QEMU 命令或 virsh；实际部署前需要重新核验包状态。
- CPA-A：`127.0.0.1:38317`；New API：39100；Codex2API：`127.0.0.1:38080`。
- 18317 是运维侧转发端口。18318 的用途须以现有服务实际配置为准，不复用。
- 当前 vm2api 本地基线：`v1.3.148`，提交 `c814c0ff12312b594a3269fdce3f8f27db2ac607`。
- 当前 payload 基线：`payload-2026.10.12`，Codex 内核 SHA-256：`11c8ec08d2660a3d8beef4a3b55ed795c4b550a77ee6c8ff50d9b4af9c92d895`。

## 拓扑

```text
现有 New API
    ├── CPA-A       127.0.0.1:38317
    ├── Codex2API   127.0.0.1:38080
    └── vm2api      127.0.0.1:38887（新增，初始渠道禁用）
                        │ QEMU TCP 转发
                        ▼
                 专用 Ubuntu KVM 客体 :8787
                        └── Docker 控制面
                              ├── Codex 账号池
                              ├── kin-codex-kernel 进程
                              └── 客体内 Docker 槽位 / 代理
```

不在 CPA 后面串联 vm2api。New API 直接选择对应上游，避免叠加两套账号调度、重试和凭证刷新。

## 初始资源与路径

| 项目 | 建议值 |
|---|---|
| 客体系统 | Ubuntu 24.04 LTS amd64，官方 cloud image |
| CPU / 内存 | 4 vCPU / 4 GiB；通过宿主 systemd/cgroup 设置资源上限 |
| 磁盘 | 60 GiB qcow2；监控实际占用，超过预算前清理日志和旧镜像 |
| 宿主服务 | `vm2api-vm.service`，专用非 root QEMU 用户，只有必要 KVM 权限 |
| 宿主状态目录 | `/var/lib/vm2api-vm/`，只存客体磁盘、cloud-init 介质和 VM 状态 |
| 客体应用目录 | `/opt/vm2api/` |
| 业务入口 | 宿主 `127.0.0.1:38887` → 客体 `:8787` |
| 运维入口 | 宿主 `127.0.0.1:38822` → 客体 `:22`，只接受 SSH 公钥 |
| 起步账号数 | 1–3 个专用账号；每账号并发 1，稳定后再调整 |

以上资源是试运行预算，不是容量承诺。并发提升须依据峰值 RSS、首字节时延、失败率和上游额度实测。

## 隔离与网络要求

1. 宿主使用 QEMU user networking 与显式回环 `hostfwd`，首期不建立 libvirt 公共桥，也不在宿主安装 Docker。所有 Docker 网络和容器防火墙变更发生在客体内。
2. QEMU 以专用非 root 用户运行，systemd 限制读写范围。CPA、New API、Codex2API 的配置、凭证、数据库目录及宿主 Docker Socket不挂入客体。不启用 9p/virtiofs 宿主目录共享。
3. QEMU user networking 本身不是完整的网络安全边界：客体可能经虚拟网关访问宿主服务。部署前必须为专用 QEMU 用户配置定向出站限制，阻止它新建到宿主自身、回环、WireGuard 和其他内网管理地址的连接；明确列出必要 DNS 等例外，允许正常已建立的端口转发响应。规则只匹配该服务，不能改成全局 OUTPUT 限制。
4. 在导入账号前，实测客体无法访问宿主 CPA、数据库、Redis、New API 管理端口、WireGuard 管理网；同时确认 New API 能访问 38887、客体能访问所需上游和代理。
5. 宿主 38887、38822 只绑定 IPv4 回环。按用户后续要求，管理面通过 `my-vm2api.uu6.top` → Cloudflare → 宿主 Nginx HTTPS → 回环转发访问；公开域名禁用模型业务入口，管理 API 保留应用鉴权。
6. 客体内 Compose 使用独立覆盖文件控制 `HOST=0.0.0.0`、`PORT=8787` 和容器资源。这里监听的是专用客体网卡；宿主公开范围由回环转发控制。不能把它误套成宿主 host-network Compose。

VM 能收窄文件和管理权限，但不能证明闭源内核无恶意行为，也不能阻止它在允许的网络连接里发送数据。导入其中的账号与对话仍需信任该程序。

## Codex 功能范围

- 仅创建 `platform: openai`、`family: codex`、`runtime_type: docker` 的槽位。未指定平台会回退到 Claude，创建时必须显式指定。
- 客体内部槽位采用 Docker，不使用每账号 KVM，不向控制面传入 `/dev/kvm`。
- 开启 `codex.enabled` 和 `codex.protocols["openai.responses"]`，使用 native 模式。
- 首期关闭 `openai.chat`、`openai.completions`，验证 Responses 后，如确实有 Chat Completions 调用需求再开启转换。
- 保持 `anthropic.messages` 拒绝、`anthropic_to_codex=false`、`clients.claude_code=reject`。
- `official_cc.enabled=false`，关闭 Claude CLI 初始化；`health_probe.enabled=false`，避免默认 Claude 实际推理探测。另用外部 `/health` 检查和少量人工 Codex 请求验收。
- 保留并核验 Codex 额度查询与令牌刷新；不能为了停用 Claude 探测而误停 GPT 账号刷新。
- 第三方内容审查、邮件和 Telegram 通知保持关闭；`KIN_AUTO_SYNC_WRAP=0`，停用入口的自动 wrap 同步。
- 日志先用 normal 模式、有限保留和磁盘预算，不开启 debug 请求正文采集或 `CODEX_DUMP_SAMPLE`。
- 代理默认设置绑定上限 1；需要独立出口时每账号绑定独立代理。直接出口意味着与 CPA-A 共享服务器公网出口，VM 不会自动产生新公网 IP。

这些修改落在客体运行时配置和 Compose 覆盖文件，先不修改上游源码。官方镜像仍包含 Claude 等产物，入口也检查 `kin-kernel`；首期是“只启用 Codex 业务”，不是“镜像只包含 Codex 二进制”。物理删去非 Codex 组件需要另做入口裁剪和回归测试。

## 版本、密钥与账号

- 固定已审查应用版本和镜像 digest；部署前检查镜像对应版本及 Codex payload，不使用浮动 latest。
- 设置随机管理员密码、独立主 Key 和 DB secret，不使用 `admin / 123456`。
- 为 New API 创建普通业务 Key，只授权目标账号池和模型，不能使用拥有管理员权限的主 Key。
- `.env`、配置、账号目录限制权限；DB secret 不会加密 `codex-credentials.json`。客体备份也必须加密并限制读取。
- 用 1–3 个单独测试账号开始；不直接复制 CPA-A/B 或 Codex2API 正在刷新的凭证。多服务共享同一 refresh token 可能发生刷新竞态，也不会增加账号额度。
- OAuth 可以通过项目的授权链接与回调粘贴流程完成；首期不公开额外 OAuth 回调端口。

## New API 接入

新增独立渠道，名称可用 `OVH-VM2API-Codex`。基础地址：

```text
http://127.0.0.1:38887
```

基础地址不带 `/v1`；使用普通业务 Key，只填写 vm2api 实际返回且已验证的模型。初始渠道禁用、限定测试分组；经请求验证后再小范围放量。上线优先级必须低于相同模型的现有主渠道，先查实际渠道优先级再定数值。

必须区分入口和上游。当前公开业务入口是 HTTP Responses/SSE；Node 通过 Unix Socket 调用内核，内核具有连接官方 Codex 后端的 WebSocket 实现。`src/server.mjs` 的 WebSocket upgrade 分发到集群和面板 Shell，没有 Codex Responses 的 upgrade 处理；这不意味着内核只能以 HTTP/SSE 连接官方。

当前清单对应二进制包含 `openai::connect_ws`、`try_ws`、`hop_ws`、`hop_http`、`prefers_http_sse`、`protocol::ws_create_payload`，以及 `responses_websockets=2026-02-06`。CHANGELOG 1.3.112 记录了实际 WebSocket 流终止判定的修复，1.3.98 记录了请求达到 15 MiB 优先 HTTP。静态反汇编确认 `prefers_http_sse` 对序列化请求大小比较 `0xF00000`（15 MiB）。因此它具备 WS 上游路径，同时保留 HTTP 路径；尚未动态核验所有选择和回退条件。

上线前必须用专用账号确认实际请求建立官方 WS 握手（101 / Upgrade）并接收 Responses 事件，核验连接复用和代理支持。普通请求、工具循环、大上下文分别记录实际 transport；特别验证 15 MiB 以上请求和 WS 握手失败时的行为。Node 生成的内核配置没有暴露 `ws_only` / `disable_http_fallback` 开关，不能以配置方案保证强制 WS。若要求所有官方推理请求只走 WS，需获得可审计内核源码或提供该能力的内核版本，再实施和测试；不把关闭 HTTP 回退算作现成功能。

不以“入口输出 SSE”判定上游协议，也不把 WS 当成免除官方额度或并发限制的机制。429 需要区分 WS 握手 HTTP 状态、WS 错误事件、HTTP 上游响应和网关本地限流。

管理访问采用用户指定的 Cloudflare 域名，保留 SSH 运维入口。业务使用宿主回环地址；不把 Cloudflare 面板域名作为同机 New API 的渠道地址。若以后需要独立公网业务入口，另建 Nginx API 路径代理并核验长流行为。

## 实施顺序与验收

1. 重新核验资源、端口、KVM、软件包；记录 CPA/New API/Codex2API 健康基线。备份需要改动的宿主网络配置。
2. 安装 QEMU/KVM 必要工具，建立专用用户、磁盘和 VM systemd 服务；启用客体 SSH 公钥登录、关闭密码登录。
3. 建立回环转发与针对 VM 服务的出站限制，先完成生产服务不可达测试，再安装客体内 Docker。
4. 客体内部署固定版本 vm2api，应用 Codex 配置、强凭证、资源和日志限制；验证 `/health`、管理鉴权与普通 Key 权限。
5. 建立一个 Codex 槽位，导入专用测试账号，验证模型列表、额度和正常令牌生命周期。
6. 用直连 38887 测试 Responses 非流式/流式、多轮、工具调用、客户端取消、实际所需的 image_gen；检查请求字段、usage 与终止事件，同时动态确认内核到官方的 WS 握手、事件和 HTTP 回退条件。不能只以 `/health` 或“输出 hello”验收。
7. 经 New API 的测试分组重复验证，确认 hosted tool 没有重复注入；测试实际最长空闲流，确认已有下游超时/心跳策略可用。
8. 验证内核退出后的恢复、客体重启、并发等待和配额不足的响应；受控测试代理中断，确认配置代理时不会悄悄切成直连。避免用高频请求故意触发上游风控。
9. 以少量测试流量观察 24 小时以上，检查现有服务健康、峰值资源和 refresh/401/429，再决定增加账号与渠道流量。

## 备份、升级与回滚

- 在客体内停服务或使用 SQLite 备份 API，获得一致的 `data/`、`vms/`、运行配置和版本记录；不能把运行中 SQLite 主文件简单复制当作完整备份。
- 宿主 qcow2 备份在客体停止或满足一致性条件时执行；QEMU 运行时直接复制活动磁盘不能保证可恢复。
- 更新前先禁用/摘除新渠道并排空请求，备份状态，固定新版本和 digest，在测试账号上验收后恢复流量。数据库迁移可能不可逆，回滚须恢复匹配版本的状态备份，不能只换旧镜像。
- 回滚业务只需禁用新增 New API 渠道；排空后停 `vm2api-vm.service`。既有 CPA、New API、Codex2API 保持独立。
- 最终取消部署时，仅移除匹配 VM 专用用户/服务的网络规则和回环转发，保留加密备份；不要撤销其他生产网络规则。

## 证据与限制

- 本方案沿用指定聊天的资源检查，并补充了有限只读在线复核，没有修改生产服务。
- 代码图索引与覆盖检查未能建立 vm2api 项目，相关结论采用直接源码检查。
- 整机 VM、网络限制、固定镜像和域名管理面已实施并验证；客户端官方推理和 New API 渠道测试仍待专用账号，不能把部署健康等同于完整推理兼容。
- QEMU 回环 hostfwd 文档：https://www.qemu.org/docs/master/system/invocation.html
- Docker Ubuntu 安装与 UFW 注意事项：https://docs.docker.com/engine/install/ubuntu/
