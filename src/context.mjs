// magpie-yiaho: constants + bot route table (Python yiaho2api config.py 实测值的逐条移植)
export const PROVIDER = "yiaho"
export const PROVIDER_NAME = "Yiaho"

export const BASE_URL = "https://www.yiaho.com/en"
export const PAGE_URL = "https://www.yiaho.com/en/free-gpt-6/"
export const START_SESSION_PATH = "/wp-json/mwai/v1/start_session"
export const SUBMIT_PATH = "/wp-json/mwai-ui/v1/chats/submit"

// 上游单条消息硬上限（widget textInputMaxLength）；历史重放预算 24000 字符
export const MAX_MESSAGE_CHARS = 8000
export const MAX_HISTORY_CHARS = 24000
// 上游限流约 10 条/分钟；且短时间反复开新会话会升级成连接级临时封禁
// （2026-12-09 实测：~30 发探测后 "Trop de nouvelles conversations"，继续打 →
// "L'accès au chat est temporairement suspendu"）。闸取 6 条/分钟更稳。
export const MESSAGES_PER_MINUTE = 6

// WAF 挑战页特征（o2switch Tiger Protect）
export const CHALLENGE_MARKER = "Security check"
export const CHALLENGE_FORM_MARKER = "js-chl-form"
export const CHALLENGE_GET_URL = "https://www.yiaho.com/o2s-cgi/security-challenge?a=get-chl"
export const CHALLENGE_VERIFY_URL = "https://www.yiaho.com/o2s-cgi/security-challenge?a=verify-response"

// Python 原版 DEFAULT_BOT_MAP 的逐条移植（botId + contextId 实测值）。
// customId 路由（如 dan）：AI Engine 站点自定义 bot，payload 用 customId 字段寻址，botId 留空。
export const MODEL_ROUTES = {
  "gpt-6-luna": { botId: "chatbot-gpt-6-luna-en", contextId: 11899 },
  "gpt-6": { botId: "chatbot-gpt-6-luna-en", contextId: 11899 },
  "gpt-6-luna-fr": { botId: "chatbot-gpt-5-6", contextId: 11899 },
  "gpt-5": { botId: "chatbot-c5592p", contextId: 11744 },
  "gpt-5.4": { botId: "Chat GPT 4", contextId: 11760 },
  "gpt-5-agi": { botId: "CHATGPT-AGI", contextId: 11860 },
  "gpt-4.1": { botId: "chatbot-r5f7s5", contextId: 11872 },
  "gpt-4o": { botId: "chatbot-o6k271", contextId: 11948 },
  "grok-4": { botId: "chatbot-5fbhee", contextId: 11772 },
  "grok-4.20": { botId: "chatbot-5fbhee", contextId: 11772 },
  "grok-4-fr": { botId: "Grok4", contextId: 7826 },
  "deepseek": { botId: "deepseek-en", contextId: 16170 },
  "deepseek-fr": { botId: "deepseek", contextId: 16169 },
  "yiaho-ai": { botId: "chatbot-axpbd2", contextId: 11756 },
  "yiaho-ai-fr": { botId: "IQ 200", contextId: 11899 },
  "summarize": { botId: "chatbot-icvmsc", contextId: 12071 },
  "thesis": { botId: "chatbot-zcwbrw", contextId: 11879 },
  "dan": { botId: "", customId: "chatbot-8ff9wv", contextId: 11764 },
}

// magpie 模型目录静态表（provider.models 的兜底）
export const MODEL_LIMITS = { context: MAX_MESSAGE_CHARS, output: 4096 }
