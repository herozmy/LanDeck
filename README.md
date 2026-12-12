# LanDeck

**版本 v0.0.2**

轻量级家庭网络枢纽。单 Go 二进制内嵌 React 前端，提供内网服务导航、HTTP/TCP 精准探活、可自定义的 Bento 首页，以及 Proxmox VE、飞牛 NAS 和 RouterOS 控制面板。

## 核心特性

| 特性 | 功能 |
| --- | --- |
| 单二进制全栈架构 | Go 通过 `embed.FS` 内嵌 React 前端，由一个进程提供 Web 界面和 API。手工接入服务，按配置对单个端点探活，无需特权或全网段扫描。 |
| Bento 首页工作台 | 支持可折叠侧边栏和移动端抽屉。可独立选择首页置顶服务，并分别拖拽调整首页与侧边栏的服务顺序。首页支持 2 列、3 列和自动列数，补位模块可设为有空位时显示或始终显示。 |
| HTTP/HTTPS 与 TCP 探活 | 每分钟巡检已配置的服务，记录检查时间和耗时。HTTP/HTTPS 探活另记响应状态码，首个响应为 2xx–4xx 时判定可达。TCP 探活以连接是否建立为准。可按服务跳过 TLS 证书校验，该设置也适用于对应的适配器连接。 |
| Proxmox VE 控制面板 | 支持 API Token 和账号 Ticket 两种认证方式，可查看节点 CPU、内存、根存储以及 VM/LXC 状态。支持启动、停止、重启和关机，核心锁定可防止误关机、误停止和误回滚。支持 VM/LXC 快照的创建、查看、删除和回滚，发起 `vzdump` 在线备份、轮询 UPID 任务日志，并记录操作审计。 |
| 飞牛 NAS (fnOS) 轻控面板 | 查看主机资源与温度、存储池与磁盘 SMART、Docker 容器状态，支持容器启停、重启和核心锁定。 |
| RouterOS (v7.1+ REST API) 路由面板 | 查看系统资源、接口实时速率（页面可见时每 2 秒刷新）和累计流量，支持核心锁定防误关。可查看 DHCP 租约、转为静态租约和修改备注，查看路由、启停防火墙规则并运行 Ping 诊断。添加服务时内置 `www-ssl` 安全配置脚本和自签证书指引。 |
| 本地凭证加密 | 使用本地 `master.key` 和 AES-256-GCM 加密 PVE、飞牛 NAS 和 RouterOS 凭证，密文保存于 `state.json`。 |

### 首页补位模块

| 分类 | 可用模块 |
| --- | --- |
| PVE 模块 | 独立分类，可关联已接入的 PVE 服务。提供节点资源、实例速览和 PVE 操作动态。 |
| 飞牛 NAS 模块 | 主机资源、存储概况、Docker 速览、操作动态。 |
| ROS 路由模块 | 系统资源、接口流量、DHCP 租约、操作动态。 |
| 通用与主机 | 主机网络概况和最近日志动态。 |
| 自由定制 | 自定义快捷入口及用于记录网络拓扑和运维事项的备忘卡片。 |

## 快速运行

在项目根目录运行对应平台的 x86-64 二进制。若尚未生成二进制，先按[从源码构建与测试](#从源码构建与测试)操作。

| 平台 | 启动命令 |
| --- | --- |
| macOS（x86-64） | `./dist/landeck-darwin-amd64` |
| Linux（x86-64） | `./dist/landeck-linux-amd64` |

启动后打开 [http://127.0.0.1:8080/](http://127.0.0.1:8080/)。默认监听 `0.0.0.0:8080`，局域网内的设备可通过运行主机的局域网 IP 和 8080 端口访问。使用 Ctrl+C 停止进程。

在另一个终端检查服务健康状态。

```sh
curl -fsSi http://127.0.0.1:8080/api/health
```

### 环境变量

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `LANDECK_ADDR` | `0.0.0.0:8080` | HTTP 监听地址。仅本机使用时可设为 `127.0.0.1:8080`。 |
| `LANDECK_DATA_DIR` | `./data` | 数据目录。相对路径以进程的工作目录为准。 |
| `LANDECK_ALLOWED_HOSTS` | （空） | 允许通过其访问面板的额外主机名，逗号分隔，可带端口。默认只允许 IP 与 `localhost`，用域名访问时需配置此项，见[安全与数据提示](#安全与数据提示)。 |

对应的 `LANDECK_*` 变量为空时，仍兼容读取旧变量 `HOMELABLE_ADDR`、`HOMELABLE_DATA_DIR` 和 `HOMELABLE_ALLOWED_HOSTS`。

迁移或升级前请按[安全与数据提示](#安全与数据提示)备份数据。

## 从源码构建与测试

| 工具 | 版本要求 |
| --- | --- |
| Go | 1.25 或更新版本 |
| Node.js（前端构建） | `^20.19.0 \|\| >=22.12.0`（Vite） |
| Node.js（DOM 测试） | `^22.22.2 \|\| ^24.15.0 \|\| >=26.0.0`（jsdom） |

执行完整流程时，使用同时满足两项 Node.js 要求的版本。在项目根目录依次运行以下命令。先构建前端，Go 会将 `web/dist` 内嵌到二进制。

```sh
(cd web && npm install && npm run build && npm run test:dom)
go test ./...
mkdir -p dist
CGO_ENABLED=0 GOOS=darwin GOARCH=amd64 go build -trimpath -o dist/landeck-darwin-amd64 .
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -o dist/landeck-linux-amd64 .
```

`npm run build` 先执行 TypeScript 类型检查。DOM 测试使用模拟 API 验证导航、首页布局及 PVE、飞牛 NAS、RouterOS 面板交互，覆盖 RouterOS 配置脚本和实时流量轮询。Go 测试覆盖探活、加密凭证存储、三个适配器的 API 交互、锁定与审计，以及构建后的嵌入式前端。

## 安全与数据提示

LanDeck 面向受信任局域网中的单用户使用场景。能访问面板的客户端可在已配置凭证的权限内操作接入服务。请将面板限制在受信任的网络，给各适配器配置专用账号或 Token，仅授予所需权限。

为防止 DNS rebinding 让公网网页冒充同源接管面板，LanDeck 默认拒绝域名形式的 Host：局域网设备请通过运行主机的局域网 IP 访问，本机可用 `localhost`。若要用域名访问（如 `nas.local`、路由器分配的主机名或反向代理域名），请显式配置 `LANDECK_ALLOWED_HOSTS=nas.local`（多个主机名以逗号分隔）后重启。仅监听 loopback 地址时只允许本机地址访问，该变量不会放宽此限制。

PVE、飞牛 NAS 与 RouterOS 的凭证都会发送给对应设备：使用 http，或勾选「跳过自签 TLS 证书校验」时，局域网中间人可冒充设备窃取 Token、密码、二次验证码与令牌；飞牛的 RSA 登录加密取自未认证连接，不能防中间人。请优先使用 https 并校验证书（飞牛用 `https://IP:5667`，RouterOS 启用 `www-ssl` 并通过 `address=` 限制 LanDeck 来源地址，观测用途选用只读权限组）；自签证书优先导入 CA，而不是长期跳过校验。编辑已有服务时若变更 TLS 校验设置或把 https 改为 http，已保存凭证不会静默沿用，必须重新填写；凭证密文同时绑定适配器类型与 TLS 校验设置，直接篡改 `state.json` 降级将无法解密。

默认数据目录为 `./data`。备份时同时保存 `state.json` 和 `master.key`，恢复适配器凭证需要配套的主密钥。请妥善保管备份和主密钥。
