# MoMo 本地工作流完善方案

> 2026-12-09。本地工作流实现完成，自动回归与 macOS Electron 创建、运行、重启持久化验证通过。Windows/Linux 原生验证以及真实模型服务、跨应用操作的原生验收仍待补充，详见第 15 节。
> 实施采用 `superpowers:subagent-driven-development`，每项交付按对应测试与独立审查核对。

## 1. 目标和本期范围

让用户在当前电脑上完成“描述重复任务 → 预览确认 → 保存 → 再次调用 → 查看进度 → 暂停或处理中断 → 修改后复用”的完整流程。已有的步骤式工作流继续承担动作捕获、参数、条件、Bot 协作和电脑录制回放。新增脚本工作流承担循环、批量、并行和程序化异常处理，两种工作流共用现有工作流库、会话权限和结果界面。

本期执行环境为本机。模型继续使用用户当前配置的模型通道，编排、状态保存和本地工具调用由 MoMo 负责。云电脑、VPS、远程执行服务和上游 `vm.job` 放在后续阶段。已有网络搜索、模型 API、用户启用的 MCP 仍按各自现有设置工作。

支持当前由 DSH 驱动的 Bot 主会话、Bot 独立会话和顶层 MoMo Agent 会话。外接 Agent CLI 的工具与上下文属于另一条执行链，继续按已有能力检测显示准确可用状态。群聊、后台任务会话、旧分段和子会话沿用现有工作流范围规则。本机后台任务表示当前合格会话发起后在本机任务服务中运行，不能据此扩大可发起工作流的会话类型。

## 2. 审查基线和证据

### 2.1 当前开发代码

- 方案审查时的实际桌面开发工作树为 `<desktop-worktree>/ds-MoMo-bot`，分支为 `feat/image-generation`，HEAD 为 `e0a524e9b`。实现沿用这一桌面基线，当前分支为 `feat/local-workflows`。
- 审查包含该工作树当前未提交改动。账户、模型、图片、侧栏和最近的 Agent 回执修复均属于现有开发进度，后续实现须以开始实施时的实际工作树重新确认基线。
- MoMo 插件和桌面版本均为 `0.4.7`，固定 DSH 为 `0.2.3-alpha.4`。
- 上游原移植基线为 OpenMausBot `0.1.187 / 238f2c67`，后续已有 `0.1.192 / f146eefb` 的完整闭环补充。来源清单包含 37 条映射，指向 28 个本地生产文件，并映射到 13 个本地测试文件。

来源见 [上游映射](../../ds-bot/src/shared/workflows/upstream.json)、[来源声明](../../NOTICE)、[既有关系审查](2026-12-03-workflow-boundary-review.md)、[既有闭环](2026-12-03-workflow-closed-loop.md) 和 [活动卡归属修复](2026-12-04-workflow-activity-placement.md)。

### 2.2 本次上游基线

本次固定 OpenMausBot `943763575e33edc35af9903a6bded672e38543c3`，版本 `0.1.199`，提交时间为北京时间 2026-12-09 02:09:42。相较此前审查的 `0d0b1c1e5d72faf45350fdca12e39210e0f81d3a`，三个工作流功能目录的文件一致，外部接入仍按新基线核查。

上游核心审查范围包括 `shared/skill-burger/`、`server/skill-burger/` 和 `src/components/skill-burger/` 的生产代码、关键回归测试，并跟进 `skills/script-burgers/SKILL.md`、模型工具、技能审批与侧文件、运行历史、权限、导入导出及各类执行器。关联文件与本地对应关系列于第 12 节。

上游审查使用[固定提交快照](https://github.com/milind-soni/OpenMausBot/tree/943763575e33edc35af9903a6bded672e38543c3)。本地参考的是已锁定依赖的公开文档与导出契约，实施代码使用包的公开入口。

| 审查结论 | 固定来源 |
| --- | --- |
| JS 脚本定义、完整内容确认、按名调用 | 上游 `skills/script-burgers/SKILL.md`、`server/skill-burger/script/skill.ts`、`server/skills.ts`、`server/index.ts` 的 skill_manage 路由 |
| 脚本 effect、等待、快照、journal replay | 上游 `server/skill-burger/script/{run,burger,state}.ts` 及 `script/README.md` |
| 固定步骤协作、回执、分支与续跑 | 上游 `server/skill-burger/{runner,delegate-step,turn-host,runs}.ts` |
| 本地脚本侧文件的导出与摘要校验 | 上游 `server/{share,skill-side-files}.ts`、`server/share-skill-files.test.ts` |
| 脚本卡片依赖步骤定义文件 | 上游 `src/components/skill-burger/SkillBurgerSlot.tsx`、`src/lib/skill-burger.ts` |
| 解释器依赖及限制 | 上游 `package.json`、`pnpm-lock.yaml`，npm `psychoscript@0.12.0` 的 package.json、README 和 LICENSE |
| DSH 公开脚本服务没有持久续跑 | 固定 `@deepseek-ai/dsh-workflow` 的 README“Known Limitations and Deferred Work” |
| 本机任务与 shell 后台返回 | 固定 `@deepseek-ai/dsh-jobs`、`dsh-jobs-local`、`dsh-tool-bash`、`dsh-tool-pwsh` 的 README 和导出类型 |

本次审查范围限定于本模块及其关联入口，未将上游整个应用的全部功能视为已审查。

### 2.3 本次已运行的基线检查

| 检查 | 本次结果 |
| --- | --- |
| 工作流、任务及 Agent 团队相关后端测试 | 475 通过，0 失败，0 跳过 |
| 桌面会话、回执、输入区与任务相关测试 | 92 通过，0 失败，0 跳过 |
| `dev/workflow-loop-check.mjs` | 7 条真实 DSH AgentLoop 场景通过，使用隔离目录和 mock 模型 |
| AgentLoop 内容 | 发现与运行、模型判断回交、公开 `/workflow`、Bot 运行、实际修复写回、新分支学习、真实委派回执续跑 |

AgentLoop 检查产生 42 次 mock 模型调用、12 次测试工具审批，警告为 0。上述结果证明现有步骤式基线。新增脚本运行器、脚本恢复和跨平台本机后台任务仍属于后续实施验收。

本机证据位于 `/private/tmp/momo-local-workflow-plan-host-tests.log`、`/private/tmp/momo-local-workflow-plan-app-tests.log`、`/private/tmp/momo-local-workflow-plan-loop.json`。所有执行使用临时目录，测试进程已经结束。

## 3. 当前能力和已确认缺口

| 能力 | 当前代码事实 | 本期处理 |
| --- | --- | --- |
| 实际动作生成草稿 | 最新完整成功回合、有效工具树、点击后预览 | 继续复用 |
| 参数、引用和分支 | 有固定格式、依赖校验、条件、AI 判断和结果检查 | 继续复用原内核 |
| Bot 团队协作 | 真实 `delegate_work`、持久化 work、回执和续跑 | 保留完整回归 |
| 本机电脑动作 | 有公开 DSH 录制证据、目标重定位和逐动作检查点 | 继续按当前 provider 能力运行 |
| 修复、新分支与 Undo | 步骤式已有真实来源提取和写回 | 保留步骤式语义，为脚本采用源码修订流程 |
| 库、历史、聊天工具 | 已有 list/read/run/edit、`/workflow` 和两个前端入口 | 扩展为两种定义共同使用 |
| 脚本工作流 | 当前定义要求非空 `steps`，没有脚本解释器与持久状态 | 新增本地脚本定义和运行器 |
| 首次自然语言创建 | 空库时 `chat-tools.js` 会卸载全部工作流工具 | 创建工具须独立于“已有模板非空”条件 |
| 草稿来源 | 当前 preview 从真实已完成回合捕获 | 为自然语言生成增加独立来源标记和确认流程 |
| 本机后台任务 | 有公开 `ctx.jobs` 的查询、输出和取消，工作流 shell 只接前台结果 | 增加显式本机任务适配和运行关联 |
| 跨重启脚本恢复 | 现有步骤式有检查点，DSH 原生脚本服务没有 journal/resume | 新增脚本执行记录和恢复协议 |
| Windows shell | desktop preset 提供 `pwsh`，工作流执行器调用 `bash` | 新脚本按实际 shell 能力选择。既有 Bash 模板准确报告可用性 |
| 同一工作区共享 | 当前以 owner 和显式 shared 判断可见性，workspace ID 主要用于界面刷新 | 文案与真实归属一致，维持显式共享 |
| 版本历史 | 当前提供运行历史及有限期 Undo | 延续现有语义，运行固定源码修订，避免引入无关版本管理产品 |

证据见 [当前上下文](../../ds-bot/src/host/workflows/context.js)、[服务](../../ds-bot/src/host/workflows/service.js)、[执行器](../../ds-bot/src/host/workflows/replay.js)、[聊天工具](../../ds-bot/src/host/workflows/chat-tools.js)、[本机任务](../../ds-bot/src/host/jobs.js) 和 [模板编辑器](../../ds-bot/src/client/workflows/editor.js)。

## 4. 技术路线

### 4.1 复用边界

保留现有 `core/runner.js` 和步骤式数据。脚本解释器主选上游正在使用的 `psychoscript@0.12.0`，经本项目的 Node、Electron 和打包验证后固定版本。该包为 MIT，声明 Node 24 或更高版本，运行依赖为 `acorn@8.16.0`，可选 peer 为 `effect`。已检查的包内容为 JavaScript、类型和 JSON 文件。依赖验收同时覆盖系统 Node 加载、Electron 宿主和真实构建产物。

DSH 的公开 `workflowEngine` 已在本项目 preset 中加载，适合编排子代理，但当前固定版本文档明确没有 journaling/resume。直接把它接入保存模板不足以兑现脚本暂停和重启恢复。此次通过插件自己的纯脚本解释器维护编排状态，所有外部动作仍交由当前 Agent 的公开 `tools.execute`，使用原有 DSH 权限、沙箱、模型和连接器。既有 DSH `workflow` 工具保留其原用途。

解释器由本地 worker 承载。主线程持有 Agent、会话、审批、工具与存储，worker 只获得 JSON 输入和受控操作桥接。脚本自身可见的环境限制在解释器 API 内。worker 退出、超时或取消后，父线程终止派发并处理仍在执行的工具结果。

依赖验证失败时，保留步骤式工作流可用状态，准确标出脚本能力未就绪。修复构建或公开依赖问题后重跑验收。实现不能借此改动 Harness 或切换成宿主直接执行任意脚本。

### 4.2 统一数据与界面

两种定义共用现有工作流服务及模板 ID、title、revision、source、shared、active/deleted、run history 和 owner 检查。现有 `rt.home/workflows/items`、`runs` 保留步骤式记录。新脚本记录存到同一工作流根目录的带版本目录。新服务合并投影为一个工作流库，旧版本只读取其原来认识的目录。脚本从普通技能体系借鉴自然语言创建和精确内容确认。

这样可以保持 Bot 与顶层 Agent 一致的入口。当前 `save_capability` 采用另一套创建者、Main Bot 和技能分配规则，普通 Agent 也不能直接使用团队共享能力，因此脚本模板应由工作流服务管理。

### 4.3 本地支持矩阵

| 操作 | 步骤式 | 脚本式本期 |
| --- | --- | --- |
| 文件写入、当前已支持的读取/编辑/搜索 | 现有执行器 | 通过 `step.file` 和受控 `step.app` 调用同一执行器 |
| 本机 shell | 保留模板的实际方言 | `step.shell` 显式方言并检查当前工具可用性 |
| MCP 与已有连接器 | 当前账号和工具可用时执行 | `step.app` 复用连接器解析和权限 |
| 浏览器导航 | 当前 `browser_open` | `step.browser` 复用相同入口 |
| AI 判断、分支选择 | 当前模型回交 | `ask.ai`、`ask.decide` 回交当前模型 |
| 批量、循环、并行、try/catch | 原固定步骤范围 | 解释器提供，并受资源与恢复约束 |
| Bot 委派、复查、录制电脑动作 | 现有完整链路 | 保留步骤式入口。模型判断阶段调用既有团队工具时，核验真实回执后再继续脚本 |
| 本机长任务 | 增加可观察的任务关联 | 使用本项目新定义的 `local.job`，与上游 `vm.job` 分别校验 |

上游脚本只直接暴露四种 `step`、两种 `ask` 和 `vm.job`。其脚本没有专用团队协作或电脑录制 helper。本期保持上述可核实能力边界。脚本库与步骤式库统一，不以脚本类型替换现有已工作的协作和电脑流程。

上游自动捕获生成的是步骤定义，脚本通过用户提出重复任务后生成。浏览器工作流确定性动作当前为打开 URL，更复杂的浏览器动作由模型处理，原生电脑录制使用另外的真实动作日志。上游脚本发送步骤事件，但现有 Burger 卡仍依赖步骤定义文件。本方案为脚本接入 MoMo 运行卡是新增的产品适配。

## 5. 数据兼容、草稿和确认

### 5.1 定义格式

保留旧存储记录 `version: 1` 以及既有步骤定义的原始形状。新增脚本存储记录使用 `version: 2`，其定义对象标记 `kind: "script"`。所有旧记录缺少该标记时按步骤式处理。原 `workflowSchema` 继续服务步骤内核，在服务入口增加联合校验。

拟定脚本定义如下，名称表示待实现的契约。

```ts
type ScriptDefinition = {
  version: 1
  kind: 'script'
  summary: string
  args: Record<string, { label?: string; default?: unknown }>
  source: string
  runtime: { name: 'psychoscript'; version: '0.12.0' }
}
```

runtime 信息由服务端填写。模板源码摘要、参数定义摘要、确认人和确认修订同记录保存。一次运行固定其源码、参数、runtime 构建版本、host API 版本、owner、session 和真实目录 scope。编辑模板后，新运行采用新修订，已存在的运行继续使用原来固定的程序。

脚本 run 记录额外保存 `kind: "script"`、`stateVersion: 1`、`runtimeBuild`、`hostApiVersion`、`journalVersion`、`generation`、`checkpointRef`、`activeMs`、`replayMs` 与已用调用数。当前 `availability`、`itemView`、`runView`、`recover`、`toState`、learning 投影和 edit/save 路由均直接或间接读取固定步骤，必须先按定义和状态版本分派，再读取专用字段。合并 catalog 在两类目录之间校验 ID 唯一性，128 个模板、96 个运行的现有限额合并计算。

新版步骤式和脚本式写入共同经过库级排他准入，在同一次可恢复事务中完成跨目录 ID 检查、计数、可清理记录选择与新记录提交。现有 `store.write()` 的独立淘汰逻辑也接入这一层，防止两类并发创建各自通过限额检查。容量已满且全部记录受保护时返回明确容量提示。旧版本仍只管理原目录及其原有限额，降级验收单独记录这一边界。

`source` 限 32 KiB，沿用上游脚本大小边界。模板总记录沿用当前 256 KiB 定义限制。普通列表只发送摘要，读取详情时才发送源码。共享、删除、恢复和改名继续使用当前修订检查。

### 5.2 两种草稿来源

- `provenance.kind: captured-turn` 使用当前服务端捕获的真实成功动作和原始回合证据。
- `provenance.kind: generated-script` 由模型根据当前用户任务生成，明确显示为待确认方案，保存其用户请求与提议来源。

既有 `item.source.kind` 仍表示 Bot 或 Agent 身份。脚本源码位于 `item.workflow.source`，提议来源单独保存在 `item.provenance`，这些字段的含义分别保持明确。

新增 `propose_workflow` 模型入口，返回 draft ID、校验信息与待确认状态。它在工作流启用且会话合格时可发现，包括空库。现有 list/read/run 工具继续随可见模板刷新。提议仅写入临时草稿，保存由真实本地 UI 确认提交。

脚本保存和修改的确认绑定当前 session、owner、scope、draft ID、源码与参数摘要，以及预期 revision。参数或代码发生变化后重新显示待确认内容。模型自述授权不替代 UI 事件，安装依赖和扩大权限继续使用原有专门流程。既有本地 UI 保存动作已经是用户确认，沿用一次确认交互。

草稿沿用当前 20 分钟有效期和内存生命周期。草稿过期或应用重启后显示重新生成/预览入口。当前 24 小时、内存式 Undo 保持明示，模板修订校验防止覆盖后续修改。

## 6. 运行状态、记录和恢复

### 6.1 状态一致性

共用既有 `running`、`waiting`、`needs_verification`、`done`、`failed`、`cancelled`。`waiting` 通过原因区分模型判断、分支、团队回执和本机后台任务。UI 状态是服务端记录的投影，切页面不会创建第二个执行实例。

每个运行只有一个活动驱动者。服务内以运行 ID 串行提交状态，并使用跨进程排他租约及提交 generation 防止两个进程接管同一恢复点。重新接管前核对原进程与启动实例的存活情况。无法证明旧驱动已结束时保持等待核实。旧 worker、旧回执和旧恢复请求不能写入新 generation。

### 6.2 记录和文件原子性

现有 run JSON 上限为 1 MiB，上游脚本快照上限为 4 MiB。将快照直接塞进旧 run 字段会导致正常运行在保存时失败。本期新增每个脚本 run 的附件目录，新脚本 `record.json` 保存摘要及已提交检查点指针。

```text
workflows/
  items/<workflow-id>.json
  runs/<run-id>.json
  script-items/<workflow-id>.json
  script-runs/<run-id>/
    record.json
    checkpoints/<generation>/manifest.json
    checkpoints/<generation>/snapshot.bin
    journal/<entry-id>.json
    journal/head.json
```

所有文件在插件自身目录内创建，目录权限 0700、文件权限 0600。脚本的 `record.json` 维持 1 MiB 元数据上限。先写临时附件并校验，再原子提交 manifest，最后更新 run record 的 generation 指针。manifest 包含 journal 高水位、记录数、源码/参数/runtime 摘要与附件摘要。检查点提交失败时选择上一完整检查点，并核验此后已经提交的 journal 尾部。附件清理仅处理未被记录引用的旧代。暂停记录的保留期跟随运行记录，短期恢复令牌可以在当前合法会话重新签发。

运行状态与资源清理资格分别持久化。取消先保存 `cancelled` 和 `cleanupPending`，待活动驱动、在途工具和 job 全部结束且最终事实已提交后，再标记可清理。终态淘汰、手动删除和附件回收都检查这一资格，保留迟到结果仍需写入的 journal 和附件。仍有未知结果时继续保护相关证据，核实完成后再回收。活动和等待记录沿用已有保护。

新的脚本存储提交分别对 journal、附件、manifest 和 run record 执行文件 fsync，并在平台支持时同步各自父目录，逐一测试文件系统原子替换行为。应用崩溃与机器突然断电分别列入验收。平台不能提供的持久性保证须记录为明确限制。附件路径只由受校验的 UUID 和 generation 生成，读写检查符号链接、文件种类、长度和允许根目录。

恢复包需要完整性校验，绑定原始程序、参数、身份、runtime 与 journal。参考上游本地签名封装，使用插件自身生成的完整性密钥和受限文件权限。它用于发现损坏和意外修改，同一操作系统用户对全部存储的写入能力属于相同信任域。密钥、源码中的敏感内容及运行快照均不进入日志、遥测或代码仓库。调用前输入和工具返回使用现有 `workflowData`/脱敏校验，VM 只接收被允许保存的值。

签名覆盖规范化 manifest、run ID、generation、定义与参数摘要、snapshot 及检查点 journal 高水位对应的摘要，防止混装不同运行或不同代文件。journal 每条记录另含序号、前项摘要与完整性认证，`head.json` 以原子方式提交已持久化的尾部序号和认证摘要。工具结果在记录及 head 均提交后才交给 worker，因此检查点之后的完成事实也有独立提交边界。

恢复时同时核验检查点与 head 所指的连续 journal。回退 VM 检查点后仍消费其后的已提交调用、结果和完成顺序。缺口、认证失败或提交边界外的孤立记录进入核实，保留已有证据并阻止自动重复动作。密钥缺失、损坏或签名不符时拒绝恢复旧包，不能生成新密钥后默认为旧包有效。恢复入口只选择 record 当前提交的 generation，旧代仅用于服务内部一致性核查后的回退。

### 6.3 每个外部动作的提交顺序

1. 从当前 Agent 重新核查 session、owner、目录、私有状态、功能开关和具体工具权限。
2. 生成稳定调用标识，包含 run、调用序号、循环次数和参数摘要，持久化 intent。
3. 通过当前 Agent 的公开工具服务发起操作。
4. 将实际结果或错误写入 journal，提交结果序号，再向 worker 交付结果。
5. 在安全等待点提交解释器快照。终态也提交最终结果和状态。

完成结果已有持久记录的调用从 journal 回放。只有 intent 而缺少结果的调用进入 `needs_verification`，先查现有稳定回执或 job 记录。仍不能确定时由用户核实后选择重试、跳过或提供已取得的结果。文件、外发请求或电脑动作发生在崩溃前的情况无法通用保证恰好执行一次，产品文案和恢复逻辑应如实反映这一点。

### 6.4 并行和版本变化

journal 同时记录调用开始顺序、结果提交顺序和判断答案。重放按已记录的完成顺序释放结果，避免并行任务完成先后改变后续分支。调用参数摘要或控制流发生分歧时停止回放，在消耗全部已知记录且不存在未知动作之前，禁止派发新的副作用。

优先用原 runtime 恢复有效快照。runtime 构建变化时，使用固定的原始源码和 journal 受控重放。日期、随机数等影响路径的值须通过可记录的宿主输入提供，校验器拒绝影响恢复的未受控入口。捕获错误的普通业务逻辑可以继续。取消、权限拒绝、恢复分歧和存储失败属于运行控制事件，停止后续外部派发。

日期、随机数和 UUID 的限制在解释器全局环境及宿主调用层执行，同时验证别名和动态属性访问。源码字符串匹配不能充当完整执行限制。取消先持久化终态标记再中止 worker/工具，迟到的实际结果只补记事实，不重新打开已取消运行。

资源采用上游 60 秒普通步骤、15 分钟累计活动时间、4 MiB 快照上限为初始默认，等待用户/模型的时间单独计算。宿主限制步骤超时参数，防止脚本覆盖成无限等待。累计活跃时间、回放消耗和已用调用数保存在 run record，升级回放和多次恢复不重置预算。VM 工具输出继续使用 MoMo 的现有单次返回上限，完整文件留在工作目录。

worker 设置 `resourceLimits`、消息/输入/输出大小限制和主线程 watchdog，验收忙循环、递归、单次 RegExp、ArrayBuffer 与内存增长。Worker heap 限制不能等同整个 Host 的内存硬上限。若隔离验证表明 Worker 不足以保护宿主，则改用当前捆绑 Node 运行固定解释器子进程，保持同一受控协议，外部工具仍回主 Host 派发。本机后台任务适用自身生命周期，不能占住普通步骤调用等待。

### 6.5 等待与恢复契约

每个等待动作带稳定的 ask ID、类型、产生顺序、相关调用序号和当前 generation。并行产生多个问题时，服务端按产生顺序一次展示一个，回答只结算对应 ask ID。旧协议缺少 ask ID 的回答只在当前恰好一个问题时兼容，其他情况返回明确选择信息。

当前 Agent 同一时间仅由一个工作流驱动占用。UI 启动沿用 marker/followup/pre-step 路径，模型工具调用沿用当前回合内联路径。等待判断、同伴或任务结果时提交状态并让出执行，后续用带幂等标识的 followup 进入原会话。执行器禁止等待自身 Agent 的 `whenIdle()`，防止互等。

| 恢复情况 | 服务端动作 |
| --- | --- |
| 已有确认结果 | 从 journal 返回原结果，保持原完成顺序 |
| 已发出且已有稳定 job/work 回执 | 查询实际回执，等待或结算同一操作 |
| 已发出但无可核实结果 | 进入待核实，显示该动作和已有证据 |
| 用户确认已完成 | 保存查到或用户提供的必要结果，再继续 |
| 用户确认应重试 | 新建明确 attempt，保留旧记录，重新通过当前权限执行 |
| 用户选择跳过 | 记录该选择。后续依赖缺少必要数据时继续请求输入，不伪造成功值 |

普通步骤报错可供脚本 `try/catch` 处理。权限、身份、取消、完整性和恢复分歧错误在宿主保持停止状态，即使脚本捕获文本也不能继续外部调用。

## 7. 本机任务、平台和会话生命周期

### 7.1 本机长任务

`local.job` 是 MoMo 的显式本机接口。根据当前 Agent 公开工具 schema，使用实际可用的 `bash` 或 `pwsh` 及其 `run_in_background` 支持，取得结构化 `jobId`。将 run、slot、job ID、session、命令摘要和目录绑定保存，再通过公开 `ctx.jobs.get/readAt/kill` 查询、读取和取消。

原生工具直调在派发前保存实际 `toolCallId`。PTC 包装调用先保存外层 `rootCallId`，再通过公开 `tools/pre-execute` 钩子取得内层实际 `callId/rootCallId`，持久化与 run/slot 的关联后放行 shell 调用。由持久化 `job/registered` 事件中的 tool-call 关联恢复启动回执，并验证包装程序中该 slot 对应唯一 shell 调用。命令文本或摘要仅用于展示，不能单独作为找回任务的依据。若命令已启动而 jobId 尚未写入 run，先按该调用身份查回执，无法确定时保留 unknown，不再次启动。

只有实际工具支持后台模式且任务服务已就绪时启用该能力。执行环境不具备它时，在预览和派发前报告准确原因。既有模板里的后台参数继续保持原来过滤规则，新增本机接口通过专门校验发起后台动作。

普通 shell 返回 `kind: background` 或 `kind: promoted` 时，也先保存实际 job ID 并转为同一任务等待，不能把超时提升误当成“命令未执行”后重新运行。worker 中 `local.job` 为可持久化等待调用，父进程只在首次调用发出任务，续跑沿已有回执等待并将最终结果交给同一调用。

PTC 模式复用现有受控 program binding 路径，按已公开的根工具绑定和返回结构执行。不能只检查 `tools.get('bash')`。该路径对后台字段进行单独校验，并保留外层 root call 与内层实际 shell call 的关联。

任务服务的 completed 状态与命令成功分别判断。shell 以实际 `exitCode`、取消/超时和输出完整性结算。非零退出码返回业务失败，缺少最终退出码或输出不完整时保留明确的核实状态。适配器读取原始 JobView 或补充必要投影，不能从当前未带退出码的 UI 摘要猜测成功。

任务输出读取使用非消费式 `readAt`，避免 UI 抢走模型输出。完成通知按 run/slot 去重，结果在原会话交付。取消后先持久化运行的 `cancelled` 与待清理标记，任务视图显示正在停止，等待真实任务结算并保存最终事实后解除清理保护。页面关闭只解除订阅，用户取消和 Agent 生命周期释放才进入任务停止流程。

### 7.2 应用重启

当前 `dsh-jobs-local` 的运行与输出环是进程内状态。桌面/Harness 退出后，旧进程任务需要按真实状态核实，不能通过一个已保存的 job ID 假定它仍在运行。脚本和 journal 可以恢复，操作系统任务能否继续由具体生产者和原始回执决定。失去任务身份或无法确定结果时显示 `needs_verification`。

### 7.3 平台与实际工具

Windows 的新脚本明确使用 PowerShell 方言，macOS/Linux 根据当前注册工具使用 Bash。保存 Bash 命令的旧模板保留其实际方言，跨平台时检查对应工具，缺失时给出当前步骤不可运行的原因。方案不承诺把两种 shell 源码自动互译。

文件路径继续按当前真实目录解析，覆盖空格、Unicode、Windows 驱动器/UNC、符号链接和目录变更。电脑和浏览器操作继续使用当前会话的真实 provider、窗口和授权。macOS 作为当前开发机做原生人工验收。Windows/Linux 必须有对应 runner 或实机证据，发布说明据此列明验证范围。

### 7.4 长期 Bot 与独立会话

旧分段退役、会话归档、模型切换、Bot 私有状态变化、工具移除和目录变化都触发当前 scope 复查。后台任务可以继续属于原合法会话，切换 UI 不转移其 owner。Bot 团队回执必须核对 work ID、请求者 Agent、源 session 和目标 Bot，复用已修复的委派结果展示与任务关联。

当前共享判断为同 owner 或显式 shared 且来源允许公开。用户在同一界面工作区看到多个 Agent，并不会自动获得其工作流编辑权。新增脚本沿用这套规则，并修正容易暗示 workspace ID 自带共享权的文案。

## 8. 界面和脚本修复

### 8.1 用户入口

统一使用现有“技能与 MCP → 工作流”。用户可从成功动作保存，或在聊天/管理页描述要创建的重复任务。生成后展示同一待确认草稿，包含名称、用途、输入参数、完整源码及当前环境缺少的能力。保存完成后保留明确的运行入口。

用户从现有“添加技能”进入时，说明型 skill 仍采用原内容表单。明确要求可重复执行的自动化时引导到工作流草稿。只说“创建一个技能”且意图不清时，用一次“使用说明 / 可执行工作流”选择完成分流。既有 `SKILL.md` 保持原定义，不按是否含代码块自动升级为可执行脚本。

运行卡展示真实的已完成动作、当前动作、等待原因、结果和恢复操作。循环总数未知时只显示已处理数量，避免伪造进度百分比。并行分支按稳定调用 ID 展示，详细输出按需加载。执行中保持输入区活动卡，结束后回到实际所属回合。无新增工作流活动的普通聊天保持当前安静行为。

### 8.2 修改和学习

步骤式继续使用现有 Keep fix/Add path。脚本修复根据固定源码修订、真实错误与调用记录生成新的源码草稿，展示修改摘要和完整内容，用户确认后形成新修订。脚本不能直接套用固定步骤的插入/删除算法。Undo 对当前记录做既有 revision/hash 校验，已运行产生的外部效果仍由真实工具结果解释。

所有通用 edit/save 路由及 `workflow_edit` 按定义类型分派，脚本源码变更统一经过新草稿与确认摘要。失败 run 始终绑定原程序，修复版通过显式新运行生效，并展示旧运行已产生的结果供用户核对。同模板已有 `running`、`waiting` 或 `needs_verification` 时，界面先引导用户取消或完成旧运行，待其在途动作结算后再启动已确认的新修订，沿用现有并发约束。运行中的源码及其 journal 保持固定关联。

### 8.3 统一载体

新增和改动的待确认内容使用 `ActionCard`，已完成内容使用 `SettledCard`，只读详情使用 `CardShell`，活动区使用 `CardDock`。本次触及的旧 `bt-set-card` 平行外壳一并收敛，复用内部表单和步骤内容。弹窗、菜单、开关遵循 `ui/` 的现有规范。英文源文案同步现有语言文件。

## 9. 拟改文件及职责

以下新增文件名称是本方案建议，实施时保持职责和现有目录组织。

| 文件或目录 | 工作 |
| --- | --- |
| `ds-bot/src/shared/workflows/script-definition.js`，新增 | 脚本定义、输入和版本校验，联合识别旧步骤格式 |
| `ds-bot/src/host/workflows/script-runtime.js`，新增 | worker 生命周期、当前 run 的执行驱动、等待和恢复 |
| `ds-bot/src/host/workflows/script-worker.js`，新增 | 纯解释器及受控桥接、预算、快照恢复 |
| `ds-bot/src/host/workflows/script-store.js`，新增 | journal、检查点附件、完整性校验、单写者和崩溃恢复 |
| `ds-bot/src/host/workflows/script-jobs.js`，新增 | 显式本机后台操作、job/run 关联和结果结算 |
| `host/workflows/service.js`、`store.js`、`data.js` | 两种定义分派、旧数据兼容、列表投影、附件生命周期 |
| `host/workflows/chat-tools.js`、`context.js` | 空库提议入口、真实来源与 scope、model/UI 身份分离 |
| `host/workflows/replay.js` | 复用现有工具派发，shell 能力/方言检测，后台专门接口 |
| `host/workflows/lifecycle.js` | 代码修改草稿、确认修订和既有 Undo |
| `host/agent-team.js`、`delivery.js`、`parts.js`、`session-pool.js` | 仅在接口需要时补接入，重点保留真实回执和生命周期回归 |
| `host/jobs.js` | 复用非消费式查询和取消，必要时补工作流关联视图 |
| `client/workflows/` | 统一草稿、定义编辑、运行/等待、修复、历史和卡片载体 |
| `client/workflows/activity-model.js`、`app/ui/src/session-transcript.js` | 识别提议/脚本运行事件，沿用回合归属并过滤已执行工作流动作的重复保存建议 |
| `client/capability-center.js`、`settings.js` | 统一管理入口、准确可用状态和共享文案 |
| `app/ui/src/team.js`、`session-chat.js`、`composer-area.js` | 两种模式的数据和活动挂载，保持回合归属 |
| `ds-bot/package.json`、对应 lockfile、`NOTICE`、`ds-bot/NOTICE`、`upstream.json` | 固定解释器依赖、来源和改动记录 |
| `app/scripts/check-local-plugin.mjs` 及相关打包测试 | 验证 worker/依赖随实际插件包分发 |
| `app/src/import.mjs`、`move-data.mjs` 及对应测试 | 完整复制脚本附件、校验导入归属及新目录中的恢复条件 |
| `README.md`、`README.zh.md`、关系审查与上游映射 | 更新实际使用路径、能力边界和过时条目 |

公共 API 保持现有 list/read/run/status/cancel/rename/delete/restore/undo 行为。新增动作建议为 `script-preview`、`script-save` 和 `script-edit-preview`，均在当前 `workflow-*` 命名空间内，返回现有草稿、模板和运行视图形状的扩展。脚本运行仍走 `run_workflow` 和 `/workflow`。请求字段使用当前 session ID、template ID、revision、draft ID 和内容摘要，新增字段不得授予 UI 或执行权限。按名称调用发现同名可见模板时要求通过 ID 明确选择，不能隐式采用另一种执行类型。

## 10. 分阶段实施任务

### 任务 1　验证解释器和本地分发

- [x] 在隔离 fixture 中固定 `psychoscript@0.12.0`，执行脚本返回、循环、并行、业务异常、模型等待和快照恢复用例。
- [x] 增加 worker 硬终止、无限循环、超大快照及不允许入口测试，确认宿主仍可响应和取消。
- [x] 验证当前 macOS Electron/asar 产物加载 worker、解释器和 `acorn`，运行于项目所用 Node 版本。
- [x] 补齐 MIT 声明和上游映射，说明纯逻辑移植与 MoMo 工具适配的边界。

交付为可独立验证的内部运行器 fixture 和固定依赖，不在 UI 暴露未具备存储/权限闭环的脚本运行。

### 任务 2　定义、存储和首次创建

- [x] 写旧模板读写/列表/改名/删除/恢复兼容测试，加入脚本联合定义校验、库级原子准入、并发 ID 与目录限额用例。
- [x] 验证旧版读取器继续读取原步骤目录，新版合并两类记录。所有 view/recover/learning 入口先判别定义与状态类型。
- [x] 在空库挂载 `propose_workflow`，以真实当前会话生成待确认草稿。校验过期、切目录、换会话和内容变化。
- [x] 接通真实 UI 确认与脚本保存，校验 owner、scope、revision、源码与参数摘要。
- [x] 验证 Bot 和顶层 Agent 都能创建首份模板。普通聊天不会自行保存模板。

交付为“生成 → 预览 → 确认保存 → 读取”的完整可测试路径。

### 任务 3　运行记录和崩溃恢复

- [x] 实现 journal 认证链及已提交 head、检查点附件、原子指针、单写者和 generation，写入前后各阶段注入进程退出。
- [x] 实现 intent → actual tool → committed result → worker delivery 的严格顺序。
- [x] 覆盖未知结果、重复恢复请求、并行完成顺序、旧 worker 消息、源码修订与 runtime 升级。
- [x] 验证损坏/被修改的恢复包被拒绝，旧数据和最后一个完整检查点可继续读取，检查点后的已提交结果完整保留。
- [x] 覆盖取消后迟到结果、未知任务、库满淘汰及清理中断，验证在途资源保护和最终回收。

交付为可在进程重启后核实并恢复的内部运行实例。

### 任务 4　当前 Agent 的完整执行链

- [x] 将四种本地 `step` 和两种 `ask` 接到当前公开工具、模型和既有执行器。
- [x] 通过真实 DSH mock AgentLoop 跑“发现 → 读取 → 执行 → 判断 → 续跑 → 核对文件”。
- [x] 覆盖权限拒绝、功能关闭、归档、目录/owner变化、模板删除、连接器被移除和模型中断。
- [x] 复跑 Bot 委派、独立 Agent 委派、重复网络回执、旧分段与电脑录制自动测试。

交付为可通过聊天和 `/workflow` 完成本地业务任务的脚本运行。

### 任务 5　本机后台任务和平台能力

- [x] 核实当前 Agent 的 Bash/PowerShell schema，接入 `local.job` 和结构化后台结果。
- [x] 持久化原生直调与 PTC 内外层 job/run 关联，接非消费式日志、完成通知去重和取消结算。
- [x] 用短时可控子进程及服务回归验证成功、失败、取消、Agent 释放和 Harness 退出后的核实状态。
- [x] 通过自动测试核对不同平台路径、Bash/PowerShell 方言和工具缺失反馈，并在当前 macOS DSH 验证真实 Bash 后台任务。

交付为当前本机进程生命周期内可观察、可取消、结果可信的长任务。

### 任务 6　共享界面、修复与数据携带

- [x] 扩展同一模板库/编辑器/运行卡，加入生成源码确认、等待、恢复和脚本修订预览。
- [x] 将本次触及的卡片接回 canonical carriers，保留现有活动归属与按需展开。
- [x] 脚本修复采用真实失败记录生成新草稿，确认后修订，完成或取消旧运行后再启动新修订，Undo 保持现有时效与冲突保护。
- [x] 核查当前数据迁移或备份路径对模板源码、参数、来源与运行附件的覆盖，按第 11 节执行携带规则。
- [x] 在现有导入/迁移测试旁增加 `app/test/workflow-import.test.mjs`，复跑导入与迁移覆盖，核对跳过工作目录、缺 Agent owner、迁移目录、失败清理和完整性密钥的处理。
- [x] 通过真实 Chromium 验证 Bot/Agent 共享入口、空库、窄窗、主题、键盘和切页恢复，并通过实际 macOS Electron 窗口验证创建、运行与重启持久化。

交付为普通用户可完成的本地闭环，不要求用户直接编辑 JSON 才能使用。

### 任务 7　整体回归和交付核对

- [x] 执行第 13 节在当前 macOS 环境可完成的自动测试、隔离 DSH 执行与 Electron 验收，并在第 15 节记录覆盖范围。
- [x] 更新中英文说明、上游来源与历史审查中已过时的未接入描述。
- [x] 用实际插件包验证文件清单和 worker 解析，检查正在使用的开发副本与构建一致。
- [x] 核对实现 diff 范围，保留现有账户、模型、图片、侧栏及回执修复，按用户后续授权处理提交与发布。
- [ ] 补充 Windows/Linux 原生实例、真实模型服务以及跨应用操作/桌面录制回放的原生验收记录。

## 11. 数据携带、清理和降级

本地备份/导入涉及脚本时，模板必须同时携带实际源码、参数定义、摘要和格式版本。只保留任务说明会得到无法运行的模板。恢复后的工具、目录和共享权仍按当前本机环境重新核查。程序确认摘要在导入后重新验证，不能通过备份包获得安装或运行授权。

本项目当前相关数据携带路径如下。

- `app/src/import.mjs` 的首次团队导入递归复制 `bot/`，仅按既有规则排除锁、inflight 和可选工作目录，因此工作流目录及其中新增脚本附件会物理复制。
- 首次导入清除 workspace ID 和 Agent 身份集合，只收集 Bot/room 会话。Agent-owned 模板虽然随文件复制，原 owner 可能不再存在。
- `app/src/move-data.mjs` 复制整数据目录，主进程在复制前停止 Host。
- 当前会话日志导出与单文件 `SKILL.md` 导入都不构成可执行工作流的完整包。

实施在现有首次导入和整数据迁移中验证新的脚本目录、附件与密钥都被完整复制。导入后重新计算实际 owner/会话/目录 scope，原运行历史保留，只有身份、路径、运行状态及恢复包均匹配时才允许续跑。Agent owner 不存在的模板保留为未关联记录，并在导入结果中明确列出。

未关联模板的预览通过受限本机导入结果路由提供。路由绑定本次已完成导入的 session/manifest、记录 ID 与摘要，仅允许查看该导入实际携带的内容。普通工作流 list/read 继续执行原 owner/shared 可见性校验。用户选定当前合格会话并确认完整源码与参数后，由该会话新建模板和 owner/scope，记录导入来源。回归覆盖伪造导入标识、跨导入读取、任意路径读取和失效 owner，保证导入结果入口具有明确授权范围。

本期只补这些现有数据携带路径及结果提示。新建可移植模板导出入口、模板市场、社区发布和云同步留待独立需求。

运行附件归属各自 run，活跃检查点不能被旧日志清理带走。附件损坏时展示可定位到运行的错误，其他模板和普通聊天仍可读取。解释器暂不可用时，保留源码、历史和原步骤式运行能力。

## 12. 关联审查清单

| 范围 | 本地对应 | 必须覆盖的关联 |
| --- | --- | --- |
| 上游格式、草稿与依赖 | `shared/workflows/{format,layers,draft,draft-view,draft-choices,decisions,run-view}.js` | 旧数据、参数改名、分支、引用、协作结果 |
| 上游运行、编辑、学习 | `host/workflows/core/`、`service.js`、`lifecycle.js` | 暂停、核实、续跑、Undo、新分支、终态 |
| 上游 script loader/runtime/state | 拟新增 script 模块 | 源码解析、审批摘要、runtime、journal、snapshot、并行、恢复 |
| 技能管理与侧文件 | `capabilities.js`、`learning.js`、安装授权、技能目录 | 工作流与普通技能不同归属，首次创建可发现，内容确认 |
| 真实 Agent 和会话 | `context.js`、`threads.js`、`parts.js`、`session-pool.js` | 当前 owner、真实目录、旧分段、归档、释放、读写权限 |
| Bot 协作与回执 | `agent-team.js`、`delivery.js`、coordination 与 UI receipt | 来源 Agent/session/work/目标匹配、重复回执、结果展示 |
| 工具与运行权限 | `replay.js`、`permissions.js`、`approvals.js`、connectors | 按当前 Agent 派发，安装和权限变更另行处理 |
| 本机任务 | `jobs.js`、公开 DSH jobs 和 shell 文档 | job ID、非消费式日志、owner、取消、退出后的真实状态 |
| 浏览器与电脑 | browser/computer host 与 workflow computer adapters | provider、应用/窗口身份、过期句柄、页面/屏幕变化 |
| 插件/桌面 UI | `client/workflows/`、`client/index.js`、desktop chat/composer/team | 两种入口、空库、回合锚点、首轮、等待、切页、清理订阅 |
| 资源和打包 | package/lock、plugin files、app engine、check-local-plugin | 固定 Node、依赖、worker、原生平台与打包产物 |
| 导入导出与保留 | 当前团队/技能数据携带入口、workflow store | 程序源码及参数完整、重新授权、附件清理和版本识别 |
| 测试和原生验收 | unit、browser fixtures、AgentLoop、smoke、native helper | 测试证据分别说明覆盖范围 |

已确认旧 `upstream.json` 的 `audits[0].retainedBoundaries` 仍残留“chat/Undo/computer 未接入”的历史描述，后面的 closed-loop supplement 和当前源码已更新。实施任务 7 将其改成明确历史阶段说明，避免再次用旧文字误判完成度。

## 13. 验收矩阵和命令

### 13.1 功能验收

| 场景 | 必须观察到的结果 |
| --- | --- |
| 空库首次创建 | Bot/顶层 Agent 均能生成草稿，确认前没有业务工具操作 |
| 旧模板 | 创建前的记录、旧历史、无新字段和旧回合锚点均正常 |
| 批量处理 | 对临时目录多个输入产生数量和内容可核对的输出 |
| 并行与异常 | 顺序、异常分支和错误结果一致，单个普通业务失败可按程序处理 |
| 判断等待 | 当前模型得到明确问题，错误分支答案保留可继续状态 |
| 团队协作 | 原会话收到真实目标 Bot 结果，重复回执不产生重复写入 |
| 运行中编辑 | 已启动运行使用原源码，新运行使用确认后的新修订 |
| 修复后再运行 | 先结束旧运行及其在途动作，再从已确认修订启动新运行 |
| 崩溃注入 | intent 前、工具返回后、result提交前后、snapshot指针前后逐项验证 |
| 检查点后结果 | VM 回退后仍消费认证通过的已提交 journal 尾部，缺口及孤立记录进入核实 |
| 重启与升级 | 读取完整检查点，必要时journal重放，未知副作用进入核实 |
| 并发续跑 | 双击、两页面、两个驱动和旧epoch消息至多一个驱动取得执行权 |
| 取消和超时 | 不再派发新动作，真实任务结算有记录，已完成结果仍可读 |
| 限额和清理 | 跨目录并发创建保持 ID 与计数一致，迟到结果结算前保留记录和附件 |
| 权限变化 | 被移除工具、私有来源、改目录、归档、旧分段和失效token准确拒绝 |
| 本机后台任务 | 日志无消费冲突、完成去重、退出后状态准确、返回原会话 |
| PTC 任务启动 | 内外调用身份关联先持久化，崩溃后可按真实回执查询同一任务 |
| 路径和平台 | 空格/Unicode/符号链接/Windows路径及shell缺失都有确定结果 |
| 恶意或损坏状态 | 超大输入、busy loop、伪造snapshot、参数摘要不符不会执行外部动作 |
| UI | 两种模式、浅深主题、中英文、键盘、reduced motion、360/1100/1440宽度 |
| 数据携带 | 实际源码与参数齐全，导入后能力检测及确认摘要正确 |
| 未关联导入模板 | 受限导入结果可预览并确认另存，普通库遵循原有可见性 |
| 普通聊天 | 不生成无关模板，不搬运历史活动卡，不增加重复目录查询 |

### 13.2 自动检查

新增回归应覆盖 `workflow-script-definition`、`workflow-script-runtime`、`workflow-script-store`、`workflow-script-service`、`workflow-script-jobs`，沿用现有测试组织，优先扩展对应现有文件。每项行为先观察失败测试，再实现，再通过测试。

插件检查沿用仓库命令。

```sh
cd ds-bot
npm run build
npm test
node scripts/build-client.mjs --check
npm run lint
npm run test:browser
node --import ./test/harness-resolve.mjs dev/workflow-loop-check.mjs /tmp/momo-local-workflow-loop.json
```

宿主变更运行隔离 mock smoke，实施时选择空闲端口并在结束后停止 bench。浏览器 host 变化再额外执行其真实 Chromium 用例。桌面检查运行 `npm test`、`npm run build` 和实际插件副本一致性检查。脚本新增路径加入公开 AgentLoop fixture，不能仅以组件测试替代真实工具执行。

### 13.3 原生和交付证据

macOS 在临时项目及明确测试应用中验收真实本机文件、shell、长任务、审批和已支持的电脑动作。Windows/Linux 记录对应环境、工具和通过项目。未取得原生证据的项注明待验证，不能以 macOS 结果推断全平台完成。

最终交付包含实现代码、生成的 `client.js`、固定依赖与来源声明、明确本地能力的说明，以及本矩阵逐项结果。全部测试数据使用隔离目录，结束时停止本次启动的服务和进程。

## 14. 本方案的关键决策

1. 以现有工作流库和公开 DSH 工具服务为中心，增加脚本运行，保留已经工作的步骤式能力。
2. 固定纯脚本解释器并由 worker 隔离，工具身份和权限只由宿主当前 Agent 提供。
3. 以每次动作的持久记录、检查点及真实结果核实实现恢复，明确本机进程任务的生命周期。
4. 用实际 owner、会话和目录范围控制创建、共享和续跑，首次空库创建具有可发现入口。
5. 接回现有界面与学习流程，以真实端到端结果作为本地可用的验收依据。

## 15. 实施结果与验收记录

### 15.1 交付状态

实现位于 `<desktop-worktree>/ds-MoMo-bot` 的 `feat/local-workflows` 分支，沿用已确认的 `e0a524e9b` / `0.4.7` 桌面基线。固定 DSH 为 `0.2.3-alpha.4`，解释器为 `psychoscript@0.12.0`。现有工作树中的账户、模型、图片、侧栏和会话改动一并纳入本次桌面版本交付。

代码复用基于 OpenMausBot `0.1.199` / `943763575e33edc35af9903a6bded672e38543c3` 的槽位、effect、持久调用、挂起与恢复结构，结合 MoMo 的工作流库、DSH 工具、当前 Agent 权限、任务服务和界面组件。来源及许可证记录在两份 NOTICE 和 `upstream.json`。

### 15.2 自动测试与隔离执行

| 验收 | 最终结果 | 本机证据 |
| --- | --- | --- |
| 插件全量测试 | 9,535 通过，11 个平台跳过，0 失败 | `/private/tmp/momo-workflow-delivery-plugin-suite-20261209.log` |
| 桌面端全量测试 | 1,664 通过，4 个平台跳过，0 失败 | `/private/tmp/momo-workflow-delivery-app-suite-20261209.log` |
| Chromium 浏览器测试 | 192 通过，0 跳过，0 失败 | `/private/tmp/momo-workflow-delivery-browser-suite-20261209.log` |
| 真实 DSH AgentLoop | 11 场景，63 次 mock 模型调用，18 次实际文件工具审批，0 工作流警告 | `/private/tmp/momo-workflow-script-loop-final.json` |
| 独立 AgentLoop 复验 | 同一 11 场景通过，包含真实后台任务和竞争失败分支结算 | `/private/tmp/momo-workflow-script-independent-final-review.json` |
| 真实 DSH 冒烟 | 全部 58 项通过，退出码 0 | `/private/tmp/momo-workflow-smoke-final.log` |
| 构建与一致性 | 插件/桌面构建、生成客户端检查、已安装插件内容及依赖检查通过 | `/private/tmp/momo-workflow-delivery-installed-check-20261209.log` |
| 静态检查 | lint 退出码 0，保留仓库已有 warning；`git diff --check` 通过 | `/private/tmp/momo-workflow-delivery-lint-20261209.log` |

功能矩阵的自动覆盖分布如下。

| 场景组 | 对应证据 |
| --- | --- |
| 空库首次创建、完整源码/参数确认、旧模板兼容 | `workflow-script-definition`、`workflow-script-service`、`workflow-script-store`、既有 catalog/chat 测试与 AgentLoop |
| 循环、并行、异常、模型判断、源码修订固定 | `workflow-script-runtime`、`workflow-script-service`、`workflow-script-final-review` |
| journal/检查点崩溃注入、提交后重放、旧写入者隔离 | `workflow-script-store`、`workflow-script-runtime`、`workflow-script-review` |
| 取消后迟到结果、未知结果核实、在途资源保护 | `workflow-script-service`、`workflow-script-store`、`workflow-script-review` |
| 真实 Bot 协作、原会话回交、后台任务、竞争任务清理 | AgentLoop、58 项 smoke、`workflow-script-jobs`、`workflow-script-service` |
| 权限/目录/归属变化、解析限制、超限与 worker 终止 | `workflow-script-validation`、`workflow-script-runtime`、`workflow-script-service` |
| 完整运行记录、长问题读取、导入和失效 owner 收养 | `workflow-script-history`、`workflow-script-import`、`workflow-script-service`、`app/test/workflow-import.test.mjs` |
| Bot/Agent 界面、主题/尺寸/键盘、修复、Undo 与活动归属 | `test/browser/workflow-closed-loop.test.js` 及工作流客户端回归 |

最终独立审查认可运行器、服务、认证存储、本机任务、导入和历史集成。审查者编写的作用域解析校验器另由主代理检查及回归验证。原始缺陷与修复证据保存在 `.superpowers/sdd/2026-12-09-local-workflow-plan/review-runtime.md`。

全量回归发现的旧测试 fixture 兼容问题已经修正。冒烟中的历史消息条数阈值改为检查父会话完成回合边界、完整继承事件前缀和实际报告条数，并验证篡改继承内容会触发失败。

### 15.3 macOS Electron 实测与待补证据

通过独立 Electron 窗口，在隔离目录与 mock 模型下完成“技能与 MCP → 添加技能 → 可执行工作流 → 输入源码/参数 → 预览 → 确认保存 → 运行”。四次真实 worker 运行分别得到 `{total:6,count:3}`、`{total:15,count:3}`、`{total:24,count:3}` 和 `{total:30,count:2}`。重启后模板和运行历史保留，四次运行均为 `done` 且 `cleanupPending` 为 `false`。

实测发现运行完成后按钮可能持续禁用，已修复为在运行结算时刷新可用性，并在当前 Agent 回合结束后自动恢复。修复后直接连续运行通过，无需手工刷新。页面和控制台错误均为 0，测试 Electron 正常退出，退出码为 0。

报告位于 `/private/tmp/momo-native-workflow-20261209-9utnar2f/report.json`，最终截图位于同目录的 `screenshots/desktop-workflow-final-result.png`。本次启动的两个 DSH bench、mock 服务及 Electron 实例均已停止，3196、8896、3296、8996 和 9456 测试端口已无监听。

当前原生证据覆盖 macOS 的上述工作流交互与持久化。Windows/Linux 原生实例、真实模型服务、实际跨应用鼠标键盘操作、桌面录制回放和真实断电恢复仍待对应环境验收。崩溃恢复已通过进程中断和写入边界注入测试。这些项目的接口/自动回归覆盖与原生实测分别记录。
