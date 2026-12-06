/**
 * 云端对账 —— **把云端的真值算出来，跟设备上显示的数对质**
 *
 * ── 为什么要它 ────────────────────────────────────────────────
 * "瓜子余额"不是存下来的字段，是**从流水数出来的**（见 seeds.ts 开头）。
 * 所以"两台设备余额不一样"这句话没法直接判对错 —— 得先有一份第三方账本：
 * 把 Supabase 里该账号的 `review_logs / daily_plans / seed_ledger` 拉下来，
 * 用**同一个引擎**重放一遍，得到的数才叫"云端真值"。
 *
 * 比的不是"设备 A 和 B 谁对"，而是"设备显示的数 == 云端流水重放的数"：
 *   · 相等 → 账对上了，A/B 不一致只可能是某台没拉完（网络/时机）
 *   · 设备比云端多 → 本机有一批流水没推上去（**最危险**：换机就丢）
 *   · 设备比云端少 → 本机没拉下来，或推的时候被 RLS 静默拒了
 *
 * ── 怎么跑（默认跳过，不然基线会变成看天吃饭）────────────────
 * ```bash
 * # 先把 .env.local 导进环境（不打印任何值），再开门
 * set -a; . ./.env.local; set +a
 * SEED_AUDIT=1 SEED_AUDIT_USER=<uuid> npx vitest run lib/study/cloudSeedAudit.test.ts
 * # 想直接断言设备上看到的数（把 43 换成屏幕上那个余额）
 * SEED_AUDIT=1 SEED_AUDIT_USER=<uuid> SEED_AUDIT_EXPECT=43 \
 *   npx vitest run lib/study/cloudSeedAudit.test.ts
 * ```
 * ⚠️ **本文件不读 `.env.local`**，走环境变量 + `getSupabaseAdmin()` ——
 * secret key 的读取点仍然只有 `lib/supabase/admin.ts` 一处。
 *
 * ⚠️ 这是**只读**工具：全程 select，一行都不写。它不许变成"造数据"的入口 ——
 * "别自己造数据"那条规矩，指的就是别用假流水去把账做平。
 */
import { describe, expect, it } from "vitest";

import { getSupabaseAdmin } from "@/lib/supabase/admin";

import { replaySeeds, type SeedLogInput, type SeedPlanInput } from "./seeds";

const ENABLED = process.env.SEED_AUDIT === "1";
const USER_ID = process.env.SEED_AUDIT_USER ?? "";
const EXPECT_BALANCE = process.env.SEED_AUDIT_EXPECT;

/** 单次最多取 1000 行 —— 到顶就提醒，别默默截断成"账就是这么少" */
const ROW_CAP = 1000;

describe.skipIf(!ENABLED)("云端瓜子账本对账（只读）", () => {
  it("用云端流水重放出余额，并与设备显示数对质", async () => {
    const supa = getSupabaseAdmin();
    expect(supa, "没拿到服务端客户端：先在命令前 `set -a; . ./.env.local; set +a`").not.toBeNull();
    expect(USER_ID, "必须给 SEED_AUDIT_USER=<账号 uuid>").toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );

    const pull = async <T>(table: string, select: string, order: string) => {
      const { data, error } = await supa!
        .from(table)
        .select(select)
        .eq("user_id", USER_ID)
        .order(order, { ascending: true })
        .limit(ROW_CAP);
      if (error) throw new Error(`${table} 查询失败：${error.message}`);
      const rows = (data ?? []) as T[];
      if (rows.length >= ROW_CAP) console.warn(`⚠️ ${table} 已到 ${ROW_CAP} 行上限，账本可能不全`);
      return rows;
    };

    const logs = await pull<SeedLogInput>("review_logs", "word_id,session_id,is_correct,created_at", "created_at");
    const plans = await pull<SeedPlanInput>("daily_plans", "plan_date,items", "plan_date");
    const ledger = await pull<{ kind: string; amount: number }>("seed_ledger", "kind,amount,created_at", "created_at");

    // ⚠️ 日界按**本机时区**算。机器不在东八区时，跨日流水会归到错的日期，
    // 答案会不一样 —— 先把它说破，别让它装成"账错了"。
    const offset = -new Date().getTimezoneOffset();
    console.log(`时区偏移：UTC${offset >= 0 ? "+" : ""}${offset / 60}（应为 +8）`);
    console.log(
      `云端行数：review_logs ${logs.length} / daily_plans ${plans.length} / seed_ledger ${ledger.length}`,
    );

    const account = replaySeeds(logs, plans, ledger, new Date());

    for (const day of account.days) {
      console.log(
        `${day.day} 词${String(day.correctWords).padStart(2)}` +
          `${day.planCleared ? " 结清" : "    "}` +
          ` 清剿${day.stubbornWords} 完形${day.clozeSets}` +
          `${day.streakBonus ? " 连续+10" : ""}` +
          `  = +${day.earned}`,
      );
    }
    console.log(
      `云端真值：产出 ${account.totalEarned} − 净消费 ${account.totalSpent} = 余额 ${account.balance}`,
    );
    if (account.today) console.log(`今天：+${account.today.earned}`);

    expect(Number.isFinite(account.balance)).toBe(true);
    expect(account.balance).toBeGreaterThanOrEqual(0);

    if (EXPECT_BALANCE !== undefined && EXPECT_BALANCE !== "") {
      expect(account.balance, "设备上显示的余额与云端重放不一致").toBe(Number(EXPECT_BALANCE));
    }
  }, 60_000);
});
