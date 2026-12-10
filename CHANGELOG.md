# Changelog

## 0.1.2 (2026-12-10)

- 工具结果回传轮重写（真机闭环实锤）：
  - 上一轮经 history 的 `<tool_result>` 块回传是"死信"——上游模型只可靠执行 `newMessage` 里的新鲜内容；且重发工具指令会让模型再吐一个相同工具块（死循环）。
  - 新增 `toolResultTurn`：请求末条为 `role:"tool"` 时改写报文——history 截到 `AI: <tool_call>` 块，`newMessage` = 重构块 + 工具结果 + "用结果作答、勿再吐块"指令。T2a/T2e 双形态真机验证：模型干净作答（"Osaka is currently 18°C with light rain"），零循环。
  - 工具结果轮不要求客户端重发 `tools`（从 `assistant.tool_calls` 重构块）。
- 工具指令措辞升级 v1f → vD：加"你无网页访问与实时数据，有匹配工具必须吐块"强令。解封后 v1f 概率性拒答（5 发 2 拒"I can't check weather"），vD 5/5 全中。
- 测试基建：`_internal.resetRateGate()`（测试专用清滑窗）；新增 5 个单测，48/48 绿。

## 0.1.1 (2026-12-09)

- 工具桥措辞重写（真机二分实锤）：
  - 指令里的 `<tool_result>` 格式说明会让上游模型"出戏"拒答（v1e→v1f 对照，唯一变量，吐块 100%→0%），已删除；工具结果改经下一轮 history 的 `<tool_result>` 块回传。
  - few-shot 示例改为带 `<tool_call>` 包裹 + Paris/Tokyo 双示例，旧 "FUNCTION CALLING MODE" 措辞真机 0/5 全拒。
  - 纯工具流（无 system）不再套 `[System instructions]` 包装直发（套包装服从率归零）。
- 限流闸 9 → 6 条/分钟；实测短时间高频新建会话会升级成连接级临时封禁（"Chat access is temporarily suspended"，约 1 小时），`classifyUpstream` 已识别该文案归入 rate_limited。
- README：工具调用标注"尽力而为"（上游为网页 bot 后端，无原生 function calling，模型服从率不稳定）。

## 0.1.0 (2026-12-07)

- 首版：yiaho.com（WordPress AI Engine Pro）18 个免费聊天机器人接入 magpie。
- 非流式 + 流式 SSE + 工具调用提示词桥接 + system 折叠注入。
- 会话池（nonce TTL 25 分钟，失效自动重建）+ 每对话 chatId 隔离。
- 出站滑窗闸 9 条/分钟（上游限流约 10 条/分钟）。
- WAF（o2s-chl）：startSession/submitChat 均手动两跳重放 Set-Cookie，规避 Node fetch 自动重定向丢 cookie 的 redirect 循环。
- 流式 end 帧 data 兼容两种形状：对象（{reply}）与字符串化 JSON（真机怪癖，二次解析）。
