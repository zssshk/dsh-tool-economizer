#!/usr/bin/env node
/**
 * 纯逻辑单测：精简判定（state.ts）+ micro-skills（lessons.ts）。
 * 跑编译后的 lib，不碰 Cordis。断言失败即退出码 1。
 */
import { readFileSync } from 'node:fs';
import {
  computePruneSet,
  estimateSavedChars,
  freshState,
  freshToolStats,
  isProtected,
  shouldPrune,
} from '../lib/state.js';
import {
  confirmLesson,
  confirmedLessons,
  proposeLesson,
  rejectLesson,
  renderPrunedNotice,
  renderSkillsSection,
} from '../lib/lessons.js';

let failures = 0;
function check(name, cond, extra = '') {
  console.log(cond ? 'PASS' : 'FAIL', name, extra);
  if (!cond) failures += 1;
}

const SETTINGS = {
  pruningEnabled: true,
  promptsThreshold: 10,
  sessionsThreshold: 2,
  sessionsUnusedThreshold: 5,
  minSubstantivePrompts: 3,
  minDefChars: 0,
  maxPruned: 40,
  neverPrune: [],
};

// --- 保护清单 ---
for (const name of ['ui_render', 'ui_compose', 'remote_list_sessions', 'redteam_tunnel_add', 'glob', 'grep', 'bash', 'read', 'write', 'edit', 'economizer', 'poc_search', 'mcp__poc-collection__poc_get']) {
  check(`protected: ${name}`, isProtected(name));
}
for (const name of ['session_search', 'schedule_create', 'ralph', 'create_goal']) {
  check(`not protected: ${name}`, !isProtected(name));
}
check('extra neverPrune prefix', isProtected('ds-bot-thing', ['ds-bot*']));
check('extra neverPrune exact', isProtected('my_tool', ['my_tool']));
check('extra neverPrune no match', !isProtected('other_tool', ['my_tool']));

// --- 阈值 ---
const unused5 = { ...freshToolStats(), sessionsUnused: 5 };
check('s=5 prunes', shouldPrune(unused5, SETTINGS));
const unused4 = { ...freshToolStats(), sessionsUnused: 4 };
check('s=4 does not prune', !shouldPrune(unused4, SETTINGS));
const p10m2 = { ...freshToolStats(), promptsSinceUse: 10, sessionsUnused: 2 };
check('p=10/m=2 prunes', shouldPrune(p10m2, SETTINGS));
const p10m1 = { ...freshToolStats(), promptsSinceUse: 10, sessionsUnused: 1 };
check('p=10/m=1 does not prune', !shouldPrune(p10m1, SETTINGS));
const p9m2 = { ...freshToolStats(), promptsSinceUse: 9, sessionsUnused: 2 };
check('p=9/m=2 does not prune', !shouldPrune(p9m2, SETTINGS));
const pinned = { ...freshToolStats(), sessionsUnused: 99, pinned: true };
check('pinned never prunes', !shouldPrune(pinned, SETTINGS));
const small = { ...freshToolStats(), sessionsUnused: 99, defChars: 100 };
check('minDefChars filters', !shouldPrune(small, { ...SETTINGS, minDefChars: 400 }));
check('minDefChars keeps big', shouldPrune({ ...small, defChars: 500 }, { ...SETTINGS, minDefChars: 400 }));

// --- 对审计种子算精简集 ---
const seed = JSON.parse(readFileSync(new URL('../seed/state.json', import.meta.url), 'utf8'));
const known = Object.keys(seed.tools);
const pruned = computePruneSet(seed, known, SETTINGS);
check('seed prune set non-empty', pruned.length > 0, `n=${pruned.length}`);
check('seed prune set excludes protected', pruned.every((n) => !isProtected(n)));
check('seed prune set excludes used tools', pruned.every((n) => seed.tools[n].sessionsUsed === 0));
check('seed prune set has schedule_create', pruned.includes('schedule_create'));
check('seed prune set has session_search', pruned.includes('session_search'));
check('seed prune set has ralph', pruned.includes('ralph'));
check('seed prune set excludes ui_render', !pruned.includes('ui_render'));
check('seed prune set excludes redteam_tunnel_add', !pruned.includes('redteam_tunnel_add'));
check('seed prune set excludes remote_list_sessions', !pruned.includes('remote_list_sessions'));
check('seed prune set excludes ask_user_question', !pruned.includes('ask_user_question'));
check('seed prune set excludes glob', !pruned.includes('glob'));
const saved = estimateSavedChars(seed, pruned);
console.log(`seed prune: ${pruned.length} tools, ~${Math.round(saved / 4)} tokens/request`);
check('seed saves >3000 tokens/request', saved / 4 > 3000, `~${Math.round(saved / 4)}`);
check('pruning disabled -> empty', computePruneSet(seed, known, { ...SETTINGS, pruningEnabled: false }).length === 0);
check('maxPruned caps', computePruneSet(seed, known, { ...SETTINGS, maxPruned: 5 }).length === 5);

// --- lessons ---
const st = freshState();
const a = proposeLesson(st, 'sess-a', '先查端口再断定服务挂了', '某服务不通时，先 ss 查监听、再看日志，最后才怀疑网络。');
check('propose creates proposed', a.lesson.status === 'proposed' && !a.merged);
check('propose needs 3 sessions', confirmedLessons(st).length === 0);
const b = proposeLesson(st, 'sess-b', '先查端口再断定服务挂了', '另一段文字');
check('same title merges', b.merged && b.lesson.id === a.lesson.id);
check('merged keeps first text', b.lesson.text === a.lesson.text);
check('2 sessions still proposed', b.lesson.status === 'proposed');
const c = confirmLesson(st, a.lesson.id, 'sess-c', 3);
check('3rd session confirms', c?.status === 'confirmed');
check('confirmed listed', confirmedLessons(st).length === 1);
const section = renderSkillsSection(st, 5);
check('section has lesson', section.includes('先查端口再断定服务挂了'));
check('skills section no longer lists pruned names', !section.includes('session_search') && !section.includes('ralph'));
check('empty section', renderSkillsSection(freshState(), 5) === '');
// --- 被精简工具名字提示（v0.1.2）：独立短句，只列名字、不带定义 ---
check('pruned notice empty -> empty string', renderPrunedNotice([]) === '');
const notice = renderPrunedNotice(['session_search', 'ralph']);
check('pruned notice has sentence', notice.startsWith('以下工具已精简（定义不在上下文中），如需使用请用 economizer restore_tool 恢复：'));
check('pruned notice lists names', notice.includes('session_search') && notice.includes('ralph'));
check('pruned notice is one line', !notice.includes('\n'));
const rej = proposeLesson(st, 'sess-a', '错的经验', '不要这样做。');
rejectLesson(st, rej.lesson.id);
check('rejected not confirmed', confirmedLessons(st).length === 1);
check('reject unknown returns undefined', rejectLesson(st, 'nope') === undefined);
check('confirm rejected returns undefined', confirmLesson(st, rej.lesson.id, 'sess-d', 3) === undefined);

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
