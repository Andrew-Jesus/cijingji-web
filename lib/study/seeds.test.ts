/**
 * 瓜子重放引擎的测试 —— **断言对着事实写，不对着历史文案写**
 *
 * 这里最值钱的三条：
 *   · **幂等快照**（验收口径 1）：同一份流水重放两次，余额分毫不差；
 *   · **日顶 40**（验收口径 2）：理论 55 的流水实得 40 —— clamp 是引擎行为不是界面装饰；
 *   · **清剿的一生一次**：跨天不重复发 —— 重放是有状态的，状态必须可单测。
 */
import { describe, expect, it } from "vitest";

import {
  CLOZE_GENERATE_COST,
  SEEDS,
  replaySeeds,
  seedsEarnedInSession,
  type SeedLedgerInput,
  type SeedLogInput,
  type SeedPlanInput,
} from "./seeds";

/** 本地时区的时间串（无后缀 = 按本地时区解析，与 localDayKey 同一口径） */
const D = (day: string, time: string): string => `${day}T${time}`;

function log(wordId: string, correct: boolean, at: string, sessionId = "s1"): SeedLogInput {
  return { word_id: wordId, session_id: sessionId, is_correct: correct, created_at: at };
}

const ledger = (kind: string, amount: number): SeedLedgerInput => ({ kind, amount });
const planOf = (day: string, wordIds: string[]): SeedPlanInput => ({
  plan_date: day,
  items: wordIds.map((word_id) => ({ word_id })),
});

const NOW = new Date(D("2026-11-10", "21:00:00"));

describe("瓜子重放引擎", () => {
  it("幂等快照：同一份输入重放两次，余额与每天明细分毫不差", () => {
    const logs = [
      log("w:a", true, D("2026-11-08", "10:00:00")),
      log("w:a", false, D("2026-11-09", "10:00:00")),
      log("w:a", false, D("2026-11-09", "11:00:00")),
      log("w:a", false, D("2026-11-10", "09:00:00")),
      log("w:a", true, D("2026-11-10", "09:30:00")),
      log("w:b", true, D("2026-11-10", "10:00:00")),
    ];
    const plans = [planOf("2026-11-10", ["w:a", "w:b"])];
    const spend: SeedLedgerInput[] = [ledger("spend", 3)];

    const first = replaySeeds(logs, plans, spend, NOW);
    const second = replaySeeds([...logs].reverse(), plans, spend, NOW);
    // 第二遍故意倒序传入 —— 引擎内部先排序，结果必须一致
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(first.balance).toBe(first.totalEarned - 3);
  });

  it("答对 +1 按去重词数：同一个词练三遍只算一个", () => {
    const logs = [
      log("w:a", true, D("2026-11-10", "10:00:00")),
      log("w:a", true, D("2026-11-10", "10:01:00")),
      log("w:b", true, D("2026-11-10", "10:02:00")),
      log("w:c", true, D("2026-11-10", "10:03:00")),
    ];
    const account = replaySeeds(logs, [], [], NOW);
    expect(account.today?.correctWords).toBe(3);
    expect(account.today?.earned).toBe(3);
  });

  it("答对奖励日顶 24：30 个词全对实得 24", () => {
    const logs = Array.from({ length: 30 }, (_, i) =>
      log(`w:${i}`, true, D("2026-11-10", "10:00:00")),
    );
    const account = replaySeeds(logs, [], [], NOW);
    expect(account.today?.correctWords).toBe(30);
    expect(account.today?.earned).toBe(SEEDS.correctDailyCap);
  });

  it("任务单全部结清 +10：先错后对算结清，先对后错不算", () => {
    // 先错后对 —— 最后一次是对的
    const cleared = replaySeeds(
      [
        log("w:a", false, D("2026-11-10", "10:00:00")),
        log("w:a", true, D("2026-11-10", "10:01:00")),
        log("w:b", true, D("2026-11-10", "10:02:00")),
      ],
      [planOf("2026-11-10", ["w:a", "w:b"])],
      [],
      NOW,
    );
    expect(cleared.today?.planCleared).toBe(true);
    expect(cleared.today?.earned).toBe(2 + SEEDS.planBonus);

    // 先对后错 —— 最后一次是错的，"结清"就是假话
    const broken = replaySeeds(
      [
        log("w:a", true, D("2026-11-10", "10:00:00")),
        log("w:a", false, D("2026-11-10", "10:01:00")),
        log("w:b", true, D("2026-11-10", "10:02:00")),
      ],
      [planOf("2026-11-10", ["w:a", "w:b"])],
      [],
      NOW,
    );
    expect(broken.today?.planCleared).toBe(false);
    expect(broken.today?.earned).toBe(2); // 只有答对的 w:b 一个词（w:a 最后是错）
  });

  it("任务单里的词当天没作答 → 不结清（宁可少发，不发打卡奖）", () => {
    const logs = [log("w:a", true, D("2026-11-10", "10:00:00"))];
    const account = replaySeeds(logs, [planOf("2026-11-10", ["w:a", "w:missing"])], [], NOW);
    expect(account.today?.planCleared).toBe(false);
    expect(account.today?.earned).toBe(1);
  });

  it("完形按 session_id 去重计套，日顶 2 套", () => {
    const logs = [
      // 第一套：10 个空 = 10 条同 session 的流水
      ...Array.from({ length: 10 }, (_, i) =>
        log(`w:${i}`, i < 8, D("2026-11-10", "10:00:00"), "cloze-2026-11-10"),
      ),
      // 第二套：换个 session
      ...Array.from({ length: 10 }, (_, i) =>
        log(`w:${i}`, true, D("2026-11-10", "11:00:00"), "cloze-2026-11-10-2"),
      ),
      // 第三套：第三天同 session？不 —— 同一天第三个 session
      ...Array.from({ length: 10 }, (_, i) =>
        log(`w:${i}`, true, D("2026-11-10", "12:00:00"), "cloze-2026-11-10-3"),
      ),
    ];
    const account = replaySeeds(logs, [], [], NOW);
    expect(account.today?.clozeSets).toBe(3);
    // 答对 10 个词（+10）+ 完形封顶 2 套（+6）
    expect(account.today?.earned).toBe(10 + Math.min(3, SEEDS.clozeDailyCap) * SEEDS.perCloze);
  });

  it("普通学习会话的流水不算完形套数", () => {
    const logs = [log("w:a", true, D("2026-11-10", "10:00:00"), "2026-11-10")];
    const account = replaySeeds(logs, [], [], NOW);
    expect(account.today?.clozeSets).toBe(0);
  });

  it("清剿顽固词：全史错 ≥3 + 今天尾部连对 ≥2，+5", () => {
    const logs = [
      // 历史错 3 次（前天、昨天）
      log("w:a", false, D("2026-11-08", "10:00:00")),
      log("w:a", false, D("2026-11-08", "11:00:00")),
      log("w:a", false, D("2026-11-09", "10:00:00")),
      // 今天连对 2 次
      log("w:a", true, D("2026-11-10", "10:00:00")),
      log("w:a", true, D("2026-11-10", "10:30:00")),
    ];
    const account = replaySeeds(logs, [], [], NOW);
    expect(account.today?.stubbornWords).toBe(1);
    // 答对去重 1 个词（+1）+ 清剿（+5）
    expect(account.today?.earned).toBe(1 + SEEDS.perStubborn);
  });

  it("清剿的三条边界：错不够 3 不给；今天只连对 1 次不给；一生只清一次", () => {
    // 错 2 次 → 只是"反复错"，还没资格叫清剿
    const twoWrongs = replaySeeds(
      [
        log("w:a", false, D("2026-11-08", "10:00:00")),
        log("w:a", false, D("2026-11-08", "11:00:00")),
        log("w:a", true, D("2026-11-10", "10:00:00")),
        log("w:a", true, D("2026-11-10", "10:30:00")),
      ],
      [],
      [],
      NOW,
    );
    expect(twoWrongs.today?.stubbornWords).toBe(0);

    // 今天只对 1 次 → 老熟人 ≠ 清剿
    const oneStreak = replaySeeds(
      [
        log("w:a", false, D("2026-11-08", "10:00:00")),
        log("w:a", false, D("2026-11-08", "11:00:00")),
        log("w:a", false, D("2026-11-09", "10:00:00")),
        log("w:a", true, D("2026-11-10", "10:00:00")),
      ],
      [],
      [],
      NOW,
    );
    expect(oneStreak.today?.stubbornWords).toBe(0);

    // 昨天清剿过，今天再连对 2 次 → 不重复发
    const alreadyCleared = replaySeeds(
      [
        log("w:a", false, D("2026-11-08", "10:00:00")),
        log("w:a", false, D("2026-11-08", "11:00:00")),
        log("w:a", false, D("2026-11-08", "12:00:00")),
        log("w:a", true, D("2026-11-09", "10:00:00")),
        log("w:a", true, D("2026-11-09", "11:00:00")),
        log("w:a", true, D("2026-11-10", "10:00:00")),
        log("w:a", true, D("2026-11-10", "11:00:00")),
      ],
      [],
      [],
      NOW,
    );
    expect(alreadyCleared.days[1].stubbornWords).toBe(1); // 11-09 清剿
    expect(alreadyCleared.days[2].stubbornWords).toBe(0); // 11-10 不再发
  });

  it("今天的错也算进全史错次：今天错 3 次后连对 2 = 今天熬过了遗忘", () => {
    const logs = [
      log("w:a", false, D("2026-11-10", "09:00:00")),
      log("w:a", false, D("2026-11-10", "09:30:00")),
      log("w:a", false, D("2026-11-10", "10:00:00")),
      log("w:a", true, D("2026-11-10", "10:30:00")),
      log("w:a", true, D("2026-11-10", "11:00:00")),
    ];
    const account = replaySeeds(logs, [], [], NOW);
    expect(account.today?.stubbornWords).toBe(1);
  });

  it("连续 3 天真实完成：第 3 天 +10，断了重数，第 6 天再给", () => {
    const onePerDay = (days: string[]) =>
      days.map((day, i) => log(`w:${i}`, true, D(day, "10:00:00")));

    // 连续 6 天：第 3、6 天各 +10
    const sixDays = replaySeeds(
      onePerDay(["2026-11-04", "2026-11-05", "2026-11-06", "2026-11-07", "2026-11-08", "2026-11-09"]),
      [],
      [],
      NOW,
    );
    expect(sixDays.days.map((d) => d.streakBonus)).toEqual([0, 0, 10, 0, 0, 10]);

    // 中间隔一天（11-06 没作答）→ streak 从 11-07 重数
    const broken = replaySeeds(
      onePerDay(["2026-11-04", "2026-11-05", "2026-11-07", "2026-11-08", "2026-11-09"]),
      [],
      [],
      NOW,
    );
    expect(broken.days.map((d) => d.streakBonus)).toEqual([0, 0, 0, 0, 10]);
  });

  it("答错的天不算真实完成：全错的一天把连续打断", () => {
    const logs = [
      log("w:a", true, D("2026-11-08", "10:00:00")),
      log("w:a", true, D("2026-11-09", "10:00:00")),
      // 11-10 只有作答，全是错 → 当天不算"真实完成"，也不拿 streak
      log("w:b", false, D("2026-11-10", "10:00:00")),
    ];
    const account = replaySeeds(logs, [], [], NOW);
    expect(account.today?.correctWords).toBe(0);
    expect(account.today?.streakBonus).toBe(0);
  });

  it("日顶 40：理论 55（24 答对 + 10 任务单 + 15 清剿 + 6 完形）实得 40", () => {
    const logs: SeedLogInput[] = [
      // 24 个词全对（顶格）
      ...Array.from({ length: 24 }, (_, i) =>
        log(`w:${i}`, true, D("2026-11-10", "09:00:00")),
      ),
      // 3 个清剿词：各错 3 次（昨天）+ 今天连对 2 次
      ...[0, 1, 2].flatMap((k) => [
        log(`sv:${k}`, false, D("2026-11-09", "10:00:00")),
        log(`sv:${k}`, false, D("2026-11-09", "11:00:00")),
        log(`sv:${k}`, false, D("2026-11-09", "12:00:00")),
        log(`sv:${k}`, true, D("2026-11-10", `10:${String(10 + k).padStart(2, "0")}:00`)),
        log(`sv:${k}`, true, D("2026-11-10", `11:${String(10 + k).padStart(2, "0")}:00`)),
      ]),
      // 2 套完形
      ...Array.from({ length: 10 }, (_, i) =>
        log(`cw:${i}`, true, D("2026-11-10", "12:00:00"), "cloze-2026-11-10"),
      ),
    ];
    const plans = [planOf("2026-11-10", ["w:0", "w:1"])];
    const account = replaySeeds(logs, plans, [], NOW);
    expect(account.today?.earned).toBe(SEEDS.dailyHardCap);
    expect(account.totalEarned).toBe(40);
  });

  it("消费账本：spend 扣、refund 抵、脏行跳过", () => {
    const logs = [log("w:a", true, D("2026-11-10", "10:00:00"))];
    const spent = replaySeeds(
      logs,
      [],
      [ledger("spend", 3), ledger("spend", CLOZE_GENERATE_COST), ledger("refund", 3), ledger("spend", -5), ledger("steal", 100)],
      NOW,
    );
    // spend 3 + 3 − refund 3 = 净花 3；脏行（负数 / 未知 kind）不动账
    expect(spent.totalSpent).toBe(3);
    expect(spent.balance).toBe(1 - 3);
  });

  it("坏时间戳的行整条跳过：一条脏数据不该让整本账算不平", () => {
    const good = [log("w:a", true, D("2026-11-10", "10:00:00"))];
    const dirty = [log("w:x", true, "not-a-date"), ...good];
    const clean = replaySeeds(good, [], [], NOW);
    const withDirty = replaySeeds(dirty, [], [], NOW);
    expect(withDirty.totalEarned).toBe(clean.totalEarned);
    expect(withDirty.days).toHaveLength(1);
  });

  it("today 指到本地今天；今天没有流水时为 null", () => {
    const yesterday = replaySeeds([log("w:a", true, D("2026-11-09", "10:00:00"))], [], [], NOW);
    expect(yesterday.today).toBeNull();
    expect(yesterday.days[0].day).toBe("2026-11-09");

    const todayLog = replaySeeds([log("w:a", true, D("2026-11-10", "10:00:00"))], [], [], NOW);
    expect(todayLog.today?.day).toBe("2026-11-10");
  });

  it("本场增量：seedsEarnedInSession 抠掉本场后算差值", () => {
    const before = [log("w:old", true, D("2026-11-10", "09:00:00"))];
    const session = [
      log("w:new1", true, D("2026-11-10", "10:00:00"), "2026-11-10"),
      log("w:new2", true, D("2026-11-10", "10:30:00"), "2026-11-10"),
    ];
    const earned = seedsEarnedInSession([...before, ...session], [], [], "2026-11-10", NOW);
    // 本场带来 2 个新答对词 → 增量 2
    expect(earned).toBe(2);
  });
});
