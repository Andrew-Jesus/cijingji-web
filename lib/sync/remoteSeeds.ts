import type { SeedLedgerEntry } from "@/lib/db/types";

/**
 * 瓜子消费账（`seed_ledger`）这一轮能不能同步 —— 纯函数，可单测。
 *
 * ── 为什么唯独这张表「读不到就算了」──────────────────────────
 * 它是后加的（迁移 `0003_seed_ledger.sql`）。代码先上线、建表 SQL 还没在
 * 后台跑的那段时间里，云端压根没有这张表。若照四张老表的规矩抛错，
 * **整次同步会跟着失败** —— 作答记录、任务单全停摆，只因为一张「只管瓜子」
 * 的表还没建，不值得。
 *
 * 降级的代价很小且有界：瓜子账这一轮不推也不拉（见 `sync.ts` 里对 null 的
 * 判断），下一轮同步再试。本机的账一直在，余额照常算得出来。
 *
 * 返回 null = 这一轮跳过瓜子账；数组 = 正常同步。
 */
export function resolveRemoteSeeds(result: { data?: unknown; error?: unknown }): SeedLedgerEntry[] | null {
  if (result.error != null) return null;
  // 令牌过期等情况下，接口可能返回「不是列表」的东西而不报错 —— 先看是不是 list
  return Array.isArray(result.data) ? (result.data as SeedLedgerEntry[]) : [];
}

/** 这张表这一轮要不要参与同步。null = 云端读不到，跳过 */
export function seedsSyncable(remote: { seeds: SeedLedgerEntry[] | null }): remote is { seeds: SeedLedgerEntry[] } {
  return remote.seeds !== null;
}
