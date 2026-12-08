<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg"><img src="docs/images/logo.svg" alt="MoMo bot" width="260"></picture></p>

# MoMo bot

[English](README.md) | 中文 · [文档导航](docs/README.md) · [愿景](docs/vision.zh.md) · [已知问题](docs/known-issues.zh.md) · [参与开发](CONTRIBUTING.zh.md)

![版本](https://img.shields.io/badge/版本-v0.4.7-blue) ![DSH](https://img.shields.io/badge/DSH-0.2.3--alpha.4-7162ed) ![许可](https://img.shields.io/badge/许可-Apache_2.0-green)

MoMo bot 是在 DS Bot 开源代码基础上定制的独立品牌发行版，基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（简称 DSH）的开源项目，提供独立桌面应用和 DSH 插件两种形态。它将 DSH 转化为一支持久化的 Bot 团队，你可以创建、交流并与它们一起工作。


![MoMo bot 桌面端示例团队概览](docs/images/momo-desktop.png)

*当前 MoMo bot 桌面端的示例团队界面。*

## 安装

**桌面应用（Windows、macOS、Linux）**

桌面应用自带 DSH `0.2.3-alpha.4` 预发布版，不需要先装 DSH。直接在 [Releases](https://github.com/OneWhitepaper/ds-mono-bot/releases/latest) 下载对应系统的安装包，打开后在设置里配好模型即可使用（也可以直接复制你原来在 DSH 里的 Bot 团队）。

如果安装或打开时提示未签名拦截：Windows 点 **更多信息** → **仍要运行**；macOS 在 **系统设置** → **隐私与安全性** 里点 **仍要打开**。

**作为 DSH 插件**

当前代码面向 DSH `0.2.3-alpha.4` 预发布版。先装好该版本，并在 DSH 里配好至少一个模型。MoMo bot 直接使用 DSH 里的模型。

- **DSH Desktop**：从本仓库源码构建插件包，在侧栏 **插件 → 添加插件** 中安装该本地归档。npm 上的 `ds-bot` 属于上游产品，不是 MoMo 发行版。
- **DSH Web**（需要 Node.js `24.22.3` 及以上的 24.x，或 `26.13.1` 及以上版本，以及 pnpm）：

```sh
git clone https://github.com/OneWhitepaper/ds-mono-bot.git
cd ds-mono-bot
npm ci --prefix link
npm ci --prefix ds-bot
npm run build --prefix ds-bot
plugin_archive="$(cd ds-bot && npm pack --silent)"
npx @deepseek-ai/dsh@0.2.3-alpha.4 plugin --profile web add "./ds-bot/$plugin_archive"
npx @deepseek-ai/dsh@0.2.3-alpha.4 web
```

**Docker（NAS、Linux 服务器）**

见 [`docker/README.md`](docker/README.md)。

**可选代码执行器（实验性）**

可选代码执行器通过 `ds-bot/code-mode` 提供，适配本发行版固定的 DSH **0.2.3-alpha.4** 运行时，默认关闭。在当前 profile 的 `bot`（`ds-bot`）行中设置 `config.codeMode.enabled: true` 并重启 engine，多文件补丁可同时在 agent 预设中开启 `tool-fs` 的 `applyPatch: true`。参见[配置和限制](docs/plans/2026-11-18-code-mode.md)。

## 配置

最简单的方式是直接和你的 Main Bot 对话，让它帮你创建和配置其他 Bot 与群聊。

**设置**默认打开**概览**总控台，汇总待处理事项、团队卡片、近 7 天用量与各功能区入口；按 `⌘K` / `Ctrl+K`（或点顶部搜索栏）可直接搜到任意设置项、Bot、群聊或模型。各大类在一页内滚动并附顶部锚点：

- **通用**与**外观**（实时预览、8 种界面语言、主题、布局与动效）
- **模型**：服务商 · 本地智能体 · Bot 模型 · 图像生成（桌面端） · DeepSeek 服务
- **团队**：Bot · 群聊 · 定时任务
- **连接**：连接器 · IM · 手机 · API
- **技能与 MCP**：技能 · MCP 服务 · 能力包
- **工具**：电脑操控 · 浏览器 · 密钥
- **用量**与**关于 MoMo bot**（含**反馈**）

在独立桌面应用中，可以用 ChatGPT 套餐为 Bot 提供模型，无需 OpenAI API 密钥。在**设置 → 模型 → 服务商**打开 **OpenAI**（或在**添加服务商**里选择它），然后选择**使用 ChatGPT 登录**。这需要系统提供的安全存储。如何启用套餐用量并选择模型，见[模型说明](ds-bot/README.md#models)。

在桌面端的 **设置 → 模型 → 图像生成** 选择默认生图模型，可使用当前 MoMo Cloud 账号可用的模型，也可配置返回内联 Base64 的 OpenAI Images 兼容 API。使用内置引擎的 Bot 或 Agent 可以在同一条消息里接收写文案和生成多张图片的请求，每条消息最多十张。聊天模型保持不变，独立图片可通过现有生图工具并发请求选定的生图服务，并分别出现在会话里；后续图片失败或停止生成时，已完成的图片仍会保留。点「用作参考」可把成图放回当前草稿，再请支持改图的模型修改。成图可另存到工作区，也可以用同一个生图服务在 Bot 的头像编辑器中生成头像。「测试连接」不会生成图片。

明确只要图片的请求，在全部结果均已确认成功时可直接结束；其他情况由聊天模型继续回复。MoMo Cloud 可对每个失败聊天步骤的空回复恢复一次，保留已成功的工具结果，不会重新生图。恢复可能产生一次额外的聊天输入费用，持续失败仍会显示错误。

> **网页搜索提示**：MoMo bot 会把 `auto` 搜索 provider 选为整个 profile 的后端。禁用 `web-search-auto` 时，须同时为该 profile 指定另一个已注册的搜索 provider。详见[网页搜索说明](ds-bot/README.md#web-search)和[恢复步骤](docs/known-issues.zh.md#关掉web-search-auto后所有会话的网页搜索都失败)。

## 功能

### 浏览器远程访问（预览）

无需安装 App，也能在浏览器里使用手机端界面。在电脑上打开 **设置 → 手机**，开启手机访问并显示配对码，然后选择 **Open in a browser** 或 **Copy browser link**；也可以在网页里粘贴配对链接。浏览器作为一台额外设备，经已有的端到端加密链路配对；在电脑的已配对设备列表里移除即可撤销访问。

中转服务器需要部署网页构建：在 `mobile/` 运行 `npm ci && npm run export:web`，启动[中转服务器](link/README.md)时把 `DSBOT_LINK_WEB_DIR` 设为 `mobile/dist` 的绝对路径。localhost 以外使用 HTTPS/WSS。本发行版不预设公共中继；请自行部署可信服务器，并在手机设置中明确填写地址。浏览器存储由 IndexedDB 中不可导出的密钥进行 AES-GCM 加密，但浏览器仍运行服务器提供的网页，请只使用可信的服务器。敏感操作需要改用手机 App 或电脑；网页没有后台通知。详见[设计与安全限制](docs/plans/2026-11-17-web-remote.md)。

### 本地 API 与 MCP

本机的其他智能体（Claude Desktop、Cursor、Codex、Antigravity 或你自己的脚本与本地服务）可以通过统一的本地 API 网关调用你的 Bot 和群聊。打开 **设置 → 连接 → API** 开启服务（默认关闭，仅监听 `127.0.0.1:17830`），按能力域与目标范围创建可撤销的 Bearer 令牌；令牌只在创建时展示一次并仅存哈希，隐私 Bot 默认彻底隔离，仅在显式二次确认后才对指定令牌开放。

同一本地网关同时提供版本化 `/v1/*` REST + SSE、MCP Streamable HTTP（`/mcp`）、可单独开关的 OpenAI 兼容层（`/compat/openai/v1/*`）以及薄层命令行（`ds-bot mcp` stdio 桥、`ds-bot send`、`ds-bot event`）。旧版 `mcp.json` 配置与 `ds-bot mcp` 命令自动平滑迁移与兼容。详见[设计](docs/plans/2026-11-21-external-api.md)。

### Bot

每个 Bot 都是持久化身份，保留一个主会话，也可以创建多个独立会话。在侧栏展开 Bot，即可新建、命名、置顶、标记未读、归档或恢复会话；创建时可选择工作目录。每个会话独立保存历史、草稿、运行中的工作和会话笔记；上下文快满时仅对该会话自动压缩或换段。跨会话搜索覆盖已保存消息及旧历史段，并能阅读原文上下文。Bot 长期记忆和保存的配置（模型、思考强度、指令、默认工作文件夹和权限预设）属于 Bot 身份，不同于 DSH 的安装 profile。任务结果和定时工作始终归属发起它们的会话。

想让 Bot 从干净的上下文开始（比如接下来做一件不相关的事），等它空闲后在它的私聊里输入 `/new-part`。新的一段不带交接摘要和之前的消息；Bot 的配置、指令和长期记忆都还在，定时任务跟着进入新的一段，之前的各段照样可读可搜。普通消息会接着对应的私聊或群聊，定时任务仍归属于创建它的会话。主动移到后台的工作、本地 API 的任务运行，以及委派给忙碌 Bot 的工作可以在独立的任务会话里执行，完成后回报。没有「每次调用都开新的一段」的设置。需要干净的上下文时，可以新建独立会话或输入 `/new-part`。群聊、IM 和手机 App 里没有 `/new-part`。

每个 Bot 可以单独设置工作文件夹和权限，换文件夹直接和它说一声就行；一个 Bot 同时负责几个项目时，可以再给它加几个额外工作文件夹，它在这些文件夹里同时干活。耗时的终端命令会自动转入后台执行；Bot 正忙时发新消息可顺手插话或排队，需要并行干活时交给多个 Bot 分工协作，也可以输入 `/side` 开侧边对话顺手问一句。Bot 还支持长期记忆、在回复里绘制交互式图表/表格/表单、定时任务（`/scheduled-task` 打开本对话的定时任务），并可在侧边栏按工作收进折叠分组。

### MoMo agent

在桌面应用的**设置 → 通用 → 模式 → MoMo agent 模式**中切换过去，即可使用独立会话。点**新会话**可以另开一段对话，点**返回 MoMo bot**可以回到原团队。MoMo agent 由 DeepSeek Harness 驱动，会话按工作区分组。侧栏提供**定时任务**和**添加项目工作区**，插件、引擎配置和**技能与 MCP**统一放在两种模式共用的设置页面。Agent 会话支持 `/goal`、`/plan`、右侧面板中的持久 `/side` 会话、会话权限和完成语音设置后的听写。允许继续输入的子代理会话支持追问、图片、模型与思考强度选择和停止操作。

顶层 MoMo agent 会话可以向公开 Bot 委派具体任务。Bot 使用自己的模型、工作目录和权限，结果或追问只返回原始 Agent 会话。会话和共用收件箱可查看委派进度、回答追问或取消任务，中断后需明确核实才能继续。委派不会赋予 Agent 主 Bot 权限。详见[团队委派设计与恢复边界](docs/plans/2026-12-03-agent-team-delegation.md)。

桌面端两种模式的已完成回复都提供**朗读**按钮。**会话轨迹**及错误的**检查**入口打开只读事件面板，保留当前聊天和草稿。Git 面板支持暂存、取消暂存，以及分支、提交区间和关联工作树比较。Office 使用跟随 MoMo 主题的文档预览，支持全屏和表格选区复制。原生 GPU Office、实验性 Timeline 和 LiveShare 界面依赖 DSH 自身桌面/Web 外壳的服务，目前未完整接入 MoMo，详见[升级覆盖与可用性记录](docs/plans/2026-12-01-upstream-compatibility.md)。

### Main Bot

Main Bot 是你的团队总管，拥有创建和修改其他 Bot、管理群聊的高权限（删除 Bot 和修改 Main Bot 身份仅限用户操作）。首次打开时默认带有一个 Main Bot **Chief**——有问题或想搭建团队，直接找它即可。

在**设置 → 团队 → Bot**中可以给 Chief 改名或换头像，不会改变它的 Main Bot 身份。

### 群聊

每个群聊都有一名管理员，默认由管理员回复你的消息。你可以在消息里输入 `@名字` 直接叫某位成员参与，或通过输入框 **+ → 引用对话** 带入另一段对话作为上下文。

从 v0.4.3 起，Bot 在群内回复中写的 `@名字` 只用于显示。Bot 在当前群内派活时使用 `delegate_work`。如果你的 v0.4.2 群规则要求 Bot 写下 `@名字` 来派活，请将规则改为使用 `delegate_work`。从其他对话发起请求时，Bot 可以调用 `post_to_group`，将 `intent` 设为 `"request"`，并在该工具的消息中用 `@名字` 指定谁来回答。

在**设置 → 团队 → 群聊**中选择群聊，可以设置或移除群头像。没有照片时，群聊会显示成员头像拼图。

你在同一条消息中点名多位成员时，他们会并行开工并回报进度。成员共享群记忆、群工作文件夹、群任务面板（`group_task`）和群待办（`group_todo`）。做大任务时，群聊可以运行 **Goal**（`/goal`）：管理员先和你对齐完成标准，拆分成阶段派给成员，每段带证据验收后再推进。

#### 群聊与私聊的上下文

每个 Bot 在每个群里都有独立的会话，和它与你的私聊分开。即使项目 A 和项目 B 的群里有相同的 Bot，群内消息和派活也分别记在各自的群聊记录里。

私下备注（`note_bot`）进入接收方自己的私聊上下文，不会作为群消息发出。两个项目的备注可能进入同一个私聊，不按项目或发送方分开。备注不会唤醒接收方，也不要求回复。Bot 不能在群会话里直接发这类备注。群外的私下派活也可能在接收方自己的私聊中处理，不按项目分开。

群聊记录分开，不等于上下文完全隔离。Bot 在群里新建会话后，首轮上下文会带入一小段自己近期的私聊内容。如果其中有项目 A 的私下备注，Bot 在项目 B 的群会话里也能看到它，但它不会出现在项目 B 的群聊记录中。

要让项目上下文和决定留在一起，可以让 Bot 在对应群里更新进展和派活；需要某个成员参与时，你可以在群里 `@` 它。

### 隐私 Bot

把私密工作交给一个 Bot 时，可在它的设置里打开**隐私**并指定独立的工作文件夹。其他 Bot 读不到它的文件夹、记忆和聊天记录，它向其他 Bot 发消息或写外部文件都必须经你批准。即使删掉它，原有文件夹和记录也会继续受保护，直到你在设置里手动解除。

隐私 Bot 不能担任 Main Bot，也不能加入群聊。这道边界只隔离团队内的其他 Bot，不是操作系统沙箱：终端和联网权限仍会生效，模型服务商也会收到对话内容。

### 本地智能体

可直接把电脑上已安装的编程 Agent CLI（Claude Code、Codex CLI、Cursor CLI、GitHub Copilot、Devin CLI、OpenCode、Gemini CLI、Antigravity、Kimi CLI、Kilo CLI 及自定义 CLI）接入为 Bot。它使用 CLI 自己的登录、套餐、模型、工具和上下文，同时照常参与私聊、群聊、派活和记忆。

由于使用 CLI 自己的工具，MoMo bot 里的共享能力和连接器不会传给它，切换运行方式会新开一段对话；只有完全拒绝 MCP 服务的 CLI 才拿不到团队工具。注意 Cursor CLI 会把最后一次选中的模型存为全局默认（`~/.cursor`），不想改终端默认时保持「CLI 默认」即可。

### 浏览器

每个 Bot 有独立的浏览器和登录态，桌面应用支持从文件或本机浏览器（Chrome/Edge、Safari、Brave、Arc、Firefox、Zen 等）导入 Cookie 及受支持的 `localStorage`。需要交互式操作网页时，在 DSH profile 里将 `browserPlugin` 设为 `refs`、`script` 或 `task` 并重启 MoMo bot；**设置 → 工具 → 浏览器**提供配置指引和按站点操作授权。发帖、上传、下载、删除默认需要你批准；登录、验证码和付款会交还由你操作。

内嵌浏览器面板仅桌面应用和 DSH Desktop 可用（DSH Web 没有）；仅桌面应用会在退出后保留登录态并支持导入 Cookie。

### 电脑操控

在 **设置 → 工具 → 电脑操控** 开启后，可按 Bot 设置权限档位（只看、后台操作、可以动前台）和允许操作的应用；操作时屏幕顶部显示指示条，随时可暂停或接管；系统设置、密码管理器等敏感应用永不授权。

所有 Bot 共用你的桌面，同一时间只有一个 Bot 可占用指定应用或前台鼠标。Windows 上 Chrome/Electron 应用通常需要「可以动前台」，且无法操控管理员权限应用；macOS 需要 14+ 并授予辅助功能与屏幕录制权限；Linux 支持 X11（Wayland 受限）。

macOS 独立桌面应用使用带猫咪图标的独立程序 **MoMo Computer Use**，程序标识为 `io.github.onewhitepaper.momocomputeruse`。它通过 DSH 公开的 `installCua` 提供方接口和 `helperPath` 接入，验证签名后从 Electron 应用之外的副本运行。套接字只接受由已签名 MoMo 桌面直接启动的 Host；`npm start`、独立 Node 客户端和其他本地程序都会被拒绝。请手动为 **MoMo Computer Use** 授予 macOS 权限。原生实现使用公开的 macOS API：辅助功能动作可在后台执行，坐标鼠标操作要求所选窗口在前台，条件不满足会被拒绝。DSH Desktop/Web 插件版保留 DSH 提供方。正式分发需要 Developer ID 签名和公证；更新时需保持签名团队与程序标识一致，并用正式签名版本实测授权是否保留。arm64 0.3.10 桌面应用和辅助程序已于 2026 年 11 月 29 日完成 Apple 公证；依赖系统授权的实机操作和升级验证仍待完成，详见[桌面打包说明](app/README.md#macos-computer-use-helper)。

### 连接器、能力与功能包

- **设置 → 连接 → 连接器**：接入 GitHub、Gmail、QQ 邮箱、163 等邮箱及远程 MCP 服务（支持浏览器 OAuth 登录或固定 Header/Key），或从 Claude Desktop、Cursor、VS Code 导入配置。凭据存在受保护/可加密的密钥库中（**设置 → 工具 → 密钥**），发邮件默认需要确认。
- **设置 → 技能与 MCP**：预览技能、管理 MCP 服务，并向 Bot 分配共享技能和能力包。每项标明来源、配置归属和使用范围；选择会话，或点击两种模式聊天顶部的**当前可用能力**，即可查看已确认的可用状态和不可用原因。Bot 的共享项目可设为**常驻**、**清单**（按需通过 `use_pack` / `drop_pack` 装卸）或**关**；Bot 添加的本地命令仍需批准。原生 MCP 通过原生管理器配置并手动测试连接，普通 Agent 会话不会自动继承 Bot 分配。工作区与插件技能只读；导入 `SKILL.md` 时先审阅，再创建可编辑的共享副本。
- **安装能力**：在模型 Bot 或 MoMo agent 的聊天中，直接让 MoMo 安装指定的 GitHub 技能链接、MCP 启动命令／JSON／地址，或兼容 DSH 的插件包；**技能与 MCP** 设置页也使用同一个安装器。GitHub 技能保留完整资源目录并记录固定提交，包含多个技能的仓库会先让你选择。新技能和 MCP 可用于当前 Bot、Agent 当前工作目录或所有受支持的 MoMo 会话。聊天卡片显示进度，并提供密钥补充与必要的脚本授权；状态会区分配置已保存、技能已发现和 MCP 工具实际可执行。原有共享能力库和原生 MCP 保留各自范围，DSH 插件包会影响整个应用。外部 CLI Bot 及 Python／uv 环境部署不由此安装器管理。

### 保存的工作流

**设置 → 技能与 MCP → 工作流**由 Bot 和 MoMo agent 模式共用。可复用的任务完成后，点击**保存工作流**，预览实际操作与输入再保存。只有你请求执行对应任务或在库中点击运行时才执行。可使用 `/workflow <id> [JSON 输入]` 明确调用；当前会话只能发现和读取自己可见的模板。外接 CLI 会话不能回放 Harness 操作。

要对多个输入重复执行同一项任务，可以在聊天中让 MoMo 起草脚本工作流，也可以在库中点击**创建脚本工作流**。检查完整脚本和输入定义，再点击**确认并保存**。如果名称在当前会话中唯一，可以用完整名称让 MoMo 运行已保存的工作流。脚本在运行 MoMo 的电脑上执行，可循环处理输入、并行执行独立步骤并处理错误。模型请求沿用当前会话配置的模型 API。已在 macOS 上验证打包后的脚本执行器能够挂起和恢复，Windows 和 Linux 原生安装包仍待验证。

运行使用当前会话的工具和权限。固定动作依次执行；判断、结果检查与同伴复核交回当前模型。折叠卡展示进度、取消、暂停原因和真实协作回执；结果不明的副作用需核实后才能重试或跳过。**预览修复**和**预览新分支**依据记录中的修正区间生成候选，检查后再**保存修复**或**保存新分支**。保存、编辑和学习写回在本次应用运行期间提供最长 24 小时、单次、受版本保护的**撤销**；撤销模板修改不会撤销已经发生的操作。

支持的电脑动作来自成功的公开 DSH 工具调用，回放时重新定位应用、窗口和控件。密码、危险或定位不明确的动作保留为手动步骤并显示原因；macOS 辅助功能和屏幕录制权限仍然适用。模板继续遵守 Bot／工作区归属、显式共享及私有 Bot 边界。关闭**常规 → 工作流**可隐藏入口并阻止新执行，已保存的模板和历史保留。

### 联网搜索与 DeepSeek 服务

- **联网搜索**：`auto` 搜索坚持使用发起会话自己的模型路由与 Key（绝不借用其他路由的 Key），支持同源 DeepSeek 官方 Search API，不可用时回退至无 Key 搜索。如需统一使用 DeepSeek 官方 Search / Fetch API，在 **MoMo agent → 插件 → 网页搜索与获取** 中分别选择 `deepseek-search-api` 和 `deepseek-fetch-api`。两者都使用此配置中的 DeepSeek 授权。
- **DeepSeek 服务**（**设置 → 模型 → DeepSeek 服务**）：在 **设置 → 模型 → 服务商** 配好 DeepSeek API Key 后，可为任意主模型单独开启文档/图片识别（`read_document`）、DeepSeek 朗读与 DeepSeek 听写。各项默认关闭，按自己的 API Key 用量计费。

### Office 文件

Bot 可直接创建、检查和编辑 Word（`.docx`）、PowerPoint（`.pptx`）与 Excel（`.xlsx`）文档，并将页面渲染为图片核对排版。桌面应用自带完整离线运行时；DSH Web 仅支持检查和编辑已有文档，从零创建与页面渲染需使用桌面应用或 DSH Desktop。

### 手机 App 与浏览器远程访问

通过端到端加密链路（Noise IK）在 iOS、Android 或浏览器里远程操控电脑上的 Bot 团队——电脑仅向外连接，不需要公网 IP 或开放端口。在 **设置 → 连接 → 手机** 开启手机访问，用手机 App 扫码即可配对（Android APK 见 [Releases](https://github.com/OneWhitepaper/ds-mono-bot/releases/latest)，iOS 构建见 [`mobile/README.md`](mobile/README.md)）。

无需安装 App 也可使用**浏览器远程访问（预览）**：在同一配对页点 **Open in a browser** 或 **Copy browser link**。自建中转服务器与安全限制见 [`link/README.md`](link/README.md) 和 [`docs/plans/2026-11-17-web-remote.md`](docs/plans/2026-11-17-web-remote.md)。

### IM

在 **设置 → 连接 → IM**，可将任意 Bot 或群聊绑定到微信、飞书、钉钉、企业微信、QQ、Telegram、Discord 或 Slack。电脑运行时即可在聊天软件里对话、群内 `@` 机器人、回复提问卡和审批卡。

微信仅支持与扫码账号私聊；微信与 QQ 有平台回复时间窗；微信、QQ、钉钉不支持卡片按钮，按编号回复即可；密钥卡不允许在聊天软件中填写。


### 用量与外观

在 **设置 → 用量** 按时间、Bot、模型查看 Token 消耗。在 **设置 → 外观** 选择内置主题、强调色、气泡或平铺布局与宽度滑块、界面动效档位及头像动画三档，支持实时预览和 8 种界面语言。

## 数据与隐私

团队数据保存在本机：桌面应用保存在首次启动选定的数据目录（新安装默认 `~/.momo-bot`），插件版保存在 DSH 主目录（默认 `~/.dsh`）的 `bot/` 和 `sessions/` 下。已有团队继续使用已保存的数据目录和工作区。卸载应用或插件不会删除这些数据。

MoMo bot 不收集产品使用统计或自动错误报告，并强制关闭 DSH Session Log 与反馈会话上传，不显示原项目的遥测授权弹窗。旧版本保存的开启状态不会恢复这些功能。模型、语音、搜索及显式配置的连接器请求仍会发送到你选择的服务。详见 [隐私说明](PRIVACY.md)。

## 文档与开发

- 文档总导航与架构速览：[`docs/README.md`](docs/README.md)
- 插件内部结构与配置项：[`ds-bot/README.md`](ds-bot/README.md)
- 桌面应用结构与打包：[`app/README.md`](app/README.md)
- 开发环境、测试与协作规范：[`CONTRIBUTING.zh.md`](CONTRIBUTING.zh.md)
- 版本更新日志：[`CHANGELOG.md`](CHANGELOG.md)

## 致谢

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)：MoMo bot 建在 DSH 的插件系统和 Session 上。模型 Bot 用它的 Agent 循环和模型服务；本地智能体 Bot 用 CLI 自己的工具和模型访问。辅助模型调用不经过 Agent 循环，搜索 / 抓取和 DeepSeek OCR、TTS、ASR 则直接请求服务。
- [esbuild](https://esbuild.github.io/)：用来打包插件的界面代码。
- 感谢下面这些项目公开的设计思路。MoMo bot 参考了它们的思路，没有使用它们的代码：
  - [AgentMemoryRepo](https://github.com/AgentMemoryRepo/agentmemoryrepo)：Bot 记忆的 Markdown 格式。
  - [OpenAI Codex](https://github.com/openai/codex)：压缩时把用户原话留在摘要旁边，以及搜索聊天记录用的消息锚点。
  - [OpenMausBot](https://github.com/milind-soni/OpenMausBot)：群聊轮流发言和 `@` 接力。
  - [Hermes Agent](https://github.com/NousResearch/hermes-agent) 和 [Hermes Bot Mode](https://github.com/NousResearch/Hermes-Bot-Mode)：每个成员在每个群里一个会话，以及交接时带上用户之前的原话。
  - [OpenCode](https://github.com/sst/opencode)、[goose](https://github.com/block/goose)、[pi](https://github.com/badlogic/pi-mono)、[Gemini CLI](https://github.com/google-gemini/gemini-cli)：长对话什么时候压缩，交接笔记写哪些内容。
  - [obelisk](https://github.com/tommy0103/obelisk)：用 SQLite 全文索引搜索聊天记录。
- 每一位试用 MoMo bot、提问题、报 bug 的人。

## 许可

[Apache License 2.0](LICENSE)。按“原样”提供，不附带任何担保。用到的第三方代码和它的许可见 [NOTICE](NOTICE)。

## 声明

MoMo bot 是独立的社区项目，**不是 DeepSeek 官方产品**，与 DeepSeek 没有隶属、认可或赞助关系。“DeepSeek”“DeepSeek Harness”等名称是各自所有者的商标，这里只用来说明本插件和什么一起用。

Bot 会消耗你自己的模型额度，也会按你的要求读写文件、运行命令。重要的操作请自己检查。
