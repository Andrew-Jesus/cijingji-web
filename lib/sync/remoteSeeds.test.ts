import { describe, expect, it } from "vitest";
import { resolveRemoteSeeds, seedsSyncable } from "./remoteSeeds";

const row = { id: "sv:local:1:aaaa", user_id: "local", kind: "spend" as const, amount: 3, scene: "cloze_generate", ref: null, created_at: "2026-11-19T00:00:00.000Z" };

describe("resolveRemoteSeeds —— 云端瓜子表读不到时，降级而不是拖垮整次同步", () => {
  it("正常返回列表 → 原样交给同步器", () => {
    expect(resolveRemoteSeeds({ data: [row], error: null })).toEqual([row]);
  });

  it("★ 云端还没建这张表（迁移 0003 未执行）→ null = 这一轮跳过瓜子账，不抛错", () => {
    expect(resolveRemoteSeeds({ data: null, error: { message: "Could not find the table 'seed_ledger'" } })).toBeNull();
  });

  it("网络等别的读错 → 同样降级：下一轮同步再试", () => {
    expect(resolveRemoteSeeds({ data: null, error: { message: "fetch failed" } })).toBeNull();
  });

  it("没报错但返回的不是列表（令牌过期的形状）→ 当作空账，不当成正常数据", () => {
    expect(resolveRemoteSeeds({ data: { message: "Invalid API key" }, error: null })).toEqual([]);
  });

  it("没报错、数据为空 → 空数组（新用户本来就没有账）", () => {
    expect(resolveRemoteSeeds({ data: null, error: null })).toEqual([]);
  });
});

describe("seedsSyncable —— 同步器据此决定推不推、拉不拉", () => {
  it("读到了（哪怕是空账）→ 参与", () => {
    expect(seedsSyncable({ seeds: [] })).toBe(true);
    expect(seedsSyncable({ seeds: [row] })).toBe(true);
  });

  it("★ 读不到 → 跳过：否则推送也会撞上「表不存在」，连累后面的步骤", () => {
    expect(seedsSyncable({ seeds: null })).toBe(false);
  });
});
