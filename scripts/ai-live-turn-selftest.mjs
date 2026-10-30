// AI 分离窗口接管流式回合的纯逻辑自测：
//   node --experimental-strip-types scripts/ai-live-turn-selftest.mjs
// 覆盖：pending 线上形态的 Map↔数组往返、接管后到达序号的推进、按 seq 去重回放缓冲事件。
import { filterReplayable, fromWirePending, maxPendingSeq, toWirePending } from '../src/pages/workbench/ai/live-turn.ts';

let failures = 0;
function ok(cond, msg) {
  if (cond) console.log(`  ok  ${msg}`);
  else { failures++; console.error(`FAIL  ${msg}`); }
}

/* ---- pending 线上形态往返（actions 是 Map，事件载荷里只能是数组） ---- */
const pending = {
  phase: 'stream',
  text: '正在生成的前半段',
  tools: [
    { label: 'read a.txt', count: 1, textLen: 0, seq: 3 },
    { label: 'read a.txt', count: 2, textLen: 8, seq: 7 },
  ],
  actions: new Map([
    ['call-1', { toolCallId: 'call-1', tool: 'write', intent: '写文件', summary: '写文件', status: 'succeeded', textLen: 0, seq: 4 }],
    ['call-2', { toolCallId: 'call-2', tool: 'run_command', intent: '执行命令', summary: '执行命令', status: 'running', textLen: 6, seq: 9 }],
  ]),
  thinking: { text: '思考中', startedAt: 1700000000000 },
};
const wire = toWirePending(pending);
ok(Array.isArray(wire.actions) && wire.actions.length === 2, 'actions 拍平成数组后才能进事件载荷');
ok(JSON.stringify(wire).includes('正在生成的前半段'), '正文随快照带走');
ok(wire.tools.length === 2 && wire.tools[1].count === 2, '工具行（含折叠计数）完整保留');

const restored = fromWirePending(JSON.parse(JSON.stringify(wire)));
ok(!!restored && restored.actions instanceof Map && restored.actions.size === 2, '还原成 Map（审批/动作卡按 toolCallId 索引）');
ok(restored.text === pending.text && restored.phase === 'stream', '正文与相位一致');
ok(restored.thinking?.text === '思考中', '思维链预览一并接管');
ok(restored.actions.get('call-2').status === 'running', '动作卡状态一致（在跑的卡片要能继续显示）');

/* ---- 接管后到达序号推进到快照之后（否则新条目排到旧条目之前） ---- */
ok(maxPendingSeq(restored) === 9, '取 tools/actions 的最大 seq');

/* ---- 半截/异常快照兜底 ---- */
const fallback = fromWirePending({ text: '只有正文' });
ok(!!fallback && fallback.phase === 'stream' && fallback.actions.size === 0 && fallback.tools.length === 0, '缺字段快照按空值兜底');
ok(fromWirePending(null) === null && fromWirePending('x') === null, '非法快照直接拒绝');

/* ---- 缓冲事件按 seq 去重：快照已含的不重放 ---- */
const buffered = [
  { type: 'delta', text: 'A', seq: 10 }, // 快照已含（lastSeq=12）
  { type: 'delta', text: 'B', seq: 12 }, // 边界：快照已含
  { type: 'delta', text: 'C', seq: 13 }, // 快照之后 → 回放
  { type: 'tool', tool: 'read', label: 'a', seq: 15 }, // 回放
];
const replay = filterReplayable(buffered, 12);
ok(replay.length === 2 && replay[0].text === 'C' && replay[1].type === 'tool', '只回放 seq 大于快照 lastSeq 的事件');
// 无快照（宿主未应答）：全部回放，宁可重复也不丢正文
ok(filterReplayable(buffered, 0).length === 4, '无快照时全部回放');
// 版本错配（事件没带 seq）一律回放：丢正文比重复一次严重
ok(filterReplayable([{ type: 'delta', text: 'x' }], 99).length === 1, '缺 seq 的事件按「未覆盖」回放');

if (failures) {
  console.error(`\n${failures} 项失败`);
  process.exit(1);
}
console.log('\nAI 流式回合接管自测全部通过');
