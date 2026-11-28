#!/usr/bin/env node
/**
 * 注册与生命周期单测：用 mock ctx 调插件的 apply()，验证
 * - 注册 1 个 economizer 工具；
 * - agent/created 时按审计种子精简（restrict 拿到期望的 deny 表，
 *   不含任何受保护工具）；
 * - 注入的被精简工具名字提示段（tool-economizer:pruned-tools）含恢复
 *   办法，经验段（tool-economizer:micro-skills）只含已确认经验；
 * - tools/result + pre-step + disposed 结算进状态文件；
 * - economizer restore_tool 恢复单个工具（pin 住、restrict 重算）；
 * - lesson 提议→3 会话确认→下一会话注入。
 *
 * 跑编译后的 lib。断言失败即退出码 1。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { apply } from '../lib/index.js';
import { isProtected } from '../lib/state.js';

let failures = 0;
function check(name, cond, extra = '') {
  console.log(cond ? 'PASS' : 'FAIL', name, extra);
  if (!cond) failures += 1;
}

const seed = JSON.parse(readFileSync(new URL('../seed/state.json', import.meta.url), 'utf8'));
const KNOWN = Object.keys(seed.tools);

// --- mock ctx ---
const handlers = {};
const registeredTools = [];
const sections = [];
const restrictCalls = [];
let currentAgent = undefined;

function makeAgentCtx(agentId) {
  return {
    tools: {
      restrict(filter) {
        const unknown = (filter.deny ?? []).filter((n) => !KNOWN.includes(n));
        if (unknown.length > 0) throw new Error(`unknown tools: ${unknown.join(',')}`);
        restrictCalls.push({ agentId, deny: [...(filter.deny ?? [])] });
        let disposed = false;
        return () => { disposed = true; restrictCalls.push({ agentId, dispose: true }); };
      },
      definitions() {
        return KNOWN.map((name) => ({ name }));
      },
    },
    systemPrompt: {
      section(sec) { sections.push({ agentId, ...sec }); return () => {}; },
    },
  };
}

const rootCtx = {
  tools: {
    register(def) { registeredTools.push(def); return () => {}; },
    definitions() { return KNOWN.map((name) => ({ name })); },
  },
  systemPrompt: { section() { return () => {}; } },
  agents: { currentInitiator() { return currentAgent; } },
  on(event, handler) { (handlers[event] ??= []).push(handler); },
};

const workdir = mkdtempSync(path.join(tmpdir(), 'economizer-test-'));
const statePath = path.join(workdir, 'state.json');

apply(rootCtx, { statePath });
check('registers exactly 1 tool', registeredTools.length === 1, `n=${registeredTools.length}`);
check('tool named economizer', registeredTools[0]?.name === 'economizer');
check('registers 4 event listeners', ['agent/created', 'agent/disposed', 'agent/pre-step', 'tools/result'].every((e) => handlers[e]?.length === 1));

const economizer = registeredTools[0];
const fakeExec = { signal: new AbortController().signal };
const exec = (args) => economizer.execute(args, fakeExec);

// --- 会话 A 创建：应精简 ---
const agentA = { id: 'sess-a', ctx: makeAgentCtx('sess-a') };
currentAgent = agentA;
await handlers['agent/created'][0]({ agent: agentA, source: 'create' });
check('restrict called once on create', restrictCalls.filter((c) => c.deny).length === 1);
const deniedA = restrictCalls.find((c) => c.deny)?.deny ?? [];
check('pruned set non-empty', deniedA.length > 0, `n=${deniedA.length}`);
check('pruned set has no protected tools', deniedA.every((n) => !isProtected(n)));
check('pruned set has session_search', deniedA.includes('session_search'));
check('pruned set has schedule_create', deniedA.includes('schedule_create'));
check('pruned set excludes ui_render', !deniedA.includes('ui_render'));
check('pruned set excludes redteam_*', deniedA.every((n) => !n.startsWith('redteam_')));
check('pruned set excludes remote_*', deniedA.every((n) => !n.startsWith('remote_')));
const noticeA = sections.find((s) => s.agentId === 'sess-a' && s.name === 'tool-economizer:pruned-tools');
check('pruned notice injected', !!noticeA && noticeA.text.includes('session_search'));
check('pruned notice has restore instruction', !!noticeA && noticeA.text.includes('economizer restore_tool'));
check('pruned notice is one short sentence', !!noticeA && !noticeA.text.includes('\n') && noticeA.text.startsWith('以下工具已精简'));
check('no lessons section without confirmed lessons', !sections.some((s) => s.agentId === 'sess-a' && s.name === 'tool-economizer:micro-skills'));
console.log(`session A pruned ${deniedA.length} tools`);

// --- 会话 A 用了 session_search（被精简的工具居然被调了？不应该，
// 但这里测的是结算逻辑：用过 → sessionsUsed+1、sessionsUnused 清零）---
await handlers['agent/pre-step'][0]({ agent: agentA, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }));
await handlers['agent/pre-step'][0]({ agent: agentA, turn: 1, step: 2 }, async () => ({ kind: 'enter', messages: [] }));
await handlers['agent/pre-step'][0]({ agent: agentA, turn: 1, step: 3 }, async () => ({ kind: 'enter', messages: [] }));
handlers['tools/result'][0]({ name: 'session_search', agent: agentA }, { isError: false, value: {}, content: [] });
handlers['tools/result'][0]({ name: 'bash', agent: agentA }, { isError: false, value: {}, content: [] });
handlers['tools/result'][0]({ name: 'web_search', agent: agentA }, { isError: true, error: { message: 'timeout after 30s' }, content: [] });

// --- restore_tool：把 session_search 拿回来并 pin（必须在会话结束前，
// 因为限制是跟着 agent 作用域走的）---
const restored = await exec({ action: 'restore_tool', name: 'session_search' });
check('restore_tool ok', restored?.ok === true, JSON.stringify(restored).slice(0, 160));
const restoreOut = await exec({ action: 'status' });
check('status shows restored tool gone from pruned list', !restoreOut.prunedInThisSession.includes('session_search'));
const restrictAfterRestore = restrictCalls.filter((c) => c.deny).at(-1);
check('re-restrict without restored tool', restrictAfterRestore && !restrictAfterRestore.deny.includes('session_search'));

handlers['agent/disposed'][0]({ agent: agentA });

let saved = JSON.parse(readFileSync(statePath, 'utf8'));
check('sessionsObserved 25->26', saved.sessionsObserved === 26, `n=${saved.sessionsObserved}`);
check('used tool sessionsUsed+1', saved.tools.session_search.sessionsUsed === 1);
check('used tool sessionsUnused reset', saved.tools.session_search.sessionsUnused === 0);
check('unused tool sessionsUnused+1', saved.tools.schedule_create.sessionsUnused === 26);
check('failure recorded', Object.keys(saved.recentFailures).length === 1);
check('failure signature kept', Object.values(saved.recentFailures)[0]?.tool === 'web_search');
check('restored tool pinned', saved.tools.session_search.pinned === true);

// --- lesson：3 个会话确认 ---
currentAgent = agentA;
const p1 = await exec({ action: 'lesson_propose', title: '先查端口再断定服务挂了', text: '某服务不通时，先 ss 查监听、再看日志，最后才怀疑网络。' });
check('lesson proposed', p1.ok === true && p1.status === 'proposed');
const lessonId = p1.id;
const agentB = { id: 'sess-b', ctx: makeAgentCtx('sess-b') };
currentAgent = agentB;
const p2 = await exec({ action: 'lesson_confirm', id: lessonId });
check('2nd session still proposed', p2.status === 'proposed' && p2.seenSessions === 2);
const agentC = { id: 'sess-c', ctx: makeAgentCtx('sess-c') };
currentAgent = agentC;
const p3 = await exec({ action: 'lesson_confirm', id: lessonId });
check('3rd session confirms', p3.status === 'confirmed' && p3.seenSessions === 3);

// --- 会话 D 创建：已确认的经验应注入；已恢复的 session_search 应从
// 提示名单里消失（pin 住了），其它被精简工具仍在名单里 ---
const agentD = { id: 'sess-d', ctx: makeAgentCtx('sess-d') };
currentAgent = agentD;
await handlers['agent/created'][0]({ agent: agentD, source: 'create' });
const sectionD = sections.find((s) => s.agentId === 'sess-d' && s.name === 'tool-economizer:micro-skills');
check('confirmed lesson injected in new session', !!sectionD && sectionD.text.includes('先查端口再断定服务挂了'));
const noticeD = sections.find((s) => s.agentId === 'sess-d' && s.name === 'tool-economizer:pruned-tools');
check('restored tool gone from next session notice', !!noticeD && !noticeD.text.includes('session_search'));
check('other pruned tools still in next session notice', !!noticeD && noticeD.text.includes('schedule_create'));

// --- lesson_list / reject ---
const list = await exec({ action: 'lesson_list' });
check('lesson_list shows lesson', list.lessons.some((l) => l.id === lessonId && l.status === 'confirmed'));
const rej = await exec({ action: 'lesson_reject', id: lessonId });
check('lesson rejected', rej.status === 'rejected');

rmSync(workdir, { recursive: true, force: true });
console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
