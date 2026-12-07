// magpie-yiaho: message history -> AI Engine wire format
// 语义对齐 Python 版 translator.py 的 normalize_messages。
import { MAX_HISTORY_CHARS } from "./context.mjs"

const IMAGE_OMITTED = "[图片已省略：本通道不转发图片]"
const FILE_OMITTED = "[附件已省略：本通道不转发文件]"

// OpenAI content 部件数组 -> 纯文本
export function textOfContent(content) {
  if (content == null) return ""
  if (typeof content === "string") return content
  if (typeof content === "number" || typeof content === "boolean") return String(content)
  if (Array.isArray(content)) {
    const out = []
    for (const part of content) {
      if (part == null) continue
      const type = String(part.type ?? "")
      if (type === "text" || type === "input_text" || type === "output_text") {
        out.push(String(part.text ?? ""))
      } else if (type === "image_url" || type === "image" || type === "file" || type === "input_image" || type === "input_file") {
        out.push(type === "file" ? FILE_OMITTED : IMAGE_OMITTED)
      }
    }
    return out.filter(Boolean).join("\n")
  }
  return ""
}

// messages -> {systemText, historyText}：system 折叠，user/assistant/tool 顺序照录
export function buildHistory(messages) {
  const systemParts = []
  const historyLines = []
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== "object") continue
    const role = String(m.role ?? "user").toLowerCase()
    const text = textOfContent(m.content)
    if (!text) continue
    if (role === "system" || role === "developer") {
      systemParts.push(text)
    } else if (role === "user") {
      historyLines.push(`You: ${text}`)
    } else if (role === "assistant") {
      historyLines.push(`AI: ${text}`)
    } else if (role === "tool") {
      historyLines.push(`<tool_result>\n${text}\n</tool_result>`)
    } else {
      historyLines.push(text)
    }
  }
  return { systemText: systemParts.join("\n\n"), historyText: historyLines.join("\n\n") }
}

// 每对话 chatId：sessionKey 的 SHA-256 前 20 位 hex，前缀 y2a
export async function chatIdFor(sessionKey) {
  if (!sessionKey) return "y2a-shared"
  const data = new TextEncoder().encode(sessionKey)
  const digest = await crypto.subtle.digest("SHA-256", data)
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")
  return `y2a-${hex.slice(0, 20)}`
}

// 历史裁剪：从最旧开始丢，直到总字符 <= 预算
export function trimHistory(entries, maxChars = MAX_HISTORY_CHARS) {
  const out = [...entries]
  let total = out.reduce((sum, e) => sum + (e.content?.length ?? 0), 0)
  while (out.length > 0 && total > maxChars) {
    const removed = out.shift()
    total -= removed.content?.length ?? 0
  }
  return out
}
