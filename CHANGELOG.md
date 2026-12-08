# Changelog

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
