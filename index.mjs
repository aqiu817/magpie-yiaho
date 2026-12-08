// magpie-yiaho: magpie provider plugin for yiaho.com
// 上游 = WordPress + AI Engine Pro（免费网页聊天机器人，无需账号）。
// 协议与限制结论来自同目录 yiaho2api（Python 原版）的实测：单条 8000 字符、
// 约 10 条/分钟限流、限流/会话失效都包成 HTTP 500 + 文本。
import { createHash, randomUUID } from "node:crypto"

import {
  BASE_URL,
  MAX_HISTORY_CHARS,
  MAX_MESSAGE_CHARS,
  MODEL_LIMITS,
  MODEL_ROUTES,
  MESSAGES_PER_MINUTE,
  PROVIDER,
  PROVIDER_NAME,
} from "./src/context.mjs"
import { buildHistory, chatIdFor, textOfContent } from "./src/history.mjs"
import { classifyUpstream, startSession, submitChat } from "./src/upstream.mjs"
import { collectText, estimateUsage, frames, sseToOpenAI } from "./src/relay.mjs"

const NO_EXPIRY = 0
const ANON_ACCESS = "anonymous"

// ---- 上游会话池（进程级）：conversationKey -> { sessionId, restNonce, at } ----
// AI Engine 的 nonce 有效期约 30 分钟；过期后由 401/会话错误自动重建。
const SESSION_TTL_MS = 25 * 60 * 1000
const sessions = new Map()

function getSession(key) {
  const hit = sessions.get(key)
  if (hit && Date.now() - hit.at < SESSION_TTL_MS) return hit
  sessions.delete(key)
  return null
}

function putSession(key, session) {
  sessions.set(key, { ...session, at: Date.now() })
  if (sessions.size > 256) {
    const oldest = sessions.keys().next().value
    sessions.delete(oldest)
  }
}

// ---- 出站滑窗闸：上游约 10 条/分钟，超出排队等待而不是失败 ----
const gate = { hits: [] }
async function rateGate() {
  for (;;) {
    const now = Date.now()
    gate.hits = gate.hits.filter((t) => now - t < 60_000)
    if (gate.hits.length < MESSAGES_PER_MINUTE) {
      gate.hits.push(now)
      return
    }
    const wait = 60_000 - (now - gate.hits[0])
    await new Promise((r) => setTimeout(r, Math.max(200, Math.min(wait, 5000))))
  }
}

// ---- 模型目录 ----
function magpieModel(id) {
  const route = MODEL_ROUTES[id] ?? {}
  const label = id === "dan" ? "DAN" : id
  return {
    id,
    name: label,
    limit: { ...MODEL_LIMITS },
    tool_call: true, // 提示词桥接（上游无 tools 参数，用 <tool_call> 协议模拟）
    attachment: false, // 图片上传链路依赖 multipart + WAF 307 重放，M1 不暴露
    reasoning: false,
    free: true,
    tag: "yiaho 免费通道",
  }
}

function staticTable() {
  return Object.fromEntries(Object.keys(MODEL_ROUTES).map((id) => [id, magpieModel(id)]))
}

function resolveModel(rawModel) {
  const id = String(rawModel ?? "").trim()
  if (MODEL_ROUTES[id]) return id
  const bare = id.replace(/^yiaho\//i, "")
  if (MODEL_ROUTES[bare]) return bare
  // 未知模型回落默认（与 Python 版 glm2api 兼容行为一致）
  return "gpt-6-luna"
}

// ---- 对话键派生：system + 首条 user 文本哈希（同 Python 版 history 策略）----
function deriveSessionKey(messages) {
  let systemText = ""
  let firstUser = ""
  for (const m of Array.isArray(messages) ? messages : []) {
    const role = String(m?.role ?? "").toLowerCase()
    const text = textOfContent(m?.content)
    if (!text) continue
    if ((role === "system" || role === "developer") && !systemText) systemText = text
    else if (role === "user" && !firstUser) firstUser = text
    if (systemText && firstUser) break
  }
  const seed = `${systemText}\0${firstUser}`
  if (!seed.trim().replace(/\0/g, "")) return null
  return createHash("sha256").update(seed).digest("hex").slice(0, 32)
}

function errorResponse(status, code, message, extraHeaders = {}) {
  const errType =
    status === 400 || status === 404 || status === 422
      ? "invalid_request_error"
      : status === 429
        ? "rate_limit_error"
        : "api_error"
  return new Response(
    JSON.stringify({ error: { message, type: errType, code, status } }),
    { status, headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders } },
  )
}

function urlOf(input) {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.href
  if (input?.url) return String(input.url)
  return ""
}

async function bodyTextOf(input, init) {
  const body = init?.body
  if (typeof body === "string") return body
  if (body instanceof Uint8Array) return new TextDecoder().decode(body)
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body))
  if (body && typeof body.text === "function") return await body.text()
  if (input instanceof Request) return await input.text()
  return ""
}

// ---- 工具桥：OpenAI tools -> 提示词注入；回复里解析 <tool_call> 块 ----
// ---- 工具桥：OpenAI tools -> 提示词注入；回复里解析 <tool_call> 块 ----
// v1f 修正措辞（2026-12-09 真机二分实锤：指令里的 <tool_result> 格式说明是毒药——
// 模型看到它就出戏拒答（v1e 与 v1f 唯一变量，吐块 100%→0%）。
// 工具结果实际经下一轮 history 的 <tool_result> 块回传（见 buildHistory），无需预告格式。
const TC = "<tool_call>"
const CLOSE = "</tool_call>"
const TOOL_INSTRUCTION = (toolsJson) => [
  "You have access to these tools:",
  toolsJson,
  "",
  "When a request maps to one of these tools, your ENTIRE reply must be exactly this block and nothing else:",
  TC + '{"name": "<tool_name>", "arguments": {<arguments>}}' + CLOSE,
  "Do not wrap it in a code fence. Do not say you cannot. Do not explain. Just emit the block.",
  "",
  "Example: if the tools above include get_weather and the user asks about Paris, your entire reply must be exactly:",
  TC + '{"name": "get_weather", "arguments": {"city": "Paris"}}' + CLOSE,
  "",
  "If no tool matches the request, answer normally without any " + TC + " block.",
].join("\n")

function toolsToPrompt(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return ""
  const blocks = []
  for (const tool of tools) {
    const fn = tool?.function ?? {}
    const name = String(fn.name ?? "").trim()
    if (!name) continue
    blocks.push(
      JSON.stringify({
        name,
        description: String(fn.description ?? "").trim(),
        parameters: fn.parameters ?? { type: "object", properties: {} },
      }),
    )
  }
  if (blocks.length === 0) return ""
  return TOOL_INSTRUCTION(blocks.join("\n"))
}

const TOOL_CALL_RE = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi

function parseToolCalls(text) {
  if (!text) return { content: text ?? "", calls: [] }
  const calls = []
  let m
  while ((m = TOOL_CALL_RE.exec(text)) !== null) {
    let parsed
    try { parsed = JSON.parse(m[1].trim()) } catch { continue }
    const name = parsed?.name ?? parsed?.tool
    if (!name) continue
    let args = parsed.arguments ?? parsed.parameters ?? parsed.args ?? {}
    if (typeof args !== "string") args = JSON.stringify(args)
    calls.push({
      id: `call_${randomUUID().slice(0, 24)}`,
      type: "function",
      function: { name: String(name), arguments: args },
    })
  }
  if (calls.length === 0) return { content: text, calls: [] }
  // 有工具调用时正文取第一个块之前的散文（之后的通常是噪音）
  const head = text.slice(0, text.search(TOOL_CALL_RE))
  return { content: head.trim(), calls }
}

// ---- chat 主路 ----
async function relayChat({ body, signal, fetchImpl }) {
  const wantsStream = body?.stream === true
  const rawModel = body?.model
  const modelId = resolveModel(rawModel)
  const route = MODEL_ROUTES[modelId]
  const messages = Array.isArray(body?.messages) ? body.messages : []
  if (messages.length === 0) {
    return errorResponse(400, "invalid_request", "请求里没有任何可发送的内容（messages 全为空）")
  }

  const sessionKey = deriveSessionKey(messages)
  const chatId = await chatIdFor(sessionKey)

  // 取/建上游会话
  let session = sessionKey ? getSession(sessionKey) : null
  if (!session) {
    try {
      session = await startSession({ chatBase: BASE_URL, fetchImpl, signal })
    } catch (error) {
      return errorResponse(503, "upstream_unavailable", `yiaho 建会话失败：${error.message}`)
    }
    if (sessionKey) putSession(sessionKey, session)
  }

  // 组报文：system 折叠 + 工具指令注入 + 历史 + 本轮消息
  // 与 Python 版一致：无 system/工具时直接发用户消息（少一层包装，省字符预算）
  // 工具指令单独走（2026-12-09 真机实锤：few-shot 措辞套 [System instructions] 包装后
  // 模型服从率归零；直发 user 消息 9/14 吐块）——只有 system/工具并存时才合流。
  const { systemText, historyText } = buildHistory(messages)
  const toolPrompt = toolsToPrompt(body?.tools)
  const lastUser = [...messages].reverse().find((m) => String(m?.role ?? "").toLowerCase() === "user")
  const userText = textOfContent(lastUser?.content)
  let newMessage
  if (toolPrompt && !systemText) {
    // 纯工具流：few-shot 指令直发（不带 system 包装，服从率最高）
    newMessage = `${toolPrompt}\n\nUser: ${userText}`
  } else if (toolPrompt && systemText) {
    newMessage = `[System instructions]\n${systemText}\n\n${toolPrompt}\n\n[User message]\n${userText}`
  } else if (systemText) {
    newMessage = `[System instructions]\n${systemText}\n\n[User message]\n${userText}`
  } else {
    newMessage = userText
  }

  await rateGate()
  const res = await submitChat({
    chatBase: BASE_URL,
    session,
    chatId,
    botId: route.customId ? null : route.botId,
    customId: route.customId ?? null,
    contextId: route.contextId,
    historyText,
    newMessage,
    stream: wantsStream,
    signal,
    fetchImpl,
  })

  const text = await res.clone().text().catch(() => "")
  if (!res.ok) {
    const kind = classifyUpstream(res.status, text)
    if (kind === "session_expired" && sessionKey) sessions.delete(sessionKey)
    const message =
      kind === "rate_limited"
        ? `yiaho 上游限流（约 ${MESSAGES_PER_MINUTE} 条/分钟）：${text.replace(/\s+/g, " ").slice(0, 200)}`
        : kind === "session_expired"
          ? `yiaho 会话失效，已重建会话，请重试：${text.replace(/\s+/g, " ").slice(0, 200)}`
          : `yiaho 上游错误 HTTP ${res.status}：${text.replace(/\s+/g, " ").slice(0, 200)}`
    return errorResponse(kind === "rate_limited" ? 429 : 502, kind, message)
  }

  const modelLabel = String(rawModel ?? modelId)
  if (wantsStream) {
    return new Response(
      sseToOpenAI(textChunks(res.body?.getReader?.()), { model: modelLabel, promptChars: userText.length }),
      { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } },
    )
  }

  // 非流式：上游可能回 JSON（{reply}）或 SSE（stream:true 才有，这里不会发生）；
  // AI Engine 对 stream:false 返回 JSON。
  let reply = ""
  let responseId = null
  try {
    const json = JSON.parse(text)
    reply = String(json.reply ?? "")
    responseId = json.responseId ?? null
    if (json.success === false) {
      return errorResponse(502, classifyUpstream(res.status, json.message ?? ""), String(json.message ?? "yiaho 上游返回失败"))
    }
  } catch {
    reply = await collectText(textChunks(res.body?.getReader?.()))
  }
  const { content, calls } = parseToolCalls(reply)
  const visible = calls.length > 0 ? content : reply
  if (!visible && calls.length === 0) {
    return errorResponse(502, "upstream_error", "yiaho 上游返回空回复")
  }
  return new Response(
    JSON.stringify({
      id: responseId ?? `chatcmpl-${randomUUID().slice(0, 24)}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: modelLabel,
      choices: [
        calls.length > 0
          ? { index: 0, message: { role: "assistant", content: visible || null, tool_calls: calls }, finish_reason: "tool_calls" }
          : { index: 0, message: { role: "assistant", content: visible }, finish_reason: "stop" },
      ],
      usage: estimateUsage(userText.length, visible.length),
    }),
    { status: 200, headers: { "content-type": "application/json; charset=utf-8" } },
  )
}

async function* textChunks(reader) {
  const decoder = new TextDecoder()
  if (!reader) return
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      const text = decoder.decode(value, { stream: true })
      if (text) yield text
    }
    const tail = decoder.decode()
    if (tail) yield tail
  } finally {
    try { reader.releaseLock() } catch { /* ignore */ }
  }
}

// ---- 插件工厂（magpie 约定：单次调用返回全部 hooks）----
export const YiahoPlugin = async (_input = {}, options = {}) => {
  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : fetch

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: BASE_URL,
        models: staticTable(),
      }
      return cfg.provider[PROVIDER]
    },

    auth: {
      provider: PROVIDER,
      maxConcurrency: 2, // 上游按 IP 滑窗限流（6 条/分钟闸），并发 2 足够

      methods: [
        {
          type: "oauth",
          label: "免登录匿名启用",
          async authorize() {
            return {
              url: "",
              opened: true,
              method: "auto",
              instructions:
                "yiaho.com 免费通道无需任何账号。注意上游限流约 10 条/分钟，超出会排队等待。",
              async callback() {
                return {
                  type: "success",
                  access: ANON_ACCESS,
                  refresh: "",
                  expires: NO_EXPIRY,
                  accountId: `anon-${randomUUID().slice(0, 4)}`,
                  uid: "yiaho-anon",
                }
              },
            }
          },
        },
      ],

      // 免费通道无固定额度：usage 显示限流说明
      async usage() {
        return {
          user: "yiaho 免费通道",
          error: "无固定额度；上游限流约 10 条/分钟（超出自动排队）",
        }
      },

      async loader() {
        return {
          baseURL: BASE_URL,
          apiKey: "",
          headers: {},
          async fetch(input, init) {
            const url = urlOf(input)
            const method = String(init?.method ?? "GET").toUpperCase()
            let pathname = url
            try { pathname = new URL(url).pathname } catch { /* keep raw */ }

            if (method === "GET" && /\/models\/?$/.test(pathname)) {
              const data = Object.keys(MODEL_ROUTES).map((id) => ({
                id,
                object: "model",
                created: 0,
                owned_by: PROVIDER,
                name: id,
              }))
              return new Response(JSON.stringify({ object: "list", data }), {
                status: 200,
                headers: { "content-type": "application/json; charset=utf-8" },
              })
            }

            if (!(method === "POST" && /\/chat\/completions\/?$/.test(pathname))) {
              return errorResponse(501, "not_implemented", `本插件只处理 /chat/completions 与 /models；收到 ${method} ${pathname}`)
            }

            let body
            try {
              const raw = await bodyTextOf(input, init)
              body = raw ? JSON.parse(raw) : {}
            } catch {
              return errorResponse(400, "invalid_request", "请求体不是有效 JSON")
            }

            const signals = [init?.signal].filter(Boolean)
            const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0]
            return relayChat({ body, signal, fetchImpl })
          },
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models() {
        return staticTable()
      },
    },
  }
}

export const _internal = {
  deriveSessionKey,
  getSession,
  putSession,
  rateGate,
  resolveModel,
  toolsToPrompt,
  parseToolCalls,
  staticTable,
  magpieModel,
  MAX_HISTORY_CHARS,
}
