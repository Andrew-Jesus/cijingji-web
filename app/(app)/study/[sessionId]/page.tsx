"use client";

/**
 * `/study/[sessionId]` —— 学习页（方案 §7.5）
 *
 * `sessionId` 就是**本地日期**（`2026-09-19`）。选日期而不是随机 id 的原因：
 * 一次学习天然等于"今天那一单"，重进、刷新、换设备（阶段 1）都该落到同一份任务单上。
 *
 * ── 这一页的四件东西 ─────────────────────────────────────────
 *   ① **两个卡片模板**：`recognize`（看英选中）/ `recall_spell`（中译英）
 *   ② **三级反馈**：答完给三档（Again / Hard / Good）→ 真的写进 `review_logs.rating`
 *   ③ **兴趣域例句**：调 `/api/ai`，先查本地缓存，失败降级成通用示例并**如实标注**
 *   ④ **页内终态**：对错数 / 用时 / 卡住的词 —— **不新增路由**（方案 §2 的负面清单）
 *
 * ── 三条必须守住的体验底线 ───────────────────────────────────
 *   1. **AI 挂了不能卡住这一页。** 例句那条链路有三重兜底（服务端降级链 + 模板句 +
 *      客户端离线模板），任何一环断了都是"少一句例句"，不是"这页打不开"。
 *   2. **断网可用。** 卡片数据全在本地；只有例句需要网，拿不到就换成通用示例。
 *   3. **进度不在这里另算一遍。** 今日进度统一用 `countDoneInPlan`（与首页同一个函数），
 *      否则会出现"学完 20 个回到首页显示 18/20"这种最伤信任的 bug。
 *
 * ── 例句怎么取：**提前写 + 稳定的一拍**（2026-09-25 改）─────────
 * 早先是"答完才去叫 AI"，用户要盯着空位等 1.5~2.5 秒 —— 而那正好是他最想往下走的一刻，
 * 节奏就断在这儿。现在换成两件事配合：
 *
 *   ① **提前写（prefetch）**：用户一翻到新卡（按下评分、或刚进页面）就在后台把这张卡的
 *      例句生成好、写进本地缓存。他**读题答题的那几秒，正是 AI 写字的时间**。
 *      等答完提交，句子通常已经躺在缓存里 —— 感知等待接近 0。
 *      代价：用户中途退出时，手上那一张会白花一次调用（约 ¥0.001）。这是**刻意接受**的：
 *      用一厘钱换掉每次翻页的停顿，很划算。
 *      注意它只写缓存、**不碰任何界面状态**，所以不会闪、不会弹提示。
 *
 *   ② **稳定的一拍**：即使缓存命中（0 毫秒），也走完 `EXAMPLE_MIN_SHOW_MS` 的
 *      "正在为你写"过场再呈现。快的不会一闪而过显得敷衍，慢的也不会突然卡住 ——
 *      用户感受到的是**同一个节拍**，而不是忽快忽慢的抽奖。
 *
 * （第二次遇到同一个词直接读本地缓存，不再调用。）
 * （"演"仅限于**节奏**；"AI 到底写没写"一律如实标注，见下面 isAiGenerated 的分支。）
 */

import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import type { AiResponse } from "@/lib/ai/contract";
import { fallbackNote, templateExample } from "@/lib/ai/fallback";
import { pushNotice, requestQuiet, setTodayProgress } from "@/lib/console/store";
import { db } from "@/lib/db/local";
import { getProfile, isOnboarded } from "@/lib/db/repo";
import { DATA_HONEST_NOTE, ensureSeeded } from "@/lib/db/seed";
import {
  deriveWeakWordIds,
  findCachedExample,
  loadDailyPlan,
  loadMemoryMap,
  loadReviewLogs,
  loadReviewLogsForDay,
  recordAiUsage,
  recordAnswer,
  saveDailyPlan,
  saveExample,
  seedEarnedInSession,
  setPlanStatus,
  todayKey,
} from "@/lib/db/studyRepo";
import { SeedBurst, SeedIcon } from "@/components/study/SeedIcon";
import { GENERIC_INTEREST_TAG, interestLabel } from "@/lib/onboarding/questions";
import { doneWordIdsToday } from "@/lib/plan/todayProgress";
import { assembleTodayPlan, scopeLabelOf } from "@/lib/plan/todayPlan";
import { resolveBudgetMinutes } from "@/lib/plan/timeBudgetStore";
import { aggregateErrors, REMEDY } from "@/lib/study/attribution";
import { buildKnownLemmaSet, buildStudyCards } from "@/lib/study/cards";
import { examplePacingDelayMs } from "@/lib/study/examplePacing";
import { errorTypeLabel, gradeAnswer } from "@/lib/study/grade";
import { returningFriends, type ReturningFriend } from "@/lib/study/history";
import { MNEMONIC_TRIGGER_LABEL, mnemonicFor } from "@/lib/study/mnemonic";
import {
  RATING_FOOTNOTE,
  RATING_OPTIONS,
  defaultRating,
  ratingForKey,
  ratingHint,
} from "@/lib/study/rating";
import {
  buildJourneySegments,
  reorderForJourney,
  segmentByWord,
  segmentProgressAt,
  transitionNoteFor,
  type JourneySegment,
  type SegmentKind,
} from "@/lib/study/segments";
import {
  advance,
  buildQueue,
  formatElapsed,
  progressAt,
  settledWordIds,
  summarize,
  type QueueEntry,
} from "@/lib/study/session";
import type {
  GradeResult,
  Rating,
  ReviewRecord,
  StudyAnswer,
  StudyCard,
  StudySummary,
} from "@/lib/study/types";
import { syncAfterAnswer, syncNow } from "@/lib/sync/sync";

/** 例句在界面上的样子。`isAiGenerated` 是**唯一**决定标注文案的字段 */
interface ExampleView {
  sentence: string;
  gloss: string;
  isAiGenerated: boolean;
  /** 降级原因（人话）。AI 正常时为 null */
  note: string | null;
  model: string | null;
}

/**
 * 例句是**从哪儿来的** —— 只用来决定"该不该弹一条提示、弹哪条"。
 * 界面上的标注文案**不认它**，只认 `ExampleView.isAiGenerated`。
 * 两者故意分开：一个是来源分类，一个是给用户看的诚实声明。
 */
type ExampleOrigin = "cache" | "ai" | "degraded" | "template";

interface ExampleResult {
  view: ExampleView;
  origin: ExampleOrigin;
}

/* 例句的最短演出时长与"还要再等多久"，都在 `lib/study/examplePacing.ts`。
   挪出去是因为它属于**产品决策**（一条带测试的纯函数），不该埋在这个大组件里。 */

interface SessionData {
  sessionId: string;
  cards: StudyCard[];
  knownLemmas: Set<string>;
  /** 实际用于例句的兴趣域（没选兴趣时是 "general"） */
  interestTag: string;
  /** 用户自己选的兴趣（界面要如实说明"你还没选"） */
  interests: string[];
  scopeLabel: string;
  goalSummary: string;
  planTotal: number;
  planWordIds: string[];
  /**
   * 进入时**今天已经练过、且在任务单里**的词。
   * 存 id 列表而不是一个数字：进度要的是"并集"，两个数字之间是加不出来的
   * （先做 5 个、再进来做 3 个，不一定是 8 个 —— 可能是同一批词又做了一遍）。
   */
  doneWordIdsAtEntry: string[];
  /**
   * 今日路线的非空段（热身 → 攻坚 → 新词，规格书 §20.3.1 的「变化」）。
   * **只装非空段** —— 界面不为"今天没有攻坚"画一个空格子。
   * 只有一个段时路线行整个省略（一段的路不是路，跟右侧 3/24 是同一个数）。
   */
  segments: JourneySegment[];
  /** word_id → 段。卡片上没有 weight，查"当前这张卡属于哪一段"靠这份表 */
  segmentById: ReadonlyMap<string, SegmentKind>;
}

type Phase = "loading" | "error" | "studying" | "finished";

/**
 * 取当前时刻。**为什么包一层**：`Date.now()` 直接写在组件体里会被 React 的
 * 纯度检查（`react-hooks/purity`）判为"渲染期调用了不纯函数" —— 它没法知道
 * 我们只在事件回调 / 异步回调里调它。包成模块作用域的函数，语义没变，
 * 检查也不再误报。**不要**为了绕开检查而把时间戳换成 ref 里的假值：
 * `latency_ms` 是这张表最有价值的字段之一，它必须是真时间。
 */
function nowMs(): number {
  return Date.now();
}

/**
 * 等一下。**只用于"把例句过场补足到最短时长"**，不是重试退避，别拿它去做别的。
 * 客户端不 import 服务端那份 `sleep`：那是 AI 网关的退避节奏，
 * 这里纯粹是界面节拍，分开两边都更好读。
 */
function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 结算页「老熟人回来」那一行的样子。lemma 已解好 —— 界面不该再碰内部 id */
interface ReturningView {
  lemma: string;
  wrongs: number;
  gap_days: number;
}

/**
 * 从判级结果里挑出能上屏的那一个。
 *
 * 结算页只讲**一个**故事（规格书 §20.3.1 的「一行事实」），取排序最前的；
 * 讲不出名字的跳过 —— 判级只认流水，可能含完形里答对的词，它们不在今天的
 * 卡片里、没有 lemma 可讲，让位给下一个有名字的。一个都讲不了 = 返回 null，
 * 那一节整个不渲染（不硬凑情绪）。
 */
function resolveReturning(
  friends: readonly ReturningFriend[],
  cards: readonly StudyCard[],
): ReturningView | null {
  const lemmaOf = new Map(cards.map((c) => [c.word_id, c.lemma]));
  for (const friend of friends) {
    const lemma = lemmaOf.get(friend.word_id);
    if (lemma) return { lemma, wrongs: friend.wrongs_before, gap_days: friend.gap_days };
  }
  return null;
}

export default function StudyPage() {
  const router = useRouter();
  const params = useParams<{ sessionId: string }>();
  const sessionId = String(params?.sessionId ?? "");

  const [phase, setPhase] = useState<Phase>("loading");
  const [errorMsg, setErrorMsg] = useState("");
  const [session, setSession] = useState<SessionData | null>(null);

  const [queue, setQueue] = useState<QueueEntry[]>([]);
  const [pos, setPos] = useState(0);
  const [records, setRecords] = useState<ReviewRecord[]>([]);
  const [summary, setSummary] = useState<StudySummary | null>(null);
  /** 「老熟人回来」那一行。null = 今天没有够格的故事，那一节不渲染 */
  const [returning, setReturning] = useState<ReturningView | null>(null);
  /** 「这次赚了 N 瓜子」。null = 还没算出来（或读库失败）—— 那一行就不渲染 */
  const [seedsEarned, setSeedsEarned] = useState<number | null>(null);

  // ---- 当前这张卡的作答状态 ----
  const [selected, setSelected] = useState<number | null>(null);
  const [changes, setChanges] = useState(0);
  const [text, setText] = useState("");
  const [clears, setClears] = useState(0);
  const [submitted, setSubmitted] = useState<StudyAnswer | null>(null);
  const [grade, setGrade] = useState<GradeResult | null>(null);

  // ---- 例句 ----
  const [example, setExample] = useState<ExampleView | null>(null);
  const [exampleLoading, setExampleLoading] = useState(false);

  const cardShownAt = useRef<number>(nowMs());
  const sessionStartAt = useRef<number>(nowMs());

  const current = queue[pos] ?? null;
  const card = current?.card ?? null;

  /*
    请左下角那颗 44px 的小词退成小点 —— **整个学习页**都要这么做。

    真机上抓到的：答完揭示答案后，三级反馈最下面那行脚注被球压掉了一半。
    它不是"位置没留够"（Shell 已有 pb-20），球是 fixed 的，
    滚到哪儿压到哪儿，只能让它让开。

    ⚠️ 只能在这一层设一次。结算页（FinishedView）原来自己设了一遍，
    两处各设各的会打架：结算页卸载时把自己那份恢复成 false，
    而学习页其实还开着 —— 球就这么莫名其妙地弹回来了。
    状态归最外层管，谁渲染谁不管。
  */
  useEffect(() => {
    requestQuiet(true);
    return () => requestQuiet(false);
  }, []);

  // ------------------------------------------------------------------ 装载

  useEffect(() => {
    let cancelled = false;

    async function load() {
      try {
        const profile = await getProfile();
        if (cancelled) return;
        if (!profile || !isOnboarded(profile)) {
          router.replace("/onboarding");
          return;
        }

        const now = new Date();
        const today = todayKey(now);

        // 进了旧的链接（比如收藏了昨天的地址）不应该静默当成今天 ——
        // 那会把今天的复习记录挂到昨天的日期上。如实说一句，再把人送到今天这一单。
        if (sessionId !== today) {
          pushNotice({
            key: "study-session",
            level: "warning",
            title: "这不是今天的任务单",
            detail: `你打开的是 ${sessionId}，已经带你回到今天（${today}）这一份。`,
          });
          router.replace(`/study/${today}`);
          return;
        }

        await ensureSeeded(db);
        const [units, words, senses, placements, goalProfiles, storedPlan, logs] =
          await Promise.all([
            db.units.toArray(),
            db.words.toArray(),
            db.senses.toArray(),
            db.word_placements.toArray(),
            db.goal_profiles.toArray(),
            loadDailyPlan(today),
            loadReviewLogsForDay(now),
          ]);
        const snapshot = { units, words, senses, placements };

        const goalProfile = goalProfiles.find((p) => p.goal_code === "zhongkao");
        if (!goalProfile) throw new Error("本地库缺少 goal_profiles（中考）配置");

        const weak = await deriveWeakWordIds();
        const memory = await loadMemoryMap();
        // 兜底排一份（只在"今天还没存过任务单"时用到，例如直接从收藏夹进来）。
        // 时长必须和首页同一个口径 —— 否则 22 点从首页进是 3 分钟、从这里进是 10 分钟。
        const assembled = assembleTodayPlan({
          snapshot,
          goalProfile,
          dailyMinutes: resolveBudgetMinutes(profile.daily_minutes),
          weakWordIds: weak,
          clock: { memory, now },
        });
        if (!assembled.ok) throw new Error(`[${assembled.code}] ${assembled.message}`);

        // 今天这一单：优先用它上次存下来的样子（同一天内不再重排 ——
        // 用户练到一半改了设置，不该让他手上的单子中途换掉）。
        const items = storedPlan?.items.length ? storedPlan.items : assembled.plan.items;
        const brief = storedPlan?.brief ?? assembled.plan.brief;

        await saveDailyPlan({
          planDate: today,
          items,
          brief,
          estimatedMinutes: storedPlan?.estimated_minutes ?? assembled.plan.estimated_minutes,
          now,
        });
        if (!storedPlan || storedPlan.status === "pending") {
          await setPlanStatus(today, "in_progress");
        }

        // 呈现顺序重排：热身 → 攻坚 → 新词。**存储仍是排课原样**（上面的 saveDailyPlan
        // 已经存完）—— 排课顺序（到期优先、逾期多的先还）是记忆科学的决定，
        // 这里只换"上课的课表"。纯函数 + 稳定排序：同一天每次装载重排结果一致，
        // 练到一半退出再进来不会换单子。
        const journeyItems = reorderForJourney(items);
        const cards = buildStudyCards({ items: journeyItems, snapshot });
        const knownLemmas = buildKnownLemmaSet(snapshot);
        const settled = settledWordIds(logs, today);
        const initialQueue = buildQueue(cards, settled);

        const planWordIds = items.map((i) => i.word_id);
        const planIdSet = new Set(planWordIds);
        // 今天已经练过的词（与首页同一个口径：按本地日界筛，去重，再与任务单求交）
        const doneWordsAtEntry = [...doneWordIdsToday(logs, now)].filter((id) => planIdSet.has(id));
        const interestTag = profile.interests[0] ?? GENERIC_INTEREST_TAG;

        if (cancelled) return;

        sessionStartAt.current = Date.now();
        cardShownAt.current = nowMs();

        setSession({
          sessionId: today,
          cards,
          knownLemmas,
          interestTag,
          interests: profile.interests,
          scopeLabel: scopeLabelOf(assembled.scope),
          goalSummary: goalProfile.user_facing_summary,
          planTotal: items.length,
          planWordIds,
          doneWordIdsAtEntry: doneWordsAtEntry,
          segments: buildJourneySegments(journeyItems),
          segmentById: segmentByWord(journeyItems),
        });

        // 进来就先把小词的环对上（与首页同一个口径，同一个函数）
        setTodayProgress(doneWordsAtEntry.length, items.length);

        if (initialQueue.length === 0) {
          // 今天的词都稳住了（或者范围里没词）—— 直接给终态，而不是显示一张空气卡。
          // 用时用当天首尾两条记录来估：**这是估算，不是实测**，所以文案里写"约"。
          const stamps = logs
            .map((l) => new Date(l.created_at).getTime())
            .filter((t) => !Number.isNaN(t))
            .sort((a, b) => a - b);
          const elapsed = stamps.length >= 2 ? stamps[stamps.length - 1] - stamps[0] : 0;
          setSummary(summarize(logs, cards, elapsed));
          // 老熟人要**全史**流水（今天之前错过没有、隔了几天），而装载用的 `logs`
          // 只有今天这一份 —— 单独读一次全量。读失败就当没有：这一行是情绪，不是账目。
          try {
            const allLogs = await loadReviewLogs();
            if (!cancelled) {
              setReturning(resolveReturning(returningFriends(allLogs, now), cards));
            }
          } catch {
            if (!cancelled) setReturning(null);
          }
          // 「这次赚了 N 瓜子」：本场在流水里的 session_id 就是这个路由段（今天日期键）。
          // 增量由引擎差值给出（见 seedsEarnedInSession），读失败同样不渲染。
          try {
            const earned = await seedEarnedInSession(sessionId, now);
            if (!cancelled) setSeedsEarned(earned);
          } catch {
            if (!cancelled) setSeedsEarned(null);
          }
          setPhase("finished");
          return;
        }

        setQueue(initialQueue);
        setPos(0);
        setPhase("studying");
        pushNotice({
          key: "study-start",
          level: "info",
          title: "开始今天的学习",
          detail: `${initialQueue.length} 个词待练 · ${assembled.scopeLabel}`,
        });
      } catch (e) {
        if (cancelled) return;
        const message = e instanceof Error ? e.message : String(e);
        pushNotice({ key: "study-session", level: "danger", title: "学习页没能准备好", detail: message });
        setErrorMsg(message);
        setPhase("error");
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [router, sessionId]);

  // ------------------------------------------------------------------ 例句

  /** 在途的展示序号。翻页/重来时递增，让晚到的那次自己作废（否则会串台词）。 */
  const exampleSeqRef = useRef(0);

  /** 已经提前写过（或正在写）的 "wordId|interestTag" —— 避免同一次会话里重复发请求 */
  const prefetchedRef = useRef<Set<string>>(new Set());

  /**
   * 取例句的**数据部分**：查缓存 → 调 AI → 落缓存 / 记账。
   *
   * 刻意**不碰任何界面状态** —— 这样"提前写"和"正式展示"用的是同一段代码，
   * 不会出现两套逻辑各自漂移（那种 bug 最难查：后台明明写对了，前台却还是旧的）。
   */
  const resolveExample = useCallback(
    async (target: StudyCard, interestTag: string): Promise<ExampleResult> => {
      const facts = {
        lemma: target.lemma,
        phonetic: target.phonetic_uk,
        pos: target.pos,
        meaning_zh: target.meaning_zh ?? "",
      };

      // ① 本地缓存先行 —— `(word_id, interest_tag)` 命中就不再花这笔钱。
      //    **"提前写"能生效全靠这一步**：后台写进去，前台在这里读到。
      try {
        const cached = await findCachedExample(target.word_id, interestTag);
        if (cached) {
          return {
            view: {
              sentence: cached.sentence,
              gloss: cached.gloss,
              isAiGenerated: cached.is_ai_generated,
              note: null,
              model: null,
            },
            origin: "cache",
          };
        }
      } catch {
        // 缓存读失败不该拦住整条路：继续去请求，最差也是落到模板句
      }

      // ② 真调用
      try {
        const res = await fetch("/api/ai", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ task: "example_personalized", wordId: target.word_id, interestTag }),
        });
        const data = (await res.json()) as AiResponse;
        const now = new Date();

        if (!data.ok) {
          // 服务端明确拒绝（比如本地词库里没这个词）—— 这不是网络问题，别混淆
          return {
            view: {
              ...templateExample(facts, interestTag),
              isAiGenerated: false,
              note: `服务器没能给出例句：${data.message}`,
              model: null,
            },
            origin: "template",
          };
        }

        // ⚠️ 接口现在有两个任务，`ok: true` 之后必须再按 `task` 窄化一次。
        // 理论上不会走到这里（上面请求的就是例句），但**类型上必须收窄** ——
        // 而这正是这次改动的价值：如果哪天有人在这里读错字段，
        // 编译期就会拦住，而不是在运行时拿到一个 `undefined` 再拼进界面。
        if (data.task !== "example_personalized") {
          return {
            view: {
              ...templateExample(facts, interestTag),
              isAiGenerated: false,
              note: "服务器返回了另一种任务的结果，先给你一句通用示例。",
              model: null,
            },
            origin: "template",
          };
        }

        // 记账与缓存写入都**不阻塞展示**：用户已经看到句子了，
        // 后面的写库失败最多是"下次再生成一遍"，不该变成一句报错糊在脸上。
        void saveExample({
          wordId: target.word_id,
          interestTag,
          sentence: data.payload.sentence,
          gloss: data.payload.gloss,
          isAiGenerated: data.is_ai_generated,
          now,
        }).catch(() => undefined);
        void recordAiUsage(data.usages, now).catch(() => undefined);

        return {
          view: {
            sentence: data.payload.sentence,
            gloss: data.payload.gloss,
            isAiGenerated: data.is_ai_generated,
            note: data.notes.length > 0 ? data.notes.join(" ") : null,
            model: data.model,
          },
          // 三种来源分开记，只影响"弹不弹提示"：降级到兜底模型仍算 AI 写的，
          // 不该给用户弹"这是通用示例"那种吓人的话（文案必须和事实对上）。
          origin: data.source === "template" ? "template" : data.degraded ? "degraded" : "ai",
        };
      } catch {
        // ③ 连不上（断网 / 服务端没起来）→ 客户端自己拼一句，并如实说是通用示例。
        // 这一档保证「断网也能练」这条验收项成立。
        return {
          view: {
            ...templateExample(facts, interestTag),
            isAiGenerated: false,
            note: fallbackNote("network"),
            model: null,
          },
          origin: "template",
        };
      }
    },
    [],
  );

  /**
   * **提前写**：在用户还没走到这张卡时，就把它的例句生成好、写进缓存。
   *
   * 全程静默 —— 不改界面、不弹提示。失败了也不吭声：等用户真走到这张卡，
   * `loadExample` 会自己再兜一次（多花一厘钱，换"绝不空手"）。
   */
  const prefetchExample = useCallback(
    async (target: StudyCard, interestTag: string) => {
      const key = `${target.word_id}|${interestTag}`;
      if (prefetchedRef.current.has(key)) return;
      prefetchedRef.current.add(key);

      try {
        await resolveExample(target, interestTag);
      } catch {
        // 留个口子：这次没写成，下次翻回来还能再试一遍
        prefetchedRef.current.delete(key);
      }
    },
    [resolveExample],
  );

  /**
   * 首张卡的"提前写"。
   *
   * 为什么单独起一个 effect、而不是写在装载那一段里：装载那段在文件里更靠前，
   * 而 `prefetchExample` 定义在后面 —— 直接引用会被判成"使用早于声明"。
   * 门控（ref）保证它只在会话备好那一刻跑一次：`queue` 每次作答都会换新数组，
   * 没有这道门就会反复触发（虽然内部有去重兜底，但没必要让它白跑）。
   */
  const firstPrefetchDoneRef = useRef(false);
  useEffect(() => {
    if (firstPrefetchDoneRef.current) return;
    if (phase !== "studying" || !session || queue.length === 0) return;
    firstPrefetchDoneRef.current = true;
    void prefetchExample(queue[0].card, session.interestTag);
  }, [phase, session, queue, prefetchExample]);

  /** 正式展示：取例句 → **补足最短演出** → 呈现。 */
  const loadExample = useCallback(
    async (target: StudyCard, interestTag: string) => {
      const seq = ++exampleSeqRef.current;
      setExampleLoading(true);
      setExample(null);

      const startedAt = nowMs();
      const { view, origin } = await resolveExample(target, interestTag);

      // 稳定的一拍：缓存命中时这里只要几毫秒，补到最短演出时长再呈现。
      // 打满这段是**故意的**，不是慢 —— 理由见文件头 ②；数值与断言在 examplePacing。
      const elapsed = nowMs() - startedAt;
      const pacingDelay = examplePacingDelayMs(elapsed);
      if (pacingDelay > 0) await sleepMs(pacingDelay);

      // 用户在等待期间翻页了：这一发已经过期，安静退场
      // （否则上一张的句子会糊到下一张脸上 —— 这种串台词比多等一会儿糟得多）
      if (seq !== exampleSeqRef.current) return;

      setExample(view);
      setExampleLoading(false);

      if (origin === "template") {
        pushNotice({
          key: "ai-example",
          level: "warning",
          title: "例句这次是通用示例",
          detail: view.note || "AI 这条路没走通，先给你一句通用的。",
        });
      } else if (origin === "ai") {
        pushNotice({
          key: "ai-example-ok",
          level: "success",
          title: "例句已按你的兴趣写好",
          detail: view.model ? `${view.model} · 结合「${interestLabel(interestTag)}」` : undefined,
        });
      }
    },
    [resolveExample],
  );

  // ------------------------------------------------------------------ 作答

  function pickOption(index: number) {
    if (submitted) return;
    // 改主意一次算一次犹豫 —— 这正是 `hesitation_count` 要记的东西
    if (selected !== null && selected !== index) setChanges((c) => c + 1);
    setSelected(index);
  }

  function submit() {
    if (!card || !session || submitted) return;
    const answer: StudyAnswer =
      card.mode === "recall_spell"
        ? { kind: "text", value: text }
        : { kind: "index", value: selected ?? -1 };

    setSubmitted(answer);
    setGrade(gradeAnswer(card, answer, session.knownLemmas));
    void loadExample(card, session.interestTag);
  }

  async function rate(rating: Rating) {
    if (!card || !session || !grade || !submitted) return;

    const now = new Date();
    const record: ReviewRecord = {
      word_id: card.word_id,
      session_id: session.sessionId,
      mode: card.mode,
      is_correct: grade.is_correct,
      latency_ms: nowMs() - cardShownAt.current,
      hesitation_count: card.mode === "recognize" ? changes : clears,
      error_type: grade.error_type,
      rating,
    };

    const nextRecords = [...records, record];
    setRecords(nextRecords);

    // 先落库再前进：宁可"记录多了一条、卡片没走"，也不要反过来的那种丢数据。
    // 写失败也让用户继续走 —— 卡住他比丢一条记录更糟。
    //
    // 一次事务里同时写"作答流水"和"这个词的记忆状态"：
    // 流水是真相、状态是它的派生值，两者中间不允许出现"有流水无状态"的缝
    // （那条缝的表现是"这词我明明练过，怎么又按生词推给我"，而且不报错）。
    let wroteLog = false;
    try {
      await recordAnswer(record, now);
      wroteLog = true;
    } catch {
      pushNotice({
        key: "review-log",
        level: "warning",
        title: "这条作答没能记下来",
        detail: "本地库写入失败。不影响继续练，但这次的记录会缺一条。",
      });
    }

    // 刚写进一条流水 —— 顺手推一把（内部 5 分钟节流，不 await）。
    // 它专治"练一半就关掉"：以前只有结算时才推，没走到结算的那批会一直留在本机。
    if (wroteLog) void syncAfterAnswer();

    const moved = advance(queue, pos, rating);
    setQueue(moved.queue);
    setPos(moved.nextPos);
    resetAnswer();
    cardShownAt.current = nowMs();

    // 提前把**下一张**的例句写好：他接下来读题、答题的这几秒，
    // 正好就是 AI 写字的时间。等答完提交，句子通常已经躺在缓存里了。
    // （走完了就没有"下一张"，`upcoming` 自然是 undefined。）
    const upcoming = moved.queue[moved.nextPos];
    if (upcoming) void prefetchExample(upcoming.card, session.interestTag);

    if (session) {
      // 会话内的即时反馈：**并集**（进店时已练的 + 这次练的），分母恒为任务单长度。
      // 刻意不写 `已练 + 新增` 这种加法 —— 同一批词练两遍会被算成两个词，进度会虚高。
      const doneIds = new Set(session.doneWordIdsAtEntry);
      for (const r of nextRecords) doneIds.add(r.word_id);
      setTodayProgress(doneIds.size, session.planTotal);
    }

    if (moved.finished) {
      const s = summarize(nextRecords, session.cards, nowMs() - sessionStartAt.current);
      setSummary(s);
      // 老熟人必须在收工时刻从**落库后**的全史流水里算 —— 装载时刻那份
      // 只有今天、且不含本场作答，"刚答对的词"根本不在里面。
      // 读失败就当没有：这一行是情绪，不是账目，不能为它打断结算。
      try {
        const allLogs = await loadReviewLogs();
        setReturning(resolveReturning(returningFriends(allLogs, new Date()), session.cards));
      } catch {
        setReturning(null);
      }
      // 瓜子增量同理：本场作答此刻已落库，差值才含今天的这场。失败不渲染，不打断结算。
      try {
        const earned = await seedEarnedInSession(session.sessionId, new Date());
        setSeedsEarned(earned);
      } catch {
        setSeedsEarned(null);
      }
      try {
        await setPlanStatus(session.sessionId, "done");
      } catch {
        // 状态没写成功不影响用户；下次进来还会算一遍队列
      }
      // 刚产生了一整批作答记录 —— 这是往后推最划算的一刻（§7.5）。
      // 不 await：界面的节奏不该等网络（这一批推上去可能要一两秒），
      // 失败也由同步器内部吞掉，绝不在这里弹错给正在看结算页的人。
      void syncNow("session-end");
      pushNotice({
        key: "study-done",
        level: "success",
        title: "今天的词练完了",
        detail: `一次就对 ${s.correct} 个 · 练了 ${s.total} 个 · 用时 ${formatElapsed(s.elapsed_ms)}`,
      });
      setPhase("finished");
    }
  }

  function resetAnswer() {
    setSelected(null);
    setChanges(0);
    setText("");
    setClears(0);
    setSubmitted(null);
    setGrade(null);
    setExample(null);
    setExampleLoading(false);
    // 顺手让"还在路上"的那次展示作废：用户已经翻页了，
    // 它的句子属于上一张卡，端上来就是错的。
    exampleSeqRef.current += 1;
  }

  // ------------------------------------------------------------------ 渲染

  if (phase === "loading") {
    return (
      <Shell>
        <p className="text-secondary py-16 text-center text-sm">正在准备今天的词…</p>
      </Shell>
    );
  }

  if (phase === "error" || !session) {
    return (
      <Shell>
        <div className="border-danger-600/30 bg-danger-50 rounded-lg border p-4">
          <p className="text-primary text-sm font-medium">学习页没能准备好</p>
          <p className="text-secondary mt-1.5 text-xs break-words">
            {errorMsg || "没读到本地数据"}
          </p>
          <button
            type="button"
            onClick={() => router.push("/")}
            className="text-secondary mt-3 text-xs underline underline-offset-4"
          >
            回首页看看
          </button>
        </div>
      </Shell>
    );
  }

  if (phase === "finished" && summary) {
    return (
      <Shell>
        <FinishedView
          summary={summary}
          session={session}
          router={router}
          records={records}
          returning={returning}
          seedsEarned={seedsEarned}
        />
      </Shell>
    );
  }

  // 分母传任务单的词数（不是队列长度）—— 与首页的「36 个词」是同一个数。
  // 队列长度会因 Again 回插而变大，用它当分母会让顶部走到 37/38，两个界面对不上。
  const progress = progressAt(queue, pos, session.cards.length);
  const alreadyDone = queue.length === 0 && pos === 0;

  // 当前卡的段 + 段切换的一行文案。
  // pos-1 就是刚答完的那张（advance 只把 pos+1，回插发生在队列中段），
  // 所以"上一张的段 ≠ 这一张的段"就是真实的行进切换 —— 不需要额外的 ref 记状态。
  // 文案按**段**写（transitionNoteFor）：回插会让攻坚卡出现在新词卡后面，
  // 按"从哪切来"写的文案在这种时刻会说假话。
  const currentKind = card ? (session.segmentById.get(card.word_id) ?? null) : null;
  const prevKind =
    pos > 0 ? (session.segmentById.get(queue[pos - 1]?.card.word_id ?? "") ?? null) : null;
  const transitionNote =
    card && pos > 0 && currentKind && prevKind !== currentKind
      ? transitionNoteFor(currentKind)
      : null;

  return (
    <Shell>
      {/* 顶部：退出 + 进度。行内只放"还剩多少"，不写大标题 —— 学习时注意力该在卡上 */}
      <header className="mb-5 flex flex-col gap-2.5">
        <div className="flex items-center gap-4">
          <button
            type="button"
            onClick={() => router.push("/")}
            className="text-tertiary hover:text-secondary ease-snap -ml-2 shrink-0 px-2 py-1 text-[11px] transition-colors duration-140"
          >
            先到这儿
          </button>
          {/* 进度线跟首页同一规格（h-1 + 实色 strong）：
              两边都是"今天走多少了"，长得不一样会让人以为是两件事。 */}
          <div className="min-w-0 flex-1">
            <div className="bg-strong/70 h-1 overflow-hidden rounded-full">
              <div
                className="bg-brand-600 ease-soft h-full rounded-full transition-[width] duration-240"
                style={{ width: `${progress.total > 0 ? (progress.done / progress.total) * 100 : 0}%` }}
              />
            </div>
          </div>
          <p className="text-tertiary shrink-0 text-[11px] tabular-nums">
            {progress.done}
            <span className="text-tertiary/60"> / {progress.total}</span>
          </p>
        </div>
        {session.segments.length > 1 && (
          /* 今日路线：热身 → 攻坚 → 新词，走到哪段哪段亮。进度口径与右侧同一个机制
             （segmentProgressAt 与 progressAt 同构：pending 按词去重，回插不虚动）。
             当前段只加重不换色 —— 一行小字不抢卡，亮着就够了。 */
          <div className="text-tertiary/60 flex justify-center gap-2.5 text-[11px] tabular-nums">
            {session.segments.map((seg) => {
              const sp = segmentProgressAt(queue, pos, seg);
              const active = currentKind === seg.kind;
              return (
                <span key={seg.kind} className={active ? "text-secondary font-medium" : undefined}>
                  {seg.label} {sp.done}/{sp.total}
                </span>
              );
            })}
          </div>
        )}
      </header>

      {alreadyDone && !card && (
        <p className="text-secondary py-12 text-center text-sm">
          这一单里的词都练过了 —— 今天的任务单已经走完。
        </p>
      )}

      {card && (
        /*
          flex-1 + justify-center：把卡片放在 header 以下的剩余空间**正中**。
          答题时上下留白对称，卡片像一块摆在台面的板子；
          答完答案块接上来，容器被撑高，居中自动失效、回到从顶往下排 ——
          正好是"面板展开后正常滚动"，不用写任何分支。
          （flex item 的 min-height 默认是 auto，内容比容器高时能自己撑开，不会把顶部裁掉。）
        */
        <div
          key={`${card.word_id}-${current?.round ?? 0}`}
          data-animated
          className="flex flex-1 flex-col justify-center gap-3"
        >
          {transitionNote && (
            /* 段切换的一行字。放在卡的 key 容器里 = 跟这张卡同一进场动画，
               只在切换后的第一张卡上出现，答完随卡过去 —— 不常驻，才有"进入"的仪式感 */
            <p className="text-primary text-center text-[11px] tracking-[0.04em]">
              {transitionNote}
            </p>
          )}
          <CardView
            card={card}
            round={current?.round ?? 0}
            selected={selected}
            submitted={submitted}
            text={text}
            onPick={pickOption}
            onText={(v) => {
              // 从"有内容"清成"空"记一次犹豫：这比"敲了几个键"更接近"他在犹豫"这件事
              if (text.length > 0 && v.length === 0) setClears((c) => c + 1);
              setText(v);
            }}
            onSubmit={submit}
          />

          {grade && (
            <RevealView
              card={card}
              grade={grade}
              example={example}
              exampleLoading={exampleLoading}
              interestTag={session.interestTag}
              interests={session.interests}
              onRate={(r) => void rate(r)}
            />
          )}
        </div>
      )}
    </Shell>
  );
}

// ==================================================================== 局部组件

function Shell({ children }: { children: ReactNode }) {
  // pb-20：左下角常驻小词（44px + 20px 边距），不留够底部空白它会压住最后的按钮
  return (
    <main className="mx-auto flex w-full max-w-md flex-1 flex-col px-5 pt-6 pb-20">{children}</main>
  );
}

/** 结算页「今天卡住的」最多列几个 —— 够看清今天是什么状况就行，不搬整张错词表 */
const STUCK_PREVIEW = 8;

const MODE_LABEL: Record<string, string> = {
  recognize: "看英选中",
  recall_spell: "中译英",
};

/** 正确答案的显示文本：选择题给选项原文，拼写题给词 */
function correctTextOf(card: StudyCard): string {
  if (card.mode === "recognize" && card.options && card.answer_index != null) {
    return card.options[card.answer_index] ?? card.lemma;
  }
  return card.lemma;
}

function CardView({
  card,
  round,
  selected,
  submitted,
  text,
  onPick,
  onText,
  onSubmit,
}: {
  card: StudyCard;
  round: number;
  selected: number | null;
  submitted: StudyAnswer | null;
  text: string;
  onPick: (index: number) => void;
  onText: (value: string) => void;
  onSubmit: () => void;
}) {
  const revealed = submitted !== null;
  const isSpell = card.mode === "recall_spell";

  return (
    /*
      ⚠️ 卡片的高度：试过两版，记下来免得再走一遍

      第一版（原样）：卡片高度跟着内容走 → 390×844 实测只占 35%，下面 2/3 是一片白。
      第二版（撑满）：给 min-h 让卡片占满一屏、内容垂直居中 →
        卡片确实占到了 79%，**但一个字悬在 280px 空白中间更难看** ——
        拼写题只有「释义 + 输入框」两行东西，撑得越大，中间那行越孤。

      **根子上的错**：以为空白是卡片太小造成的。其实一屏只有一个词，
      内容就该这么点，问题只在"它落在屏幕的哪个位置"。
      所以卡片回到自然高度，由外层把它**放在剩余空间的中间**（见下面 Shell 那层），
      上下留白对称、卡片是一整块贴合的板子 —— 这才是"面板"，不是"被拉长的板子"。
    */
    <section className="border-subtle bg-surface flex flex-col rounded-lg border p-6">
      <div className="flex items-baseline justify-between gap-3">
        <p className="text-tertiary text-[11px] tracking-[0.08em]">
          {card.unit_code} · {MODE_LABEL[card.mode] ?? card.mode}
        </p>
        {round > 0 && (
          <p className="text-tertiary shrink-0 text-[11px] tabular-nums">第 {round + 1} 遍</p>
        )}
      </div>

      <div className="py-5">
        {isSpell ? (
          <>
            <p className="text-primary text-2xl leading-snug font-medium">{card.meaning_zh}</p>
            {card.pos && <p className="text-tertiary mt-1.5 text-xs">{card.pos}</p>}
            {/* 「或短语」不是凑字：词表里收了 take part in 这类短语，题干说只写单词会让人猛一下 */}
            <p className="text-tertiary mt-4 text-xs">写出对应的英文单词或短语</p>
          </>
        ) : (
          <>
            <p className="text-primary text-[2rem] leading-tight font-medium break-words">
              {card.lemma}
            </p>
            {card.phonetic_uk && <p className="text-secondary mt-1.5 text-sm">{card.phonetic_uk}</p>}
            {/* 这里原来有一行「它的意思是？」。
                删掉的理由：卡片顶部已经写着「看英选中」，下面四个选项全是中文 ——
                题干在替读者说出他三秒内就知道的事。**极简不是把字改小，是把不用读的字拿走。**
                无障碍不跟着丢：指令改挂在列表的 aria-label 上，屏幕阅读器照样会读到。 */}
          </>
        )}

        {/* 硬约束 12：置信度低于 0.8 必须标注"可能不准" */}
        {card.confidence < 0.8 && (
          <p className="text-tertiary mt-3 text-[11px] leading-relaxed">
            这一条还没经过人工核对，可能不准 —— 觉得不对随时告诉我。
          </p>
        )}
      </div>

      {/* 底部操作区：输入框 / 选项 + 确认键。它在卡片里是最后一块，
          所以未作答时会被中间的 flex-1 顶到底边 —— 拇指正好落在那儿。 */}
      <div>
        {isSpell ? (
          <div className="space-y-3">
            <input
              value={text}
              disabled={revealed}
              onChange={(e) => onText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") onSubmit();
              }}
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              enterKeyHint="done"
              placeholder="在这里写"
              aria-label="输入英文单词或短语"
              className="border-subtle bg-page text-primary placeholder:text-tertiary focus:border-brand-600 w-full rounded-md border px-3.5 py-3 text-base tracking-wide outline-none disabled:opacity-70"
            />
            {!revealed && (
              <button
                type="button"
                disabled={text.trim().length === 0}
                onClick={onSubmit}
                className="bg-cta text-on-ink ease-snap w-full rounded-full border border-transparent px-4 py-3 text-sm font-medium transition-[background-color,border-color,color,transform] duration-140 hover:bg-cta-hover active:scale-[0.985] disabled:border-subtle disabled:bg-surface disabled:text-tertiary"
              >
                确认
              </button>
            )}
          </div>
        ) : (
          <ul className="space-y-2" aria-label="选出它的意思">
            {(card.options ?? []).map((option, i) => {
              const isPicked = selected === i;
              const isAnswer = card.answer_index === i;

              // 三态：未揭示时"选中"用主色；揭示后正确项用成功色、选错的那项用危险色。
              // **不只靠颜色**——每一项旁边还有"正确 / 你选的"文字标记，色弱用户也分得清。
              let tone = "border-subtle bg-surface hover:border-strong";
              if (!revealed && isPicked) tone = "border-brand-600 bg-brand-50";
              if (revealed && isAnswer) tone = "border-success-600 bg-success-50";
              if (revealed && isPicked && !isAnswer) tone = "border-danger-600 bg-danger-50";

              return (
                <li key={option}>
                  <button
                    type="button"
                    disabled={revealed}
                    onClick={() => onPick(i)}
                    className={`ease-soft flex w-full items-start justify-between gap-3 rounded-md border px-4 py-3.5 text-left transition-[background-color,border-color] duration-200 ${tone}`}
                  >
                    <span className="text-primary min-w-0 text-sm leading-snug">{option}</span>
                    {revealed && isAnswer && (
                      <span className="text-success-600 shrink-0 text-[11px]">正确</span>
                    )}
                    {revealed && isPicked && !isAnswer && (
                      <span className="text-danger-600 shrink-0 text-[11px]">你选的</span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        {!revealed && !isSpell && (
          <button
            type="button"
            disabled={selected === null}
            onClick={onSubmit}
            className="bg-cta text-on-ink ease-snap mt-3 w-full rounded-full border border-transparent px-4 py-3 text-sm font-medium transition-[background-color,border-color,color,transform] duration-140 hover:bg-cta-hover active:scale-[0.985] disabled:border-subtle disabled:bg-surface disabled:text-tertiary"
          >
            确认
          </button>
        )}
      </div>
    </section>
  );
}

function RevealView({
  card,
  grade,
  example,
  exampleLoading,
  interestTag,
  interests,
  onRate,
}: {
  card: StudyCard;
  grade: GradeResult;
  example: ExampleView | null;
  exampleLoading: boolean;
  interestTag: string;
  interests: string[];
  onRate: (rating: Rating) => void;
}) {
  const [showMnemonic, setShowMnemonic] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const tip = mnemonicFor(card);
  const preset = defaultRating(grade.is_correct);

  async function copyFeedback() {
    const report = [
      "【词径记 · 例句反馈】",
      `时间：${new Date().toLocaleString("zh-CN")}`,
      `单词：${card.lemma}（${card.meaning_zh ?? ""}）`,
      `兴趣域：${interestLabel(interestTag)}`,
      `例句：${example?.sentence ?? "（还没拿到）"}`,
      `来源：${example?.isAiGenerated ? `AI 生成${example.model ? ` · ${example.model}` : ""}` : "通用示例"}`,
      "",
      "问题：",
    ].join("\n");
    try {
      await navigator.clipboard.writeText(report);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // 剪贴板在非 HTTPS 下会失败 —— 不影响继续练，安静地算了
      setCopied(false);
    }
  }

  return (
    <section data-animated className="border-subtle bg-surface rounded-lg border p-5">
      {/* ① 对错 + 正确答案 */}
      <div className="flex items-baseline justify-between gap-3">
        <p
          className={`text-sm font-medium ${grade.is_correct ? "text-success-600" : "text-danger-600"}`}
        >
          {grade.is_correct ? "对了" : "没对"}
        </p>
        {!grade.is_correct && (
          <p className="text-tertiary text-[11px]">{errorTypeLabel(grade.error_type)}</p>
        )}
      </div>
      {/* 只有拼写题需要单独报答案 —— 选择题答错时正确项上已经带着「正确」标记，
          再把同一个词念一遍，是把同一件事说两次。 */}
      {!grade.is_correct && card.mode === "recall_spell" && (
        <p className="text-primary mt-2 text-sm leading-relaxed">
          正确答案：
          <span className="font-medium">{correctTextOf(card)}</span>
          {card.phonetic_uk && <span className="text-secondary ml-2 text-xs">{card.phonetic_uk}</span>}
        </p>
      )}

      {/* ② 例句 —— 这一屏的"就是给我写的"全靠它 */}
      <div className="border-subtle mt-4 border-t pt-4">
        <div className="flex items-baseline justify-between gap-3">
          <p className="text-tertiary text-[11px] tracking-[0.08em]">例句</p>
          <p className="text-tertiary shrink-0 text-[11px]">
            {interests.length > 0 ? interestLabel(interestTag) : "还没选兴趣"}
          </p>
        </div>

        {exampleLoading && !example && (
          <div className="mt-3 flex items-center gap-2" role="status">
            {/* 三个小点依次呼吸。动效来自 .example-dot（只动 opacity/scale），
                在「减少动态效果」偏好下会自动停住 —— 见 globals.css。
                它只是让这 1 秒**看得出是在做事**，不代表进度，所以不写百分比。 */}
            <span className="flex gap-1" aria-hidden="true">
              <span className="example-dot bg-brand-400 size-1.5 rounded-full" />
              <span className="example-dot bg-brand-400 size-1.5 rounded-full" />
              <span className="example-dot bg-brand-400 size-1.5 rounded-full" />
            </span>
            {/* 原来写的是「正在按你选的兴趣写一句…」——
                兴趣就写在上面那行标签里，这句话一半是重复的。 */}
            <p className="text-tertiary text-xs">正在写一句</p>
          </div>
        )}

        {!exampleLoading && !example && (
          <p className="text-tertiary mt-3 text-xs">例句暂时没拿到。</p>
        )}

        {example && (
          // data-animated：句子"写好了"那一刻的入场（全项目唯一那条 rise-in）。
          // 这个元素是从无到有挂载的，浏览器会自然播一次，不需要额外的 key。
          <div data-animated>
            <p className="text-primary mt-3 text-sm leading-relaxed">{example.sentence}</p>
            <p className="text-secondary mt-1.5 text-xs leading-relaxed">{example.gloss}</p>

            {example.isAiGenerated ? (
              <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1">
                {/* 硬约束 10：AI 生成的内容必须标出来，并给一个反馈入口 */}
                <span className="text-tertiary text-[11px]">
                  AI 生成{example.model ? `（${example.model}）` : ""}
                </span>
                <button
                  type="button"
                  onClick={() => setFeedbackOpen((v) => !v)}
                  className="text-tertiary text-[11px] underline underline-offset-4"
                >
                  {feedbackOpen ? "收起" : "这句有问题"}
                </button>
              </div>
            ) : (
              <p className="text-tertiary mt-2.5 text-[11px] leading-relaxed">
                {example.note ?? fallbackNote("unexpected")}
              </p>
            )}

            {feedbackOpen && (
              <button
                type="button"
                onClick={() => void copyFeedback()}
                className="border-subtle text-secondary mt-2.5 w-full rounded-md border px-3 py-2 text-[11px]"
              >
                {copied ? "已复制，发给我就行" : "复制这句话的问题，发给我"}
              </button>
            )}
          </div>
        )}
      </div>

      {/* ③ 三级反馈 —— 三档都真的写进 review_logs.rating
          **必做的排前面**：每张卡都要评一次级，而记忆法是少数情况才点的。
          改版前记忆法挡在这一块上面，等于把"选做"摆在了"必做"前面。 */}
      <div className="border-subtle mt-4 border-t pt-4">
        <div className="flex items-baseline justify-between gap-3">
          <p className="text-tertiary text-[11px] tracking-[0.08em]">刚才想起来了吗</p>
          {/* 原来这里写的是「（已经替你预选了「一眼就认出来了」那一档）」，
              两个毛病：
                ① 半句话塞进标题，标题读起来喘不上气；
                ② **拿 hint 当档名** —— 按钮上写「很顺」，括号里却说「一眼就认出来了」
                   （那是按钮下面那行小字的原文），用户得自己把两句对上。
              现在直接说预选框的名字，一个字都不用猜。 */}
          <p className="text-tertiary shrink-0 text-[11px]">默认「{ratingForKey(preset).label}」</p>
        </div>
        <div className="mt-3 space-y-2">
          {RATING_OPTIONS.map((option) => (
            <button
              key={option.key}
              type="button"
              onClick={() => onRate(option.rating)}
              className={`ease-snap w-full rounded-md border px-4 py-3 text-left transition-[background-color,border-color] duration-140 active:scale-[0.99] ${
                option.rating === preset
                  ? "border-cta bg-surface"
                  : "border-subtle bg-surface hover:border-strong"
              }`}
            >
              <span
                className={`block text-sm leading-snug ${
                  option.rating === preset ? "text-primary font-medium" : "text-primary"
                }`}
              >
                {option.label}
              </span>
              <span className="text-tertiary mt-0.5 block text-[11px] leading-snug">
                {ratingHint(option, grade.is_correct)}
              </span>
            </button>
          ))}
        </div>
        <p className="text-tertiary mt-2.5 text-[11px] leading-relaxed">{RATING_FOOTNOTE}</p>
      </div>

      {/* ④ 记忆法抽屉 —— 默认收起。阶段 0 是通用练习建议，不编词源。
          长相跟首页「数据说明」一致（左边名字、右边「展开」）——
          全站只教一种折叠方式，用户学会一次就到处能用。 */}
      <div className="border-subtle mt-4 border-t pt-3">
        <button
          type="button"
          onClick={() => setShowMnemonic((v) => !v)}
          aria-expanded={showMnemonic}
          className="flex w-full items-baseline justify-between gap-3"
        >
          <span className="text-secondary text-xs">{MNEMONIC_TRIGGER_LABEL}</span>
          <span className="text-tertiary shrink-0 text-[11px] underline underline-offset-4">
            {showMnemonic ? "收起" : "展开"}
          </span>
        </button>
        {showMnemonic && (
          <div data-animated className="mt-2.5">
            <p className="text-tertiary text-[11px] tracking-[0.08em]">{tip.title}</p>
            <ul className="mt-2 space-y-1.5">
              {tip.lines.map((line) => (
                <li key={line} className="text-secondary text-xs leading-relaxed">
                  {line}
                </li>
              ))}
            </ul>
            <p className="text-tertiary mt-2.5 text-[11px] leading-relaxed">{tip.note}</p>
          </div>
        )}
      </div>
    </section>
  );
}

function FinishedView({
  summary,
  session,
  router,
  records,
  returning,
  seedsEarned,
}: {
  summary: StudySummary;
  session: SessionData;
  router: ReturnType<typeof useRouter>;
  /** 本轮每一条作答。归因只认原始记录，不认"已经算好的摘要" —— 摘要里没有错因 */
  records: ReviewRecord[];
  /** 「老熟人回来」的事实（lemma 已解好）。null = 今天没有够格的故事，整节不渲染 */
  returning: ReturningView | null;
  /** 「这次赚了 N 瓜子」。null = 没算出来；0 也不渲染 —— 喊出"赚了 0 个"是吐槽不是奖励 */
  seedsEarned: number | null;
}) {
  /*
    这里原来单独请小词让开一次（理由：主卡下面全是字，44px 的球正好压在左边那列单词上）。
    **已挪到 StudyPage 那一层统一管** —— 学习页和结算页都要让开，
    各设各的会在切换时互相覆盖。见上面 StudyPage 里那段注释。
  */

  // 纯函数、同步、几十条数据 —— 不值得上 useMemo，也不会碰网络。
  const attribution = aggregateErrors(records);
  // 只列真的出现过的错因，并按条数从多到少。sort 是稳定的，同分保持固定顺序。
  const kinds = (["spelling", "meaning", "confusion"] as const)
    .map((type) => ({ type, count: attribution.byType[type].count }))
    .filter((row) => row.count > 0)
    .sort((a, b) => b.count - a.count);

  return (
    // data-stagger：结算页是"读完就走"的屏，让五块依次落位，
    // 眼睛不用一次性对付一整屏文字。降级模式下 globals.css 会整段关掉。
    <div data-stagger className="flex flex-col gap-3">
      <header>
        <h1 className="text-primary text-xl leading-snug font-medium">今天这一单走完了</h1>
        <p className="text-secondary mt-1.5 text-sm leading-relaxed">
          {session.scopeLabel} · 一共 {summary.total} 个词
        </p>
      </header>

      {/* 主卡：一次就对几个。整页的重心 */}
      <section className="border-subtle bg-surface rounded-[26px] border px-6 pt-6 pb-5">
        <p className="text-secondary text-[11px] tracking-[0.08em]">一次就认出来的</p>
        <p className="text-brand-800 mt-3 flex items-baseline text-[2.75rem] leading-none font-medium tabular-nums">
          {summary.correct}
          <span className="text-secondary ml-2 text-sm font-normal">/ {summary.total} 个</span>
        </p>
        <p className="text-secondary mt-3 text-xs">用时约 {formatElapsed(summary.elapsed_ms)}</p>
        {/* 「这次赚了 N 瓜子」（Q1 拍板：做，且给瓜子动效）。
            数字来自引擎差值（刷新也在，与主卡成绩同一个来源）；
            粒子只在进结算页那一刻飘一次 —— 情绪要"活"，但不抢数字的戏。 */}
        {seedsEarned !== null && seedsEarned > 0 && (
          <p className="text-secondary mt-3 text-xs leading-relaxed">
            <span className="relative mr-1.5 inline-block align-[-2px]">
              <SeedIcon className="text-brand-600 inline-block h-3.5 w-3.5" />
              <SeedBurst />
            </span>
            这次赚了{" "}
            <span className="text-primary font-medium tabular-nums">{seedsEarned}</span> 个瓜子
          </p>
        )}
        <p className="text-secondary border-strong/60 mt-5 border-t pt-4 text-xs leading-relaxed">
          共作答 <span className="text-primary tabular-nums">{summary.attempts}</span> 次
          {/* 只在真的重复过时才解释。全对一次过的话，这句解释是在回答一个没人问的问题 ——
              而这屏上一个字都嫌多。 */}
          {summary.attempts > summary.total && (
            <span className="text-tertiary"> — 同一个词再来一遍，也算一次</span>
          )}
        </p>
      </section>

      {/* 老熟人回来：规格书 §20.3.1 的「一行事实」—— 它以前打败过你，现在你赢了。
          数据来源是**全史流水**（收工时刻落库后重读的），不是本轮 records：
          所以刷新之后它还在 —— 与主卡的成绩同一个来源；「这次错在哪」只认本轮，
          那是另一回事，两块的口径各说各的、都不撒谎。
          没有够格的词就不渲染 —— 这一行的力量全在"真发生了"，硬凑一次就再也不可信。 */}
      {returning && (
        <section className="border-subtle bg-surface rounded-lg border p-5">
          <p className="text-tertiary text-[11px] tracking-[0.08em]">老熟人回来</p>
          <p className="text-primary mt-3 text-sm leading-relaxed">
            <span className="font-medium">{returning.lemma}</span>{" "}
            上次错了 {returning.wrongs} 次，隔了 {returning.gap_days} 天，今天对了。
          </p>
        </section>
      )}

      {/* 这次错在哪：从本轮作答里**数**出来的（纯函数），不调 AI、不猜 */}
      <section className="border-subtle bg-surface rounded-lg border p-5">
        <p className="text-tertiary text-[11px] tracking-[0.08em]">这次错在哪</p>
        {attribution.confidence === "too_few_samples" ? (
          <>
            {/* ⚠️ total 为 0 和"做得太少"是两件事，得分开说。
                上面那个"24 / 24"是从 review_logs 里算的（刷新也在），
                而错因只认**本轮内存里**的作答 —— 刷新一下 or 隔一会儿再进来，
                records 就是空的。原来两种情况共用一句「这次只做了 0 道」，
                真机上看到的是"全对了 24 个"和"只做了 0 道"并排摆着，自相矛盾。 */}
            <p className="text-primary mt-3 text-sm leading-relaxed">
              {attribution.total === 0
                ? "这一块只认这一轮刚作答的记录 —— 刷新过，就看不到它们了。"
                : `这次只做了 ${attribution.total} 道，还看不出规律。`}
            </p>
            <p className="text-secondary mt-2 text-xs leading-relaxed">
              {attribution.total === 0
                ? "上面的成绩是从复习记录里算的，那个不会丢。"
                : "样本太少时下结论等于瞎猜 —— 多练几次再来看这一块。"}
            </p>
          </>
        ) : attribution.wrong === 0 ? (
          <p className="text-primary mt-3 text-sm leading-relaxed">
            这次一个都没错，没有可归因的错题。
          </p>
        ) : (
          <>
            <p className="text-primary mt-3 text-sm leading-relaxed">
              一共 {attribution.total} 次作答，{attribution.wrong} 次没答对。
            </p>
            {/* 每条错因后面直接跟一个具体动作 —— 只说「你拼写错了」等于没帮忙 */}
            <ul className="divide-subtle mt-3 divide-y">
              {kinds.map((row) => (
                <li key={row.type} className="py-2.5">
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="text-primary text-sm">{errorTypeLabel(row.type)}</span>
                    <span className="text-tertiary shrink-0 text-[11px] tabular-nums">
                      {row.count} 个
                    </span>
                  </div>
                  <p className="text-secondary mt-1 text-xs leading-relaxed">{REMEDY[row.type]}</p>
                </li>
              ))}
            </ul>
            {/* 原来写「这是从你这次的 N 次作答里数出来的，不是猜的」——
                N 上面那句刚说过一遍。留下来的只有"不是猜的"这四个字，
                那才是这一块想让你相信的事。 */}
            <p className="text-tertiary mt-3 text-[11px] leading-relaxed">
              数出来的，不是猜的。
              {attribution.unclassified > 0
                ? ` 另有 ${attribution.unclassified} 个错没记清原因，没算进上面。`
                : ""}
            </p>
          </>
        )}
      </section>

      {/* 卡住的词：这才是明天真正要处理的东西 */}
      <section className="border-subtle bg-surface rounded-lg border p-5">
        <p className="text-tertiary text-[11px] tracking-[0.08em]">今天卡住的</p>
        {summary.stuck.length === 0 ? (
          <p className="text-primary mt-3 text-sm leading-relaxed">一个都没有 —— 今天挺顺。</p>
        ) : (
          <>
            <p className="text-secondary mt-3 text-xs leading-relaxed">
              这几个今天错过，明天还会出现在你面前：
            </p>
            {/* ⚠️ 必须截断。真机验收时全答错，这一块一口气列出了 24 号词，
                把数据说明和「回首页」顶到了要滑三屏才够得着的地方 ——
                而这一屏的结尾动作恰恰是"回首页"。
                列 8 个够看清楚今天是什么状况了；剩下的说明"明天都会再出现"，
                比再列 16 行有用。 */}
            <ul className="divide-subtle mt-3 divide-y">
              {summary.stuck.slice(0, STUCK_PREVIEW).map((w) => (
                <li key={w.word_id} className="flex items-baseline justify-between gap-3 py-2.5">
                  <span className="text-primary min-w-0 truncate text-sm">{w.lemma}</span>
                  <span className="text-tertiary shrink-0 text-[11px] tabular-nums">
                    错 {w.times} 次
                  </span>
                </li>
              ))}
            </ul>
            {summary.stuck.length > STUCK_PREVIEW && (
              <p className="text-tertiary border-subtle mt-2 border-t pt-2.5 text-[11px]">
                还有 {summary.stuck.length - STUCK_PREVIEW} 个 —— 明天一样会回来，不用记下来。
              </p>
            )}
          </>
        )}
      </section>

      {/* 「会怎么练」这块原来在这儿，删了。
          它是**开始之前**该看的东西（首页上有一份一模一样的）；
          练完再念一遍，等于饭都吃完了才把菜单递过来。
          结算页该回答的是"我练得怎么样" —— 上面三块已经把这件事说完。 */}

      {/* 诚实标注（方案 §6.3 要求出现在结果页与学习页）。
          这条是硬约束，但硬约束不等于**必须一直摊开**：150 多字压在最底下，
          大多数人只会看到一团黄、然后划过去。改成默认收起、想看能点开 ——
          跟首页「数据说明」用同一套原生 details，全站只教用户一种折叠方式。 */}
      <section className="border-warning-600/30 bg-warning-50 rounded-lg border px-4 py-3">
        <details>
          <summary className="flex cursor-pointer list-none items-baseline justify-between gap-3">
            <span className="text-primary text-xs font-medium">数据说明</span>
            <span className="text-tertiary shrink-0 text-[11px] underline underline-offset-4">
              展开
            </span>
          </summary>
          <p className="text-secondary mt-2.5 text-xs leading-relaxed">{DATA_HONEST_NOTE}</p>
          <p className="text-secondary mt-2 text-xs leading-relaxed">
            另外：复习间隔按 FSRS 排 —— 答对的词间隔会拉长，答错的会很快回来。
            参数是通用默认值，还没按你个人的记忆调过，所以它是「合理」而不是「为你想过」。
          </p>
        </details>
      </section>

      <button
        type="button"
        onClick={() => router.push("/")}
        className="bg-cta text-on-ink ease-snap w-full rounded-full px-4 py-3.5 text-sm transition-[background-color,transform] duration-140 hover:bg-cta-hover active:scale-[0.985]"
      >
        回首页
      </button>
    </div>
  );
}
