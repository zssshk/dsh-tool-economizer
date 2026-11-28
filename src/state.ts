/**
 * dsh-tool-economizer 的状态与精简判定（纯逻辑，不依赖 Cordis，可单测）。
 *
 * 状态文件（默认 ~/.dsh/tool-economizer/state.json）：
 * - tools：每个工具的跨会话使用统计。审计种子（seed/state.json）由
 *   2026-11-28 的 25 会话审计生成：一次都没用过的工具 sessionsUnused
 *   记 25；用过哪怕 1 次的记 0（审计证明不了“连续未用”，上线后重新
 *   累计，避免把 web_search、subagent、job_output 这类偶尔用的工具
 *   首日就精简掉）。
 * - lessons：micro-skills，见 lessons.ts。
 * - recentFailures：重复失败的观测（工具 + 错误签名 → 出现过的会话），
 *   只供 economizer status 展示、由 agent 决定是否写成 lesson，不自动
 *   生成 lesson 文本。
 *
 * 精简规则（TokenEconomizer 的阈值，默认值）：
 * - s：一个工具连续 s=5 个实质会话未用 → 精简。
 * - p×m：连续 p=10 个 prompt 未用，且跨过 ≥m=2 个实质会话 → 精简。
 * 实质会话 = 该会话里模型至少发了 minSubstantivePrompts（默认 3）个
 * prompt；太短的会话（例如一次性的子 agent 侦察）不计入 sessionsUnused，
 * 但它用过的工具照样清零计数（用过就是用过）。
 *
 * 保护清单（硬编码，不可被配置覆盖——2026-11-28 审计与用户的决定）：
 * - ui_*：用户明确需要富 UI 渲染，默认绝不精简。
 * - remote_*：ds-harness-remote 核心插件编译进 dist 的一部分，没有单独
 *   开关，禁整插件会弄坏 DSH；精简它们也省不了多少（~3.4k tokens）。
 * - redteam_*：红队功能（隧道、webshell、截图、报告等），这批会话没用
 *   到不代表没用，用户做红队活。
 * - glob、grep、bash、read、write、edit：写代码/日常操作的核心工具。
 * - send_message、ask_user_question、ask_user、subagent_fork、skill：
 *   与用户对话、委派子 agent 的核心能力。
 * - poc_*、economizer_*：PoC 收藏原生工具与本插件自己的管理工具。
 * - mcp__*：MCP 桥的重复名字（审计已去掉，原生 poc_* 保留）。
 */

export interface ToolStats {
  /** 累计调用次数。 */
  calls: number;
  /** 用过该工具的会话数。 */
  sessionsUsed: number;
  /** 连续未用的实质会话数。 */
  sessionsUnused: number;
  /** 自上次使用以来经过的 prompt 数（跨会话累计）。 */
  promptsSinceUse: number;
  /** 上次使用的会话 id，未用过为 null。 */
  lastUsedSession: string | null;
  /** 工具定义的 JSON 字符数（审计快照；新工具为 0）。 */
  defChars: number;
  /** 被 pin 住：restore 过的工具永不再自动精简，直到手动 unpin。 */
  pinned: boolean;
}

export type LessonStatus = 'proposed' | 'confirmed' | 'rejected';

export interface Lesson {
  id: string;
  title: string;
  text: string;
  status: LessonStatus;
  /** 提议/确认过它的会话 id 列表；满 confirmSessions 即 confirmed。 */
  seenSessions: string[];
  createdAt: string;
  updatedAt: string;
}

export interface RecentFailure {
  tool: string;
  /** 错误签名：错误码或错误信息第一句，截短。 */
  signature: string;
  count: number;
  sessions: string[];
  lastSeenAt: string;
}

export interface EconomizerState {
  version: 1;
  /** 观测过的实质会话数（含审计种子的 25）。 */
  sessionsObserved: number;
  tools: Record<string, ToolStats>;
  lessons: Lesson[];
  recentFailures: Record<string, RecentFailure>;
}

/** 精简阈值与行为（Config 的解析后形态，全部带默认值）。 */
export interface PruneSettings {
  pruningEnabled: boolean;
  /** p：连续未用的 prompt 数阈值。 */
  promptsThreshold: number;
  /** m：p 规则要求的最少会话数。 */
  sessionsThreshold: number;
  /** s：连续未用的实质会话数阈值。 */
  sessionsUnusedThreshold: number;
  /** 实质会话的最少 prompt 数。 */
  minSubstantivePrompts: number;
  /** 工具定义小于该字符数的不精简（默认 0，即不按大小过滤）。 */
  minDefChars: number;
  /** 每个 agent 最多精简的工具数（默认 40）。 */
  maxPruned: number;
  /** 配置追加的永不精简：精确名字，或前缀（以 * 结尾，如 "ds-bot*"）。 */
  neverPrune: string[];
}

/** 硬保护前缀：配置追加只能扩大、不能缩小这份清单。 */
export const PROTECTED_PREFIXES: readonly string[] = [
  'ui_',
  'remote_',
  'redteam_',
  'economizer_',
  'poc_',
  'mcp__',
];

/** 硬保护精确名字。 */
export const PROTECTED_EXACT: ReadonlySet<string> = new Set([
  'glob',
  'grep',
  'bash',
  'read',
  'write',
  'edit',
  'economizer',
  'send_message',
  'ask_user_question',
  'ask_user',
  'subagent_fork',
  'skill',
]);

export function freshToolStats(): ToolStats {
  return {
    calls: 0,
    sessionsUsed: 0,
    sessionsUnused: 0,
    promptsSinceUse: 0,
    lastUsedSession: null,
    defChars: 0,
    pinned: false,
  };
}

export function freshState(): EconomizerState {
  return {
    version: 1,
    sessionsObserved: 0,
    tools: {},
    lessons: [],
    recentFailures: {},
  };
}

/** 名字是否在保护清单里（硬清单 + 配置追加）。 */
export function isProtected(name: string, extraNeverPrune: readonly string[] = []): boolean {
  if (PROTECTED_EXACT.has(name)) return true;
  for (const prefix of PROTECTED_PREFIXES) {
    if (name.startsWith(prefix)) return true;
  }
  for (const rule of extraNeverPrune) {
    if (!rule) continue;
    if (rule.endsWith('*')) {
      if (name.startsWith(rule.slice(0, -1))) return true;
    } else if (name === rule) {
      return true;
    }
  }
  return false;
}

/** 单个工具按当前统计是否达到精简条件（不含保护判断）。 */
export function shouldPrune(stats: ToolStats, settings: PruneSettings): boolean {
  if (stats.pinned) return false;
  if (settings.minDefChars > 0 && stats.defChars > 0 && stats.defChars < settings.minDefChars) return false;
  if (stats.sessionsUnused >= settings.sessionsUnusedThreshold) return true;
  if (
    stats.promptsSinceUse >= settings.promptsThreshold &&
    stats.sessionsUnused >= settings.sessionsThreshold
  ) {
    return true;
  }
  return false;
}

/**
 * 从当前已知工具名里算出本会话应精简的集合。
 * 按 defChars 从大到小排，截到 maxPruned。返回的都是已知、未保护、
 * 达到阈值的工具名；调用方再对 restrict() 的结果负责（restrict 仍会
 * 校验名字，失败时整个精简跳过、绝不让 agent 创建失败）。
 */
export function computePruneSet(
  state: EconomizerState,
  knownNames: readonly string[],
  settings: PruneSettings,
): string[] {
  if (!settings.pruningEnabled) return [];
  const candidates: Array<{ name: string; defChars: number }> = [];
  for (const name of knownNames) {
    if (isProtected(name, settings.neverPrune)) continue;
    const stats = state.tools[name];
    if (!stats) continue;
    if (!shouldPrune(stats, settings)) continue;
    candidates.push({ name, defChars: stats.defChars });
  }
  candidates.sort((a, b) => b.defChars - a.defChars);
  return candidates.slice(0, settings.maxPruned).map((c) => c.name);
}

/** 估算精简省下的字符数（按审计快照的 defChars 求和）。 */
export function estimateSavedChars(state: EconomizerState, prunedNames: readonly string[]): number {
  let total = 0;
  for (const name of prunedNames) {
    total += state.tools[name]?.defChars ?? 0;
  }
  return total;
}
