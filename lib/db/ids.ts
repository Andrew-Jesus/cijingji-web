/**
 * 用户层行的**编号规则** —— 全工程只有这一处
 *
 * ── 为什么要单独一个文件（2026-09-28）────────────────────────
 * 编号规则原来散在 `studyRepo.ts` 里（生成时用）与 `local.ts` 的升级事务里（迁移时用）。
 * 两处各写一遍必然分叉：改了生成规则忘了改迁移，存量数据的编号就永远留在旧格式上，
 * 表现为"升级完看着好好的，一同步就撞主键"。
 * 放到一个不依赖任何东西的小文件里，两边 import 同一份 —— 这条路径就被堵死了。
 *
 * 这里**不许出现任何 import**：`local.ts` 要 import 它，而 `local.ts` 是数据库本体，
 * 一旦它依赖别的模块就很容易绕成环（Dexie 的单例会在环里被读到 `undefined`）。
 *
 * ── 为什么编号里必须带 userId ────────────────────────────────
 * 任务单和例句的 id 都是**主键**（本地与云端都是）。
 *
 * 原来任务单只由日期决定（`plan:<日期>`）、例句只由词和兴趣决定（`ex:<词>:<兴趣>`），
 * 单人单机时没问题。**同一台设备上两个账号**各有"今天的任务单"时，
 * 两条 id 一模一样，于是：
 *   · 本地 `put` —— 后写的顶掉先写的（A 的进度看着看着变成了 B 的）
 *   · 推上云 —— 撞云端主键，**整批 upsert 被拒**，同步静默失败
 * 两者都不报错，用户只会觉得"数据不对劲"或"同步没生效"。
 *
 * 把主人写进编号里，两条就自然分开了。
 */

/**
 * 任务单编号：一个人一天一份。
 *
 * **显式传 `userId`，不在函数内部读"当前是谁"** ——
 * 读全局状态会让它变成"看着是纯函数、其实有副作用"，
 * 单测就没法直接喂两组主人来验"不撞号"。
 */
export function planIdFor(planDate: string, userId: string): string {
  return `plan:${userId}:${planDate}`;
}

/**
 * 例句编号：一个人 + 一个词 + 一种兴趣 = 一条
 * （生成它是为了按兴趣改写例句，所以兴趣也是键的一部分）。
 *
 * 表上还有 `[user_id+word_id+interest_tag]` 唯一索引兜底，两处口径保持一致。
 */
export function exampleIdFor(wordId: string, interestTag: string, userId: string): string {
  return `ex:${userId}:${wordId}:${interestTag}`;
}

/**
 * 记忆状态编号：一个人 + 一个词 = 一条。
 *
 * 带主人是必须的：同一台设备两个人登录时，"同一个词的 FSRS 状态"是两份完全不同的东西
 * （A 学得很牢、B 刚接触）。不带主人就会互相覆盖，症状是"我明明练熟了，
 * 第二天它又按生词出现"——不报错，只是算法被别人的数据污染了。
 *
 * 表上还有 `[user_id+word_id]` 唯一索引兜底，两处口径保持一致。
 */
export function memoryIdFor(wordId: string, userId: string): string {
  return `st:${userId}:${wordId}`;
}

/**
 * 完形填空编号：一个人 + 一个单元 = 一套题。
 *
 * 带主人的理由与上面几个一样：同一台设备上两个人登录时，"U1 的完形填空"
 * 是他的缓存还是别人的，必须分得开。不带主人就会互相顶掉 ——
 * 而且是**最难发现的那种顶掉**：题看着还是完整的题，只是考的单元不对。
 *
 * ⚠️ `unitId` 里**含冒号**（`wys_2024:8A:U1`），所以拼出来的编号里冒号不止三个。
 * 这不影响使用，因为**全工程从不解析这个编号**（只生成、只比较）。
 * 将来谁想 `id.split(":")` 取单元 —— 会拿到 `wys_2024`，出错但不报错。
 * 要取单元请读行上的 `unit_id` 字段。
 */
export function clozeIdFor(unitId: string, userId: string): string {
  return `cz:${userId}:${unitId}`;
}

/**
 * 瓜子账编号：一个人 + 一次记账 = 一条。
 *
 * **带主人**的理由与其他编号一致；带毫秒 + 随机尾巴是因为消费账**一天可以有很多条**
 * （不像任务单一天一份）—— 没法用"日期"当确定性键，只能用时刻。
 * 随机尾巴 4 位（36 进制）防的是"同一毫秒记两笔"：生成失败即时退款时
 * spend 与 refund 可能落在同一毫秒，没有尾巴会撞主键、后写的顶掉先写的。
 */
export function seedLedgerIdFor(userId: string, at: Date): string {
  const rand = Math.random().toString(36).slice(2, 6);
  return `sv:${userId}:${at.getTime()}:${rand}`;
}
