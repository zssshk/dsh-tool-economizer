/**
 * dsh-tool-economizer：把 TokenEconomizer 的两套机制做成 DSH 原生插件。
 *
 * 1. 自动精简工具（tool pruning）
 *    - 跟踪每个工具在各会话的调用（tools/result 事件 + agent/pre-step
 *      记 prompt 数 + agent/disposed 做会话结算）。
 *    - 新会话开始（agent/created，serial 事件、第一组装前执行）时，按
 *      state.ts 的阈值算出应精简的集合，用 agent.ctx.tools.restrict()
 *      把它们从该 agent 的模型上下文里拿掉。restrict 是“作用域限制”，
 *      不注销工具本身：原工具仍在注册表里，随时可恢复；agent 销毁时
 *      限制随作用域自动撤销。
 *    - 精简是可见的：被拿掉的工具名不在 header 里，但名字会以一句
 *      很短的提示写进本会话的系统提示词段（tool-economizer:pruned-tools，
 *      order 845）：只列名字、不带定义，讲清用 economizer restore_tool
 *      恢复；被精简工具为空时不注入。模型知道这些工具存在，需要时自己
 *      调 restore_tool 拿回来；拿回来的工具会被 pin 住，以后不再自动精简。
 * 2. 记经验（micro-skills）
 *    - agent 在会话里发现重复犯错、或被用户纠正时，调 economizer
 *      lesson_propose 记一条；同一条经验在 ≥3 个不同会话出现（提议
 *      或确认）才生效；生效的经验在新会话开始时注入系统提示词段。
 *    - 被驳回的经验永不注入。
 *
 * 安全设计：
 * - agent/created、agent/disposed、tools/result、agent/pre-step 四个
 *   监听器全部 try/catch：插件绝不能让 agent 创建失败，也绝不能
 *   影响工具执行；监听器出错只记日志。
 * - restrict() 只对“当前全局已知、未保护、达到阈值”的工具名调用；
 *   名字校验失败时整个精简跳过（本会话不精简），不抛错。
 * - loop guard 不做：用户的 /compact 规则是轻量等价物。
 *
 * @module dsh-tool-economizer
 */
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
export declare const name = "dsh-tool-economizer";
export declare const inject: string[];
export declare const VERSION = "0.1.2";
/** 插件配置：全部可选，未填时用默认值（见 resolveSettings）。 */
export interface Config {
    /** 总开关（默认 true）。关掉后插件只跟踪、不精简、不注入经验。 */
    enabled?: boolean;
    /** 工具精简开关（默认 true）。 */
    pruningEnabled?: boolean;
    /** micro-skills 开关（默认 true）。 */
    microSkillsEnabled?: boolean;
    /** p：连续未用的 prompt 数阈值（默认 10）。 */
    promptsThreshold?: number;
    /** m：p 规则要求的最少会话数（默认 2）。 */
    sessionsThreshold?: number;
    /** s：连续未用的实质会话数阈值（默认 5）。 */
    sessionsUnusedThreshold?: number;
    /** 实质会话的最少 prompt 数（默认 3）。 */
    minSubstantivePrompts?: number;
    /** 工具定义小于该字符数的不精简（默认 0，即不按大小过滤）。 */
    minDefChars?: number;
    /** 每个 agent 最多精简的工具数（默认 40）。 */
    maxPruned?: number;
    /** 追加的永不精简：精确名字，或前缀（以 * 结尾，如 "ds-bot*"）。 */
    neverPrune?: string[];
    /** 状态文件路径（默认 ~/.dsh/tool-economizer/state.json）。 */
    statePath?: string;
    /** 每会话最多注入的已确认经验条数（默认 5）。 */
    maxInjectedSkills?: number;
    /** 一条经验要生效需在多少个不同会话出现（默认 3）。 */
    confirmSessions?: number;
}
export declare const Config: z<Config>;
export declare function apply(ctx: Context, config: Config): void;
//# sourceMappingURL=index.d.ts.map