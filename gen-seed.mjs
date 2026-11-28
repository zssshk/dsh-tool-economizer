// 由审计数据生成插件冷启动种子 state.json。
// 用法：node gen-seed.mjs [tool-usage-seed.json] [current-tools.json] [out]
// 种子口径：25 个已审计会话；当前 152 个工具里一次都没用过的，
// sessionsUnused 记为 25（即已满足 s=5 阈值），供插件在首个新会话即按
// 保护清单与阈值精简；用过哪怕 1 次的记 0（审计证明不了连续未用，
// 上线后重新累计）；受保护的工具（ui_/remote_/redteam_/glob/grep 等）
// 只记数、不参与精简——精简与否由插件运行时的保护清单决定，种子本身
// 不预设 pruned。
import { readFileSync, writeFileSync } from 'node:fs';

const usage = JSON.parse(readFileSync(process.argv[2] ?? './tool-usage-seed.json', 'utf8'));
const current = JSON.parse(readFileSync(process.argv[3] ?? './current-tools.json', 'utf8'));
const out = process.argv[4] ?? './seed/state.json';

const tools = {};
for (const { name, chars } of current) {
  const st = usage.tools[name] ?? { sessionsUsed: 0, calls: 0 };
  // sessionsUnused 的语义是“连续未用”，审计只能证明“从未用过”，
  // 证明不了“连续 N 个会话未用”——用过哪怕 1 次的工具，种子里的
  // sessionsUnused 一律记 0，让它在插件上线后重新累计连续未用；
  // 只有 25 个会话一次都没用过的工具才记 25（已满足 s=5）。
  tools[name] = {
    calls: st.calls,
    sessionsUsed: st.sessionsUsed,
    sessionsUnused: st.sessionsUsed === 0 ? usage.sessions : 0,
    promptsSinceUse: 0,
    lastUsedSession: null,
    defChars: chars,
    pinned: false,
  };
}

const state = {
  version: 1,
  sessionsObserved: usage.sessions,
  generatedAt: new Date().toISOString(),
  generatedFrom: `audit of ${usage.sessions} sessions (${usage.generatedAt})`,
  tools,
  lessons: [],
  recentFailures: {},
};

writeFileSync(out, JSON.stringify(state, null, 1));
const unused = Object.values(tools).filter((t) => t.sessionsUsed === 0).length;
console.log(`seed: tools=${Object.keys(tools).length} unused=${unused} sessionsObserved=${usage.sessions} -> ${out}`);
