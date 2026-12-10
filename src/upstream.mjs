// magpie-yiaho: yiaho.com WordPress AI Engine upstream client
// 协议链路（Python yiaho2api 实测结论的 JS 移植）：
//   1. POST /wp-json/mwai/v1/start_session  （可能 307 + set-cookie o2s-chl，重放即过）
//   2. POST /wp-json/mwai-ui/v1/chats/submit （带 X-WP-Nonce）
// 响应形状：
//   非流式 JSON { success, reply, responseId, ... }
//   流式 SSE  data: {"type":"live"|"end","data":...}
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { dirname } from "node:path"
import { START_SESSION_PATH, SUBMIT_PATH, BASE_URL, PAGE_URL } from "./context.mjs"

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36"

function baseOf(chatBase) {
  return String(chatBase ?? BASE_URL).replace(/\/+$/, "")
}

// o2s-chl cookie：进程内存 + 文件持久化（magpie 重启后进程内存清空，
// WAF 对无 cookie 的裸请求硬拦 503 挑战页——2026-12-10 实锤，文件层兜底）
let wafCookie = ""
const WAF_COOKIE_FILE = process.env.MAGPIE_YIAHO_WAF_COOKIE || join(tmpdir(), "yiaho-waf-cookies.txt")

try {
  if (existsSync(WAF_COOKIE_FILE)) {
    wafCookie = readFileSync(WAF_COOKIE_FILE, "utf8").trim()
  }
} catch {}

function persistWafCookie() {
  try {
    writeFileSync(WAF_COOKIE_FILE, wafCookie, "utf8")
  } catch {}
}

// 响应是否为 WAF 挑战页（o2switch Tiger Protect：503 + 挑战正文特征）
export function isChallenge(status, text) {
  return status === 503 && /Security check|js-chl-form|Tiger Protect/i.test(String(text ?? ""))
}

// WAF 自动重求解：python 子进程跑 solver/solve.py（curl_cffi chrome 指纹三步）。
// 环境要求：python3 + curl_cffi；求解器缺件/失败返回 null（上层把 503 透传给客户端）。
// 具备节流：同时只允许一个求解进程，其余请求直接复用正在跑的结果。
let solving = null
export function solveChallenge() {
  if (solving) return solving
  const script = join(dirname(fileURLToPath(import.meta.url)), "..", "solver", "solve.py")
  const py = process.env.MAGPIE_YIAHO_PYTHON || "python"
  solving = new Promise((resolve) => {
    const child = spawn(py, ["-I", script], { stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    let timer = setTimeout(() => child.kill(), 90_000)
    child.stdout.on("data", (d) => (out += d))
    child.on("error", () => { clearTimeout(timer); solving = null; resolve(null) })
    child.on("close", (code) => {
      clearTimeout(timer)
      solving = null
      try {
        const j = JSON.parse(out)
        resolve(code === 0 && j.ok ? j.cookie : null)
      } catch {
        resolve(null)
      }
    })
  })
  return solving
}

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
  if (setCookieValue) {
    wafCookie = setCookieValue
    persistWafCookie()
  }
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
  const jar = mergeCookies(cookies, first.headers)
  if (jar) adoptWafCookie(jar)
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
    const jar2 = mergeCookies(jar, second.headers)
    if (jar2) adoptWafCookie(jar2)
    return finishStartSession(second, jar)
  }
  if (first.status >= 300 && first.status < 400) {
    throw new Error(`yiaho start_session 重定向 ${first.status} 但未取得 cookie（WAF 拦截）`)
  }
  return finishStartSession(first, cookies)
}

async function finishStartSession(res, cookies) {
  const text = await res.text().catch(() => "")
  if (!res.ok) {
    // 用完整原文判定挑战：挑战特征词在页面中段，
    // 截断 200 字符后 isChallenge 全遗漏（2026-12-10 真机实锤）
    if (isChallenge(res.status, text)) {
      throw Object.assign(
        new Error(`yiaho start_session failed HTTP ${res.status}: [WAF-CHALLENGE]`),
        { status: res.status, challenge: true },
      )
    }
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
  const finalCookies = mergeCookies(cookies, res.headers)
  if (finalCookies) adoptWafCookie(finalCookies)
  return { sessionId, restNonce, cookies: finalCookies }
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
