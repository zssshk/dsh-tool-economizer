// 从 DSH 会话文件里抽取工具使用种子数据，供 dsh-tool-economizer 冷启动用。
// 用法（在 DSH 主机上）：node extract-seed.mjs [sessionsDir] [outFile]
// 输入：<sessionsDir>/**/**/session.v4.jsonl.zstd（25 个会话，审计同口径）
// 输出：{ generatedAt, sessions, tools: { name: { sessionsUsed, calls, defChars } } }
//   sessionsUsed：用过该工具的会话数；calls：总调用次数；
//   defChars：最新一次 request/header 里该工具定义的 JSON 字符数（≈ token 成本的代理）。
import { execFileSync } from 'node:child_process';
import { readdirSync, statSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';

const sessionsDir = process.argv[2] ?? '/home/ubuntu/.dsh/sessions';
const outFile = process.argv[3] ?? '/tmp/tool-usage-seed.json';

function* findSessionFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* findSessionFiles(full);
    else if (entry.isFile() && entry.name === 'session.v4.jsonl.zstd') yield full;
  }
}

const tools = new Map(); // name -> { sessionsUsed, calls, defChars }
let sessionCount = 0;

for (const file of findSessionFiles(sessionsDir)) {
  sessionCount += 1;
  const text = execFileSync('zstd', ['-dc', file], { maxBuffer: 512 * 1024 * 1024 }).toString('utf8');
  const usedThisSession = new Set();
  let latestHeaderTools = null;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (obj.type === 'tool/call' && typeof obj.data?.name === 'string') {
      const name = obj.data.name;
      usedThisSession.add(name);
      const rec = tools.get(name) ?? { sessionsUsed: 0, calls: 0, defChars: 0 };
      rec.calls += 1;
      tools.set(name, rec);
    } else if (obj.type === 'request/header' && Array.isArray(obj.data?.header?.tools)) {
      latestHeaderTools = obj.data.header.tools;
    }
  }
  for (const name of usedThisSession) {
    tools.get(name).sessionsUsed += 1;
  }
  if (latestHeaderTools) {
    for (const tool of latestHeaderTools) {
      if (typeof tool?.name !== 'string') continue;
      const rec = tools.get(tool.name) ?? { sessionsUsed: 0, calls: 0, defChars: 0 };
      rec.defChars = JSON.stringify(tool).length;
      tools.set(tool.name, rec);
    }
  }
}

const out = {
  generatedAt: new Date().toISOString(),
  sessions: sessionCount,
  tools: Object.fromEntries([...tools.entries()].sort()),
};
writeFileSync(outFile, JSON.stringify(out, null, 1));
const unused = [...tools.values()].filter((t) => t.sessionsUsed === 0).length;
console.log(`sessions=${sessionCount} tools=${tools.size} unused=${unused} -> ${outFile}`);
