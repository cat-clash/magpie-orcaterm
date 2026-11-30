// src/body.mjs —— OpenAI 请求体 → OrcaTerm 请求体
//
// 上游的形状（SPEC §1.1）只有「一个 input + 一段历史」，没有 system 字段，也没有多轮结构。
// 所以这里的活儿是把 OpenAI 的 messages 压成它认的样子：
//   · system/developer → 服务端高优先级槽位 `input.emphasisPrompt`（真正生效的地方）
//                        + `input.input` 前缀（兜底：上游改形状时不至于整段人设消失）
//   · 历史            → 纯文本 transcript 写进 `input.input`（historyMessages 恒空）
//   · 工具调用/结果    → 降级成文本轮次（上游不执行工具，SPEC §3）
//
// ⚠ `input.id` 必须是 uuid v4：用 `in-`+hex 会被上游判 `Invalid inputId`。
// ⚠ `historyMessages` 恒空：那个字段的条目类型在 `type` 而不是 `role`，填错上游在它自己
//    handler 里 `[type] is not a function`；填对了它也会把历史回显进答案里。

import { randomUUID } from "node:crypto"

import {
  DEFAULT_MODEL,
  KEEP_RECENT_MESSAGES,
  MAX_TOKENS_CAP,
  TRIM_TARGET_CHARS,
  TRIM_THRESHOLD_CHARS,
  canonicalModelId,
  modelSpecs,
  newConversationId,
} from "./context.mjs"

/** 上游对 `input.input` 提示词的首尾标记：不清不楚的拼接会让模型把人设当成用户发言。 */
const SYSTEM_OPEN = "[system instructions, higher priority than the conversation]"
const SYSTEM_CLOSE = "[end of system instructions]"
const HISTORY_OPEN = "[earlier in this conversation]"
const HISTORY_CLOSE = "[end of earlier conversation]"

/** 空输入也得给点东西：上游 `input.input` 为空会直接 400/空回复。 */
const NO_INPUT_NOTE = "(no content was given; ask briefly what is needed)"

const THINKING_BY_ID = new Map(modelSpecs().map((s) => [s.id, s.thinking]))

/**
 * 把一条 message 的 content 摊成纯文本。
 * 图片块换成 `"[image]"` 占位：presence 要让模型知道有图（真图走 files[]），
 * 但不能把 base64 灌进提示词里（几十万字符，直接把上下文顶爆）。
 */
function textOf(content) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part
        if (!part || typeof part !== "object") return ""
        if (typeof part.text === "string") return part.text
        if (part.type === "image_url" || part.type === "image" || part.type === "input_image") return "[image]"
        return ""
      })
      .filter(Boolean)
      .join("\n")
  }
  if (content == null) return ""
  return String(content)
}

/** 一条 message 的字符量：只算正文，不算结构开销（估算口径，用于裁剪判定）。 */
function charsOf(message) {
  return textOf(message?.content).length
}

function isSystemRole(message) {
  const role = message?.role
  return role === "system" || role === "developer"
}

/**
 * 从 messages 里摘出 system 文本（按出现顺序，去空，段间空行）。
 *
 * 上游没有 system 字段，这些文本最终落到 `emphasisPrompt`（服务端高优先级位，实测能压过
 * OrcaTerm 默认运维人设）。拼进 `input.input` 的那份只是兜底 —— 实测「`[System]` 段塞输入」
 * 会被当成普通用户发言，所以不能只靠它。
 */
export function extractSystem(messages) {
  const list = Array.isArray(messages) ? messages : []
  return list
    .filter(isSystemRole)
    .map((m) => textOf(m?.content).trim())
    .filter(Boolean)
    .join("\n\n")
}

/**
 * 历史裁剪：超过 `limitChars`（默认 20 万字符）就从**最老**的非 system 消息开始丢，
 * 一直丢到 `targetChars`（默认 10 万）以下并且不超过 `keepTurns` 条。
 *
 * 为什么要裁到 10 万而不是刚好 20 万：裁剪本身有代价（丢上下文），刚好卡在阈值上会让
 * 之后每个请求都重新裁一次、每次都丢掉一点点。一次裁一半，能撑很久。
 * 为什么 system 永不丢：那是人设与约束，丢了会让模型行为直接跑偏。
 * 为什么最后一条永不丢：那是用户这一轮的问题。
 *
 * @returns {{ messages: any[], trimmed: boolean, dropped: number, beforeChars: number, afterChars: number }}
 */
export function trimTranscript(
  messages,
  { limitChars = TRIM_THRESHOLD_CHARS, keepTurns = KEEP_RECENT_MESSAGES, targetChars = TRIM_TARGET_CHARS } = {},
) {
  const list = Array.isArray(messages) ? messages : []
  const beforeChars = list.reduce((n, m) => n + charsOf(m), 0)
  if (beforeChars <= limitChars) {
    return { messages: list, trimmed: false, dropped: 0, beforeChars, afterChars: beforeChars }
  }

  const kept = list.slice()
  /** 非 system 的条数：`keepTurns` 按「条」算（一条 = transcript 里一行）。 */
  let turns = kept.reduce((n, m) => n + (isSystemRole(m) ? 0 : 1), 0)
  let afterChars = beforeChars
  let dropped = 0

  while (turns > 1 && (afterChars > targetChars || turns > keepTurns)) {
    const idx = kept.findIndex((m) => !isSystemRole(m))
    if (idx < 0) break
    afterChars -= charsOf(kept[idx])
    kept.splice(idx, 1)
    turns -= 1
    dropped += 1
  }

  return {
    messages: kept,
    trimmed: dropped > 0,
    dropped,
    beforeChars,
    afterChars: Math.max(0, afterChars),
  }
}

const IMAGE_EXTS = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/bmp": "bmp",
}

/** 从内容块里取图片地址（data URI 与 http(s) 都认，OpenAI / Anthropic / Responses 三种写法）。 */
function imageUrlOf(part) {
  if (!part || typeof part !== "object") return ""
  if (part.type === "image_url" || part.type === "input_image") {
    if (typeof part.image_url === "string") return part.image_url
    if (typeof part.image_url?.url === "string") return part.image_url.url
    return ""
  }
  if (part.type === "image") {
    if (typeof part.image_url === "string") return part.image_url
    if (typeof part.image_url?.url === "string") return part.image_url.url
    // Anthropic 风格的 base64 源
    if (typeof part.source?.data === "string") {
      const media = part.source.media_type || "image/png"
      return `data:${media};base64,${part.source.data}`
    }
  }
  return ""
}

/** 图片地址 → 上游 files[] 条目；不是「图片」的地址一律不收（`javascript:` / `file:` 之类）。 */
function fileFromUrl(url, index) {
  const raw = String(url ?? "").trim()
  if (!raw) return null
  if (raw.startsWith("data:")) {
    const m = /^data:([^;,]+)?(;base64)?,/i.exec(raw)
    const media = (m?.[1] || "").toLowerCase()
    if (!media.startsWith("image/")) return null // 非图片 data URI：上游 files[] 只认图片
    const ext = IMAGE_EXTS[media] ?? "png"
    return { name: `image-${index}.${ext}`, type: "image", url: raw }
  }
  if (/^https?:\/\//i.test(raw)) {
    let name = `image-${index}`
    try {
      const u = new URL(raw)
      const base = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() ?? "")
      if (base) name = base
    } catch {
      /* 解析不了就用序号名，URL 本身照样发给上游 */
    }
    return { name, type: "image", url: raw }
  }
  return null
}

/**
 * 图片内容块 → 上游 `input.files[]`：`{ name, type, url }`。
 *
 * 三次去重：同一张图在 system/多轮里重复出现时只发一次 —— 上游按 files 里的条目计费/计上下文。
 */
export function toInputFiles(messages) {
  const list = Array.isArray(messages) ? messages : []
  const out = []
  const seen = new Set()
  for (const message of list) {
    const content = message?.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      const url = imageUrlOf(part)
      if (!url || seen.has(url)) continue
      const file = fileFromUrl(url, out.length + 1)
      if (!file) continue
      seen.add(url)
      out.push(file)
    }
  }
  return out
}

/**
 * 把客户端要的 max_tokens 夹到上游上限内。
 *
 * 上游请求体里**没有** max_tokens 字段（它的输出长度由自己决定），所以这个函数的作用是
 * 让 loader 先得到一个诚实的数字再决定往哪放（或直接不写）。返回值 `undefined` = 客户端
 * 没提要求，就不该替它编一个。
 */
export function clampMaxTokens(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return undefined
  return Math.min(Math.floor(n), MAX_TOKENS_CAP)
}

/**
 * OpenAI body → 上游 body。
 *
 * @param {any} body OpenAI 兼容请求体（`{ model, messages, ... }`）
 * @param {{ conversationId?: string, userId?: string, toolPrompt?: string }} options
 *   `toolPrompt` 是工具桥接清单（由 loader 生成），和 system 一起进 `emphasisPrompt`。
 * @returns {{
 *   conversationId: string, user: object, input: object, stream: true, emphasisPrompt: string
 * }}
 *   ⚠ 返回对象上 `emphasisPrompt` 是**不可枚举**的：契约要求它在顶层可读，但上游真正读的
 *   位置是 `input.emphasisPrompt`（两份独立实现实测如此）。不把它放到顶层可枚举，
 *   是因为腾讯这套接口对未知字段零容忍（额度接口多一个字段就回 `property xxx should not exist`），
 *   而 `JSON.stringify` 正是 loader 发给上游的那一步 —— 不可枚举就不会多发一份。
 */
export function toUpstreamBody(body, { conversationId, userId, toolPrompt = "" } = {}) {
  const rawMessages = Array.isArray(body?.messages) ? body.messages : []
  const { messages } = trimTranscript(rawMessages)

  const systemText = extractSystem(messages)
  const files = toInputFiles(messages)

  /** transcript 轮次：`role` 决定它印成 `user:` 还是 `assistant:`，`kind` 只用来判断输入落点。 */
  const turns = []
  for (const message of messages) {
    const role = message?.role ?? "user"
    if (isSystemRole(message)) continue

    if (role === "tool") {
      const text = textOf(message?.content).trim()
      if (text) {
        const id = message?.tool_call_id ?? ""
        turns.push({ role: "user", kind: "tool", content: `[tool result ${id}]\n${text}` })
      }
      continue
    }

    if (role === "assistant") {
      const text = textOf(message?.content).trim()
      if (text) turns.push({ role: "assistant", kind: "assistant", content: text })
      const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : []
      if (calls.length) {
        const desc = calls
          .map((c) => `${c?.function?.name ?? "tool"}(${c?.function?.arguments ?? ""})`)
          .join("\n")
        turns.push({ role: "assistant", kind: "call", content: `[called tool]\n${desc}` })
      }
      continue
    }

    turns.push({ role: "user", kind: "user", content: textOf(message?.content) })
  }

  // 这一轮的「提问」落在哪条上：
  //   · 最后一条是工具结果 / 工具调用 → 就是它（agent 循环：模型必须先看到工具结果才能继续）
  //   · 否则 → 最后一条 user 消息（聊天重放：assistant 那条是要被继续的回答，不是问题）
  // 其余全部当历史写进 transcript。上游没有结构化历史可用，这是唯一能保住上下文的办法。
  const last = turns.length - 1
  let inputIdx = -1
  if (last >= 0 && (turns[last].kind === "tool" || turns[last].kind === "call")) {
    inputIdx = last
  } else {
    for (let i = last; i >= 0; i--) {
      if (turns[i].kind === "user") {
        inputIdx = i
        break
      }
    }
    if (inputIdx < 0) inputIdx = last
  }

  const inputText = inputIdx >= 0 ? turns[inputIdx].content : ""
  const history = inputIdx > 0 ? turns.slice(0, inputIdx) : []

  const transcript = history
    .filter((t) => (t.content ?? "").trim())
    .map((t) => `${t.role}: ${t.content.trim()}`)
  const transcriptPrefix = transcript.length
    ? `${HISTORY_OPEN}\n${transcript.join("\n")}\n${HISTORY_CLOSE}\n\n`
    : ""

  // system 进 input.input 的那一份只是兜底 —— 真正的注入点是 emphasisPrompt。
  const systemPrefix = systemText ? `${SYSTEM_OPEN}\n${systemText}\n${SYSTEM_CLOSE}\n\n` : ""

  let content = systemPrefix + transcriptPrefix + (inputText ?? "")
  if (!content.trim()) content = systemPrefix ? `${systemPrefix}${NO_INPUT_NOTE}` : NO_INPUT_NOTE

  // 服务端高优先级槽位：system + 工具清单。空串是合法的（= 不注入）。
  const emphasisPrompt = [systemText, String(toolPrompt ?? "").trim()].filter(Boolean).join("\n\n")

  const modelId = canonicalModelId(body?.model ?? DEFAULT_MODEL)
  const thinking = THINKING_BY_ID.get(modelId) ?? false

  const upstream = {
    conversationId: conversationId || newConversationId(),
    user: {
      id: String(userId ?? ""),
      setting: {
        model: modelId,
        // 思考开关跟着模型的表走：给不支持思考的模型开它，上游会回空正文
        enableThinking: thinking,
        language: "zh",
        multimodal: files.length > 0,
        // 声明空清单 = 「不给它工具」。上游跑在 RE_ACT 模式，还能自己决定调用内置能力，
        // 所以工具一律不给、也不批准；痕迹不隐藏，真调了用户能看见。
        tools: [],
        mcpServers: [],
        uiServers: [],
        approvedTools: [],
        approvedMCPTools: [],
        hideToolMessage: false,
        isNormalToolMessageIgnored: false,
      },
    },
    input: {
      // 必须 uuid v4：形状不对上游回 `Invalid inputId`
      id: randomUUID(),
      type: "start",
      input: content,
      files,
      // 恒空：历史走 transcript（见文件头）
      historyMessages: [],
      // 上游真正读 emphasisPrompt 的地方
      emphasisPrompt,
    },
    stream: true,
  }

  Object.defineProperty(upstream, "emphasisPrompt", {
    value: emphasisPrompt,
    enumerable: false,
    configurable: true,
    writable: true,
  })

  return upstream
}
