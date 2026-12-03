# Skill Burger 闭环验收

日期：2026-12-03 至 2026-12-04。上游审查固定于 OpenMausBot 0.1.192、
`f146eefbcc51e51c776625180c288b33c8b84a3f`。
本记录对应同日[闭环方案](2026-12-03-workflow-closed-loop.md)的新实现；
不把上一轮边界审查的测试数字作为本轮通过证据。

## 已接入的闭环

- 完成实际任务 → 点击预览 → 编辑参数/动作 → 保存到有归属的工作流库。
- 当前 Agent/Bot 发现和读取可见模板 → 明确调用或 `/workflow` → 固定动作 →
  判断/条件/检查交回当前模型 → 会话绑定的单次令牌续跑。
- 真实 `delegate_work` → 调度到同伴 Agent → 持久化回执 → 原会话自动续跑。
- 聊天和库内编辑 → 修订/hash 检查 → 折叠更新卡 → 单次 Undo；撤销保存后可重新保存。
- 同轮或独立回合修正 → 服务端暂停/续跑序号区间 → 完整成功回合中的真实动作片段 →
  Preview fix/Preview new path → 用户选择写回 → 下次回放 → Undo。
- 成功的公开 CUA 调用 → 有界录制 journal → 结构化电脑步骤/输入参数 → 每动作重新定位 →
  当前 Agent 的真实工具权限与审批 → 动作进度落盘 → 中断核实后恢复。

两种模式使用同一组组件。运行中在输入区上方显示折叠卡，结束后移到最新完成回合；
普通发现、只读观察和没有实际动作的聊天不会因此执行工作流。
学习预览由后端选择真实修正区间，UI 不把最新的续跑回合当作修正来源。
Keep fix/Add path 的更新记录和返回的 Undo 使用同一个令牌。
独立 Agent 使用真实会话身份委派公开 Bot，并复用持久化工作、追问、回执和核实恢复；不会获得主 Bot 权限。设计与数据库回退边界见 [Agent 团队委派](2026-12-03-agent-team-delegation.md)。

## 最终冻结代码检查

以下为 12 月 4 日新增 Agent 委派、真实桌面协作卡及原生修复后的完整检查。

使用打包的 Node 24.22.3。测试数据和模型均独立，不读取用户 DSH/桌面运行数据。

| 检查 | 最终结果 |
|---|---|
| 插件 `npm test` | 7,862 通过，6 跳过，0 失败（共 7,868；包含系统输入权限、录制回放与新版审批兼容） |
| 桌面 `npm test` | 1,294 通过，3 跳过，0 失败（共 1,297） |
| `npm run test:browser` | 142 通过，0 跳过，0 失败 |
| Swift 辅助程序 | 62 通过，1 图形 fixture 跳过，0 失败（共 63；包含严格 AX 焦点和共享装饰窗口回归） |
| CI workflow 契约及 YAML | 20/20 通过；8 个 workflow 均可解析 |
| 插件 build、生成文件 `--check` | 通过 |
| 桌面 build | 通过，保留既有警告 |
| lint、`git diff --check` | 通过，lint 保留既有警告 |
| 最终冻结代码的标准 mock smoke | 58/58 通过；真实 API 功能开关验证通过 |

GitHub 首轮 Windows 单元分片发现 Agent 委派测试的清理顺序问题：22 项业务断言
完成后，清理 hook 在关闭 SQLite 前删除临时目录，Windows 返回 `EBUSY`。
现将初始和重建的 service 统一登记，依次 dispose、关闭数据库、删除目录，
初始化失败时亦会清理；没有修改产品源码、断言或跳过测试。修复后定向 22/22
与完整插件 7,862 通过、6 跳过、0 失败，lint 和生成文件检查通过；Windows
及其余平台的最终 CI 结果以 PR #5 最新提交检查为准。

冷 Agent 保存回归先用公开 Context/AgentRegistry/SessionQuery 复现真实的 `header` 异常，
再验证保存和 Keep fix 返回的修订与落盘一致，Undo 可用；同步/异步库通知失败不再让
已保存结果误报失败。4 个新增回归独立复核通过，相关服务/学习合跑 41/41。

覆盖新增的并发旧令牌请求、非当前会话身份、隐私/作用域变化、功能关闭、未知副作用、
不完整 correction 配对、PTC 祖先配对、同回合学习、嵌套条件保存、模板并发修改、
撤销期限、旧请求取消、首轮运行卡和选中模板刷新历史。

最后的真实 API 检查确认关闭功能后预览/运行被拒绝，列表/状态仍可读，普通聊天正常完成，
重新开启后恢复门禁。最终追加的标准 smoke 使用已安装 alpha.3 的公开 `dsh` CLI，
58/58 通过，最终审批兼容版的 3109/8809 端口已释放。默认源码 checkout 仍为 alpha.2，初次启动失败；
没有修改 DSH 或标准 smoke 脚本。所有本轮启动的 bench 进程组已停止，3100/8800 端口亦已释放；
开发桌面已按用户要求重启，后端加载本轮实现；独立原生验收桌面使用隔离数据。

浏览器新增测试使用真实共享 React 组件及 API 契约替身，覆盖 Bot/Agent、360/1100px、
浅色/深色、折叠卡、预览后才写回、无横向溢出与 Undo；它不替代下面的真实后端验证。

## 真实 Harness 执行

可复现命令，在 `ds-bot/` 运行：

```sh
node --import ./test/harness-resolve.mjs dev/workflow-loop-check.mjs /tmp/momo-workflow-loop-report.json
```

使用公开 `@deepseek-ai/dsh` 0.2.3-alpha.3 的 AgentLoop、Agent、命令、工具、
SessionQuery、文件服务与审批，加上 MoMo 生产调度/协作代码和隔离 SQLite。
模型为无密钥的脚本适配器；实际工具派发没有替换为 executor doubles。

- 42 次模型请求、12 次真实审批、8 个运行全部 `done`；没有运行时警告。
- 独立 Agent 和 Bot 均完成发现 → read → run → AI handback → 单次 resume → 实际文件写入。
- 实际 `workflow_edit` 修改及 Undo；公开 `/workflow` 命令通过真实注册表执行。
- 生产 `delegate_work` 生成 W1，真实 peer Agent 接收并回答，回执驱动固定动作自动继续。
- 同回合失败 read → 实际 write 修正 → verified retry → 完整成功回合 → 公开 SessionQuery
  提取 `required.txt` → Keep fix → 删除测试文件 → 新运行重新创建并成功完成。
  修正证据为第 4 回合、序号区间 102..114，学习后 revision 2。
- 实际 missing_case → 同回合 write → resume → 成功结束 → 提取 `new-path.txt` → Add path →
  删除测试结果 → 新运行选择该分支并重新写出精确内容。
  修正证据为第 6 回合、序号区间 162..174，学习后 revision 2。

保存报错修复后的最终汇总为 `/tmp/momo-acceptance-final-checks-dec3.json`，闭环结果为
`/tmp/momo-acceptance-final-loop-dec3.json`。模型仍为无密钥脚本适配器；
本节不等同于下节通过开发桌面发出的真实模型请求。临时 Context/数据由脚本 finally 清理。

## 已配置真实模型的开发桌面验收

2026-12-03 通过当前开发桌面操作隔离验收会话，使用已配置的 `gpt-6.1-sol`；
测试产物仅写入临时 acceptance 目录，没有导出认证配置或会话数据库。

- Bot：保存、读取调用、真实团队委派及回执续跑、聊天编辑和撤销、修复预览保存与重放/撤销、
  缺失分支的真实执行、预览保存、重放和撤销均已完成。完成后模板 hash 回到预测试值。
- Bot 暂停恢复：同一 run 重启后仍要求核实；明确核实后只重试失败读取并执行剩余动作，
  已完成的文件、判断和同伴步骤没有重跑，最终输出 `BOT-FIXED-OK`。
- Agent：保存、读取调用和聊天编辑/撤销已完成。真实修复学习补测发现冷会话通知异常；
  保存其实已落盘，UI 误报失败。修复并重启后重新走完整流程：revision 6 的失败读取
  经实际写入修正后成功，UI Keep fix 到 revision 7，再删除测试文件并让模板自行重建；
  读回 `QA-SETUP` 与 `FIXED-OK`，UI Undo 成功，模板 hash 恢复
  `715b45a14bfa3c882d04ff10636efba5fb5f9a83cc99b3d18f23a24fad25d4ee`。
- Agent 新分支：先显式添加空 `local` case（revision 9），真实运行暂停于 missing_case，
  当前模型写入并读取 `agent-new-path.txt` 后续跑完成。UI Preview new path 展示真实 write/read，
  Save new path 到 revision 10；删除临时产物后重放，模板自行重新写出 `AGENT-PATH-OK`。
  UI Undo 成功，read 确认 revision 11 恢复空 case hash
  `f79d2213e9f9ea2db61ef881311aa09edf509f098bddd0349debbcd6f531a55f`。
  再用最新修订/hash 删除测试 `local` case，read 确认 revision 12 恢复上述基线 hash。
  独立读取精确临时产物核实内容与 `AGENT-PATH-OK` 完全一致。
- 普通聊天：Bot 和 Agent 均返回 `QA-CHAT-OK`，没有发起工作流运行。Agent 最后一次
  清理后的纯聊天仅回答工作流概念，没有调用工具或新增工作流运行。
- Agent 协作：12 月 3 日基线尚未接入，用户随后要求本轮补齐。12 月 4 日新增实现已通过
  真实模型 `gpt-6.1-sol` 委派 Workflow QA Peer 1203，W6 在原始 Agent 会话自动返回
  `QA-PEER-OK`；该 peer 的固定测试角色直接作答，追问流程另用 Chief 验收。
  没有用 spawn 或子代理代替团队委派。
- Agent 真实追问：Chief 的 W7 询问准确验收标记，Agent 等待用户；在协作卡填写
  `AGENT-UI-ASK-OK` 并点击回复后，Chief 继续完成，原 Agent 自动收到准确回执。
- Agent 真实取消：W8 停在 Chief 的追问，协作卡取消后任务进入 cancelled，原 Agent
  收到 `Cancelled by the originating Agent.`，没有自动回复、恢复或后续委派。
- Agent 跨会话：同工作区新建第二会话，未出现 W6/W7/W8；纯聊天返回
  `AGENT-SECOND-CHAT-OK`，没有工具、委派或工作流。W9 单次真实委派也返回
  `AGENT-WORKFLOW-TEAM-OK`，重复网络重试没有重复创建工作。
- Agent 工作流团队回放：以 revision 12 基线显式添加独立 `team-qa-1204` case，
  revision 13 中实际委派 Chief 得 W10。原 Agent 收到真实回执后自动继续工作流，
  固定文件步骤写出 `## Chief\nAGENT-WORKFLOW-REPLAY-OK\n`，模型实际读取后独立核对
  临时文件一致。UI Undo 成功，read 确认 revision 14 恢复基线 hash，测试分支已移除。
- Agent 跨重启：W11 真实追问等待期间停止开发桌面，Host 从 11105 换为 75754；
  重新进入同一 Agent 会话仍显示原 W11 及原问题，未重派任务。在卡内回复
  `AGENT-RESTART-OK` 后 Chief 完成，原 Agent 自动收到准确回执，未形成确认委派循环。
- 正式辅助程序权限已获允许；截图、坐标操作和跨重启恢复按下节独立验收。

真实模型服务偶发 TLS `ECONNRESET`；应用自动重试后完成，未把网络重试当成工作流动作重放。

## 真实 macOS 电脑回放

```sh
node --import ./test/harness-resolve.mjs dev/workflow-native-check.mjs
```

使用已发布的 `@deepseek-ai/dsh-cua-macos`，创建并最终关闭临时 AppKit 测试应用。
真实 Agent/session/工具管道中的 click、type_text、press_key、scroll 和 invoke 录制、
参数化并重新派发成功；从真实辅助功能树读回 `Hello fixture` 与 `Previewed`。
没有选择或操作用户已有的应用；没有请求或更改 macOS 权限。

前一轮公开包默认辅助程序检测为 Accessibility=true、ScreenRecording=false、sessionLocked=false；
这不能代表 MoMo 签名辅助程序已获授权。
因此原生验证覆盖辅助功能目标和相对窗口操作；当时绝对截图坐标和 driver 截图几何仅有
自动化回归证据，不能作为最终签名辅助程序的原生截图验收。MoMo 正式签名辅助程序的升级授权
连续性、Windows/Linux 的原生场景也没有被这次临时应用验证替代。

最终签名隔离包已实际启动。用户手动允许辅助功能，并本人输入系统密码；通过正常系统设置界面添加准确的 MoMo Computer Use 辅助程序后，屏幕录制已允许。真实工具 status 确认两项权限均为 true，helper 路径与预期签名程序完全一致。没有修改 TCC 数据库或绕过 HostAuthorization。

后续验收使用 `/tmp/momo-native-final-acceptance-kit/` 内的临时公开插件、固定 AppKit fixture 和 localhost 无密钥模型，只操作两个计数按钮和普通测试文本框。它与前节真实模型请求分别记录。插件通过当前 Bot 的公开 `tools.execute` 管线执行；输入失败后先核对独立计数器，禁止盲重试。

真实截图已成功，并发现首个坐标点击被系统 Dock 的全屏 CG 窗口记录误判为遮挡，计数器一直保持零。生产修复仅对身份完全核实的系统 Dock 记录增加实际 AX 命中校验；仍要求目标 PID、唯一所选窗口和最新前台/几何匹配，第三方浮窗、真实 Dock 遮挡及未知目标继续拒绝。该修复后的实际截图路径保留旧 helper 身份与授权。早期测试中的前台不满足被 helper 拒绝，输入前独立计数器仍为零；隔离测试随后在审批界面收尾并真实空闲后唯一激活固定 fixture，连续两次独立 NSWorkspace 观测确认真实前台。后续仍被拒绝的窗口级原因单独追踪如下，没有将其继续归为应用失焦。

默认 application-directed `postToPid` 鼠标点击虽返回 dispatched，但该 AppKit fixture 没有响应；这条默认路径不计为通过。最终原生验收显式选择公开 `useSystemInput:true` 系统鼠标模式，普通键入使用公开 `typeText`。生产工作流严格保留显式 true/false，仅支持本机 CUA click/press_key 的对应字段，未设置不补默认。生产电脑权限分类同步把全部六种公开显式系统输入方法归为 foreground，继续检查用户空闲、前台互斥、权限档位和实际应用授权，不会在失败后自动激活或切换模式。

原生验收还发现两处独立兼容问题。当前公开 CUA 使用 `cua-system-input` 审批 ID，
Bot 原先仅识别旧 `cua-mouse-control`，导致系统鼠标请求等待不可见的 Harness 卡并超时。
现已同时识别两种公开 ID，仍按原电脑权限档位响应原问题的 approve/reject 标签；
其他身份和未知问题保持交给原审批器。该修复已纳入最终插件全套及 58/58 smoke。

随后 macOS 的 Window sharing 控件以同 PID 的独立 CG surface 出现在主窗口前。
独立 CG 记录显示控件窗口 6140（126,583,66,20、alpha=1）排在主窗口 6024 前，
而 AX 中只有主窗口和它的共享按钮。20 ms 主线程 NSWorkspace 采样在四阶段诊断期间
全部为 fixture PID 22820，计数器仍为零。这是窗口级前台判断误拒绝，不是已观察到的应用失焦；
采样不能排除间隔中的瞬时变化。修复要求严格 AXFocusedWindow 唯一映射、真实前台 PID、
最新窗口身份/几何和全局点击遮挡检查。6140/6024 场景先在旧逻辑失败，再在修复后通过；
同 bounds 不同标题、错误 PID/role、歧义、窗口集合/几何变化、真实装饰区覆盖和等待竞态均有拒绝回归。
四个原生文件已冻结并通过独立审阅，最终实机结果如下。

最终签名 helper 的 executable SHA256 为
`8516bdf110574eca0d9130d7d831095d157eceae55d1a356219542a9ea392b67`，
CDHash 为 `f5dc2902897992f753e3444c7aa3313671971854`；bundle ID
`io.github.onewhitepaper.momocomputeruse` 与 Team `7H3BA9HTRK` 保持不变。
实际缓存版本 `a02cf97a5250770d6f5c9aa09b9d9393960f07afe1441101e9e055c51398a588`
通过 strict 校验，与正常打包的 helper 字节一致。更新后两权限与精确路径匹配均为 true。

2026-12-04 06:11（Asia/Shanghai），kit13 原生验收通过：1280×904 截图对应
640×452 窗口，点 (340,610) 对应原生点 (170,305)，独立计数确认 Alpha 仅增加 1、
Beta 不变，普通文本框精确读回 `MoMo native acceptance`。此前系统通知中心抢占前台时，
保护正确拒绝；用户手动处理系统弹窗后才继续，没有绕过受限系统应用。

连续录制准备曾在一次 Alpha 成功后被真实 user-active 门拒绝，独立计数为 2/0。
该次部分执行已归档，未当作通过或盲重试。桌面每 2 秒采样真实系统 idle，保护门要求 3 秒；
系统注入也可能影响系统 idle。后续临时验收准备在每个已独立读验的录制点击后真实等待
6 秒，不改生产执行器、不伪造 idle、不授予 allow-foreground、不自动重试。
生产回放遇到真实用户活动仍会停止，需要空闲或用户明确继续。

06:19，kit14 从明确的 2/0 基线开始：实际录制后为 3/1，生产 schema/store 保存并重放
Alpha 后暂停为 4/1；两次准备等待各实测 6001 ms。06:20 在同一 Host 33267 显式继续，
原 run `5008f402-151d-492e-ad3b-0ed8ea06b067` 完成，计数 4/1→4/2，Alpha 未重做。
fixture PID 始终为 22820，文本未变；该原生测试使用本地无密钥模型与脚本调度，
生产 service/store/computer executor 和签名 provider 实际执行，不冒充真实模型请求。

06:23，kit15 先通过真实 run-status 和同进程恢复收据核实上一 run 已完成，
再从明确的 4/2 基线准备第二次测试；录制后 5/3，重放 Alpha 后暂停为 6/3。
仅重启隔离签名桌面，Host 33267→43102，原 fixture 22820 不重启；重启后仍为
6/3、revision 31，没有自动回放。06:24 在原会话明确 `resume-restarted` 并重新批准
本次应用访问后，run `512d63b4-46cb-4608-9117-a54c06ad4fe6` 完成，
6/3→6/4、revision 32，Alpha 未重做。真实截图、坐标输入、普通文本键入、同进程及
跨进程暂停恢复至此均通过；两项系统权限和签名 helper 精确匹配仍为 true。
成功报告分别为 kit13 `native-result.json`、kit14 `same-process-resume-result.json`
与 kit15 `cross-process-resume-result.json`；历史拒绝/部分执行独立归档，未删除失败证据。

验收结束后，通过隔离桌面的正常插件页面确认移除 `momo-native-acceptance-local`，
页面只保留核心 MoMo 插件。隔离 GUI/Host、原 fixture、本地 mock 模型和该测试目录下的
helper 进程均已停止；报告和签名证据保留。开发桌面随后正常重启，加载最终实现。

另有生产 store/service 的跨进程暂停恢复验收：两个进程共享隔离库，重启后保持暂停，
已完成测试文件 hash/mtime 不变，显式继续后只执行剩余写入。执行器和捕获为合成实现；
这项验证不替代正式辅助程序上的真实恢复。

已完成动作数持久化，超时/异常/检查失败不再抹掉进度。外部动作成功与落盘之间仍可能
发生崩溃，恢复时必须核实；不会声称可以原子撤销操作系统副作用。
键盘必须有普通文本框与可验证焦点，目标/截图/缩放不可靠时明确停止或降为手动。

## 保留的产品边界

- 云电脑、LocalVM/VPS 和 Composio 专有账号桥需要自己的真实 provider/基础设施；
  本轮没有搬用上游私有宿主、云 token 或原生进程执行器。
- 保存目录按 Bot/工作区归属和显式共享工作，不将模板自动发布成全局技能。
  外接 CLI、群组、后台任务、归档及子会话保持原有资格边界。
- Undo 是运行内的有界单次令牌，最长 24 小时，重启后失效；后续修改使旧令牌冲突。
  工作流运行/暂停状态使用自己的持久化记录，不能把 Undo 当作外部动作回滚。
- 模型遵守当前请求的运行说明与工具权限；自然语言意图判断仍可能出错。
  密码、危险词或坐标的检查是边界措施，不能保证识别所有不可逆操作。

来源映射和版权见根目录/插件 `NOTICE` 与
`ds-bot/src/shared/workflows/upstream.json`。开发桌面已按用户要求重启。新增冷 Agent 保存修复已同步到开发插件副本并重新加载；
12 月 4 日最新签名隔离包已包含冻结的原生修复；工作流系统输入适配由临时公开插件载入最终生产源码快照验收。本机使用 Developer ID 签名验收，
未请求公证或分发安装包。整体和 helper 的 strict 签名校验通过，helper 的 bundle ID、Team
及 designated requirement 与升级前一致。更新后实际 status 仍为 Accessibility=true、
ScreenRecording=true，helper 路径精确匹配最终签名包缓存。

## 提交合并门禁与回退基线

用户于 2026-12-04 明确要求：无需发布版本或安装包，全部实现和验收通过后提交、推送并直接合并用户仓库 main。该指令覆盖本轮原先先合入 dev 的计划；完成前不提前合并，不向第三方上游推送。

回退基线为 `ced656ad2e0bac5793f5a030b323f57880c64b6f`。用户远程 `ds-mono-bot` 对应 `OneWhitepaper/ds-mono-bot`；`origin` 为第三方上游。协作数据库由 schema 5 升到 6，升级前会创建并校验一致性快照。回退已迁移实例时先停止 Host，再按 Agent 委派设计恢复 schema 5 快照；旧代码不会强行读取 schema 6。

自动发布已改为显式 opt-in：`MOMO_AUTO_PUBLISH` 未配置时，main 合并仍执行 Test/Package，
不会自动发布 Docker 或 Nightly；现有手动 Release 流程保留。本次不创建版本、tag 或 Release。

GitHub 的公开仓库 `pull_request_target` 默认策略最初阻止该事件启动；
先通过仓库既有的 `milestone: edited` 入口执行同一可信 main 合并校验器，
读取开放 PR 的实际 head 并由 Actions 写入真实 `PR merge guard` 状态。
首轮真实门禁 run 为 `47220080639`，没有伪造状态或绕过校验。
随后用户明确允许两项精确 Actions 策略，已分别启用并通过独立 GET 核实：
`pr-merge-guard.yml`（策略 22008）和 `pr-triage-labels.yml`（策略 22009），
各自仅允许原有事件和 `OneWhitepaper`（User 330899917）触发；其他工作流保持原有策略。
这两个流程由其他账号或 Bot 触发时仍会被拒绝，增加协作者后需显式调整允许名单。
后续提交须对最新 head 再次检查，旧提交的通过结果不代替新提交。
