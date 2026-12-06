"use client";

import { motion } from "framer-motion";

/**
 * 瓜子的两块视觉：图标（SeedIcon）与结算页的粒子飘散（SeedBurst）。
 *
 * ── 为什么单独成文件 ────────────────────────────────────────
 * 结算页、完形入口、回头看页三处都要画瓜子，散着写迟早各画各的。
 *
 * ── 硬约束对照（Andy 拍板：瓜子这类"活"道具可以有动效）──────
 * 粒子只用 translate / scale / opacity / rotate，easeOut 一次性跑完
 * （禁 bounce、禁循环无限动画）；颜色走 currentColor，由调用处的
 * 语义色类决定 —— 组件里不出现硬编码色。
 */

/** 一颗瓜子：斜置的纺锤 + 中缝。填色走 currentColor（透明度做壳面），描边同色 */
export function SeedIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true" focusable="false">
      <g transform="rotate(-18 12 12)">
        <ellipse
          cx="12"
          cy="12"
          rx="5.2"
          ry="8.2"
          fill="currentColor"
          fillOpacity="0.16"
          stroke="currentColor"
          strokeWidth="1.6"
        />
        <path
          d="M12 5.8 C10.3 9.4 10.3 14.6 12 18.2"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinecap="round"
        />
      </g>
    </svg>
  );
}

/** 粒子的运动参数：落点相对原点的偏移、旋转、时长、起跑延迟 */
const PARTICLES = [
  { x: -12, y: -34, rotate: -26, duration: 1.15, delay: 0 },
  { x: 9, y: -42, rotate: 20, duration: 1.3, delay: 0.06 },
  { x: -18, y: -20, rotate: -14, duration: 1.0, delay: 0.12 },
  { x: 16, y: -25, rotate: 28, duration: 1.2, delay: 0.03 },
  { x: 1, y: -48, rotate: 10, duration: 1.4, delay: 0.09 },
] as const;

/**
 * 瓜子飘散 —— 挂在「这次赚了 N 瓜子」那行的图标旁边。
 *
 * 挂载即播一次（结算页刚出现的那一刻），播完停在 opacity 0，
 * 不留残影、不循环。拿掉这一颗不需要任何状态管理。
 */
export function SeedBurst() {
  return (
    <span aria-hidden="true" className="pointer-events-none absolute top-0 left-0 inline-block h-0 w-0">
      {PARTICLES.map((p, i) => (
        <motion.span
          key={i}
          className="absolute inline-block"
          initial={{ x: 0, y: 0, opacity: 0.9, rotate: 0, scale: 0.6 }}
          animate={{ x: p.x, y: p.y, opacity: 0, rotate: p.rotate, scale: 1 }}
          transition={{ duration: p.duration, delay: p.delay, ease: "easeOut" }}
        >
          <SeedIcon className="text-brand-600 inline-block h-3 w-3" />
        </motion.span>
      ))}
    </span>
  );
}
