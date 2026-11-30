## 0.1.1 — 2026-11-30

**登录真的能用了：四处实测出来的 bug 一起修**

- **读不到 cookie**：`cookies()` 原来走 `Network.getCookies`（页面会话级），在真实 profile 上实测返回 **0 条**；浏览器级 `Storage.getCookies` 同一 profile 返回 59 条含 `uin`/`skey`。改为浏览器级优先、Network 版兜底。
- **读到也不认**：`pickConsoleCreds` 把 30 个腾讯域 cookie 拼成一条串再解析，而 `.cloud.tencent.com` 与 `.cloud.tencent.cn` 各有 `uin`/`skey` → 重复键被严格解析器判废。改为按名字精确取、按域名优先级挑。
- **skey 被判成占位符**：原字符集不含 `*` `@` `!`，而真实 skey（44 字符）会含这些。放宽为「不含空白 / 分号 / 引号」，另加独立占位符判据。
- **不再干等 300 秒**：实测 `orcaterm.ai/terminal` 只发 `ot_sid`，**铸不出** `__Secure-ot_session`（那条链路要 OrcaTerm 自己的微信 OAuth）。改为给 8 秒宽限，拿不到立即用控制台 cookie 返回。

验证：`node --test` 205/205，`node scripts/check.mjs` 83/83；端到端 `callback()` 返回 `kind=cookie`、access 68 字符、账号 `OrcaTerm·控制台`。

# 变更记录

格式：每个版本一节，`## <版本> — <日期>`。一节里三段，按「问题 / 做法 / 验证」写，
只写能被人复核的东西。不复述代码，不写「优化了体验」。

## 0.1.0 — 2026-11-30

### 问题

腾讯云 OrcaTerm（遨驰终端）内置 AI 助手没有公开接口文档，但它是本工作区里少数能拿到
稳定额度（`hunyuan_ai`，免费版 1000 次/月）的国产模型出口。要把它接进 magpie 当 provider，
必须自己解决四件事：

1. **鉴权面比想象中窄**。`/assistant/chat` 只认控制台 SSO 的 `uin` + `skey`；
   缺一个回 `NEED_UIN_AND_SKEY`，两个都在但值为假回 `VERIFY_SKEY_UIN_FAILED`。
   `Authorization: Bearer <ot_session>` 在这条路径上不被认。
2. **HTTP 状态码恒为 200**。限流（`code: 429`）、登录态失效（`code: 10050000`）、
   参数错全藏在 body 里，只看 status 的健康检查必然假绿。
3. **SSE 有三套正文来源**：`content`（增量）、`reasoningContent`（思考增量）、
   `fullContent`（**累计全文**）。第三套不换算成增量就会整段重复。
4. **文档与源码必然漂移**。端点、8096 这个输出上限、6000ms 这个间隔，改一次代码就
   要记得改一次 README；漏了没人发现，直到用户按文档配错。

### 做法

- 入口 `index.mjs` 只做装配，六个钩子分文件放 `src/hooks/`：
  `config`（静态 9 个模型，未登录也有）、`auth.methods`（三种签入方式）、
  `auth.refresh`（合并语义）、`auth.loader`（请求/SSE 翻译 + 错误分流 + 节流）、
  `auth.usage`（`hunyuan_ai` 额度）、`provider.models`。
- 入口只导出**一个**函数，其余挂在 `_internal` 对象上 —— magpie 把每个导出函数都当成一个插件。
- 凭据两代链路并存：`metadata.kind === "oauth"` 走 `Authorization: Bearer`，
  `kind === "cookie"` 走 `Cookie: uin=…; skey=…`。新链路（`__Secure-ot_session` →
  `OAuthIssueAccessToken` → 2 小时 JWT，可续期）为默认，旧链路只作兜底 —— 差别不只是
  过期时间，旧链路的权限面是整个腾讯云控制台。
- system 不再只拼进 `input.input`：上游有一个**未公开**的高优先级槽位 `emphasisPrompt`，
  内容被拼到服务端系统提示词后部，才压得过 OrcaTerm 的出厂人设。前缀方案留作兜底。
- 工具桥三档（`off` / `safe` 默认 / `all`）把客户端工具映射到上游原生工具名；
  上游实际意图（反问 / 请求执行 / 终答）与「哪些工具没映射上」通过
  `X-OrcaTerm-Action`、`X-OrcaTerm-Bridge`、`X-OrcaTerm-Unsupported-Tools` 三个响应头透出 ——
  不回显的话，反问会被客户端当成终答。
- `max_tokens` 超过 8096 自动夹紧、不发上游；超 20 万字符的 transcript **一次裁到 10 万**
  （不是裁到阈值边缘，免得每个请求都触发一次裁剪），`system` 永不丢；429 响应带
  `Retry-After`，magpie 才会换号而不是反复打同一个号。
- `scripts/check.mjs` 把上述约定写成断言：入口形状、`provider id`、模型数 = 9、
  README 的两个生成块与 `src/context.mjs` 逐字比对（正则抽值，**抽不到就 fail**，
  不静默兜底）。`--write` 按源码重写 README 的两张表，避免手抄。
- `INTEGRATION.md` 记录四个参考反代仓库（`dsh` / `py` / `go2` / `bridge`）加一个
  magpie 骨架（`mag`）的取舍：进了什么、为什么进，没进什么、为什么不进。

### 验证

```bash
node scripts/check.mjs     # 交付面自检（出口 0 = 全绿；项数看它自己打印）
node --test                # 纯单元测试，不联网
```

- 上述两条在 `windows-latest` 与 `ubuntu-latest` × node 22 上各跑一遍（`.github/workflows/ci.yml`）。
- 鉴权判据、HTTP 恒 200、三套 SSE 正文来源都是从上游实测返回里得出的，不是推断；
  实测时间与原始返回见 `SPEC.md` 第 1 节。
- 已知未覆盖：真凭据打一次上游（自检不联网）、429 真实命中、工具桥 `all` 档的远端语义。
