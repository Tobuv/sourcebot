# 用 HTTPS 访问 NexusCode（公司域名 + 申请的证书）

在 NexusCode 前面加一个 [Caddy](https://caddyserver.com/) 反向代理，由它使用你申请的证书提供 HTTPS，NexusCode 本身不用改。
证书由受信任的机构签发，**所有电脑和手机都不用导入任何证书**，打开就是正常的小锁。服务仍然只在内网访问。

改完之后：

- 访问地址变成 `https://你的域名`；
- 以前的地址（`http://域名`、`http://IP`、`域名:3000`、`IP:3000`）都会自动跳转到 `https://你的域名`，旧书签和分享出去的链接继续可用；
- 复制按钮等只能在 HTTPS 下使用的浏览器功能都能用了，登录 Cookie 和代码内容在网络上也是加密传输。

## 文件说明

把本目录的文件放到服务器上 `docker-compose.prod.yml` 所在的目录：

| 文件 | 作用 |
|:--|:--|
| `Caddyfile` | 用 `certs/` 里的证书为你的域名提供 HTTPS，把请求转发给 NexusCode，并把旧地址跳转到新地址 |
| `docker-compose.https.yml` | 在 `docker-compose.prod.yml` 基础上增加 Caddy 容器，并把 `AUTH_URL` 改成 HTTPS 地址 |
| `certs/` | 放证书：`server.crt` 和 `server.key` |

需要 Docker Compose 2.24 及以上（`docker compose version` 查看）。服务器防火墙需要对内网放行 TCP 443、80、3000 端口。

## 第一步：申请证书

申请时注意：

- 证书要**覆盖你的域名**：可以是只签这个域名的证书，也可以是**上一级**的通配符证书。例如域名是 `nexus.dev.team.xxx.com`，通配符证书必须是 `*.dev.team.xxx.com`；`*.team.xxx.com` 或 `*.xxx.com` 覆盖不了；
- 要拿到**私钥**和**完整证书链**（服务器证书 + 中间证书）；
- 下载时如果可以选择服务器类型，选 **Nginx**（得到 `.crt`/`.pem` 和 `.key`）最方便。

把证书整理成两个文件放进 `certs/`：

**拿到的是 `.crt` / `.pem` 证书 + `.key` 私钥**

```bash
# 如果服务器证书和中间证书是分开的两个文件，按“服务器证书在前”合并：
cat 服务器证书.crt 中间证书.crt > certs/server.crt
# 如果已经是包含完整证书链的文件（常叫 fullchain.pem 或 xxx_bundle.crt），直接复制：
# cp fullchain.pem certs/server.crt
cp 私钥.key certs/server.key
```

**拿到的是 `.pfx` / `.p12` 文件**（会问你导出时设置的密码）

```bash
openssl pkcs12 -in server.pfx -clcerts -nokeys | openssl x509 -out certs/server.crt
openssl pkcs12 -in server.pfx -cacerts -nokeys | sed -n '/BEGIN CERTIFICATE/,/END CERTIFICATE/p' >> certs/server.crt
openssl pkcs12 -in server.pfx -nocerts -nodes | openssl pkey -out certs/server.key
```

如果报 `unsupported` 或 `RC2-40-CBC`，在每条 `openssl pkcs12` 后面加上 `-legacy` 再执行。

**检查证书是否正确**：

```bash
# 1. 能看到你的域名，或覆盖它的通配符（如 DNS:*.dev.team.xxx.com）
openssl x509 -in certs/server.crt -noout -ext subjectAltName
# 2. 两行输出完全相同，说明私钥和证书是一对
openssl x509 -in certs/server.crt -noout -pubkey | openssl sha256
openssl pkey -in certs/server.key -pubout | openssl sha256
# 3. 文件里应有 2 个或以上证书（服务器证书 + 中间证书）
grep -c "BEGIN CERTIFICATE" certs/server.crt
# 4. 查看到期时间
openssl x509 -in certs/server.crt -noout -enddate
```

私钥只给运行 Docker 的账号读：`chmod 600 certs/server.key`。

## 第二步：开启 HTTPS

1. 在 `.env` 里加上两行（换成你的域名）：

   ```bash
   NEXUSCODE_DOMAIN=nexus.dev.team.xxx.com
   # 让 docker compose 默认同时使用两个文件，之后的命令都不用再写 -f
   COMPOSE_FILE=docker-compose.prod.yml:docker-compose.https.yml
   ```

   `.env` 里原来的 `AUTH_URL` 可以保留，会被自动改为 `https://nexus.dev.team.xxx.com`。

2. 启动（会拉取 `caddy:2` 镜像）：

   ```bash
   docker compose up -d
   ```

3. 访问 `https://你的域名`，地址栏显示小锁即可。

## 证书到期后更换

申请的证书一般一年有效，不会自动续期。到期前（建议提前两周）重新申请，然后：

```bash
# 按第一步的方法替换 certs/server.crt 和 certs/server.key 后：
docker compose restart caddy
```

更换证书不用重启 NexusCode，各设备也不用做任何操作。

## 需要知道的事

- **请用域名访问**。`https://IP` 会因为证书和地址不匹配而打不开；`http://IP` 和 `IP:3000` 会自动跳转到域名。
- **服务器 IP 变了**：只需在公司 DNS 里把域名改指向新 IP，证书和配置都不用动。
- **升级 NexusCode**：和以前一样，在 `docker-compose.prod.yml` 里改镜像版本后执行 `docker compose up -d`，HTTPS 配置不受影响。
- 附件大小只受「设置 → Ask」中的上限限制，Caddy 不限制请求体大小；Ask 的回答会实时流式显示。

## 恢复为 HTTP

在 `.env` 里删掉 `COMPOSE_FILE` 这一行（`AUTH_URL` 改回 `http://你的域名:3000`），然后：

```bash
docker compose -f docker-compose.prod.yml -f docker-compose.https.yml down   # 停掉包括 Caddy 在内的所有容器
docker compose up -d
```

## 常见问题

- **Caddy 不停重启，日志里有 `open /etc/caddy/certs/server.crt: no such file or directory`**：`certs/` 里没有 `server.crt` 或 `server.key`，或者文件名不对。
- **日志里有 `private key does not match`**：私钥和证书不是一对，用上面的第 2 条检查命令核对。
- **浏览器提示证书与域名不匹配（`ERR_CERT_COMMON_NAME_INVALID`）**：证书没有覆盖这个域名，特别注意通配符只覆盖一级。
- **电脑正常、手机或部分浏览器提示证书不受信任**：`server.crt` 里缺少中间证书，用上面的第 3 条检查命令确认。
- **80、443 或 3000 端口被占用**：`docker compose up` 会报 `port is already allocated`。先停掉占用端口的程序。
- **启动时报 `请在 .env 中设置 NEXUSCODE_DOMAIN`**：`.env` 里没有 `NEXUSCODE_DOMAIN`，或 `.env` 不在当前目录。
- **报 `unknown tag !reset`**：Docker Compose 版本低于 2.24，需要升级。
- **登录后又跳回登录页**：确认是用 `https://` 和 `NEXUSCODE_DOMAIN` 里的同一个域名访问的。
- **查看 Caddy 日志**：`docker compose logs caddy`。
