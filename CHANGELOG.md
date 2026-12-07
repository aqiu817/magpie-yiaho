# Changelog

## 0.1.0 (2026-12-07)

- 首版：yiaho.com（WordPress AI Engine Pro）18 个免费聊天机器人接入 magpie。
- 非流式 + 流式 SSE + 工具调用提示词桥接 + system 折叠注入。
- 会话池（nonce TTL 25 分钟，失效自动重建）+ 每对话 chatId 隔离。
- 出站滑窗闸 9 条/分钟（上游限流约 10 条/分钟）。
- WAF（o2s-chl）：startSession/submitChat 均手动两跳重放 Set-Cookie，规避 Node fetch 自动重定向丢 cookie 的 redirect 循环。
- 流式 end 帧 data 兼容两种形状：对象（{reply}）与字符串化 JSON（真机怪癖，二次解析）。
- WAF（o2s-chl）：startSession/submitChat 均手动两跳重放 Set-Cookie，规避 Node fetch 自动重定向丢 cookie 的 redirect 循环。
- 流式 end 帧 data 兼容两种形状：对象（{reply}）与字符串化 JSON（真机怪癖，二次解析）。
- 已知边界：Grok 页单条 4000 字符、deepseek/deepseek-fr 上游故障、vision 未暴露。
