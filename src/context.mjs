// src/context.mjs —— 静态事实层：常量 + 模型表 + 两种 models 形状
//
// 这里**不放任何网络代码**：只放「上游是什么」与「我们怎么称呼它」。
// 任何数值都来自实测或 SPEC，改之前先看 SPEC §1–§3；猜出来的值会静默走偏。
//
// ⚠ 一个文件里有两套 models 形状，它们**不能混**（HOOKS「十一之三」）：
//    · staticModels()    → config 钩子用，OpenCode `#quick` 形状：
//                          `modalities.input` 是**数组**，工具能力叫 `tool_call`（下划线）
//    · providerModels()  → provider.models 用，OpenCode `Model` 形状：
//                          `capabilities.input` 是**对象**，工具能力叫 `toolcall`（没下划线）
//    两个位置写混不会报错，只会让「能不能调工具 / 能不能收图」静默为假。

import { randomUUID } from "node:crypto"

export const PROVIDER = "orcaterm"

// 展示名 = magpie 卡片标题（也写进了 package.json 的 magpie.name，check.mjs 会比对）
export const PROVIDER_NAME = "腾讯 OrcaTerm TENCENT"

// magpie 内置 OpenAI SDK 的 id。留空 = 用 magpie 自带的兼容层，
// 不声明 `@ai-sdk/openai`：我们不上报 tokens，也不需要它帮忙拼 URL。
export const SDK = undefined

export const BASE_V1 = "https://lightai.cloud.tencent.com/assistant"

// ⚠ 参数一个都不能少：`csrfCode` 即使是空值也要带，`sseresume=true` 影响服务端会话恢复。
// 只写 name+mode 是残缺的形状（INTEGRATION §1.1，来自 ref-dsh-proxy 的实测）。
export const CHAT_URL =
  "https://lightai.cloud.tencent.com/assistant/chat?name=orcaterm&mode=0&csrfCode=&sseresume=true"

// 控制台侧的产品 API（额度 / OAuth 换票）。⚠ 它不接受任何多余 data 字段。
export const CAPI_URL = "https://api.orcaterm.cloud.tencent.com/cgi/api"

export const OAUTH_BASE = "https://orcaterm.com"
// OAuth 的 origin 与换票接口分开导出：`refresh` 要用它（2 小时到期，续期就是再调一次这个接口）
export const OAUTH_ORIGIN = "https://orcaterm.com"
export const OAUTH_ISSUE_URL = "https://orcaterm.com/cgi/api?action=OAuthIssueAccessToken"

// 插件图标：64×64 PNG（腾讯蓝圆角底 + 白色 `>_`），316 字节。
//
// 为什么内联成 data URI：magpie 的图标字段只吃 data: 形式，插件不能靠相对路径读文件
// （打包进 plugins-src 后 cwd 不固定）。同样内容的 SVG 在 package.json 的 magpie.icon 里，
// 那个字段是给「已安装列表」用的；这里这份是 provider 卡片用的 PNG（≤1MB 限制）。
export const ICON =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAABA0lEQVR42u3bUQ6EIAxFUdY4u3c1zudoZIzRFnl9l6S/hZ4YVEJb+yytE2vBaN0wKf4/glHxfQSz4o8IhsXvEUyL/yEAAIA1wAoAAAAAAAAAN2M77AB6wwbgbNgDyCFkAEghRO4BkghRbwFZhKcJ5BEikkgjRCWSRYhMJokQnVAOISOpFEJWYhmEzOQSCNkTTI8wYpKpEUZNZA1g/QRcHbZvgbKboETxb34Jlv0Qkir+jb/Bsj9DksWPPBEqeyASVfzTMe2p8NXFyQFEL0wKIGNR5QCyUCUAMp+q6fcA2xsiVhckuCMEAAAAAEC/AABlAOy7xugbpHOU3mG6x8+iXtGb+AJkhB2pwH6pqgAAAABJRU5ErkJggg=="

// 上游没声明过默认模型，我们自己定一个最便宜的档；空 model 必须落到它，
// 绝不能把空字符串发给上游（会回 `LLM() is not loaded`）。
export const DEFAULT_MODEL = "TokenHub/deepseek-v4-flash"

/**
 * 实测确认「能收图」的模型（白名单）。
 *
 * 依据 ref-dsh-proxy/image-files.js 的实机结论：
 *   · DeepSeek-V4.1-Flash、Kimi-K3 收图后能正确读内容；
 *   · GLM-5.3 收到非空 `files` 直接 400（`rejected by an internal MaaS component`）；
 *   · Hy3 接受但没视觉，同一张图两次答不同结果。
 * 未实测的一律不进白名单 —— 声明 `attachment: true` 会让 magpie 把图丢过来，
 * 而模型读不了时用户只会看到「它答非所问」，比直接不支持更难查。
 */
export const VISION_MODEL_IDS = Object.freeze(
  new Set(["TokenHub/deepseek-v4.1-flash", "TokenHub/kimi-k3"]),
)

// 上游硬上限：超过就夹紧，不发上游（SPEC §3）
export const MAX_TOKENS_CAP = 8096

// 有效上下文：约 20 万字符。超阈值不是裁到刚好 200k，而是**裁到 100k**
// （一次裁到位，免得每个请求都触发一次裁剪）。
/**
 * 声明的上下文窗口（token）。默认用 SPEC 里的实测值（deepseek 128k / GLM 200k / Kimi·混元 256k）。
 *
 * ⚠ 为什么给一个覆盖开关：magpie 会按**这个声明值**拦请求 —— 会话历史超过就
 *   「请求超出其 N K 上下文 · 已跳过」，表现出来像模型不可用。而上游服务端实测能吃
 *   120 万字符（≈1M token 量级）的请求体，只是模型注意力在 ~20 万字符之后会漏读中间。
 *   所以这是「保守声明」与「能塞多少」之间的取舍，交给用户用环境变量决定。
 *
 *   ORCATERM_CONTEXT_TOKENS=200000  → 所有模型统一声成 20 万 token
 *   不设                            → 用每个模型自己的实测值（推荐）
 */
export const CONTEXT_OVERRIDE = (() => {
  const n = Number(String(process.env.ORCATERM_CONTEXT_TOKENS ?? "").trim())
  return Number.isFinite(n) && n >= 8_000 ? Math.floor(n) : 0
})()

/** 声明给宿主看的上下文（token）：有覆盖用覆盖，否则用该模型的实测值（纯函数，便于测试） */
export function declaredContext(spec, override = CONTEXT_OVERRIDE) {
  return override || spec?.context || 0
}

/** 裁剪阈值（字符）也可覆盖：ORCATERM_TRIM_CHARS。默认 20 万字符 —— 超过后模型开始漏读中间 */
export const TRIM_OVERRIDE = (() => {
  const n = Number(String(process.env.ORCATERM_TRIM_CHARS ?? "").trim())
  return Number.isFinite(n) && n >= 20_000 ? Math.floor(n) : 0
})()

export const CONTEXT_CHARS_LIMIT = 200_000
export const TRIM_THRESHOLD_CHARS = TRIM_OVERRIDE || 200_000
export const TRIM_TARGET_CHARS = 100_000
// 「最近 8 轮」= transcript 里最近 8 条消息（上游把历史压成一行一轮的纯文本，
// 所以这里的「轮」就是一条消息，不是一问一答两条）
export const KEEP_RECENT_MESSAGES = 8

// 限流：10 次/分钟/账号 → 同账号相邻两次请求最小间隔 6000ms
export const MIN_REQUEST_INTERVAL_MS = 6000

/**
 * 工具桥接档位（INTEGRATION §1.5）。
 *
 * 上游只认自己的原生工具名，客户端注册的自定义 function 一个都进不去；
 * 想让模型「调工具」只能映射到这五个原生名。三档：`off`（不桥接）/ `safe`（默认）/ `all`。
 *
 * ⚠ `all` 档要谨慎：`remote_read` / `remote_write` / `remote_grep` 作用于
 *   **OrcaTerm 连接的远端主机**，不是调用方本地磁盘。语义不等于同名客户端工具，
 *   所以默认只开 safe（Bash / WebFetch）。
 */
export const TOOLS_BRIDGE = Object.freeze({
  safe: Object.freeze({
    Bash: "execute_command",
    WebFetch: "fetch",
  }),
  all: Object.freeze({
    Bash: "execute_command",
    WebFetch: "fetch",
    Read: "remote_read",
    Write: "remote_write",
    Grep: "remote_grep",
  }),
})

/**
 * 模型表：**只有这 9 个能对外暴露**。
 *
 * 为什么 id 一定带命名空间：桌面客户端自己的表里 `newModelId`（发给上游）和
 * `modelName`（界面显示）是两个字段，wire id 形如 `TokenHub/glm-5.3`、`Hunyuan3/hy3`。
 * 裸 id 发给上游会被判 `LLM(glm-5.3) is not loaded`。
 *
 * 为什么旧 id（`qwen3` / `deepseek-reasoner` / `kimi-latest` / `hunyuan-turbos`）不进表：
 * 它们在端点上有应答，但在 OrcaTerm 自己的选择器里选不到 —— 调用它们等于绕过产品界面，
 * 有判定异常风险。故意不做成别名，让它们原样透传、由上游明确拒绝。
 */
const SPECS = Object.freeze([
  {
    id: "TokenHub/deepseek-v4-pro",
    name: "Deepseek-V4-Pro",
    thinking: true,
    context: 128000,
    aliases: ["Deepseek-V4-Pro", "deepseek-v4-pro", "deepseek"],
  },
  {
    id: "TokenHub/deepseek-v4-flash",
    name: "DeepSeek-V4-Flash",
    thinking: false,
    context: 128000,
    aliases: ["DeepSeek-V4-Flash", "deepseek-v4-flash", "deepseek-flash"],
  },
  {
    id: "TokenHub/deepseek-v4.1-flash",
    name: "DeepSeek-V4.1-Flash",
    thinking: false,
    context: 128000,
    aliases: ["DeepSeek-V4.1-Flash", "deepseek-v4.1-flash"],
  },
  {
    id: "TokenHub/glm-5.3",
    name: "GLM-5.3",
    thinking: true,
    context: 200000,
    aliases: ["GLM-5.3", "glm-5.3", "glm"],
  },
  {
    id: "TokenHub/glm-5.3-flash",
    name: "GLM-5.3-Flash",
    thinking: false,
    context: 200000,
    aliases: ["GLM-5.3-Flash", "glm-5.3-flash"],
  },
  {
    id: "TokenHub/glm-5.2",
    name: "GLM-5.2",
    thinking: false,
    context: 200000,
    aliases: ["GLM-5.2", "glm-5.2"],
  },
  {
    id: "TokenHub/kimi-k3",
    name: "Kimi-K3",
    thinking: false,
    context: 256000,
    aliases: ["Kimi-K3", "kimi-k3", "kimi", "moonshot"],
  },
  {
    id: "Hunyuan3/hy3",
    name: "Hy3",
    thinking: true,
    context: 256000,
    aliases: ["Hy3", "hy3", "hunyuan"],
  },
  {
    id: "Hunyuan3/hy4-preview",
    name: "Hy4-preview",
    thinking: true,
    context: 256000,
    aliases: ["Hy4-preview", "hy4-preview", "hy4"],
  },
])

/**
 * 别名 → wire id。键一律小写。
 *
 * 建表时就查重：两个条目抢同一个别名（比如同时写 `glm`）会静默把其中一个变成不可达，
 * 这种错在运行期看只会像「某个模型忽然换了脑子」，所以在这里直接炸。
 */
const ALIAS_TO_ID = (() => {
  const map = new Map()
  for (const spec of SPECS) {
    for (const key of [spec.id, spec.name, ...spec.aliases]) {
      const k = String(key).trim().toLowerCase()
      if (!k) continue
      const prev = map.get(k)
      if (prev && prev !== spec.id) {
        throw new Error(`[orcaterm] 模型别名冲突：${key} 同时指向 ${prev} 与 ${spec.id}`)
      }
      map.set(k, spec.id)
    }
  }
  return map
})()

const NAME_BY_ID = new Map(SPECS.map((s) => [s.id, s.name]))

/** 模型表（只读快照）。返回浅拷贝 + 别名数组拷贝，调用方改它不影响这里的真表。 */
export function modelSpecs() {
  return SPECS.map((s) => ({
    id: s.id,
    name: s.name,
    thinking: s.thinking,
    context: s.context,
    aliases: [...s.aliases],
  }))
}

function asText(v) {
  if (typeof v === "string") return v
  if (v == null) return ""
  return String(v)
}

/**
 * 别名 / 展示名 / 裸 id / wire id → wire id；未知原样返回。
 *
 * 认这些写法：`TokenHub/glm-5.3`（wire）、`glm-5.3`（裸 id）、`GLM-5.3`（展示名）、
 * `glm`（厂商别名）、`orcaterm/TokenHub/glm-5.3`（带 provider 前缀，magpie 路由里会这么写）。
 *
 * 空值 → DEFAULT_MODEL：空 model 发上游必回 `LLM() is not loaded`，宁可给它个能跑的。
 */
export function canonicalModelId(v) {
  const raw = asText(v)
  const key = raw.trim()
  if (!key) return DEFAULT_MODEL
  const hit = ALIAS_TO_ID.get(key.toLowerCase())
  if (hit) return hit
  // 带 provider 前缀时只剩最后一段：wire id 的具名空间段（TokenHub/Hunyuan3）必须保留，
  // 而这里比对的「最后一段」都是唯一的裸 id，所以不会串到别的模型上。
  const slash = key.lastIndexOf("/")
  if (slash >= 0) {
    const tail = key.slice(slash + 1).trim()
    const tailHit = tail ? ALIAS_TO_ID.get(tail.toLowerCase()) : undefined
    if (tailHit) return tailHit
  }
  // 未知：原样返回，让上游给出它自己的 `LLM(x) is not loaded`，而不是我们悄悄换一个模型跑
  return raw
}

/** wire id → 展示名；未知原样返回（先归一，所以传别名也能反查到展示名）。 */
export function displayModelId(v) {
  const raw = asText(v)
  const id = canonicalModelId(raw)
  return NAME_BY_ID.get(id) ?? raw
}

/**
 * config 钩子用的静态模型表 —— **没人登录时也必须有内容**（铁律 1）。
 *
 * 形状要点（OpenCode `#quick`）：
 *   · 能力写在 `modalities` 里，`input` / `output` 是**数组**
 *   · 工具能力叫 `tool_call`（有下划线）
 *   · 收图能力是模型级 `attachment: boolean`
 *   · `apiId` = 真正的 wire id；`id` / 键名 = 展示名（卡片上看到的就是它在跑什么）
 */
export function staticModels() {
  /** @type {Record<string, object>} */
  const out = {}
  for (const spec of SPECS) {
    const vision = VISION_MODEL_IDS.has(spec.id)
    out[spec.name] = {
      id: spec.name,
      apiId: spec.id,
      name: spec.name,
      // 只有实测确认能收图的模型才声明 attachment：
      //   · 能收：DeepSeek-V4.1-Flash、Kimi-K3（ref-dsh-proxy 实测出字且答对）
      //   · 收不了：GLM-5.3（非空 files 直接 400 `rejected by an internal MaaS component`）、
      //     Hy3（收下但没视觉，同一张图答出不同结果）
      //   未验证的一律 false —— 声明 true 会让 magpie 把图丢过来而我们只能静默丢掉。
      attachment: vision,
      modalities: { input: vision ? ["text", "image"] : ["text"], output: ["text"] },
      tool_call: false,
      reasoning: spec.thinking,
      // output 用上游硬上限：声明 32000 会让客户端以为可以要更多，实际会被夹到 8096
      limit: { context: declaredContext(spec), output: MAX_TOKENS_CAP },
    }
  }
  return out
}

/**
 * provider.models 钩子返回的形状 —— **OpenCode `Model` 形状**，和 staticModels() 不是一套：
 *   · 工具能力叫 `toolcall`（没下划线）
 *   · `capabilities.input` / `output` 是**对象**，五个模态键必须写全布尔值
 *     （只写 `text: true` = 对图片/音频/视频「没表态」，magpie 会去 models.dev 投票）
 *   · `api.id` 必须是 wire id：漏了它 magpie 会把展示名当下标当模型 id 发上游
 *
 * 本 provider 全部 `toolcall: false`：上游**不执行**客户端工具，只回 `action:"review"`，
 * 工具由客户端在本机跑（SPEC §3）。声明 true 会让客户端把工具调用发出去然后等不到结果。
 */
export function providerModels() {
  /** @type {Record<string, object>} */
  const out = {}
  for (const spec of SPECS) {
    const vision = VISION_MODEL_IDS.has(spec.id)
    out[spec.name] = {
      id: spec.name,
      name: spec.name,
      api: {
        id: spec.id,
        url: BASE_V1,
        ...(SDK ? { npm: SDK } : {}),
      },
      status: "active",
      capabilities: {
        reasoning: spec.thinking,
        attachment: vision,
        toolcall: false,
        input: { text: true, image: vision, audio: false, video: false, pdf: false },
        output: { text: true },
      },
      limit: { context: declaredContext(spec), output: MAX_TOKENS_CAP },
    }
  }
  return out
}

/**
 * 新的会话 id（上游要求 `cid-<uuid>-orcaterm` 这个形状）。
 *
 * 每次请求一个新 cid 是**有意**的：会话不靠 id 串（历史写成 transcript），
 * 复用 cid 反而会让上游把两段无关的对话接到同一串上下文里。
 */
export function newConversationId() {
  return `cid-${randomUUID()}-orcaterm`
}
