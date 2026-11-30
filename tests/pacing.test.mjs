// tests/pacing.test.mjs —— 按账号（key）分时间轴的出站节奏闸
//
// 覆盖：
//   · 默认最小间隔 6000ms（= 10 次/分钟）
//   · 按 key 分时间轴：一个号在等，另一个号立刻能走
//   · 并发调用不互斥但启动间隔守恒（同步占位）
//   · penalize(key) 后该 key 冷却 60s（默认），且只影响自己
//   · 冷却会把已排队的槽位推后（不能让排队请求穿过冷却）
//   · 可注入 now / sleep（假时钟 + 记录型 sleep），负数/非法值当 0
//
// 全部离线：不联网、不真睡。跑法：node --test tests/pacing.test.mjs

import test from "node:test"
import assert from "node:assert/strict"

import { MIN_REQUEST_INTERVAL_MS } from "../src/context.mjs"
import { createPacer } from "../src/pacing.mjs"

/** 假时钟 + 记录型 sleep：sleep 时把假时钟推进同样的时长，测试里零真实等待。 */
function harness(start = 0) {
  let t = start
  const sleeps = []
  const clock = {
    now: () => t,
    advance: (ms) => {
      t += ms
    },
  }
  const sleep = async (ms) => {
    sleeps.push(ms)
    clock.advance(ms)
  }
  return { clock, sleeps, sleep }
}

test("默认间隔 = MIN_REQUEST_INTERVAL_MS（6000ms = 10 次/分钟）", async () => {
  assert.equal(MIN_REQUEST_INTERVAL_MS, 6000)
  const { clock, sleeps, sleep } = harness()
  const pacer = createPacer({ now: clock.now, sleep })

  await pacer.wait("acct-a")
  assert.deepEqual(sleeps, [], "第一次立刻放行")

  clock.advance(1_000)
  await pacer.wait("acct-a")
  assert.deepEqual(sleeps, [5_000], "距上次 1s，还差 5s")

  clock.advance(6_000)
  await pacer.wait("acct-a")
  assert.deepEqual(sleeps, [5_000], "间隔已够就立刻放行，不再落一次 sleep")
})

test("按 key 分时间轴：A 号在等，B 号立刻能走", async () => {
  const { clock, sleeps, sleep } = harness()
  const pacer = createPacer({ now: clock.now, sleep })

  await pacer.wait("a")
  await pacer.wait("b")
  await pacer.wait("c")
  assert.deepEqual(sleeps, [], "三个不同账号同一时刻都该立刻放行")

  await pacer.wait("a")
  assert.deepEqual(sleeps, [6_000], "只有 a 被自己的时间轴挡住")
})

test("并发调用同一 key：同步占位，启动间隔守恒", async () => {
  const { clock, sleeps, sleep } = harness()
  const pacer = createPacer({ now: clock.now, sleep })

  // 同一 tick 里并发发起三个（不互斥：各睡各的槽位 0 / 6000 / 12000）
  await Promise.all([pacer.wait("a"), pacer.wait("a"), pacer.wait("a")])
  assert.deepEqual(sleeps, [6_000, 6_000], "第一个立即放行，后两个各自等到自己的槽位")
  assert.equal(clock.now(), 12_000, "三次放行发生在 0 / 6000 / 12000，间隔守恒")
})

test("penalize：该 key 冷却 60s，之后才放行", async () => {
  const { clock, sleeps, sleep } = harness()
  const pacer = createPacer({ now: clock.now, sleep })

  await pacer.wait("a")
  pacer.penalize("a")
  await pacer.wait("a")
  assert.deepEqual(sleeps, [60_000], "429 之后整段冷却，不是按最小间隔继续撞墙")
})

test("penalize 只影响自己那个 key", async () => {
  const { clock, sleeps, sleep } = harness()
  const pacer = createPacer({ now: clock.now, sleep })

  pacer.penalize("a")
  await pacer.wait("b")
  assert.deepEqual(sleeps, [], "一个号被限流不该把别的号拖慢")
  await pacer.wait("a")
  assert.deepEqual(sleeps, [60_000])
})

test("冷却会把之后排队的请求推后（不是 12000 而是 60000）", async () => {
  let t = 0
  const sleeps = []
  const pending = []
  // 手动放行的 sleep：让「已经算好槽位但还没醒来」的状态真实存在
  const sleep = (ms) =>
    new Promise((resolve) => {
      sleeps.push(ms)
      pending.push(resolve)
    })
  const pacer = createPacer({ now: () => t, sleep })

  const first = pacer.wait("a") // 槽位 0
  const queued = pacer.wait("a") // 排队等 6000
  assert.deepEqual(sleeps, [6_000])

  pacer.penalize("a") // 这时上游回 200 + code 429

  const after = pacer.wait("a") // 必须排在冷却之后
  assert.deepEqual(sleeps, [6_000, 60_000])

  for (const resolve of pending.splice(0)) resolve()
  await Promise.all([first, queued, after])
})

test("冷却结束后恢复最小间隔，不再是 60s", async () => {
  const { clock, sleeps, sleep } = harness()
  const pacer = createPacer({ now: clock.now, sleep })

  pacer.penalize("a")
  await pacer.wait("a") // 等 60s
  clock.advance(1_000)
  await pacer.wait("a") // 距上次 1s，差 5s
  assert.deepEqual(sleeps, [60_000, 5_000])
})

test("可注入自定义间隔与冷却时长", async () => {
  const { clock, sleeps, sleep } = harness()
  const pacer = createPacer({ minIntervalMs: 100, penaltyMs: 500, now: clock.now, sleep })

  await pacer.wait("a")
  clock.advance(40)
  await pacer.wait("a")
  assert.deepEqual(sleeps, [60])

  pacer.penalize("a")
  await pacer.wait("a")
  assert.deepEqual(sleeps, [60, 500])
})

test("非法配置当 0：不卡死、也不崩", async () => {
  const { clock, sleeps, sleep } = harness()
  const pacer = createPacer({ minIntervalMs: -5, penaltyMs: Number.NaN, now: clock.now, sleep })

  for (let i = 0; i < 5; i++) await pacer.wait("a")
  assert.deepEqual(sleeps, [], "间隔闸关闭")

  pacer.penalize("a")
  await pacer.wait("a")
  assert.deepEqual(sleeps, [], "冷却时长非法 → 不产生冷却")
})

test("没有 key 的调用共用同一个桶", async () => {
  const { clock, sleeps, sleep } = harness()
  const pacer = createPacer({ now: clock.now, sleep })

  await pacer.wait()
  await pacer.wait("")
  await pacer.wait("   ")
  assert.deepEqual(sleeps, [6_000, 6_000], "空 key 全部落到默认桶，按同一时间轴排队")
})

test("两个 pacer 互不共享时间轴", async () => {
  const { clock, sleeps, sleep } = harness()
  const one = createPacer({ now: clock.now, sleep })
  const two = createPacer({ now: clock.now, sleep })

  await one.wait("a")
  await two.wait("a")
  assert.deepEqual(sleeps, [], "不同实例（=不同插件实例）各有自己的预算")
})
