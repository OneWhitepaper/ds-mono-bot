# MoMo bot privacy

Effective November 26, 2026. This document describes the MoMo bot distribution maintained at `OneWhitepaper/ds-mono-bot`.

MoMo bot does not collect product usage statistics or send automatic error reports. It has no analytics collector, automatic diagnostic uploader, default public phone relay, or remotely fetched default plugin catalog. The inherited DS Bot telemetry consent dialog is removed. Previously saved telemetry opt-ins do not enable collection in this distribution.

DeepSeek Harness Session Log and feedback-session telemetry are disabled through the runtime's documented configuration and plugin APIs. MoMo bot does not modify Harness. Local diagnostics may still be written on your computer for troubleshooting; they are not automatically submitted to us. Review any diagnostic material before choosing to share it in a GitHub issue.

Teams, chats, memories, settings and workspace files are stored in the directories you select. New desktop installs use their own MoMo bot application identity and default data directory. Existing DS Bot location metadata can be read to find an existing team; MoMo bot does not delete that team's data or write to your personal `~/.dsh` during import.

Using a remote model sends the conversation material needed for that request to the configured provider. Search, fetch, speech, OCR, connectors, MCP servers, local agent CLIs and explicitly installed plugins may contact their own configured services. Their behavior and policies still apply. Turning off product telemetry does not make remote model requests local.

Desktop and Android update checks contact GitHub for this repository's release information. Product links and user-initiated issue reports open this repository. Optional phone access requires an explicitly configured relay; if you deploy one, you control its hosting, web application and server logs. Optional remote plugin catalogs and OAuth client metadata likewise require explicit configuration. No MoMo-hosted relay, catalog, OAuth registration or collection service is supplied by this checkout.

Source code and licenses are available in this repository. DS Bot and DeepSeek Harness attributions remain in `NOTICE` and `LICENSE`. You can inspect the local privacy status under **Settings → About MoMo bot → Privacy**.

## 中文

MoMo bot 不采集产品使用统计，不自动发送错误报告，也不连接原 DS Bot 的统计接收端。旧版本中保存的遥测开启状态不会恢复上报，原来的授权弹窗已移除。DSH Session Log 和反馈会话上传通过官方配置及插件接口强制关闭。

团队、对话、记忆和工作文件保存在本机所选目录。使用远程模型、搜索、语音、OCR、连接器、MCP 或其他插件时，相关请求仍会发送到你配置的服务。更新检查会访问本仓库的 GitHub 发布接口；手动提交问题前请检查诊断内容。手机中继、远程插件目录和 OAuth 客户端元数据服务均需明确配置，本项目不预设公共服务。个人 `~/.dsh` 不会被导入流程修改。
