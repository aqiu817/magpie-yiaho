// magpie-yiaho: yiaho.com WordPress AI Engine upstream client
// 协议链路（Python yiaho2api 实测结论的 JS 移植）：
//   1. POST /wp-json/mwai/v1/start_session  （可能 307 + set-cookie o2s-chl，重放即过）
//   2. POST /wp-json/mwai-ui/v1/chats/submit （带 X-WP-Nonce）
// 响应形状：
//   非流式 JSON { success, reply, responseId, ... }
//   流式 SSE  data: {"type":"live"|"end","data":...}
import { START_SESSION_PATH, SUBMIT_PATH, BASE_URL, PAGE_URL } from "./context.mjs"

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36"

function baseOf(chatBase) {
  return String(chatBase ?? BASE_URL).replace(/\/+$/, "")
}

// o2s-chl cookie 由 magpie 宿主跨请求维持；首次 307 后由调用方回填
let wafCookie = ""

export function startSessionUrl(chatBase) {
  return `${baseOf(chatBase)}${START_SESSION_PATH}`
}

export function submitUrl(chatBase) {
  return `${baseOf(chatBase)}${SUBMIT_PATH}`
}

export function wafCookieHeader() {
  return wafCookie || undefined
}

export function adoptWafCookie(setCookieValue) {
  if (setCookieValue) wafCookie = setCookieValue
}

// 上游错误分类：限流 / 会话失效 / 其他（响应体文本判定，上游把限流包成 HTTP 500）
export function classifyUpstream(status, text) {
  const lowered = String(text ?? "").toLowerCase()
  if (
    lowered.includes("trop de nouvelles conversations") ||
    lowered.includes("too many new conversations") ||
    lowered.includes("trop de messages") ||
    lowered.includes("too many messages") ||
    lowered.includes("trop vite") ||
    lowered.includes("too fast") ||
    lowered.includes("patientez") ||
    lowered.includes("please wait") ||
    // AI Engine 探测过频的升级处罚：连接级聊天临时封禁（实测几十分钟级）
    lowered.includes("temporairement suspendu") ||
    lowered.includes("temporarily suspended")
  ) {
    return "rate_limited"
  }
  if (
    lowered.includes("nonce") ||
    lowered.includes("session") ||
    lowered.includes("forbidden") ||
    lowered.includes("expired")
  ) {
    return "session_expired"
  }
  return "upstream_error"
}

export { UA }

// 建上游会话：POST start_session（空 JSON body）-> { sessionId, restNonce }
// WAF 实锤（2026-12-07 真机）：首跳 307 + set-cookie o2s-chl，重放同一 URL 即 200。
// Node fetch 自动跟 redirect 不会回带 cookie → redirect count exceeded，必须手动两跳。
export async function startSession({ chatBase, fetchImpl = fetch, signal, cookies } = {}) {
  const first = await fetchImpl(startSessionUrl(chatBase), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": UA,
      referer: PAGE_URL,
      origin: baseOf(chatBase),
      ...(cookies ? { cookie: cookies } : {}),
    },
    body: "{}",
    redirect: "manual",
    signal,
  })
  const setCookies = first.headers.getSetCookie?.() ?? []
  const jar = mergeCookies(cookies, first.headers)
  if (first.status >= 300 && first.status < 400 && jar) {
    const second = await fetchImpl(startSessionUrl(chatBase), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": UA,
        referer: PAGE_URL,
        origin: baseOf(chatBase),
        cookie: jar,
      },
      body: "{}",
      signal,
    })
    return finishStartSession(second, cookies)
  }
  if (first.status >= 300 && first.status < 400) {
    throw new Error(`yiaho start_session 重定向 ${first.status} 但未取得 cookie（WAF 拦截）`)
  }
  return finishStartSession(first, cookies)
}

async function finishStartSession(res, cookies) {
  const text = await res.text().catch(() => "")
  if (!res.ok) {
    throw Object.assign(new Error(`yiaho start_session 失败 HTTP ${res.status}: ${text.slice(0, 200)}`), {
      status: res.status,
    })
  }
  let data
  try { data = JSON.parse(text) } catch {
    throw new Error(`yiaho start_session 返回非 JSON：${text.slice(0, 200)}`)
  }
  const sessionId = data.sessionId ?? data.session_id
  const restNonce = data.restNonce ?? data.rest_nonce
  if (!sessionId || sessionId === "N/A") throw new Error("yiaho start_session 未返回 sessionId")
  if (!restNonce) throw new Error("yiaho start_session 未返回 restNonce")
  return { sessionId, restNonce, cookies: mergeCookies(cookies, res.headers) }
}

// 提交对话：POST chats/submit（AI Engine 报文形状）
export async function submitChat({ chatBase, session, chatId, botId, customId, contextId, historyText, newMessage, stream, signal, cookies, fetchImpl = fetch }) {
  const payload = {
    botId: botId ?? null,
    customId: customId ?? null,
    session: session.sessionId,
    chatId: chatId ?? "y2a-shared",
    contextId: contextId ?? 11899,
    messages: String(historyText ?? "")
      .split("\n\n")
      .filter(Boolean)
      .map((content, i) => ({
        id: `${session.sessionId}-${i}`,
        role: content.startsWith("AI: ") ? "assistant" : "user",
        content,
        who: content.startsWith("AI: ") ? "AI: " : "You: ",
      })),
    newMessage,
    newFileId: null,
    newFileIds: null,
    stream: Boolean(stream),
  }
  // 与 startSession 同款：submit 首跳也可能吃 307 + o2s-chl，手动两跳重放 cookie
  const first = await fetchImpl(submitUrl(chatBase), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": UA,
      referer: PAGE_URL,
      origin: baseOf(chatBase),
      "x-wp-nonce": session.restNonce,
      ...(cookies ? { cookie: cookies } : {}),
    },
    body: JSON.stringify(payload),
    redirect: "manual",
    signal,
  })
  const jar = mergeCookies(cookies, first.headers)
  if (first.status >= 300 && first.status < 400 && jar) {
    const second = await fetchImpl(submitUrl(chatBase), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": UA,
        referer: PAGE_URL,
        origin: baseOf(chatBase),
        "x-wp-nonce": session.restNonce,
        cookie: jar,
      },
      body: JSON.stringify(payload),
      signal,
    })
    return second
  }
  return first
}

// 合并 Set-Cookie 到已有 cookie 头（简化 cookie jar）
function mergeCookies(oldCookies, headers) {
  const setCookies = headers?.getSetCookie?.() ?? []
  if (setCookies.length === 0) return oldCookies
  const jar = new Map()
  for (const pair of String(oldCookies ?? "").split(";")) {
    const idx = pair.indexOf("=")
    if (idx > 0) jar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim())
  }
  for (const sc of setCookies) {
    const first = String(sc).split(";")[0]
    const idx = first.indexOf("=")
    if (idx > 0) jar.set(first.slice(0, idx).trim(), first.slice(idx + 1).trim())
  }
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ")
}
