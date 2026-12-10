# LanDeck

**版本 `v0.0.1`**

轻量级家庭网络枢纽——单 Go 二进制内嵌 React 前端，提供内网服务导航、HTTP/TCP 精准探活、可自定义 Bento 首页补位模块与 Proxmox VE 轻控面板。

## 核心特性

| 特性 | 功能 |
| --- | --- |
| 单二进制全栈架构 | Go 通过 `embed.FS` 内嵌 React 前端，由一个进程提供 Web 界面和 API。手工接入服务，按配置对单个端点探活，无需特权或全网段扫描。 |
| Bento 首页工作台 | 支持可折叠侧边栏和移动端抽屉。可独立选择首页置顶服务，并分别拖拽调整首页与侧边栏的服务顺序。首页支持 2 列、3 列和自动列数，补位模块可设为有空位时显示或始终显示。 |
| HTTP/HTTPS 与 TCP 探活 | 每分钟巡检已配置的服务，记录检查时间和耗时。HTTP/HTTPS 探活另记响应状态码，首个响应为 2xx–4xx 时判定可达。TCP 探活以连接是否建立为准。可按服务跳过 TLS 证书校验，该设置也适用于对应的 PVE 请求。 |
| Proxmox VE 控制面板 | 支持 API Token 和账号 Ticket 两种认证方式，可查看节点 CPU、内存、根存储以及 VM/LXC 状态。支持启动、停止、重启和关机，核心锁定可防止误关机、误停止和误回滚。支持 VM/LXC 快照的创建、查看、删除和回滚，发起 `vzdump` 在线备份、轮询 UPID 任务日志，并记录操作审计。 |
| 本地主密钥加密落盘 | 使用本地 `master.key` 和 AES-256-GCM 加密写入 `state.json` 的 PVE 凭证。 |

### 首页补位模块

| 分类 | 可用模块 |
| --- | --- |
| PVE 模块 | 独立分类，可关联已接入的 PVE 服务。提供节点资源、实例速览和 PVE 操作动态。 |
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

对应的 `LANDECK_*` 变量为空时，仍兼容读取旧变量 `HOMELABLE_ADDR` 和 `HOMELABLE_DATA_DIR`。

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

`npm run build` 先执行 TypeScript 类型检查。DOM 测试使用模拟 API 数据验证导航、首页布局与 PVE 控制交互。Go 测试覆盖探活、凭证存储、PVE API 交互，以及构建后的嵌入式前端。

## 安全与数据提示

LanDeck 面向受信任局域网中的单用户使用场景。能访问面板的客户端可以操作已接入的 PVE 服务，请避免将面板直接暴露到未受保护的公网。接入 PVE 时，为账号或 Token 授予目标操作所需的权限，并尽量保留 TLS 证书校验。

默认数据目录为 `./data`。备份时同时保存 `state.json` 和 `master.key`，恢复 PVE 凭证需要配套的主密钥。请妥善保管备份和主密钥。
