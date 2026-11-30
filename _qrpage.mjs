import { startWechatLogin, createQrCapturePage } from "./src/login/wechat.mjs"
const s = await startWechatLogin({})
console.log("appid:", s.appid, "| redirect:", s.redirectUri)
const cap = createQrCapturePage({ appid: s.appid, redirectUri: s.redirectUri, state: s.state, timeoutMs: 120000 })
const url = await cap.ready
console.log("LOCAL_PAGE=" + url)
// 保持 100 秒，方便外部验证/扫码
const timer = setTimeout(() => { console.log("超时关闭"); cap.close(); process.exit(0) }, 100000)
try {
  const got = await cap.wait
  console.log("GOT_CODE", JSON.stringify({ codeLen: String(got.code).length, state: got.state }))
} catch (e) {
  console.log("等待失败:", e?.code ?? e?.message)
} finally {
  clearTimeout(timer); cap.close()
}
