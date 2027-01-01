# MoMo 下载服务

## 目录与信任边界

桌面端、官网和组件共用 `/manifests/catalog.json`。客户端随安装包携带公钥，
官网构建时把同一公钥写入 `index.html`。清单字段和客户端恢复逻辑见
[分发设计](../../docs/plans/2027-01-01-momo-distribution.md)。

- `/desktop/<channel>/<version>/<build>/` 存放完整安装包。
- `/components/<id>/<version>/` 按平台、架构和内容摘要存放归档。
- `/runtime/ffmpeg/b6.1.1/` 存放 Flow 按需获取的 FFmpeg 和 FFprobe 压缩包。
- `/runtime/models/<sha256>/` 存放本地模型和推理运行库。
- `/` 提供带公钥的官网。独立站点也可以使用发布生成的 `index.html`。

## 本地验收

在仓库根目录使用项目指定的 Node 版本。准备好桌面端构建依赖、插件和子模块。
Windows x64 构建机需要 Rust MSVC、CMake 和 Visual Studio C++ 工具。
各平台复用 `app/scripts/before-pack.mjs` 中已有的原生构建和签名步骤。

```powershell
npm --prefix app run dist
node app/scripts/check-packed.mjs
node app/scripts/serve-distribution.mjs
```

本地打包默认生成临时密钥对和回环预览站点。私钥仅存在于本次进程，
公钥随当前预览版桌面端和站点一同生成。预览地址为 `http://127.0.0.1:43890`。
打包结束后，官网和桌面端使用同一份签名清单，包含本机安装包和组件。
服务运行时，使用匹配的预览版安装包。在隔离的账号目录检查首次进入 Go、
插件中心安装 Flow、设置页暂停和继续、退出后重启、断网启动、卸载保留项目和重新安装。
用 `Ctrl+C` 停止服务。

源码开发模式可在单独的 PowerShell 会话中指定当前预览配置。
使用空白测试目录作为 `DS_BOT_HOME`，按仓库规则接入 mock 模型。

```powershell
$env:MOMO_DISTRIBUTION_CONFIG = (Resolve-Path 'app/.build/distribution/distribution.json').Path
$env:DS_BOT_HOME = Join-Path $env:TEMP ('momo-check-' + [guid]::NewGuid())
npm --prefix app start
```

`npm --prefix app run distribution -- bundle` 可以重新打包已构建的组件。
`npm --prefix app run distribution -- preview <安装包路径>` 会为官网测试重新生成预览密钥，
此时源码客户端需重新读取配置。重新打包可恢复与预览站匹配的桌面端。
本地预览站仅绑定本机，生产发布使用独立的 HTTPS 配置。

## 静态主机

1. 为 `download.agentera.com.cn` 配置 DNS 和 HTTPS。检查 443 端口、证书、
   存储配额和出口带宽。预留完整历史版本、待发布批次、回滚快照的空间。
   通过 `df -h /srv/momo-download` 和 `du -sh /srv/momo-download` 复核。
2. 在同一 Linux 文件系统下建立 `/srv/momo-download/{incoming,releases}`。
   给发布账号目录写权限，给静态服务账号读取和逐级遍历权限。安装 Bash、
   rsync、flock 和 GNU coreutils。将发布账号的 SSH 公钥加入该账号的授权列表。
3. 使用 Caddy 时将 [Caddyfile](Caddyfile) 作为独立站点导入现有配置，
   先验证完整配置再平滑重载。使用 Nginx 时在 HTTP 上下文加载
   [nginx.conf](nginx.conf)，按实际证书位置调整路径并执行 `nginx -t`。
   HTTPS 虚拟主机直接读取 `current`，业务 API 继续使用自己的路由。
4. 按需接入 CDN。清单禁用缓存，主页须重新验证，归档允许长缓存。
   CDN 应直接响应同源 GET、HEAD 和 Range 请求，保留原始字节及 Content-Range。
   更换分发域名时先为旧客户端保留原域名服务。

## GitHub 发布配置

仓库变量 `MOMO_DISTRIBUTION_ORIGIN` 是不带末尾斜杠的 HTTPS 源。
`MOMO_DISTRIBUTION_PUBLIC_KEY` 使用 P-256 公钥的 SPKI DER 编码再转 Base64。
签名密钥对由发布管理员在受保护环境生成和保管。

在受保护的 `momo-distribution` Environment 中设置以下项目。

| 类型 | 名称 | 内容 |
| --- | --- | --- |
| Variable | `MOMO_DISTRIBUTION_SERVER` | `发布账号@主机名`，使用默认 SSH 端口 |
| Variable | `MOMO_DISTRIBUTION_HOST_KEYS` | 经管理员独立核对的 SSH known_hosts 主机记录 |
| Secret | `MOMO_DISTRIBUTION_SSH_KEY` | 发布账号的 SSH 私钥，供临时 agent 使用 |
| Secret | `MOMO_DISTRIBUTION_PRIVATE_KEY` | 对应 P-256 私钥的 PKCS#8 DER Base64 |

配置完成后，仓库变量 `MOMO_DISTRIBUTION_ENABLED=true` 开启正式分发。
Nightly 同时遵循原有的 `MOMO_AUTO_PUBLISH` 开关。常规测试和手动 dry run
可独立运行。正式发布前检查各平台已有签名、Apple 公证和原生编译配置。

各打包任务先回读并验证组件归档，再执行 `stage` 生成对应平台的上传目录。
兼容的组件默认支持 MoMo 0.4.7 及以上。引入新的宿主接口时把
`MOMO_COMPONENT_MIN_DESKTOP` 设为首次提供该接口的桌面版本。
发布任务下载这些构建产物，验证旧清单、平台和公钥，复算摘要，
执行 `assemble` 签名并生成官网。rsync 上传到 `incoming/<run>-<attempt>`。
[activate.sh](activate.sh) 在发布锁内校验待发布文件和当前清单版本，
创建硬链接快照，再原子地切换 `current`。旧目录可供回滚。
如果主机上的清单已变动，重新运行发布任务以最近一次清单为基础签名。

## 可选运行资源

在已初始化 `plugins/Toonflow-app` 的构建机上，准备具有分发授权的文件。
按 Flow 源码中 `fileName` 的名称放入单层目录。不同平台的同名 DLL
可分次处理。脚本按照上游锁定摘要校验每份资源，再写入发布目录。

```sh
node app/scripts/stage-runtime.mjs /path/to/approved-assets /path/to/staged-site
```

将相应许可证、归属说明和适用的源码材料放入生成的 `runtime/` 目录。
在构建机上生成校验文件并将完整目录传到静态主机的临时路径。

```sh
cd /path/to/staged-site
find runtime -type f -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS
rsync -a --chmod=D755,F644 runtime SHA256SUMS "$SERVER:/srv/momo-download/runtime-upload/"
```

在主机上进入 `/srv/momo-download`，核实 `runtime-upload/SHA256SUMS`，
持有 `.publish.lock` 的排他锁时将完整目录改名为 `runtime-ready`。
发布脚本会在切换站点前验证资源、复制并复验。成功后可移走 `runtime-ready`，
后续快照会继续保留已发布的资源。核对 FFmpeg、FFprobe 和目标模型的实际可用性。

## 验收与回滚

在发布后检查 `/manifests/catalog.json`、官网安装包按钮、链接域名和校验值。
对清单中的实际文件发起 `curl -I` 和 `curl -fsS -r 0-63 -D - -o /dev/null`，
预期分别为 200 和 206。使用隔离测试账号安装并重启，确认流量和版本。

发布失败时检查 `incoming` 和校验结果。回退时先选定已验收的历史批次，
在静态主机的发布目录中持有同一把锁再切换。以下命令将 `previous` 设为
实际批次号后执行。

```sh
set -euo pipefail
cd /srv/momo-download
exec 9>.publish.lock
flock -x 9
test -s "releases/$previous/manifests/catalog.json"
(cd "releases/$previous" && sha256sum --check --quiet SHA256SUMS)
if test -f "releases/$previous/runtime.SHA256SUMS"; then
  (cd "releases/$previous" && sha256sum --check --quiet runtime.SHA256SUMS)
fi
ln -s "releases/$previous" "rollback-$previous"
mv -Tf "rollback-$previous" current
```

再次检查官网、清单和 Range 请求。服务端切换影响后续查询。
已安装的客户端可在版本列表中选择兼容历史版本。组件试运行失败时桌面端自动恢复
上次已验证的运行目录。
