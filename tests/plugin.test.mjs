// magpie-yiaho: unit tests（node:test，不触网）
import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"

import { MODEL_ROUTES, MAX_MESSAGE_CHARS, MAX_HISTORY_CHARS } from "../src/context.mjs"
import { buildHistory, textOfContent, chatIdFor } from "../src/history.mjs"
import { classifyUpstream, startSessionUrl, submitUrl } from "../src/upstream.mjs"
import { frames, sseToOpenAI, collectText, estimateUsage } from "../src/relay.mjs"
import {
  _internal,
  YiahoPlugin,
} from "../index.mjs"

const TC = "<tool_call>"
const CLOSE = "</tool_call>"

// ---- context ----
test("MODEL_ROUTES 覆盖 18 个模型", () => {
  assert.equal(Object.keys(MODEL_ROUTES).length, 18)
})

test("gpt-6 别名与旗舰同 bot", () => {
  assert.equal(MODEL_ROUTES["gpt-6"].botId, MODEL_ROUTES["gpt-6-luna"].botId)
})

test("grok 系列 contextId 独立于 GPT", () => {
  assert.equal(MODEL_ROUTES["grok-4"].contextId, 11772)
  assert.equal(MODEL_ROUTES["gpt-6-luna"].contextId, 11899)
})

test("dan 走 customId", () => {
  assert.equal(MODEL_ROUTES.dan.customId, "chatbot-8ff9wv")
  assert.equal(MODEL_ROUTES.dan.botId, "")
})

test("单条字符上限 8000", () => {
  assert.equal(MAX_MESSAGE_CHARS, 8000)
})

test("历史预算 24000 字符", () => {
  assert.equal(MAX_HISTORY_CHARS, 24000)
})

// ---- history ----
test("textOfContent 平铺部件数组", () => {
  const text = textOfContent([
    { type: "text", text: "你好" },
    { type: "image_url", image_url: { url: "https://example.com/a.png" } },
    { type: "text", text: "看这张图" },
  ])
  assert.equal(text, "你好\n[图片已省略：本通道不转发图片]\n看这张图")
})

test("textOfContent 兼容字符串", () => {
  assert.equal(textOfContent("hi"), "hi")
  assert.equal(textOfContent(null), "")
})

test("buildHistory 折叠 system，保留 You:/AI: 前缀", () => {
  const { systemText, historyText } = buildHistory([
    { role: "system", content: "你是助手" },
    { role: "user", content: "问题一" },
    { role: "assistant", content: "回答一" },
    { role: "user", content: "问题二" },
  ])
  assert.equal(systemText, "你是助手")
  assert.equal(historyText, "You: 问题一\n\nAI: 回答一\n\nYou: 问题二")
})

test("chatIdFor 对同一 key 稳定、不同 key 分离", async () => {
  const a1 = await chatIdFor("conv-a")
  const a2 = await chatIdFor("conv-a")
  const b = await chatIdFor("conv-b")
  assert.equal(a1, a2)
  assert.notEqual(a1, b)
  assert.match(a1, /^y2a-[0-9a-f]{20}$/)
})

test("chatIdFor 空 key 用 shared", async () => {
  assert.equal(await chatIdFor(null), "y2a-shared")
})

// ---- upstream ----
test("classifyUpstream 识别法文/英文限流文案", () => {
  assert.equal(classifyUpstream(500, "Vous envoyez des messages trop vite"), "rate_limited")
  assert.equal(classifyUpstream(500, "Too many new conversations"), "rate_limited")
  assert.equal(classifyUpstream(500, "please wait a moment"), "rate_limited")
})

test("classifyUpstream 识别会话失效", () => {
  assert.equal(classifyUpstream(403, "Invalid nonce"), "session_expired")
  assert.equal(classifyUpstream(500, "session expired"), "session_expired")
})

test("classifyUpstream 兜底 upstream_error", () => {
  assert.equal(classifyUpstream(500, "Oops! Something went wrong on the server."), "upstream_error")
})

test("startSessionUrl / submitUrl 拼接", () => {
  assert.equal(startSessionUrl("https://www.yiaho.com/en/"), "https://www.yiaho.com/en/wp-json/mwai/v1/start_session")
  assert.equal(submitUrl("https://www.yiaho.com/en"), "https://www.yiaho.com/en/wp-json/mwai-ui/v1/chats/submit")
})

// ---- relay ----
async function* ofStrings(items) {
  for (const item of items) yield item
}

test("frames 解析 data: 行与裸 JSON 行", async () => {
  const collected = []
  for await (const frame of frames(ofStrings(['data: {"a":1}\n\n{"b":2}\n', "data: [x]\n"]))) {
    collected.push(frame)
  }
  assert.deepEqual(collected, ['{"a":1}', '{"b":2}', "[x]"])
})

test("sseToOpenAI 转发 live 增量并以 [DONE] 收尾", async () => {
  const source = ofStrings([
    'data: {"type":"live","data":"你"}\n\n',
    'data: {"type":"live","data":"好"}\n\n',
    'data: {"type":"end","data":{"reply":"你好","responseId":"r1"}}\n\n',
  ])
  const out = []
  for await (const chunk of sseToOpenAI(source, { model: "gpt-6-luna" })) {
    out.push(chunk)
  }
  const parsed = out.filter((c) => c.startsWith("data: ") && c !== "data: [DONE]\n\n").map((c) => JSON.parse(c.slice(6)))
  assert.equal(parsed[0].choices[0].delta.role, "assistant")
  const deltas = parsed.slice(1, -1).map((c) => c.choices[0].delta.content).filter(Boolean).join("")
  assert.equal(deltas, "你好")
  assert.equal(parsed.at(-1).choices[0].finish_reason, "stop")
  assert.equal(out.at(-1), "data: [DONE]\n\n")
})

test("sseToOpenAI 对 end 帧全文只发未发过的后缀（不重复）", async () => {
  const source = ofStrings([
    'data: {"type":"live","data":"ABC"}\n\n',
    'data: {"type":"end","data":{"reply":"ABC"}}\n\n',
  ])
  const out = []
  for await (const chunk of sseToOpenAI(source, { model: "m" })) {
    out.push(chunk)
  }
  const deltas = out
    .filter((c) => c.startsWith("data: ") && c !== "data: [DONE]\n\n")
    .map((c) => JSON.parse(c.slice(6)))
    .filter((c) => typeof c.choices[0].delta.content === "string")
    .map((c) => c.choices[0].delta.content)
    .join("")
  assert.equal(deltas, "ABC")
})

test("collectText 汇总 live 帧", async () => {
  const source = ofStrings(['data: {"type":"live","data":"部"}\n\n', 'data: {"type":"live","data":"分"}\n\n'])
  assert.equal(await collectText(source), "部分")
})

test("sseToOpenAI 对 end 帧字符串化 JSON data 二次解析（真机怪癖回归）", async () => {
  // 真机实锤：end 帧 data 有时是 "{\"success\":true,\"reply\":...}" 字符串
  const inner = JSON.stringify({ success: true, reply: "1,2,3,4,5", responseId: "r2" })
  const source = ofStrings([
    'data: {"type":"live","data":"1,2,3"}\n\n',
    `data: ${JSON.stringify({ type: "end", data: inner })}\n\n`,
  ])
  const out = []
  for await (const chunk of sseToOpenAI(source, { model: "m" })) {
    out.push(chunk)
  }
  const deltas = out
    .filter((c) => c.startsWith("data: ") && c !== "data: [DONE]\n\n")
    .map((c) => JSON.parse(c.slice(6)))
    .filter((c) => typeof c.choices[0].delta.content === "string")
    .map((c) => c.choices[0].delta.content)
    .join("")
  assert.equal(deltas, "1,2,3,4,5")
})

test("estimateUsage 按字符/4 估算", () => {
  const usage = estimateUsage(40, 8)
  assert.deepEqual(usage, { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 })
})

// ---- index 插件 ----
test("resolveModel 支持剥 yiaho/ 前缀与未知回落", () => {
  assert.equal(_internal.resolveModel("gpt-6-luna"), "gpt-6-luna")
  assert.equal(_internal.resolveModel("yiaho/grok-4"), "grok-4")
  assert.equal(_internal.resolveModel("不存在"), "gpt-6-luna")
})

test("parseToolCalls 提取 <tool_call> 并剥离正文", () => {
  const { content, calls } = _internal.parseToolCalls(
    '让我查一下。<tool_call>{"name":"lookup","arguments":{"q":"x"}}</tool_call>',
  )
  assert.equal(content, "让我查一下。")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].function.name, "lookup")
  assert.equal(JSON.parse(calls[0].function.arguments).q, "x")
})

test("parseToolCalls 无块时原样返回", () => {
  const { content, calls } = _internal.parseToolCalls("普通回答")
  assert.equal(content, "普通回答")
  assert.equal(calls.length, 0)
})

test("toolsToPrompt 注入工具清单", () => {
  const prompt = _internal.toolsToPrompt([
    { function: { name: "t1", description: "d", parameters: { type: "object" } } },
  ])
  assert.match(prompt, /You have access to these tools:/)
  assert.match(prompt, /"name":"t1"/)
})

test("toolsToPrompt 空数组返回空", () => {
  assert.equal(_internal.toolsToPrompt([]), "")
  assert.equal(_internal.toolsToPrompt(undefined), "")
})

test("deriveSessionKey 由 system+首条 user 派生且稳定", () => {
  const messages = [
    { role: "system", content: "s" },
    { role: "user", content: "u1" },
    { role: "user", content: "u2" },
  ]
  const k1 = _internal.deriveSessionKey(messages)
  const k2 = _internal.deriveSessionKey([...messages])
  assert.equal(k1, k2)
  assert.equal(k1, createHash("sha256").update("s\0u1").digest("hex").slice(0, 32))
})

test("deriveSessionKey 全空返回 null", () => {
  assert.equal(_internal.deriveSessionKey([{ role: "user", content: "" }]), null)
})

test("插件工厂返回 config/auth/provider 三段", async () => {
  const plugin = await YiahoPlugin({}, {})
  assert.equal(typeof plugin.config, "function")
  assert.equal(plugin.auth.provider, "yiaho")
  assert.equal(plugin.provider.id, "yiaho")
  assert.equal(typeof plugin.auth.loader, "function")
})

test("config 填充 provider 目录", async () => {
  const plugin = await YiahoPlugin({}, {})
  const cfg = {}
  const provider = await plugin.config(cfg)
  assert.equal(provider.name, "Yiaho")
  assert.equal(Object.keys(provider.models).length, 18)
  assert.equal(provider.models["gpt-6-luna"].free, true)
})

test("provider.models 返回静态表", async () => {
  const plugin = await YiahoPlugin({}, {})
  const table = await plugin.provider.models()
  assert.equal(Object.keys(table).length, 18)
})

test("loader.fetch /models 由目录回答", async () => {
  const plugin = await YiahoPlugin({}, {})
  const loader = await plugin.auth.loader()
  const res = await loader.fetch("http://localhost/v1/models", { method: "GET" })
  const json = await res.json()
  assert.equal(json.object, "list")
  assert.equal(json.data.length, 18)
})

test("loader.fetch 拒绝非 chat/completions 路径", async () => {
  const plugin = await YiahoPlugin({}, {})
  const loader = await plugin.auth.loader()
  const res = await loader.fetch("http://localhost/v1/embeddings", { method: "POST" })
  assert.equal(res.status, 501)
})

test("loader.fetch chat 主路：端到端 mock 上游（非流式）", async () => {
  const calls = []
  const mockFetch = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    if (/start_session/.test(String(url))) {
      return new Response(JSON.stringify({ sessionId: "s-1", restNonce: "n-1" }), { status: 200 })
    }
    if (/chats\/submit/.test(String(url))) {
      const body = JSON.parse(init.body)
      assert.equal(body.session, "s-1")
      assert.equal(body.botId, "chatbot-gpt-6-luna-en")
      assert.equal(body.chatId.startsWith("y2a-"), true)
      // 无 system/工具时 newMessage 直接是用户消息（与 Python 版行为一致）
      assert.equal(body.newMessage, "你好")
      return new Response(JSON.stringify({ success: true, reply: "你好，我是 GPT-6。", responseId: "r-9" }), { status: 200 })
    }
    return new Response("not found", { status: 404 })
  }
  const plugin = await YiahoPlugin({}, { fetch: mockFetch })
  const loader = await plugin.auth.loader()
  const res = await loader.fetch("http://localhost/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6-luna", messages: [{ role: "user", content: "你好" }] }),
  })
  assert.equal(res.status, 200)
  const json = await res.json()
  assert.equal(json.object, "chat.completion")
  assert.equal(json.choices[0].message.content, "你好，我是 GPT-6。")
  assert.equal(json.model, "gpt-6-luna")
  assert.equal(json.usage.total_tokens, json.usage.prompt_tokens + json.usage.completion_tokens)
  assert.equal(calls.length, 2) // start_session + submit
})

test("loader.fetch chat 主路：mock 流式 SSE", async () => {
  const mockFetch = async (url) => {
    if (/start_session/.test(String(url))) {
      return new Response(JSON.stringify({ sessionId: "s-2", restNonce: "n-2" }), { status: 200 })
    }
    const sse = 'data: {"type":"live","data":"早上"}\n\ndata: {"type":"live","data":"好"}\n\ndata: {"type":"end","data":{"reply":"早上好"}}\n\n'
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  const plugin = await YiahoPlugin({}, { fetch: mockFetch })
  const loader = await plugin.auth.loader()
  const res = await loader.fetch("http://localhost/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6", stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(res.headers.get("content-type").includes("text/event-stream"), true)
  const raw = await res.text()
  assert.match(raw, /"content":"早上"/)
  assert.match(raw, /"content":"好"/)
  assert.match(raw, /\[DONE\]/)
})

test("loader.fetch 会话复用：第二次请求不再 start_session", async () => {
  let sessionCalls = 0
  const mockFetch = async (url) => {
    if (/start_session/.test(String(url))) {
      sessionCalls += 1
      return new Response(JSON.stringify({ sessionId: "s-3", restNonce: "n-3" }), { status: 200 })
    }
    return new Response(JSON.stringify({ success: true, reply: "ok" }), { status: 200 })
  }
  const plugin = await YiahoPlugin({}, { fetch: mockFetch })
  const loader = await plugin.auth.loader()
  const body = JSON.stringify({
    model: "gpt-6-luna",
    messages: [{ role: "user", content: "同一段对话" }],
  })
  await loader.fetch("http://localhost/v1/chat/completions", { method: "POST", body })
  await loader.fetch("http://localhost/v1/chat/completions", { method: "POST", body })
  assert.equal(sessionCalls, 1)
})

test("loader.fetch 限流文案映射 429", async () => {
  const mockFetch = async (url) => {
    if (/start_session/.test(String(url))) {
      return new Response(JSON.stringify({ sessionId: "s-4", restNonce: "n-4" }), { status: 200 })
    }
    return new Response(JSON.stringify({ success: false, message: "Vous envoyez des messages trop vite" }), { status: 500 })
  }
  const plugin = await YiahoPlugin({}, { fetch: mockFetch })
  const loader = await plugin.auth.loader()
  const res = await loader.fetch("http://localhost/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6-luna", messages: [{ role: "user", content: "限流测试" }] }),
  })
  assert.equal(res.status, 429)
  const json = await res.json()
  assert.equal(json.error.code, "rate_limited")
})

test("loader.fetch 工具轮：reply 带 <tool_call> 时输出 tool_calls", async () => {
  const mockFetch = async (url) => {
    if (/start_session/.test(String(url))) {
      return new Response(JSON.stringify({ sessionId: "s-5", restNonce: "n-5" }), { status: 200 })
    }
    return new Response(
      JSON.stringify({
        success: true,
        reply: '<tool_call>{"name":"weather","arguments":{"city":"北京"}}</tool_call>',
      }),
      { status: 200 },
    )
  }
  const plugin = await YiahoPlugin({}, { fetch: mockFetch })
  const loader = await plugin.auth.loader()
  const res = await loader.fetch("http://localhost/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      model: "gpt-6-luna",
      messages: [{ role: "user", content: "北京天气" }],
      tools: [{ function: { name: "weather", description: "查天气", parameters: { type: "object" } } }],
    }),
  })
  const json = await res.json()
  assert.equal(json.choices[0].finish_reason, "tool_calls")
  assert.equal(json.choices[0].message.tool_calls[0].function.name, "weather")
  // 工具指令注入进 newMessage
})

test("toolResultTurn 末条非 tool 时返回 null", () => {
  const messages = [{ role: "user", content: "q" }]
  assert.equal(_internal.toolResultTurn(messages, "q"), null)
})

test("toolResultTurn 无 assistant tool_calls 时返回 null", () => {
  const messages = [
    { role: "user", content: "q" },
    { role: "assistant", content: "普通回答" },
    { role: "tool", content: "ok" },
  ]
  assert.equal(_internal.toolResultTurn(messages, "q"), null)
})

test("toolResultTurn 重构块+结果+作答指令（T2e 形态）", () => {
  const messages = [
    { role: "user", content: "q" },
    {
      role: "assistant",
      tool_calls: [
        { id: "c1", type: "function", function: { name: "get_weather", arguments: '{"city":"Osaka"}' } },
      ],
    },
    { role: "tool", content: '{"city":"Osaka","temp_c":18}' },
  ]
  const out = _internal.toolResultTurn(messages, "q")
  assert.ok(out)
  // history 截到 AI: 块，无 <tool_result> 重复
  assert.equal(out.historyText, 'You: q\n\nAI: ' + TC + '{"name":"get_weather","arguments":{"city":"Osaka"}}' + CLOSE)
  // newMessage = 块 + 结果 + 指令
  assert.ok(out.newMessage.startsWith(TC))
  assert.match(out.newMessage, /<tool_result>\n\{"city":"Osaka","temp_c":18\}\n<\/tool_result>/)
  assert.match(out.newMessage, /already been executed/)
  assert.match(out.newMessage, /Do not emit another/)
})

test("toolResultTurn arguments 非法 JSON 时原样嵌入", () => {
  const messages = [
    { role: "user", content: "q" },
    {
      role: "assistant",
      tool_calls: [{ function: { name: "f", arguments: "not-json" } }],
    },
    { role: "tool", content: "ok" },
  ]
  const out = _internal.toolResultTurn(messages, "q")
  assert.ok(out)
  assert.match(out.newMessage, /^<tool_call>/)
})

test("loader.fetch 工具结果轮：末条 tool 时 newMessage 换成结果回传（不发工具指令）", async () => {
  _internal.resetRateGate()
  let captured = null
  const mockFetch = async (url, init) => {
    if (/start_session/.test(String(url))) {
      return new Response(JSON.stringify({ sessionId: "s-9", restNonce: "n-9" }), { status: 200 })
    }
    captured = JSON.parse(init.body)
    return new Response(
      JSON.stringify({ success: true, reply: "Osaka is 18C with rain." }),
      { status: 200 },
    )
  }
  const plugin = await YiahoPlugin({}, { fetch: mockFetch })
  const loader = await plugin.auth.loader()
  const res = await loader.fetch("http://localhost/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      model: "gpt-6-luna",
      messages: [
        { role: "user", content: "What is the weather in Osaka?" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "c1", type: "function", function: { name: "get_weather", arguments: '{"city":"Osaka"}' } }],
        },
        { role: "tool", tool_call_id: "c1", content: '{"city":"Osaka","temp_c":18}' },
      ],
      tools: [{ function: { name: "get_weather", description: "查天气", parameters: { type: "object" } } }],
    }),
  })
  await res.json()
  assert.ok(captured)
  // newMessage 不含工具指令、含结果与作答指令
  assert.ok(!captured.newMessage.includes("You have access to these tools"))
  assert.ok(captured.newMessage.includes("<tool_result>"))
  assert.ok(captured.newMessage.includes("already been executed"))
  // history 截到 AI: 块（submitChat 把 historyText 拆成 messages 数组）
  const histText = captured.messages.map((m) => m.content).join("\n\n")
  assert.ok(histText.includes("You: What is the weather in Osaka?"))
  assert.ok(histText.includes("AI: " + TC))
  assert.ok(!histText.includes("<tool_result>"))
})

test("loader.fetch 空回复报 502", async () => {
  const mockFetch = async (url) => {
    if (/start_session/.test(String(url))) {
      return new Response(JSON.stringify({ sessionId: "s-6", restNonce: "n-6" }), { status: 200 })
    }
    return new Response(JSON.stringify({ success: true, reply: "" }), { status: 200 })
  }
  const plugin = await YiahoPlugin({}, { fetch: mockFetch })
  const loader = await plugin.auth.loader()
  const res = await loader.fetch("http://localhost/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6-luna", messages: [{ role: "user", content: "空" }] }),
  })
  assert.equal(res.status, 502)
})

test("loader.fetch messages 全空报 400", async () => {
  const plugin = await YiahoPlugin({}, {})
  const loader = await plugin.auth.loader()
  const res = await loader.fetch("http://localhost/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6-luna", messages: [] }),
  })
  assert.equal(res.status, 400)
})

test("loader.fetch 带 system 时注入 [System instructions] 包装", async () => {
  const mockFetch = async (url, init = {}) => {
    if (/start_session/.test(String(url))) {
      return new Response(JSON.stringify({ sessionId: "s-7", restNonce: "n-7" }), { status: 200 })
    }
    if (/chats\/submit/.test(String(url))) {
      const body = JSON.parse(init.body)
      assert.match(body.newMessage, /^\[System instructions\]/)
      assert.match(body.newMessage, /\[User message\]\n你是谁/)
      return new Response(JSON.stringify({ success: true, reply: "我是助手" }), { status: 200 })
    }
  }
  const plugin = await YiahoPlugin({}, { fetch: mockFetch })
  const loader = await plugin.auth.loader()
  const res = await loader.fetch("http://localhost/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      model: "gpt-6-luna",
      messages: [
        { role: "system", content: "你是一个猫娘" },
        { role: "user", content: "你是谁" },
      ],
    }),
  })
  assert.equal(res.status, 200)
  const json = await res.json()
  assert.equal(json.choices[0].message.content, "我是助手")
})

test("loader.fetch unknown model 回落默认（不 404）", async () => {
  const mockFetch = async (url) => {
    if (/start_session/.test(String(url))) {
      return new Response(JSON.stringify({ sessionId: "s-8", restNonce: "n-8" }), { status: 200 })
    }
    return new Response(JSON.stringify({ success: true, reply: "ok" }), { status: 200 })
  }
  const plugin = await YiahoPlugin({}, { fetch: mockFetch })
  const loader = await plugin.auth.loader()
  const res = await loader.fetch("http://localhost/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "no-such-model", messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(res.status, 200)
})

test("usage 显示免费通道说明", async () => {
  const plugin = await YiahoPlugin({}, {})
  const usage = await plugin.auth.usage()
  assert.match(usage.error, /10 条\/分钟/)
})
