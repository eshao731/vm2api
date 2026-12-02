# CPA-A vm2api Codex 测试部署记录

部署日期：2026-10-12。应用版本：1.3.148。状态：服务和管理面就绪，尚无账号，未接入 New API 流量。

## 2026-10-13 更新记录

- 已通过 `POST /api/panel/update` 从 1.3.148 升级到 1.3.157。运行时版本接口返回 `current=latest=1.3.157`、`update_available=false`，更新 helper 退出码 0、状态 `succeeded`。
- 原后台更新失败原因：`compose.override.yml` 固定 1.3.148 镜像 digest，覆盖 `.env` 中更新后的 `VM2API_IMAGE_TAG`。helper 重建的仍是旧镜像，版本验证最终超时。已移除 override 的 `image` 项，后续按 `VM2API_IMAGE_TAG` 选择镜像，其余部署限制保留。
- 当前镜像 digest：`ghcr.io/dofastted/vm2api@sha256:38e07459f2a7426a0ce6d85624de1d0f9c420d5fceea96e1a4591c59066c6c35`。实际产物信息已更新客体 `/opt/vm2api/deployment-manifest.json`。
- 升级前停止控制面并备份 `.env`、部署文件、`data/`、`vms/`、`src/config/` 至客体 `/root/vm2api-backups/20261013T091727Z-pre-v1.3.157/state.tar.gz`（0600）。旧镜像仍在客体。配置文件逐字节核对未改；`.env` 除版本项外未改。
- 现有 `vm-01` 升级前 Codex 内核未运行；升级后调用其 start 接口恢复，内核健康接口 200、`process_up=true`、`proxy_ok=true`、账号数 1。未进行真实模型推理验收。
- 管理页面 HTTPS 200、控制面 `/health` 正常、容器重启计数 0；宿主 VM、隔离防火墙、Nginx、CPA、New API、Codex2API 服务均 active。

以下为 2026-10-12 初次部署快照，版本、账号数量和固定产物以本更新记录为准。

## 访问与资源

- 管理面：`https://my-vm2api.uu6.top/cc#/login`，Cloudflare 代理，源站 Let’s Encrypt 证书。
- 管理员用户名：`admin`。随机密码只保存在服务器客体的 `.env` 和本机 `/Users/eshao/.codex/private/vm2api-cpa-a-admin-20261012.txt`，文件权限 0600；本文不保存密码或主 Key。
- 业务回环地址：`http://127.0.0.1:38887`。公开管理域名拒绝模型业务路径；尚未创建 New API 渠道。
- 宿主：`root@15.235.42.210:22`。
- 专用 KVM 客体：Ubuntu 24.04.5，4 vCPU / 4 GiB，60 GiB 虚拟磁盘。部署后磁盘实际占用约 3.8 GiB，客体根文件系统约 58 GiB。
- 控制面容器限制：3 CPU / 3 GiB；日志轮转 10 MiB × 3。宿主 VM cgroup 内存上限 5 GiB。
- 业务与运维转发：宿主 `127.0.0.1:38887` → 客体 8787；`127.0.0.1:38822` → 客体 SSH 22。两端口均未绑定公网。

## 固定产物

- 镜像来源：`ghcr.io/dofastted/vm2api:v1.3.148-amd64`。
- 实际运行固定 digest：`ghcr.io/dofastted/vm2api@sha256:f1e2374e1d09f6c57e11c6897d11e221e56a5f0dca64b53e56160fd024f9ef14`。
- Codex 内核 SHA-256 已核对：`11c8ec08d2660a3d8beef4a3b55ed795c4b550a77ee6c8ff50d9b4af9c92d895`。
- Ubuntu cloud image 已与官方 HTTPS SHA256SUMS 校验；原始镜像和校验文件保存在 VM 状态目录。

## 运行配置

- 仅启用 Codex Responses native 入口；Chat/Completions 转换关闭；Anthropic→Codex 拒绝。
- 关闭 official_cc、默认 Claude 推理健康探测、自动 wrap 同步和第三方决策审查；保持账号刷新及额度相关功能。
- 每账号并发默认 1，代理绑定上限 1；账号池为空，没有复用 CPA 或 Codex2API 凭证。
- normal 日志，保留 7 天，应用日志预算 512 MiB；未启用请求正文 debug 采集。
- 管理域名登录入口添加独立限速：每 IP 每分钟 10 次，突发 5 次；应用管理鉴权正常保留。
- Nginx 透传管理 Shell 的 WebSocket Upgrade，响应设置 no-store。业务推理不经过 Cloudflare 管理域名。

## 已完成验收

- 管理域名根路径跳转 `/cc#/login`；Cloudflare HTTPS 页面返回 200，实际浏览器渲染出登录表单。
- 经 Cloudflare 真实 HTTPS 管理登录返回 200，Cookie 带 Secure；测试会话已注销。
- 本地未登录管理访问返回 401；`admin / 123456` 被拒绝。
- 运行时管理接口确认版本 1.3.148，容器无重启循环，Codex payload 匹配检查过的二进制。
- 从客体连接宿主 CPA、New API、Codex2API、PostgreSQL、MySQL、Redis、38443 管理端口均被阻断；宿主公网地址和 WireGuard 管理地址也已验证阻断。
- 客体可以连接 OpenAI 公网 TLS 端口。
- VM 服务重启后，Docker、vm2api 和隔离检查均恢复正常。
- 既有 `cpa`、`new-api`、`codex2api`、`nginx` 保持 active；CPA/New API/Codex2API 健康接口验证正常。
- Nginx 配置通过 `nginx -t`。源站证书有效至 2027-01-10，使用现有 Certbot 自动续期与专用 Nginx reload hook。

没有导入测试账号，因此尚未实测官方 WS 握手、推理、工具调用、429 或 HTTP 回退，也没有进行 New API 渠道端到端验收。

## 运维路径

宿主新增的主要文件：

```text
/etc/systemd/system/vm2api-vm.service
/etc/systemd/system/vm2api-vm-firewall.service
/usr/local/sbin/vm2api-vm-firewall
/usr/local/sbin/vm2api-vm-poweroff
/usr/local/sbin/vm2api-guest
/var/lib/vm2api-vm/
/root/vm2api-deploy/
/root/.ssh/vm2api-guest
/root/.ssh/vm2api-guest.pub
/etc/nginx/sites-available/my-vm2api.uu6.top
/etc/nginx/sites-enabled/my-vm2api.uu6.top
/etc/nginx/conf.d/30-vm2api-login-rate.conf
/etc/letsencrypt/live/my-vm2api.uu6.top/
/etc/letsencrypt/renewal-hooks/deploy/30-vm2api-nginx-reload
/var/log/nginx/vm2api-access.log
/var/log/nginx/vm2api-error.log
```

客体应用根：`/opt/vm2api`。Compose 使用 `docker-compose.yml` 与 `compose.override.yml`；`.env`、`data/`、`vms/` 和 `src/config/` 都在该目录。镜像 digest 记录在 `deployment-manifest.json`。

宿主安装了 QEMU/KVM/cloud-image 工具；Docker 只安装在客体内。宿主网络规则仅匹配 `vm2api-vm` 用户，使用 IPv4/IPv6 的 `VM2API_VM_OUT` 链。若维护宿主 UFW 或清空规则，随后重启 `vm2api-vm-firewall.service` 并重新做隔离检查。

## 停止与后续清理

暂停整个测试环境：

```bash
ssh root@15.235.42.210 'systemctl stop vm2api-vm'
```

恢复：

```bash
ssh root@15.235.42.210 'systemctl start vm2api-vm'
```

决定永久删除后，先停 VM、停止和禁用两个专用 service，再清除该域名 Nginx 配置、限速 zone 和证书续期 hook，验证 Nginx 后 reload；通过 Certbot 删除此域名证书；最后删除 VM 磁盘、专用 SSH 密钥、专用用户和运维脚本。防火墙 service 的停止操作只移除专用 owner hook 和专用链。

账号数据需要保留时，先执行一致且加密的备份。宿主 QEMU 包是否卸载要先确认没有其他用途；不要对共享软件包和既有生产服务做批量清理。Cloudflare DNS 记录及本机凭证文件也应在永久清理时处理。
