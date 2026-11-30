// src/pacing.mjs —— 按账号（key）分时间轴的出站节奏闸
//
// 上游限流是 **10 次/分钟/账号**（SPEC §3），打满回的是 HTTP 200 + `{"code":429}`。
// 与其撞墙再重试，不如在发出去之前就拉开间隔：同账号相邻两次请求最小 6000ms。
//
// 三条设计要点：
//   · **按 key 分时间轴**。A 号在等间隔时 B 号立刻就能走；一个号被限流不该把所有号拖慢。
//   · **同步占位再异步等待**。JS 单线程保证占位原子：同一 key 的并发调用方按调用顺序
//     落在同一条时间轴上，启动间隔不小于 minIntervalMs；不同 key 互不阻塞。不做互斥队列 ——
//     每个调用方各睡到自己的槽位，醒来即出网。
//   · **`penalize(key)` 后该 key 冷却**（默认 60s）。429 之后继续按最小间隔发，等于持续撞墙。
//
// 可注入 `now` 与 `sleep`：测试用假时钟 + 记录型 sleep，完全不联网、不真睡。

import { MIN_REQUEST_INTERVAL_MS } from "./context.mjs"

/** 没有 key 的调用方落在这个桶（=「没有账号信息的那几个调用点」）。 */
const DEFAULT_KEY = "*"

/**
 * @param {{
 *   minIntervalMs?: number,   // 同 key 相邻两次放行的最小间隔（默认 6000 = 10 次/分钟）
 *   penaltyMs?: number,       // penalize() 之后该 key 的冷却时长（默认 60s）
 *   now?: () => number,       // 时钟；测试注入假时钟
 *   sleep?: (ms: number) => Promise<void>  // 睡眠；测试注入记录型假函数（默认 setTimeout）
 * }} [options]
 * @returns {{ wait(key?: string): Promise<void>, penalize(key?: string): void }}
 */
export function createPacer({
  minIntervalMs = MIN_REQUEST_INTERVAL_MS,
  penaltyMs = 60_000,
  now = Date.now,
  sleep,
} = {}) {
  // 负数 / 非数一律当 0（= 关闭该闸），别让一个坏配置把所有请求卡死
  const gap = Number.isFinite(minIntervalMs) && minIntervalMs > 0 ? minIntervalMs : 0
  const penalty = Number.isFinite(penaltyMs) && penaltyMs > 0 ? penaltyMs : 0
  const clock = typeof now === "function" ? now : Date.now
  const nap =
    typeof sleep === "function" ? sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  /** key → { nextAt: 下一次最早放行时刻, coolUntil: 冷却到什么时候 } */
  const lanes = new Map()

  const laneOf = (key) => {
    const k = String(key ?? "").trim() || DEFAULT_KEY
    let lane = lanes.get(k)
    if (!lane) {
      lane = { nextAt: 0, coolUntil: 0 }
      // 长期挂机 + 大量账号会让这个 map 慢慢长；超过上限时只回收「既不在排队也不在冷却」
      // 的桶（不能清空：那等于给所有账号发新预算，正在冷却的号会立刻被再打一次）
      if (lanes.size >= 128) {
        const t = clock()
        for (const [other, l] of lanes) {
          if (l.coolUntil <= t && l.nextAt <= t) {
            lanes.delete(other)
            break
          }
        }
      }
      lanes.set(k, lane)
    }
    return lane
  }

  return {
    /**
     * 出网前 await：等到本 key 的槽位再放行。返回的 Promise 只表示「可以发了」。
     *
     * 占位是**同步**完成的（`l.nextAt = slot + gap`），所以同一 tick 里并发发起的 N 个请求
     * 会拿到 slot / slot+gap / slot+2gap …，而不是一起醒来一起发。
     */
    async wait(key) {
      const lane = laneOf(key)
      const t = clock()
      const slot = Math.max(t, lane.nextAt, lane.coolUntil)
      lane.nextAt = slot + gap
      const delay = slot - t
      if (delay > 0) await nap(delay)
    },

    /** 429 回来之后调用：本 key 冷却一段时间，顺便把已排队的槽位推到冷却结束。 */
    penalize(key) {
      const lane = laneOf(key)
      const until = clock() + penalty
      if (until > lane.coolUntil) lane.coolUntil = until
      // 已经算好槽位的排队请求也得让路，否则它照样穿过冷却
      if (lane.nextAt < lane.coolUntil) lane.nextAt = lane.coolUntil
    },
  }
}
