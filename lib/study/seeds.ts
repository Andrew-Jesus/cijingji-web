/**
 * 瓜子账本 —— **产出从流水"数出来"，消费显式记账**（实施方案 v1 §2）
 *
 * ── 为什么产出不记账 ─────────────────────────────────────────
 * 跟记忆台阶（milestone.ts）、老熟人（history.ts）同一个哲学：
 * **判级只认时间事实，不认算法意见**。`review_logs` 是没法改的事实
 * （写入口只有 recordAnswer，且与 FSRS 状态一个事务），从它派生的余额
 * 天然防重、天然可单测 —— 同一份流水永远算出同一个数。
 * 记账就会有"漏记 / 重记"，而"没有余额字段"就"没有余额对不上"。
 *
 * ── 重放是什么 ───────────────────────────────────────────────
 * 把全史流水**按天**聚合，逐天算出当天产出的各项，日顶 40 写死在这里
 * （不是界面上的装饰，是引擎里的一道 clamp）。逐天时序处理还承载了两个
 * 跨天状态：清剿（一个词一生只清剿一次）与连续完成（streak 断了重数）。
 *
 * ── 与方案文档的偏差（v1.1，2026-11-10）────────────────────
 * 方案 §2.1 的"清剿顽固词"写的是"错 ≥3 次后连对 2 次"，§6 防刷表也是这个口径，
 * 但引用的 `aggregateErrors().stubborn` 实际是"错 ≥2 次"。**以 §6 的白纸黑字为准**
 * （错 ≥3 次 + 连对 2 次，比老熟人"错 ≥1 次"更强，才有资格叫"清剿"）。
 */
import { localDayKey } from "@/lib/plan/todayProgress";

/** 全部数值规则集中一处 —— 改任何一格，测试都会先叫 */
export const SEEDS = {
  /** 每答对一个词 */
  perCorrect: 1,
  /** 答对奖励的每日上限（个） */
  correctDailyCap: 24,
  /** 完成今日任务单（全部结清） */
  planBonus: 10,
  /** 清剿一个顽固词 */
  perStubborn: 5,
  /** 清剿的每日上限（个） */
  stubbornDailyCap: 3,
  /** 现生成一套完形 */
  perCloze: 3,
  /** 完形的每日上限（套） */
  clozeDailyCap: 2,
  /** 连续 3 天真实完成 */
  streakBonus: 10,
  /** 连续几天触发一次 */
  streakDays: 3,
  /** 连续奖励在滑动 7 天窗里最多给几次 —— 3 次 = 30 瓜子 */
  streakWeeklyCapTimes: 3,
  /** 每个自然日的硬顶 */
  dailyHardCap: 40,
  /** 清剿的前置：这个词全史错过 ≥N 次 */
  stubbornWrongMin: 3,
  /** 清剿的动作：今天尾部连对 ≥N 次 */
  stubbornStreakMin: 2,
  /** 完形提交流水的 session_id 前缀（cloze/page.tsx 生成，改前先对齐） */
  clozeSessionPrefix: "cloze-",
} as const;

/** 完形现生成的单价 —— 完形页与账本两处引用同一份，改一处要过测试 */
export const CLOZE_GENERATE_COST = 3;

/** `ReviewLog` 的最小前缀 —— 只认引擎真正要的字段，测试不必造整行 */
export interface SeedLogInput {
  word_id: string;
  session_id: string;
  is_correct: boolean;
  created_at: string;
}

/** `DailyPlan` 的最小前缀 */
export interface SeedPlanInput {
  plan_date: string;
  items: ReadonlyArray<{ word_id: string }>;
}

/** `SeedLedgerEntry` 的最小前缀（消费侧账本） */
export interface SeedLedgerInput {
  kind: string;
  amount: number;
}

/** 一天的产出明细 —— 每个数字都答得出它代表什么记忆事实 */
export interface SeedDayBreakdown {
  /** 本地日界键（`YYYY-MM-DD`） */
  day: string;
  /** 当天答对的不同词数（去重，同一词练三遍只算一个） */
  correctWords: number;
  /** 当天任务单是否全部结清（达成才 +10） */
  planCleared: boolean;
  /** 当天清剿的顽固词个数 */
  stubbornWords: number;
  /** 当天完成（交过卷）的完形套数 */
  clozeSets: number;
  /** 连续完成奖励（达成才 +10） */
  streakBonus: number;
  /** 当天实得（各项加总后按日顶 clamp） */
  earned: number;
}

export interface SeedAccount {
  /** 全史按天升序；没有流水的天不出现在数组里 */
  days: SeedDayBreakdown[];
  totalEarned: number;
  /** 净消费 = Σspend − Σrefund。失败退款成对抵消，所以这是"真花掉的" */
  totalSpent: number;
  /** 余额 = 全史产出 − 净消费。算出来是负数说明有异常，界面如实显示 —— 别 clamp 掩盖 */
  balance: number;
  /** 今天这一天的明细；今天还没有任何流水时为 null */
  today: SeedDayBreakdown | null;
}

/** 某天（本地日界 0 点）的毫秒值。`new Date("YYYY-MM-DDT00:00:00")` 按本地时区解释 */
function dayStartMs(day: string): number {
  return new Date(`${day}T00:00:00`).getTime();
}

/** 一个词当天的作答序列（时间升序），从尾部往前数连续答对的条数 */
function tailCorrectStreak(seq: ReadonlyArray<boolean>): number {
  let n = 0;
  for (let i = seq.length - 1; i >= 0; i -= 1) {
    if (!seq[i]) break;
    n += 1;
  }
  return n;
}

/**
 * 重放主入口。**纯函数**：同一份输入两次调用，余额与每一天的明细分毫不差
 * （这是验收口径第 1 条，seeds.test.ts 里有幂等快照钉着）。
 *
 * 顺序敏感：日志先按时间升序排再分组 —— 调用方传什么顺序都不影响结果。
 * 时间戳坏掉的行整条跳过（与 `latestOutcomeByWord` 同一纪律：
 * 一条脏数据不该让整本账算不平）。
 */
export function replaySeeds(
  logs: readonly SeedLogInput[],
  plans: readonly SeedPlanInput[],
  ledger: readonly SeedLedgerInput[],
  now: Date,
): SeedAccount {
  // ---- 日志按时间升序整理，脏时间戳整条跳过 --------------------
  const timed = logs
    .map((log) => ({ log, at: new Date(log.created_at).getTime() }))
    .filter((row) => !Number.isNaN(row.at))
    .sort((a, b) => a.at - b.at);

  // 按本地日界分组；组内保持时间升序
  const byDay = new Map<string, SeedLogInput[]>();
  for (const { log } of timed) {
    const day = localDayKey(new Date(log.created_at));
    const bucket = byDay.get(day);
    if (bucket) bucket.push(log);
    else byDay.set(day, [log]);
  }

  // ---- 任务单按天归并（同一天多份时合并 items，要求全部结清）----
  const plansByDay = new Map<string, Set<string>>();
  for (const plan of plans) {
    const bucket = plansByDay.get(plan.plan_date);
    if (bucket) for (const item of plan.items) bucket.add(item.word_id);
    else plansByDay.set(plan.plan_date, new Set(plan.items.map((item) => item.word_id)));
  }

  // ---- 跨天状态 ------------------------------------------------
  /** 全史错次（处理到某天时已含该天） */
  const wrongsByWord = new Map<string, number>();
  /** 已清剿过的词 —— 清剿是"解锁"不是"打卡"，跨天不重复发 */
  const clearedWords = new Set<string>();
  /** 拿过连续奖励的日子（0 点毫秒），供滑动 7 天窗计数 */
  const streakBonusDays: number[] = [];
  /** 截至最近一个真实完成日的连续天数（断了重数） */
  let streakLength = 0;
  /** 最近一个"答对 ≥1 词"的日界键；null = 还没有 */
  let lastCorrectDay: string | null = null;

  const days: SeedDayBreakdown[] = [];

  for (const [day, dayLogs] of byDay) {
    // ---- 当天统计 ----
    const correctWords = new Set<string>();
    const clozeSessions = new Set<string>();
    /** 词 → 当天作答序列（时间升序），尾部连对与最后一次结果都从它读 */
    const seqByWord = new Map<string, boolean[]>();

    for (const log of dayLogs) {
      let seq = seqByWord.get(log.word_id);
      if (!seq) {
        seq = [];
        seqByWord.set(log.word_id, seq);
      }
      seq.push(log.is_correct);
      if (log.is_correct) correctWords.add(log.word_id);
      if (log.session_id.startsWith(SEEDS.clozeSessionPrefix)) clozeSessions.add(log.session_id);
      if (!log.is_correct) {
        wrongsByWord.set(log.word_id, (wrongsByWord.get(log.word_id) ?? 0) + 1);
      }
    }

    // ---- 任务单全部结清：每个词当天最后一次作答是对的 ----
    let planCleared = false;
    const planned = plansByDay.get(day);
    if (planned && planned.size > 0) {
      planCleared = true;
      for (const wordId of planned) {
        const seq = seqByWord.get(wordId);
        // 当天没作答，或最后一次是错的 → 没结清。宁可少发：这是产出，不是打卡
        if (!seq || seq.length === 0 || !seq[seq.length - 1]) {
          planCleared = false;
          break;
        }
      }
    }

    // ---- 清剿顽固词：全史错 ≥3 次 + 今天尾部连对 ≥2 次，一生一次 ----
    let stubbornWords = 0;
    for (const [wordId, seq] of seqByWord) {
      if (clearedWords.has(wordId)) continue;
      if (tailCorrectStreak(seq) < SEEDS.stubbornStreakMin) continue;
      if ((wrongsByWord.get(wordId) ?? 0) < SEEDS.stubbornWrongMin) continue;
      clearedWords.add(wordId);
      stubbornWords += 1;
    }

    // ---- 连续 3 天真实完成：streak 断了重数，每满 3 天给一次 ----
    // "真实完成" = 当天至少答对一个词（打开页面不算）。
    // 断档不在这里显式处理：hasCorrect=false 的天不动 lastCorrectDay，
    // 下一个真实完成日与它的日历差 > 1 → 自然重数为 1。
    let streakBonus = 0;
    if (correctWords.size > 0) {
      const gap = lastCorrectDay === null ? -1 : (dayStartMs(day) - dayStartMs(lastCorrectDay)) / 86400000;
      streakLength = gap === 1 ? streakLength + 1 : 1;
      lastCorrectDay = day;

      if (streakLength >= SEEDS.streakDays && streakLength % SEEDS.streakDays === 0) {
        const dayMs = dayStartMs(day);
        const inWindow = streakBonusDays.filter(
          (t) => t >= dayMs - 6 * 86400000 && t < dayMs + 86400000,
        );
        // 滑动 7 天窗最多 streakWeeklyCapTimes 次（= 30 瓜子/周）
        if (inWindow.length < SEEDS.streakWeeklyCapTimes) {
          streakBonus = SEEDS.streakBonus;
          streakBonusDays.push(dayMs);
        }
      }
    }

    // ---- 各项加总 → 日顶 clamp ----
    const raw =
      Math.min(correctWords.size, SEEDS.correctDailyCap) * SEEDS.perCorrect +
      (planCleared ? SEEDS.planBonus : 0) +
      Math.min(stubbornWords, SEEDS.stubbornDailyCap) * SEEDS.perStubborn +
      Math.min(clozeSessions.size, SEEDS.clozeDailyCap) * SEEDS.perCloze +
      streakBonus;
    const earned = Math.min(raw, SEEDS.dailyHardCap);

    days.push({
      day,
      correctWords: correctWords.size,
      planCleared,
      stubbornWords,
      clozeSets: clozeSessions.size,
      streakBonus,
      earned,
    });
  }

  // ---- 消费账本 ----
  let totalSpent = 0;
  for (const row of ledger) {
    const amount = Number(row.amount);
    if (!Number.isFinite(amount) || amount <= 0) continue;
    if (row.kind === "spend") totalSpent += amount;
    else if (row.kind === "refund") totalSpent -= amount;
  }

  const totalEarned = days.reduce((sum, d) => sum + d.earned, 0);
  const todayKey = localDayKey(now);
  const today = days.find((d) => d.day === todayKey) ?? null;

  return {
    days,
    totalEarned,
    totalSpent,
    balance: totalEarned - totalSpent,
    today,
  };
}

/**
 * 「这次赚了 N 瓜子」—— 本场会话让总产出涨了多少。
 *
 * 用同一个引擎算两遍：一遍带全史，一遍把本场 session 的流水抠掉，
 * 差值就是本场增量。日顶、清剿、streak 这些非线性规则会让"手算本场"
 * 对不上引擎口径，所以**增量必须由引擎自己给出**，不能在调用方另算一套。
 */
export function seedsEarnedInSession(
  logs: readonly SeedLogInput[],
  plans: readonly SeedPlanInput[],
  ledger: readonly SeedLedgerInput[],
  sessionId: string,
  now: Date,
): number {
  const withAll = replaySeeds(logs, plans, ledger, now);
  const without = replaySeeds(
    logs.filter((log) => log.session_id !== sessionId),
    plans,
    ledger,
    now,
  );
  return withAll.totalEarned - without.totalEarned;
}
