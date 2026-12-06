/**
 * 词径记 · 本地数据库（Dexie / IndexedDB）
 *
 * 设计要点：**本地表结构与未来云端逐字同构**。
 * 阶段 1 接 Supabase 时，只把"谁在读写"这件事换掉（见 lib/db/identity.ts 与 lib/sync/），
 * resolveScope / buildDailyPlan 等业务代码一行不用改。
 */
import Dexie, { type Table, type Transaction } from "dexie";

import { exampleIdFor, planIdFor } from "./ids";
import type {
  AiUsage,
  ClozeSet,
  Curriculum,
  DailyPlan,
  GoalProfile,
  Profile,
  ReviewLog,
  SeedLedgerEntry,
  Sense,
  Unit,
  UserExample,
  Volume,
  Word,
  WordMemory,
  WordPlacement,
} from "./types";

/**
 * 索引定义。
 *
 * 单独抽成常量是因为 **Dexie 要求每个版本都写一份 schema**。
 * 若把同一份字面量抄两遍，将来改索引就会只改一处 —— 而另一处悄悄留在旧定义上，
 * 这类"两个版本对同一张表的说法不一致"的问题查起来非常费劲。
 */
const STORES = {
  // 内容层：唯一键照上游文档建（防止重复导入）
  curricula: "id, &code",
  volumes: "id, curriculum_id",
  units: "id, volume_id, unit_no, [volume_id+unit_no]",
  words: "id, &lemma_normalized",
  senses: "id, word_id, is_primary",
  word_placements: "id, word_id, unit_id, &[word_id+unit_id+role], [unit_id+role], sense_id",
  goal_profiles: "id, &[goal_code+version]",

  // 用户层：查询路径照规格书
  profiles: "id, goal",
  daily_plans: "id, &[user_id+plan_date], plan_date",
  review_logs: "id, [user_id+created_at], word_id, session_id",
  // 唯一索引**必须带上 `user_id`**（原来是 `&[word_id+interest_tag]`，比云端还紧一格）：
  // 不带主人的话，同一台设备上两个人对同一个词的同一个兴趣只能存一条 ——
  // 后写的被唯一索引挡掉，另一个人看到的是别人兴趣的句子。
  // 云端那条约束本来就是 `unique (user_id, word_id, interest_tag)`，两边口径要一致。
  user_examples: "id, &[user_id+word_id+interest_tag], word_id",
  ai_usage: "id, [user_id+created_at], created_at, task",
  /**
   * 记忆状态（FSRS）。**本机缓存，不上云**（理由见 types.ts 里 `WordMemory` 的注释）。
   *
   * `[user_id+due]` 这条复合索引是给"今天哪些词到期"用的 —— 排计划时按 `due` 升序取，
   * 逾期最久的排最前面。`due` 存的是定长 UTC ISO 串，字典序等于时间序，
   * 所以字符串索引可以直接当时间索引用。
   */
  word_states: "id, user_id, &[user_id+word_id], [user_id+due]",

  /**
   * 完形填空的缓存。**一个人 + 一个单元 = 一套**（见 `ids.clozeIdFor`）。
   *
   * 唯一索引带 `user_id`：不带的话，同一台设备上第二个人打开同一个单元，
   * 会看到第一个人缓存的那套题 —— 而他刚做的其实是别人的题。
   * `id` 里已经带了主人，这个索引是**第二道口径**（与 `user_examples` 同一个做法）。
   *
   * 没有按 `created_at` 建索引：这套题的查询只有"按 (user, unit) 取一条"，
   * 按时间列表的界面还没做。多建一个索引 = 多一处将来要解释"它到底为谁服务的"。
   */
  cloze_sets: "id, user_id, &[user_id+unit_id]",

  /**
   * 瓜子消费账（append-only，见 types.ts 的 `SeedLedgerEntry`）。
   *
   * ⚠️ `[user_id+created_at]` **故意不是唯一索引**（与 user_examples 那种
   * "一天一条"的确定性键不同）：生成失败即时退款时，spend 与 refund
   * 完全可能落在同一毫秒 —— 唯一索引会把第二笔挡掉，退款就丢了。
   * 防重靠主键 id 里的随机尾巴（`ids.seedLedgerIdFor`），不靠这条索引。
   */
  seed_ledger: "id, user_id, [user_id+created_at], created_at, scene",
} as const;

export class CijingjiDB extends Dexie {
  // 内容层
  curricula!: Table<Curriculum, string>;
  volumes!: Table<Volume, string>;
  units!: Table<Unit, string>;
  words!: Table<Word, string>;
  senses!: Table<Sense, string>;
  word_placements!: Table<WordPlacement, string>;
  goal_profiles!: Table<GoalProfile, string>;

  // 用户层
  profiles!: Table<Profile, string>;
  daily_plans!: Table<DailyPlan, string>;
  review_logs!: Table<ReviewLog, string>;
  user_examples!: Table<UserExample, string>;
  ai_usage!: Table<AiUsage, string>;
  /** FSRS 记忆状态。本机缓存 —— 可从 `review_logs` 重放重建，见 types.ts */
  word_states!: Table<WordMemory, string>;

  /** 完形填空缓存（按单元）。见 `lib/db/clozeRepo.ts` */
  cloze_sets!: Table<ClozeSet, string>;

  /** 瓜子消费账（append-only）。余额本身不存任何地方 —— 从流水重放，见 `lib/study/seeds.ts` */
  seed_ledger!: Table<SeedLedgerEntry, string>;

  constructor() {
    super("cijingji");
    this.version(1).stores(STORES);

    /**
     * ── v2：只为补 `updated_at` 两个字段，索引一个没动 ────────────
     *
     * 为什么走版本升级，而不是"读的时候顺手补一个"：
     * 那样会变成"谁读谁补"—— 界面读的时候补了，那同步器直接读全表时补不补？
     * 一旦两处都补，就有两个口径，将来必然分叉。
     * 存量数据只有**一次性补齐**，"类型里写了 `updated_at: string`"才是真的。
     *
     * 升级事务是原子的：中途出错会整体回滚，不会留下改一半的表。
     */
    this.version(2)
      .stores(STORES)
      .upgrade(async (tx) => {
        await tx
          .table("profiles")
          .toCollection()
          .modify((row: Record<string, unknown>) => {
            if (!row.updated_at) row.updated_at = row.created_at ?? new Date().toISOString();
          });

        await tx
          .table("daily_plans")
          .toCollection()
          .modify((row: Record<string, unknown>) => {
            if (!row.updated_at) row.updated_at = row.generated_at ?? new Date().toISOString();
          });
      });

    /**
     * ── v3：把编号改成"带主人"，顺带修正例句的唯一索引 ──────────────
     *
     * 两件事必须一起做，所以合成一个版本：
     *
     * ① **索引变了**（例句的唯一索引加上了 `user_id`，见上面 STORES 的注释）。
     *    Dexie 只在**版本号提升**时才会重建索引 —— 不写这一版，
     *    已经升过级的库（也就是所有在用的浏览器）会一直留着旧索引，
     *    新索引只对"全新装的用户"生效。**这类差异最难发现：老用户坏、新用户好。**
     *
     * ② **存量行的 id 还是旧格式**（`plan:<日期>`、`ex:<词>:<兴趣>`），
     *    重写成带主人的新格式。不做的话，新代码按新格式去读，读到的是 `undefined`
     *    —— 用户看到"我的进度没了"，而且旧行还占着位置，同步时会撞云端主键。
     *
     * 编号规则**从 `./ids` 取**，不在这里重写一遍：迁移和生成必须是同一份规则，
     * 两处各写一遍早晚分叉（改了生成忘了改迁移，存量数据就永远留在旧格式上）。
     *
     * 升级事务是原子的：中途出错整体回滚，不会留下改一半的表。
     */
    this.version(3)
      .stores(STORES)
      .upgrade(async (tx) => {
        await rewriteOwnerInId(tx, "daily_plans", (row) =>
          planIdFor(String(row.plan_date), String(row.user_id)),
        );
        await rewriteOwnerInId(tx, "user_examples", (row) =>
          exampleIdFor(String(row.word_id), String(row.interest_tag), String(row.user_id)),
        );
      });

    /**
     * ── v4：新增 `word_states`（FSRS 记忆状态）──────────────────────
     *
     * **只建表，不在这里回填。**
     *
     * 回填的意思是"把已有用户的作答流水重放一遍，补出每个词的记忆状态"。
     * 它不做的话，老用户升级后所有词都会被当成"从没学过"——
     * 首页会把学过的词当新词再推一遍，用户会以为进度清零了。所以**必须补**。
     *
     * 但补的动作不放在这里，理由两条：
     *   ① 重放要 import 调度算法。放进升级事务等于让"打开数据库"这件事
     *      依赖整个算法库，库一报错连库都打不开（升级事务失败会**整体回滚**，
     *      Dexie 随后会一直卡在这个版本上）。
     *   ② 升级事务里做几千次同步计算会阻塞首屏。
     *
     * 所以改成**懒回填**：第一次读状态时，发现"表里没这个人的行、但流水里有他的记录"
     * 就现场重放一遍（见 `studyRepo.loadWordStates`）。新老用户走同一段代码，
     * 不需要记"这台机器升级过没有"这种额外状态（多一个要持久化的标志
     * 就多一处会不同步的地方）。
     */
    this.version(4).stores(STORES);

    /**
     * ── v5：新增 `cloze_sets`（完形填空缓存）──────────────────────
     *
     * **只建表，不升级任何数据。** 缓存不是事实 —— 表空了就是"还没出过题"，
     * 第一次请求现生成一套填进去即可。所以这里既不用回填、也不用迁移，
     * 与 v4（记忆状态必须懒回填，否则老用户进度看起来清零）性质完全不同。
     *
     * ⚠️ 这个空升级**必须存在**：Dexie 只在版本号提升时重建索引，
     * 不写这一版，已经升过级的浏览器会一直留着 v4 的索引集合，
     * 新表只对"全新装的用户"存在 —— 老用户一切正常，只是永远查不到缓存。
     */
    this.version(5).stores(STORES);

    /**
     * ── v6：新增 `seed_ledger`（瓜子消费账）──────────────────────
     *
     * **只建表，不升级任何数据** —— 与 v5（完形缓存）同一性质：
     * 表空 = "从没花过瓜子"，这是真实状态不是缺口。
     * 产出侧（答对/任务单/清剿/完形/连续）根本不在这张表里，从流水重放。
     *
     * ⚠️ 空升级必须存在（Dexie 只在版本号提升时重建索引）——
     * 不写这一版，老用户的库里永远没有这张表，第一次花瓜子当场报错。
     */
    this.version(6).stores(STORES);
  }
}

/**
 * 把一批行的主键重写成"带主人"的新格式（给 v3 升级事务用）。
 *
 * 为什么不用 `toCollection().modify()`：那个改**字段**很顺手，改**主键**不行 ——
 * 主键是索引的锚，Dexie 不允许原地改（会报 `ModifyError` 或者干脆静默不生效）。
 * 老实"删旧行 + 写新行"。
 *
 * 只挑"按新规则算出来的 id 与自己现在的 id 不同"的行，所以它**可以重复跑**
 * （第二遍进来一条都不匹配）。幂等这件事值钱：将来把这段挪到别处复用时，
 * 不必担心"跑第二遍会不会把数据搞坏"。
 */
async function rewriteOwnerInId(
  tx: Transaction,
  table: string,
  makeId: (row: Record<string, unknown>) => string,
): Promise<void> {
  const coll = tx.table<Record<string, unknown>, string>(table);
  const rows = await coll.toArray();
  const stale = rows.filter((row) => row.id !== makeId(row));
  if (stale.length === 0) return;

  await coll.bulkDelete(stale.map((row) => String(row.id)));
  await coll.bulkPut(stale.map((row) => ({ ...row, id: makeId(row) })));
}

/** 单例。客户端组件里直接用这个。 */
export const db = new CijingjiDB();
