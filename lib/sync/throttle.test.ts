import { describe, expect, it } from "vitest";

import { ANSWER_SYNC_GAP_MS, shouldSyncAfterAnswer } from "./throttle";

/**
 * 节流窗口的两头都会出事，所以两头都要钉：
 *   · 窗口太小 → 每答一题就发一次全量同步（十几条请求），流量电量和 Supabase 额度都白烧
 *   · 窗口太大 / 时间戳忘了盖 → 回到"练一半关掉、流水留在本机"，两台设备看到的不一样
 */
describe("作答后的节流推送", () => {
  it("窗口就是 5 分钟（改这个数要连带想清楚请求量与丢数据风险）", () => {
    expect(ANSWER_SYNC_GAP_MS).toBe(5 * 60 * 1000);
  });

  it("从没同步过（时间戳为 0）立刻推 —— 否则第一次练习永远不上云", () => {
    // 用真实量级的时间戳：`Date.now()` 是纪元毫秒，减 0 恒等于"很久以前"。
    // 拿 1000 这种玩具值来测，会把"从未同步"测成"刚同步完"（这条期望一开始就写错过）。
    expect(shouldSyncAfterAnswer(1_700_000_000_000, 0)).toBe(true);
  });

  it("刚同步完的 1 毫秒内不推", () => {
    const finished = 1_000_000;
    expect(shouldSyncAfterAnswer(finished + 1, finished)).toBe(false);
  });

  it("差 1 毫秒到 5 分钟时不推", () => {
    const finished = 1_000_000;
    expect(shouldSyncAfterAnswer(finished + ANSWER_SYNC_GAP_MS - 1, finished)).toBe(false);
  });

  it("刚好满 5 分钟就推（边界含等号）", () => {
    const finished = 1_000_000;
    expect(shouldSyncAfterAnswer(finished + ANSWER_SYNC_GAP_MS, finished)).toBe(true);
  });

  it("隔了很久当然要推", () => {
    const finished = 1_000_000;
    expect(shouldSyncAfterAnswer(finished + 60 * 60 * 1000, finished)).toBe(true);
  });
});
