# 自己部署阿布连接服务

以下命令在 Linux 主机的 `relay/` 目录运行，需要 Docker Engine、支持 `dockerfile_inline` 的 Compose v2.17 或更新版本、OpenSSL、`dig`，以及支持 RFC 2136 和 TSIG 的权威 DNS 主服务器。每个频道组运行一个有持久存储的 abu-gate。Compose 从 crates.io 构建 `iroh-relay` 和 `iroh-dns-server` 的 1.6.0 发布版本。

## 准备域名和端口

以 `link.example` 表示你控制的独立 DNS 区域，部署时替换成自己的域名。

1. 将 `pair`、`gate`、`relay`、`dns`、`ns` 和通配符 `*.link.example` 的 A 记录指向部署主机。域名应当从设备、服务器和容器内都能访问。为前四个服务名准备受信任的 PEM 证书链和私钥。访问注册子域名时，浏览器使用阿布服务器自己申请的证书。
2. 在权威 DNS 中添加委派 `ids.link.example. NS ns.link.example.`。部署主机的 53/TCP 和 53/UDP 提供这个子区域的 pkarr 查询。父区域继续由支持动态更新的权威 DNS 管理。为 abu-gate 创建单独的 TSIG 密钥，授权它更新连接区域的 TXT 记录。BIND 的授权可以限定在此独立区域，使用 `grant abu-gate. zonesub TXT;`。让部署主机能通过 TCP 53 访问主服务器。
3. 开放 443/TCP（TLS）、7810/TCP（自己部署时配对）、7842/UDP（QUIC 地址发现）、8443/TCP（pkarr HTTPS）以及 53/TCP、53/UDP。pkarr 客户端使用 `https://dns.<连接域名>:8443/pkarr` 发布记录，DNS 服务直接按 TCP 来源地址限速。Compose 将中继授权查询保留在服务共用的网络命名空间内。配对和公开网址入口需要保留来访者的来源地址。
4. 阿布服务器登记地址后，在父区域为完整的服务器主机名添加指向部署主机的 A 记录，有可用 IPv6 时也可添加 AAAA 记录。首次申请证书前完成此步。DNS-01 验证期间，TXT 记录会使服务器主机名成为 DNS 树中已有的节点，显式地址记录能让公开网址在续期期间继续解析。

## 准备文件

将配置和密钥保存在仓库以外的目录。以下命令中的 `192.0.2.53` 表示父区域权威 DNS 主服务器的实际 IP。

```sh
export ABU_CONFIG_DIR=/etc/abu-gate
export ABU_ZONE=link.example
export ABU_DNS_UPDATE_SERVER=192.0.2.53
export ABU_GROUP=self
install -d -m 0700 "$ABU_CONFIG_DIR"
cp deploy/iroh-relay/config.toml "$ABU_CONFIG_DIR/relay.toml"
cp deploy/iroh-dns-server/config.toml "$ABU_CONFIG_DIR/dns.toml"
```

在复制出的两个 TOML 中将 `link.example` 替换为实际区域。中继的 `relay_urls` 必须和客户端使用的 HTTPS 地址一致。部署配置使用每条中继连接 16 MiB/s 的接收上限，允许突发 32 MiB。

每台服务器最多授权 64 台设备。环境变量 `ABU_DEVICE_LIMIT` 指定节点允许的授权记录总数，默认 100000。同一设备经两台服务器授权时计为两条记录。达到上限时仍可删除授权，重复添加已有授权不占用名额。首次启动新版时，abu-gate 在一个 SQLite 事务内导入已有的 `registry.json`。允许名单查询通过独立的只读连接读取最近提交的授权。

TLS 和明文配对入口合计最多接受 4096 个连接，每个来源 IP 最多占用 64 个。IPv4 地址与其 IPv4 映射 IPv6 地址共用名额。每个签名者可以同时保留四个等待配对的频道。

`ABU_PAIR_SOURCE_LIMIT` 指定配对来源地址表的容量，默认 65536。每个来源每分钟最多加入五次。连续失败五次后等待一分钟，此后每次失败的等待时间加倍，最长一小时。失败次数在最后一次失败两小时后清零。来源表已满时，新来源收到 `unavailable`，服务日志记录 `pairSourceTableFull`。

将 TLS 证书链、TLS 私钥、与 DNS 主服务器对应的 BIND 格式 TSIG 密钥分别存为 `tls-chain.pem`、`tls-key.pem`、`acme.key`。首次部署生成一次 abu-gate 的 Ed25519 身份种子。以下命令会在身份文件已存在时停止。

```sh
(umask 077; set -C; openssl rand 32 > "$ABU_CONFIG_DIR/endpoint.key")
chown 10001:10001 "$ABU_CONFIG_DIR"/{endpoint.key,acme.key,tls-key.pem,tls-chain.pem}
chmod 0400 "$ABU_CONFIG_DIR"/{endpoint.key,acme.key,tls-key.pem,tls-chain.pem}
```

请在 Bash 中执行上述文件准备命令。容器以 UID 10001 读取这些单独挂载的文件。将环境变量保存到部署主机的服务配置中，后续升级时继续使用。国内和海外运营节点分别使用 `ABU_GROUP=cn` 和 `ABU_GROUP=global`，这两种部署只在 TLS 中接受配对。自己部署使用 `self`，允许全部 Crockford Base32 首字符。

## 启动和验证

```sh
docker compose config --quiet
docker compose up -d --build
docker compose ps
docker compose logs --tail=50 abu-gate iroh-relay iroh-dns-server
dig @"ns.$ABU_ZONE" "ids.$ABU_ZONE" SOA
openssl s_client -connect "pair.$ABU_ZONE:443" -servername "pair.$ABU_ZONE" -verify_hostname "pair.$ABU_ZONE" -verify_return_error </dev/null
```

在阿布服务器运行 `abu config set relay https://relay.<连接域名>/`，通过 `abu pair` 取得配对码。电脑选择「使用自己的地址」，填写连接服务的主机地址和 7810 端口，输入配对码。完成后重复使用同一频道应收到 `unavailable`。若使用 Tailscale 或 frp 让电脑直接连接阿布服务器，服务器自身默认需要同时接收 7810/TCP（配对）和 7810/UDP（iroh），frp 需要分别配置 TCP 和 UDP 转发。

备份 `endpoint.key`、部署配置和两个 Compose 数据卷。备份数据卷前使用 `docker compose stop` 停止写入，完成后执行 `docker compose start`。恢复时保留最新的地址代数、设备授权和频道历史。更换 TLS 文件后执行 `docker compose up -d --force-recreate` 重新挂载文件。服务器申请证书时，用 `dig TXT _acme-challenge.<已登记子域名>` 检查验证记录，并用 `dig A <已登记子域名>` 确认网址仍指向部署主机。完成后确认对应的 TXT 值已删除。

## 客户端接口

管理接口位于 `https://gate.<连接域名>`。签名请求 JSON 有 `message` 和 `signature` 两个字符串字段。签名输入为 UTF-8 的 `abu-gate/1`、一个换行符以及 `message` 的原始 UTF-8 字节。发送方对 JSON 序列化一次，保留该字符串用于签名和传输。

`message` 的字段如下。

- `zone` 为配置的连接域名，小写且没有末尾的句点。
- `publicKey` 为签名者的完整 Ed25519 公钥，使用 iroh 的 z-base-32。
- `timestamp` 为 Unix 秒，允许与服务时钟相差 300 秒。
- `nonce` 为 16 个随机字节，`signature` 为 64 个 Ed25519 签名字节，两者均使用无填充 base64url。重试时重新生成 nonce 并签名。
- `action` 为下表中的操作对象，操作名称写在 `type` 字段。

| POST 路径 | 签名者 | 操作及其余字段 |
| --- | --- | --- |
| `/v1/servers` | 服务器身份 | `registerServer` |
| `/v1/devices/add` | 已登记服务器 | `addDevice`，`endpointId` |
| `/v1/devices/remove` | 已登记服务器 | `removeDevice`，`endpointId` |
| `/v1/domains` | 地址密钥 | `registerDomain`，`host`、`endpointId`、`generation` |
| `/v1/acme` | 地址密钥 | `acme`，`host`、`generation`、`value`、`remove` |

`endpointId` 使用 z-base-32。地址的 `host` 由地址公钥的 RFC 4648 Base32 编码前 16 个字符转为小写，再连接句点和 `zone` 构成。代数从 1 开始，同一代数允许同一服务器重新登记，更换目标服务器时增加代数。成功响应带 `gateEndpointId`。出现 HTTP 409 和 `{"error":"addressMoved"}` 时，旧服务器应停止登记。服务器在 `abu-http/1` 上校验此 gate 身份，每个来访连接对应一条双向流，开始为一行 `{"remoteAddr":"IP:port"}`，随后为浏览器的原始 TLS 字节。IPv6 地址带方括号。

DNS-01 的 `value` 为 ACME key authorization 的 SHA-256 摘要，使用无填充 base64url。`remove: false` 添加此 TXT 值，`remove: true` 删除此值。abu-gate 根据已登记的地址生成记录名 `_acme-challenge.<host>`，收到权威服务器的成功响应后才回答成功。

配对登记和加入使用同一 TCP 或 TLS 入口。每帧先写四个字节的大端 JSON 字节数，再写 UTF-8 JSON，长度为 1 至 16384 字节。

1. 服务器发送 `{"t":"register","request":{"message":"…","signature":"…"}}`，签名操作为 `{"type":"registerChannel"}`。收到 `{"t":"registered","channel":"ABCD"}` 后，保持此连接并等候电脑发来的首帧。
2. 电脑发送 W1 的 `{"t":"join","channel":"ABCD"}`，首个回答是 `{"t":"status","state":"waiting"}`、`unavailable` 或 `offline`。只有 `waiting` 继续双向传送 SPAKE2、确认和加密登记帧。频道十分钟有效，首次成功加入即用过。达到来源地址的加入限制时回答 `unavailable`。
3. 服务器重新生成配对码时，通过新的配对连接发送 `{"t":"revoke","request":{"message":"…","signature":"…"}}`，签名操作为 `{"type":"revokeChannel","channel":"ABCD"}`。只有登记此频道的服务器可以作废频道。收到 `{"t":"revoked"}` 时，旧频道的帧转发已经停止，后续加入者会收到 `unavailable`。
4. `iroh-relay` 对每个新连接向本机 `/relay-auth` 发送 POST，十六进制公钥位于 `X-Iroh-Endpoint-Id`。仅 HTTP 200 且响应为 JSON `true` 时允许连接。

## 本机测试

在 `abu-gate/` 中运行以下命令。最后一项需要允许创建本机 TCP 和 UDP 套接字。

```sh
export CARGO_TARGET_DIR="$PWD/../../.agent/cargo-target"
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked local_tls_forwards_the_peer_address_and_moves_live_traffic_to_the_new_generation -- --ignored
```
