# AGENTS.md —— 词径记 Web 版（PWA）

> 给 AI 编码代理的工作约定。**开工前先读完**，再看仓库外那份 `../词径记-交接包-v1.md`（项目全貌、当前进度、坑清单）。
> 人（Andy）是初级程序员，只做决定与验收；**你说的话要能被非专业的人读懂**。

## 一句话

给中国初中生背英语单词的 PWA：本地优先（Dexie 存全量数据）+ 云端备份（Supabase）+ AI 只在服务端网关。
教材只做外研社版 / 中考；词库 698 词、18 单元。

## 每次改完必须过的三道闸门

```bash
npx tsc --noEmit          # 必须 0 错
npx eslint <改过的文件>    # 必须 0 错
npx vitest run            # 必须全绿（基线 1068 passed + 1 skipped，共 1069 条）
```

三条都过才有资格说“做完了”。**测试变红不许改测试让它变绿**，除非能证明测试的期望本身写错了（要在提交说明里写清为什么）。
★ 测试只保证“没被改掉”，不保证“是对的” —— 断言要对着产品的事实写，不要对着上一次的文案写。

## 账已对上（2026-12-06 12:26，真机三端核过）

瓜子余额是**从流水数出来的**、不是存的字段（见 `lib/study/seeds.ts` 开头）。所以「两台设备余额不一样」不能靠眼看，得先算一份**云端真值**，再拿它跟设备屏幕对质。工具是只读的，**一行都不写库**：

```bash
set -a; . ./.env.local; set +a     # 只为让进程拿到环境变量，不打印任何值
SEED_AUDIT=1 SEED_AUDIT_USER=<账号 uuid> SEED_AUDIT_EXPECT=<设备上显示的余额> \
  npx vitest run lib/study/cloudSeedAudit.test.ts
```

判据三条：**相等 = 账对上了**；设备比云端**多** = 本地有流水没推上去（换机就丢，最危险）；设备比云端**少** = 没拉下来，或被 RLS 静默拒了。

**2026-12-06 已核通**（uuid `7228504c-707f-4d08-a58f-544ffd200b34`）：89 条作答 / 17 张任务单 / 2 笔扣费 = 产出 53 − 消费 6 = **47 瓜子**；电脑与手机各自登录都是 47 · 今日 +10。同轮还验掉「真 AI 成功不退款」（2 笔 spend 3，对应两次 `cloze_generate / deepseek-flash / ok`）。

> ⚠️ 余额永远带上消费一起对：`47 = 53 − 6`，别只拿产出比余额（这么比过一次，白算半天"矛盾"）。
> ⚠️ **作答后自动推（12-06 补上）**：实测登录那次同步之后做的题不会自动上云（29 条要手动刷新）。
> 已补「作答后节流推送」：写完流水就调 `syncAfterAnswer()`，5 分钟内只推一次（规则在 `lib/sync/throttle.ts`，
> 有单测）。学习页与完形页各一个调用点。**真机还没验过** —— 判据是"不刷新页面，云端行数自己变多"。

## 不能破的红线（破一条就是重做）

1. **AI Key 只在服务端**：只在 `app/api/ai/route.ts`（及 `lib/ai/*`）里读环境变量。绝不可以加 `NEXT_PUBLIC_` 前缀，绝不可以在 `"use client"` 文件里引用 secret。`/api/ai` 必须保持动态路由（构建产物里显示 `ƒ`）。门禁 `lib/supabase/secretBoundary.test.ts`。
2. **每次 AI 调用必记账**（`ai_usage` 表，失败也记）。AI 网关永不报错给用户：`DeepSeek → GLM → 模板句` 逐档降级，顺序只在 `lib/ai/config.ts` 的 `TIER_ORDER`。
3. **输出预算按任务给**（`AI_TASK_MAX_OUTPUT`）。预算不够 = HTTP 200 但正文空（看着像“模型不会写题”），判据：`finish_reason === "length"` 且正文空。
4. **复习算法不许用 AI**：FSRS 唯一实现在 `lib/study/fsrs.ts`，`enable_fuzz: false` 必须显式写死（开了会导致重放不确定，而且不报错）。
5. **用户层数据“读、推都按人筛”**：八张用户表只有 `lib/db` 和 `lib/sync` 能碰（门禁 `lib/db/userTablesAccess.test.ts`）。页面直接读 = 把别人的数据当自己的。
6. **用户层 id 必须带主人**（`lib/db/ids.ts`，门禁 `ids.test.ts`）。`cz:<user>:<单元>` 里的单元 id 自带冒号，**全工程不许 split 它**。
7. **词库数据只读**：`lib/db/seed-data.json` 是校对过的成品（指纹在 `meta.content_version`）。改内容必须同步改指纹，否则老用户永远看不到新数据。
8. **不新增运行时依赖**，尤其不碰云 SDK / UI 库。要加先问人，并说清“不加能不能做到”。
9. **`.env.local` 是人的财产**：不许读值、不许打印、不许改成“测试用”的空值。要用别的值就在命令前临时覆盖环境变量。
10. **不要删 `.workbuddy/`**（项目记忆与临时脚本都在里面），也不要 `npm install`。

## 改代码的纪律

- **同一个文件一次只改一处**，改完立刻过闸门。批量重构是事故高发区。
- **Tailwind 类名写错不报错、只静默失效**：改完样式要从构建产物 CSS 里 grep 新类名确认真的存在（v4 只认 `duration-<数字>`）。
- **中文标题/测试名里的引号必须用「」**：直引号会截断字符串。
- **纯函数优先**：能从数据算出来的（记忆台阶、老熟人、瓜子余额）一律写成可单测的纯函数，先写测试再接线页面。
- **注释写“为什么”，不写“是什么”**：这个仓库的注释是给下一个人（或下一个 AI）避坑用的，随手删掉等于拆掉护栏。
- 提交说明用中文，写清“做了什么 / 为什么 / 怎么验的 / 哪部分没验”。**没验的部分要如实写**。
- 拿不准就问人，不要猜着改。**一次只提一个问题**。

## 目录地图

```
app/(app)/                 登录后的主界面（首页 / 学习 / 完形 / 回头看 / 征途 / 我的）
app/api/ai/route.ts        唯一的 AI 网关（动态路由，Key 只在这侧）
app/login, app/onboarding  门卫与引导（未登录踢回 /login）
proxy.ts                   Next 16 的中间件（原 middleware.ts），matcher 必须排除 api
lib/db/                    Dexie 表定义、仓储、id 规矩、种子数据
lib/study/                 学习域纯函数：fsrs / replay / rating / history / milestone / segments / seeds / cards / session
lib/plan/                  今日任务单：buildDailyPlan / todayPlan / todayProgress / timeBudget / estimate
lib/sync/                  本地 ↔ 云端：sync.ts（总账）、remoteSeeds.ts（表缺失降级）、mergeProfile
lib/ai/                    网关配置、重试、记账契约
lib/scope/                 学习范围（教材/单元）与选择
supabase/migrations/       云端建表 SQL（0001 用户表 / 0002 profiles / 0003 seed_ledger）
components/                小词（银球）、学习卡等视觉件
scripts/                   数据构建与图标生成（不进运行时的工具脚本）
```

## 当前进度（详见交接包）

已完成：词库三册 / FSRS / 完形填空 / 游戏化四件套（台阶、征途、老熟人、难词）/ 今日路线分段 / 瓜子机制 / 账号与云同步。
已知待办：① 真机验证登录态云同步与瓜子跨设备；② 真 AI 生成成功不退款那条未验；③ 错因归因页；④ 学习策略五维度；⑤ ICP 备案与境内部署（`*.vercel.app` 国内不通，域名 `cijingji.cn` 已解析）。
