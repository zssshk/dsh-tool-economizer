/**
* micro-skills：跨会话的经验记录（纯逻辑，可单测）。
*
* 流程（TokenEconomizer 的思路，适配 DSH 的会话模型）：
* 1. 提议：agent 在会话里发现自己重复犯错、或被用户纠正时，调
* economizer lesson_propose 记一条（标题 + 一句话做法）。同一标题
* 在另一会话再被提议时合并，只加 seenSessions。
* 2. 确认：一条 lesson 要在 ≥confirmSessions（默认 3）个不同会话里
* 出现（提议或 confirm）才生效；生效前不注入。
* 3. 注入：新会话开始（agent/created）时，把已确认的 lesson 以动态
* 系统提示词段注入，只在会话开头给一次；每条 ≤280 字符、最多
* maxInjectedSkills（默认 5）条、最新的优先。
* 4. 驳回：用户或 agent 发现某条经验是错的，调 lesson_reject 丢弃；
* 已驳回的永不注入（保留记录备查）。
*
* 经验只记 agent 自己提议/确认的东西，不自动从工具报错生成文本——
* 报错观测只进 state.recentFailures 供 status 展示，由 agent 决定
* 是否写成 lesson。自动生成的“经验”很容易把一次偶然报错写成教条。
*/

import type { EconomizerState, Lesson} from './state.js';

export const MAX_LESSON_TITLE_CHARS = 120;
export const MAX_LESSON_TEXT_CHARS = 500;
/** 注入时每条 lesson 的上限字符数。 */
export const MAX_INJECTED_LESSON_CHARS = 280;

export function normalizeTitle(title: string): string {
return title.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function makeLessonId(): string {
const rand = Math.floor(Math.random() * 0xffff).toString(16).padStart(4, '0');
return `les_${Date.now().toString(36)}${rand}`;
}

function truncate(text: string, max: number): string {
const clean = text.trim().replace(/\s+/g, ' ');
return clean.length > max? `${clean.slice(0, max - 1)}…`: clean;
}

/**
* 提议一条 lesson。同一规范化标题的 proposed/confirmed lesson 已存在
* 时合并（只把当前会话记进 seenSessions，不改原文）；否则新建。
* 返回 { lesson, merged}。调用方负责在合并后重算确认状态。
*/
export function proposeLesson(
state: EconomizerState,
sessionId: string,
title: string,
text: string,
): { lesson: Lesson; merged: boolean} {
const now = new Date().toISOString();
const cleanTitle = truncate(title, MAX_LESSON_TITLE_CHARS);
const cleanText = truncate(text, MAX_LESSON_TEXT_CHARS);
const normalized = normalizeTitle(cleanTitle);
const existing = state.lessons.find(
(l) => l.status!== 'rejected' && normalizeTitle(l.title) === normalized,
);
if (existing) {
if (!existing.seenSessions.includes(sessionId)) {
existing.seenSessions.push(sessionId);
existing.updatedAt = now;
}
return { lesson: existing, merged: true};
}
const lesson: Lesson = {
id: makeLessonId(),
title: cleanTitle,
text: cleanText,
status: 'proposed',
seenSessions: [sessionId],
createdAt: now,
updatedAt: now,
};
state.lessons.push(lesson);
return { lesson, merged: false};
}

/** 确认一条 lesson：把当前会话记进 seenSessions，满阈值即 confirmed。 */
export function confirmLesson(
state: EconomizerState,
id: string,
sessionId: string,
confirmSessions: number,
): Lesson | undefined {
const lesson = state.lessons.find((l) => l.id === id);
if (!lesson || lesson.status === 'rejected') return undefined;
if (!lesson.seenSessions.includes(sessionId)) {
lesson.seenSessions.push(sessionId);
}
lesson.updatedAt = new Date().toISOString();
if (lesson.seenSessions.length >= confirmSessions) {
lesson.status = 'confirmed';
}
return lesson;
}

/** 驳回一条 lesson：永不注入。 */
export function rejectLesson(state: EconomizerState, id: string): Lesson | undefined {
const lesson = state.lessons.find((l) => l.id === id);
if (!lesson) return undefined;
lesson.status = 'rejected';
lesson.updatedAt = new Date().toISOString();
return lesson;
}

/** 已确认的 lesson，按确认时间倒序（最新的在前）。 */
export function confirmedLessons(state: EconomizerState): Lesson[] {
return state.lessons
.filter((l) => l.status === 'confirmed')
.sort((a, b) => (a.updatedAt < b.updatedAt? 1: -1));
}

export function renderPrunedNotice(prunedNames: readonly string[]): string {
  if (prunedNames.length === 0) return '';
  return `以下工具已精简（定义不在上下文中），如需使用请用 economizer restore_tool 恢复：${prunedNames.join('、')}。`;
}

/**
* 渲染注入段：已确认的经验。
* 被精简的工具名单不在这里——它有自己独立的短提示段
*（renderPrunedNotice，tool-economizer:pruned-tools），一句
* 话讲清名字和恢复办法；经验段只讲经验。
* 没有已确认的经验时返回 ''（空段不贡献内容）。
*/
export function renderSkillsSection(
  state: EconomizerState,
  maxInjectedSkills: number,
): string {
  const lines: string[] = [];
  const confirmed = confirmedLessons(state).slice(0, maxInjectedSkills);
  if (confirmed.length > 0) {
    lines.push('');
    for (const lesson of confirmed) {
      const text = truncate(lesson.text, MAX_INJECTED_LESSON_CHARS);
      lines.push(`- ${lesson.title}：${text}`);
    }
  }
  return lines.join('\n');
}
