// magpie-yiaho: SSE -> OpenAI chat.completion.chunk 中继
// 语义对齐 duckai 插件的 sseToOpenAI（帧分类 + 增量转发 + usage 估算）。
import { randomUUID } from "node:crypto"

const EMPTY_NOTE = "（yiaho 上游这次没有返回文本内容）"

// SSE 文本流 -> 帧序列（data: 行 / 裸 JSON 行）
export async function* frames(source) {
  let buf = ""
  for await (const chunk of source ?? []) {
    buf += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)
    for (;;) {
      const nl = buf.search(/\r?\n/)
      if (nl < 0) break
      const line = buf.slice(0, nl)
      buf = buf.slice(nl + (buf[nl] === "\r" ? 2 : 1))
      const t = line.trim()
      if (!t) continue
      if (t.startsWith("data:")) yield t.slice(5).trim()
      else if (!t.startsWith(":") && !/^(?:event|id|retry):/.test(t)) yield t // 裸帧行
    }
  }
  const tail = buf.trim()
  if (tail) {
    if (tail.startsWith("data:")) yield tail.slice(5).trim()
    else if (!/^(?:event|id|retry):/.test(tail)) yield tail
  }
}

// AI Engine 帧 -> OpenAI chat.completion.chunk（流式增量）
export async function* sseToOpenAI(source, { model, promptChars = 0 } = {}) {
  const id = `chatcmpl-${randomUUID().slice(0, 24)}`
  const created = Math.floor(Date.now() / 1000)
  let text = ""
  let sawAny = false

  const chunkJson = (delta, finishReason = null, usage) => {
    const obj = {
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    }
    if (usage) obj.usage = usage
    return `data: ${JSON.stringify(obj)}\n\n`
  }

  // 首个 role delta（OpenAI 惯例）
  yield chunkJson({ role: "assistant", content: "" })

  for await (const frame of frames(source)) {
    let body
    try { body = JSON.parse(frame) } catch { continue }
    if (body?.success === false) {
      const message = String(body.message ?? "yiaho upstream error")
      throw new Error(message)
    }
    // AI Engine 三种事件形状：{type:"live",data:"增量"} / {type:"end",data:{reply}} / {type:"error",data:"..."}
    if (body.type === "live" || body.type === "end") {
      let data = body.data
      // 上游怪癖（2026-12-07 真机实锤）：end 帧的 data 有时是整个 end JSON
      // 序列化后的字符串（"{\"success\":true,\"reply\":...}"），需二次解析。
      if (body.type === "end" && typeof data === "string") {
        try {
          const inner = JSON.parse(data)
          if (inner && typeof inner === "object") data = inner
        } catch { /* 纯文本结尾，保持原样 */ }
      }
      let piece = ""
      if (typeof data === "string") piece = data
      else if (data && typeof data === "object") {
        if (body.type === "end" && data.success === false) {
          throw new Error(data.message || "yiaho upstream error")
        }
        if (typeof data.reply === "string") piece = data.reply
      }
      if (piece) {
        // end 帧的 reply 是全文；live 帧是增量 -> 只发未发过的后缀
        const delta = body.type === "end" ? (text.startsWith(piece) ? "" : piece.slice(text.length)) : piece
        text = body.type === "end" ? piece : text + piece
        if (delta) {
          sawAny = true
          yield chunkJson({ content: delta })
        }
      }
    }
  }

  if (!sawAny && !text) {
    yield chunkJson({ content: EMPTY_NOTE })
  }
  yield chunkJson({}, "stop")
  yield `data: [DONE]\n\n`
}

// 非流式收集（blocking 请求）：把上游 SSE/JSON 收敛成完整文本
export async function collectText(source) {
  let text = ""
  for await (const frame of frames(source)) {
    try {
      const body = JSON.parse(frame)
      if (typeof body?.data === "string") text += body.data
      else if (typeof body?.reply === "string") text = body.reply
    } catch { /* 忽略无法解析的行 */ }
  }
  return text
}

export function estimateUsage(promptChars, completionChars) {
  const prompt = Math.max(1, Math.round(promptChars / 4))
  const completion = Math.max(1, Math.round(completionChars / 4))
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
}
