/**
 * 作答后"顺手推一把"的节流规则 —— **纯函数单独一处**
 *
 * 为什么不在 `sync.ts` 里写死：那个文件一被 import 就会牵出 Dexie 与 Supabase 客户端，
 * 在 vitest 的 Node 环境里跑不起来（没有 indexedDB）。规则抽在这里，
 * 就能被单测钉住；`sync.ts` 只负责"什么时候真的发起"。
 *
 * 规则本身很短，但它是**一条会静默失效的规矩**：节流窗口写太小 → 每答一题发一次
 * 全量同步（流量、电量、Supabase 免费额度）；写太大（或忘了盖时间戳）→ 又回到
 * "练一半关掉、数据留在本机"。所以这里只放两个数，不许在别处再写一遍。
 */

/**
 * 节流窗口：距上次同步跑完不到这么久，就不再发起。
 *
 * 5 分钟是从用法倒推的：一次练习通常 5–10 分钟，等于"练完一段推一次"。
 */
export const ANSWER_SYNC_GAP_MS = 5 * 60 * 1000;

/**
 * 该不该推。
 *
 * `lastFinished` 是**上一次同步跑完的时刻**（不是发起的时刻）：
 * 一次全量同步要十几条请求，按"发起时刻"算会让慢网络下的请求叠起来。
 * 传 0 表示"从没同步过" → 立刻推。
 */
export function shouldSyncAfterAnswer(now: number, lastFinished: number): boolean {
  return now - lastFinished >= ANSWER_SYNC_GAP_MS;
}
