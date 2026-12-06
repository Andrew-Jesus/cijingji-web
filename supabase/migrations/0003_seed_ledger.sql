-- ============================================================================
-- 词径记 · 瓜子消费账 seed_ledger + RLS（实施方案 v1 §2.2 / §3）
-- ============================================================================
--
-- 用法：整段复制 → Supabase 控制台 → SQL Editor → Run。
-- 重复跑是安全的（create table if not exists / create index if not exists），
-- 但 `create policy` 没有 if not exists —— 第二次跑会报 "policy already exists"，
-- **那个错可以忽略**（与 0001 同一条注意事项）。
--
-- 这张表是瓜子机制里**唯一上云的新表**。
-- 产出（答对/任务单/清剿/完形/连续完成）不上账 —— 从 review_logs 重放派生
-- （客户端 lib/study/seeds.ts），流水本来就在云上，任何一台设备重放结果一致。
-- 余额本身不存任何地方：**没有"余额字段"就没有"余额对不上"**。
--
-- 两端同构（lib/db/local.ts 的 STORES）：id / user_id / kind / amount / scene / ref / created_at
-- ============================================================================

-- ---------- 建表 ----------
create table if not exists public.seed_ledger (
  id          text primary key,            -- sv:<user_id>:<毫秒>:<4位随机>，客户端生成
  user_id     uuid not null references auth.users(id) on delete cascade,
  kind        text not null check (kind in ('spend','refund')),
  amount      numeric(10,2) not null check (amount > 0),
  scene       text not null,               -- v1 只有 'cloze_generate'
  ref         text,                        -- refund 指回对应 spend 行的 id，对账用
  created_at  timestamptz not null default now()
);

create index if not exists seed_ledger_user_created_idx
  on public.seed_ledger (user_id, created_at desc);

-- ---------- RLS：只准读写自己的行 ----------
alter table public.seed_ledger enable row level security;

-- 与 review_logs / user_examples 同一条写法（0001 §二的两条铁律也适用）：
-- `(select auth.uid())` 外面那层 select 让 Postgres 把它当常量只算一次。
create policy "own rows" on public.seed_ledger
  for all to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

-- 注意：这里**给了写权限**，与 ai_usage（只读、由服务端记账）不同。
-- 理由：瓜子消费发生在浏览器里（点"现生成"那一刻），
-- 客户端记 spend / refund 是设计内行为；刷瓜子 = 改自己 IndexedDB 的流水，
-- 那是"自己骗自己"（防刷靠重放引擎的日顶与上限，见实施方案 §6）。
