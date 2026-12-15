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
import z from '@deepseek-ai/schemastery';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computePruneSet, estimateSavedChars, freshState, freshToolStats, } from './state.js';
import { confirmLesson, proposeLesson, rejectLesson, renderPrunedNotice, renderSkillsSection, } from './lessons.js';
export const name = 'dsh-tool-economizer';
export const inject = ['tools', 'systemPrompt', 'agents'];
export const VERSION = '0.1.2';
export const Config = z.object({
    enabled: z.boolean(),
    pruningEnabled: z.boolean(),
    microSkillsEnabled: z.boolean(),
    promptsThreshold: z.number(),
    sessionsThreshold: z.number(),
    sessionsUnusedThreshold: z.number(),
    minSubstantivePrompts: z.number(),
    minDefChars: z.number(),
    maxPruned: z.number(),
    neverPrune: z.array(z.string()),
    statePath: z.string(),
    maxInjectedSkills: z.number(),
    confirmSessions: z.number(),
});
function resolveSettings(config) {
    return {
        enabled: config.enabled ?? true,
        pruningEnabled: config.pruningEnabled ?? true,
        microSkillsEnabled: config.microSkillsEnabled ?? true,
        promptsThreshold: config.promptsThreshold ?? 10,
        sessionsThreshold: config.sessionsThreshold ?? 2,
        sessionsUnusedThreshold: config.sessionsUnusedThreshold ?? 5,
        minSubstantivePrompts: config.minSubstantivePrompts ?? 3,
        minDefChars: config.minDefChars ?? 0,
        maxPruned: config.maxPruned ?? 40,
        neverPrune: config.neverPrune ?? [],
        maxInjectedSkills: config.maxInjectedSkills ?? 5,
        confirmSessions: config.confirmSessions ?? 3,
    };
}
function resolveStatePath(config) {
    const fromConfig = config.statePath?.trim();
    if (fromConfig)
        return path.resolve(fromConfig.replace(/^~/, homedir()));
    return path.join(homedir(), '.dsh', 'tool-economizer', 'state.json');
}
function defaultSeedPath() {
    // lib/index.js -> ../seed/state.json（包内自带的审计种子）。
    const here = path.dirname(fileURLToPath(import.meta.url));
    return path.join(here, '..', 'seed', 'state.json');
}
function isValidState(value) {
    if (typeof value !== 'object' || value === null)
        return false;
    const v = value;
    return v.version === 1 && typeof v.tools === 'object' && Array.isArray(v.lessons);
}
function loadState(statePath) {
    try {
        if (existsSync(statePath)) {
            const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
            if (isValidState(parsed))
                return parsed;
            log(`state file ${statePath} invalid version/shape, starting fresh`);
        }
        else {
            const seedPath = defaultSeedPath();
            if (existsSync(seedPath)) {
                const parsed = JSON.parse(readFileSync(seedPath, 'utf8'));
                if (isValidState(parsed)) {
                    log(`no state file, seeding from audit seed (${parsed.sessionsObserved} sessions)`);
                    return parsed;
                }
            }
        }
    }
    catch (error) {
        log(`failed to load state (${String(error)}), starting fresh`);
    }
    return freshState();
}
function saveState(statePath, state) {
    try {
        mkdirSync(path.dirname(statePath), { recursive: true });
        const tmp = `${statePath}.tmp-${process.pid}`;
        writeFileSync(tmp, JSON.stringify(state, null, 1));
        renameSync(tmp, statePath);
    }
    catch (error) {
        log(`failed to save state (${String(error)})`);
    }
}
function log(message) {
    console.info(`[dsh-tool-economizer] ${message}`);
}
function jsonRender(_args, value) {
    return [{ type: 'text', text: JSON.stringify(value, null, 1) }];
}
const asJson = (value) => value;
function errorSignature(result) {
    if (!result.isError)
        return '';
    const error = result.error;
    if (typeof error === 'string')
        return error.split('\n')[0]?.slice(0, 120) ?? 'error';
    if (typeof error === 'object' && error !== null) {
        const e = error;
        const text = typeof e.message === 'string' ? e.message : typeof e.code === 'string' ? e.code : JSON.stringify(error);
        return text.split('\n')[0]?.slice(0, 120) ?? 'error';
    }
    return 'error';
}
export function apply(ctx, config) {
    const settings = resolveSettings(config);
    const statePath = resolveStatePath(config);
    const state = loadState(statePath);
    const tracks = new Map();
    const restrictions = new Map();
    let callsSinceSave = 0;
    const persist = () => {
        saveState(statePath, state);
        callsSinceSave = 0;
    };
    const toolStats = (toolName) => {
        const existing = state.tools[toolName];
        if (existing)
            return existing;
        const created = freshToolStats();
        state.tools[toolName] = created;
        return created;
    };
    /** 给一个 agent 换上新的精简集合（先加新的、再撤旧的；失败则保留旧的）。 */
    const applyRestriction = (agent, denied) => {
        const previous = restrictions.get(agent.id);
        if (denied.length === 0) {
            if (previous) {
                try {
                    previous.dispose();
                }
                catch { /* 撤销失败不影响 */ }
                restrictions.delete(agent.id);
            }
            return true;
        }
        try {
            const dispose = agent.ctx.tools.restrict({ deny: denied });
            if (previous) {
                try {
                    previous.dispose();
                }
                catch { /* ignore */ }
            }
            restrictions.set(agent.id, { dispose, denied: [...denied] });
            return true;
        }
        catch (error) {
            log(`restrict() failed for agent ${agent.id} (${String(error)}), keeping previous restriction`);
            return false;
        }
    };
    const onAgentCreated = (agent) => {
        tracks.set(agent.id, { prompts: 0, used: new Set() });
        if (!settings.enabled)
            return;
        let prunedNames = [];
        if (settings.pruningEnabled) {
            let knownNames = [];
            try {
                // dsh 0.3 把 ToolsService.definitions() 换成了 getAll()；0.2 仍只有 definitions()。
                const tools = ctx.tools;
                const listed = typeof tools.getAll === 'function' ? tools.getAll() : (tools.definitions?.() ?? []);
                knownNames = listed.map((d) => d.name);
            }
            catch (error) {
                log(`failed to list tools (${String(error)}), skipping prune for agent ${agent.id}`);
            }
            if (knownNames.length > 0) {
                prunedNames = computePruneSet(state, knownNames, settings);
                if (prunedNames.length > 0) {
                    const applied = applyRestriction(agent, prunedNames);
                    if (!applied)
                        prunedNames = [];
                    for (const toolName of prunedNames) {
                        toolStats(toolName);
                    }
                    if (applied) {
                        const saved = estimateSavedChars(state, prunedNames);
                        log(`agent ${agent.id}: pruned ${prunedNames.length} tools (~${Math.round(saved / 4)} tokens/request): ${prunedNames.join(', ')}`);
                    }
                }
            }
        }
        // 被精简工具的名字提示：独立的短段，只列名字、不带定义，讲清恢复
        // 办法；与经验段分开，模型一眼能看到。空名单不注入。
        if (prunedNames.length > 0) {
            const notice = renderPrunedNotice(prunedNames);
            if (notice) {
                try {
                    agent.ctx.systemPrompt.section({
                        name: 'tool-economizer:pruned-tools',
                        order: 845,
                        text: notice,
                        interpolate: false,
                    });
                }
                catch (error) {
                    log(`failed to inject pruned-tools notice for agent ${agent.id} (${String(error)})`);
                }
            }
        }
        if (settings.microSkillsEnabled) {
            const text = renderSkillsSection(state, settings.maxInjectedSkills);
            if (text) {
                try {
                    agent.ctx.systemPrompt.section({
                        name: 'tool-economizer:micro-skills',
                        order: 850,
                        text,
                        interpolate: false,
                    });
                }
                catch (error) {
                    log(`failed to inject skills section for agent ${agent.id} (${String(error)})`);
                }
            }
        }
        persist();
    };
    const finalizeSession = (sessionId) => {
        const track = tracks.get(sessionId);
        if (!track)
            return;
        tracks.delete(sessionId);
        restrictions.delete(sessionId);
        state.sessionsObserved += 1;
        const substantive = track.prompts >= settings.minSubstantivePrompts;
        for (const [toolName, stats] of Object.entries(state.tools)) {
            if (track.used.has(toolName)) {
                stats.sessionsUsed += 1;
                stats.sessionsUnused = 0;
                stats.promptsSinceUse = 0;
                stats.lastUsedSession = sessionId;
            }
            else if (substantive) {
                stats.sessionsUnused += 1;
                stats.promptsSinceUse += track.prompts;
            }
        }
        // 会话里用过、但 state 里还没登记的新工具（例如其它插件后装的）。
        for (const toolName of track.used) {
            if (!state.tools[toolName]) {
                const stats = freshToolStats();
                stats.calls = 1;
                stats.sessionsUsed = 1;
                stats.lastUsedSession = sessionId;
                state.tools[toolName] = stats;
            }
        }
        persist();
    };
    const recordCall = (exec, result) => {
        const agent = exec.agent;
        if (!agent)
            return;
        let track = tracks.get(agent.id);
        if (!track) {
            track = { prompts: 0, used: new Set() };
            tracks.set(agent.id, track);
        }
        track.used.add(exec.name);
        const stats = toolStats(exec.name);
        stats.calls += 1;
        stats.lastUsedSession = agent.id;
        stats.sessionsUnused = 0;
        stats.promptsSinceUse = 0;
        if (result.isError) {
            const signature = errorSignature(result);
            const key = `${exec.name}::${signature}`;
            const existing = state.recentFailures[key] ?? {
                tool: exec.name,
                signature,
                count: 0,
                sessions: [],
                lastSeenAt: '',
            };
            existing.count += 1;
            if (!existing.sessions.includes(agent.id)) {
                existing.sessions.push(agent.id);
                if (existing.sessions.length > 5)
                    existing.sessions.shift();
            }
            existing.lastSeenAt = new Date().toISOString();
            state.recentFailures[key] = existing;
            // recentFailures 只保留最近 20 条，避免无限膨胀。
            const keys = Object.keys(state.recentFailures);
            if (keys.length > 20) {
                const sorted = keys.sort((a, b) => (state.recentFailures[a]?.lastSeenAt ?? '') < (state.recentFailures[b]?.lastSeenAt ?? '') ? -1 : 1);
                for (const old of sorted.slice(0, keys.length - 20))
                    delete state.recentFailures[old];
            }
        }
        callsSinceSave += 1;
        if (callsSinceSave >= 100)
            persist();
    };
    const currentAgent = () => {
        try {
            return ctx.agents.currentInitiator();
        }
        catch {
            return undefined;
        }
    };
    /** economizer 工具的执行体：管理精简与经验。 */
    const runEconomizerAction = (args) => {
        const agent = currentAgent();
        const sessionId = agent?.id ?? 'unknown';
        switch (args.action) {
            case 'status': {
                const denied = agent ? (restrictions.get(agent.id)?.denied ?? []) : [];
                const pruned = Object.entries(state.tools).filter(([, s]) => !s.pinned && s.sessionsUnused >= settings.sessionsUnusedThreshold);
                const failures = Object.values(state.recentFailures)
                    .filter((f) => f.sessions.length >= 2)
                    .sort((a, b) => b.count - a.count)
                    .slice(0, 10);
                return asJson({
                    enabled: settings.enabled,
                    pruningEnabled: settings.pruningEnabled,
                    microSkillsEnabled: settings.microSkillsEnabled,
                    sessionsObserved: state.sessionsObserved,
                    trackedTools: Object.keys(state.tools).length,
                    prunedInThisSession: denied,
                    prunedTotal: pruned.length,
                    estimatedSavedTokensPerRequest: Math.round(estimateSavedChars(state, pruned.map(([n]) => n)) / 4),
                    lessons: {
                        proposed: state.lessons.filter((l) => l.status === 'proposed').length,
                        confirmed: state.lessons.filter((l) => l.status === 'confirmed').length,
                        rejected: state.lessons.filter((l) => l.status === 'rejected').length,
                    },
                    repeatedFailures: failures.map((f) => ({
                        tool: f.tool,
                        error: f.signature,
                        count: f.count,
                        sessions: f.sessions.length,
                    })),
                    note: 'repeated failures are observations only; propose them as lessons with lesson_propose if they keep recurring.',
                });
            }
            case 'restore_tool': {
                const toolName = args.name?.trim();
                if (!toolName)
                    return asJson({ ok: false, error: 'restore_tool requires name.' });
                if (!agent) {
                    return asJson({ ok: false, error: 'no live agent context; the tool will be pinned and stay restored from the next session.' });
                }
                const rec = restrictions.get(agent.id);
                if (!rec || !rec.denied.includes(toolName)) {
                    return asJson({ ok: false, error: `tool "${toolName}" is not pruned in this session.` });
                }
                const stats = toolStats(toolName);
                stats.pinned = true;
                stats.sessionsUnused = 0;
                stats.promptsSinceUse = 0;
                const remaining = rec.denied.filter((n) => n !== toolName);
                const applied = applyRestriction(agent, remaining);
                persist();
                return asJson({
                    ok: applied,
                    restored: toolName,
                    pinned: true,
                    remainingPruned: remaining,
                    note: applied
                        ? 'restored from the next model step in this session; pinned, so it will not be pruned again.'
                        : 'pin saved, but the live restriction could not be changed; the tool returns from the next session.',
                });
            }
            case 'restore_all': {
                const rec = agent ? restrictions.get(agent.id) : undefined;
                const denied = rec?.denied ?? [];
                for (const toolName of denied) {
                    const stats = toolStats(toolName);
                    stats.pinned = true;
                    stats.sessionsUnused = 0;
                    stats.promptsSinceUse = 0;
                }
                if (agent && rec)
                    applyRestriction(agent, []);
                persist();
                return asJson({
                    ok: true,
                    restored: denied,
                    pinned: true,
                    note: 'all pruned tools restored in this session and pinned against future pruning.',
                });
            }
            case 'unpin_tool': {
                const toolName = args.name?.trim();
                if (!toolName)
                    return asJson({ ok: false, error: 'unpin_tool requires name.' });
                const stats = state.tools[toolName];
                if (!stats)
                    return asJson({ ok: false, error: `unknown tool "${toolName}".` });
                stats.pinned = false;
                persist();
                return asJson({ ok: true, unpinned: toolName, note: 'the tool may be pruned again once it meets the thresholds.' });
            }
            case 'lesson_propose': {
                const title = args.title?.trim();
                const text = args.text?.trim();
                if (!title || !text)
                    return asJson({ ok: false, error: 'lesson_propose requires title and text.' });
                const { lesson, merged } = proposeLesson(state, sessionId, title, text);
                if (lesson.seenSessions.length >= settings.confirmSessions)
                    lesson.status = 'confirmed';
                persist();
                return asJson({
                    ok: true,
                    id: lesson.id,
                    merged,
                    status: lesson.status,
                    seenSessions: lesson.seenSessions.length,
                    confirmSessions: settings.confirmSessions,
                    note: lesson.status === 'confirmed'
                        ? 'confirmed: it will be injected at the start of new sessions.'
                        : `proposed: needs ${settings.confirmSessions} sessions to confirm (now ${lesson.seenSessions.length}).`,
                });
            }
            case 'lesson_confirm': {
                const id = args.id?.trim();
                if (!id)
                    return asJson({ ok: false, error: 'lesson_confirm requires id.' });
                const lesson = confirmLesson(state, id, sessionId, settings.confirmSessions);
                if (!lesson)
                    return asJson({ ok: false, error: `unknown or rejected lesson "${id}".` });
                persist();
                return asJson({ ok: true, id: lesson.id, status: lesson.status, seenSessions: lesson.seenSessions.length });
            }
            case 'lesson_reject': {
                const id = args.id?.trim();
                if (!id)
                    return asJson({ ok: false, error: 'lesson_reject requires id.' });
                const lesson = rejectLesson(state, id);
                if (!lesson)
                    return asJson({ ok: false, error: `unknown lesson "${id}".` });
                persist();
                return asJson({ ok: true, id: lesson.id, status: 'rejected', note: 'rejected lessons are never injected.' });
            }
            case 'lesson_list': {
                return asJson({
                    lessons: state.lessons.slice(-20).map((l) => ({
                        id: l.id,
                        title: l.title,
                        text: l.text,
                        status: l.status,
                        seenSessions: l.seenSessions.length,
                    })),
                });
            }
            default:
                return asJson({
                    ok: false,
                    error: `unknown action "${args.action}". Valid: status, restore_tool, restore_all, unpin_tool, lesson_propose, lesson_confirm, lesson_reject, lesson_list.`,
                });
        }
    };
    ctx.tools.register(defineTool({
        name: 'economizer',
        description: 'Manage dsh-tool-economizer: tool pruning + micro-skills. Actions: status (pruning stats, repeated failures); restore_tool {name} (bring back one pruned tool, pinned); restore_all (bring back all pruned tools, pinned); unpin_tool {name}; lesson_propose {title, text} (record a repeated mistake / user correction as a cross-session lesson; needs 3 sessions to confirm); lesson_confirm {id}; lesson_reject {id}; lesson_list. Pruned tools are hidden from the model context to save tokens; their names are listed at the start of each session with restore instructions, so call restore_tool when one is needed.',
        parameters: {
            action: {
                type: 'string',
                enum: ['status', 'restore_tool', 'restore_all', 'unpin_tool', 'lesson_propose', 'lesson_confirm', 'lesson_reject', 'lesson_list'],
                required: true,
                description: 'What to do.',
            },
            name: { type: 'string', description: 'Tool name for restore_tool / unpin_tool.' },
            title: { type: 'string', description: 'Short lesson title for lesson_propose.' },
            text: { type: 'string', description: 'One-sentence lesson (what to do / what to avoid) for lesson_propose.' },
            id: { type: 'string', description: 'Lesson id for lesson_confirm / lesson_reject (see lesson_list).' },
        },
        output: {
            schema: { type: 'json' },
            render: jsonRender,
        },
        async execute(args) {
            try {
                return runEconomizerAction(args);
            }
            catch (error) {
                return asJson({ ok: false, error: `economizer failed: ${String(error)}` });
            }
        },
    }));
    // --- 生命周期监听（全部防弹：绝不能让 agent 创建失败或影响工具执行）---
    ctx.on('agent/created', async (payload) => {
        try {
            onAgentCreated(payload.agent);
        }
        catch (error) {
            log(`agent/created handler failed (${String(error)})`);
        }
        return undefined;
    });
    ctx.on('agent/disposed', (payload) => {
        try {
            finalizeSession(payload.agent.id);
        }
        catch (error) {
            log(`agent/disposed handler failed (${String(error)})`);
        }
    });
    ctx.on('agent/pre-step', async (payload, next) => {
        try {
            const track = tracks.get(payload.agent.id);
            if (track)
                track.prompts += 1;
        }
        catch (error) {
            log(`agent/pre-step handler failed (${String(error)})`);
        }
        return next();
    });
    ctx.on('tools/result', (exec, result) => {
        try {
            recordCall(exec, result);
        }
        catch (error) {
            log(`tools/result handler failed (${String(error)})`);
        }
        return undefined;
    });
    log(`loaded v${VERSION} (enabled=${settings.enabled}, pruning=${settings.pruningEnabled}, microSkills=${settings.microSkillsEnabled}, ` +
        `p=${settings.promptsThreshold}/m=${settings.sessionsThreshold}/s=${settings.sessionsUnusedThreshold}, ` +
        `sessionsObserved=${state.sessionsObserved}, trackedTools=${Object.keys(state.tools).length}, state=${statePath})`);
}
//# sourceMappingURL=index.js.map