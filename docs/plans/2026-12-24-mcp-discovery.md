# MCP 工具按需发现

普通模型 Bot 的每步工具声明仍由 DeepSeek Harness 根据当前会话提供。向模型发送请求时，MoMo 折叠当前模型步骤可直接调用的 MCP 工具参数，由 `mcp_search` 提供工具描述和按名称查询的参数定义，`mcp_call` 传递实际请求。原工具仍可直接调用。代码模式、外接 Agent CLI 和群中继沿用各自的工具呈现。

检索和调用同时检查 Harness 当前 Registry 和步骤固定的 ToolStep，确保禁用连接器、撤下工具或重连替换定义后，旧步骤无法调用新定义。实际调用沿用 Harness 公共 ToolExecutionPipeline 与同一个根调用，继续经审批、权限、脱敏和 MCP 日志。绑定别处执行的工具保留直接调用。
