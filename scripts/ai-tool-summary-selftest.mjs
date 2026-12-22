// AI 回合结束后工具折叠摘要自测：
//   node --experimental-strip-types scripts/ai-tool-summary-selftest.mjs
// 覆盖：工具/问题/写文件计数、非零项小字文案、失败拒绝聚合、展开明细时序排序。
import { buildToolDetailItems, collectToolSummary, formatToolSummaryText } from '../src/pages/workbench/ai/tool-summary.ts';

let failures = 0;
function ok(cond, msg) {
  if (cond) console.log('  ok  ' + msg);
  else { failures++; console.error('FAIL  ' + msg); }
}

const act = (tool, extra = {}) => ({
  toolCallId: tool + Math.random(),
  tool,
  intent: '',
  summary: '',
  status: 'succeeded',
  ...extra,
});

/* ---- 典型回合：读 3 次 + grep ×2 + 写 2 + 改 1（1 写失败）+ 提问 2 问 + 自动重试行 ---- */
const toolLines = [
  { tool: 'read', label: 'read a.ts', count: 3 },
  { label: 'grep foo', count: 2 }, // 无 tool 字段旧数据按 label 首词推导
  { tool: '自动重试', label: '自动重试 第 1 次', count: 1 },
];
const actions = [
  act('write', { status: 'succeeded' }),
  act('write', { status: 'failed' }),
  act('edit', { status: 'approved' }),
  act('run_command', { status: 'rejected' }),
  act('ask', { intent: 'AI 助手提出了 2 个问题' }),
];
const c = collectToolSummary(actions, toolLines);
// toolCalls: read 3 + grep 2 + write 2 + edit 1 + run_command 1 = 9（不含 ask、自动重试、提问）
ok(c.toolCalls === 9, '工具调用数含非受控行折叠计数与 write/edit/run_command，排除 ask 与自动重试（实得 ' + c.toolCalls + '）');
ok(c.questions === 2, '询问问题数解析 intent 中的人数（实得 ' + c.questions + '）');
ok(c.filesWritten === 2, '写入文件数只算成功/已批准的 write/edit（实得 ' + c.filesWritten + '）');
ok(c.failed === 1 && c.rejected === 1, '失败/拒绝计数准确');
const text = formatToolSummaryText(c);
ok(text === '调用了 9 个工具，询问了 2 个问题，写入了 2 个文件', '小字摘要文案：' + text);

/* ---- 只有提问或只有工具的边界形态 ---- */
ok(formatToolSummaryText(collectToolSummary([act('ask', { intent: 'AI 助手提出了 1 个问题' })], [])) === '询问了 1 个问题', '纯提问回合只显示询问摘要');
ok(formatToolSummaryText(collectToolSummary([], [{ tool: 'ls', label: 'ls src', count: 4 }])) === '调用了 4 个工具', '仅 suggest 非受控工具行回合显示工具数');
ok(collectToolSummary([act('ask', { intent: '向用户提问' })], []).questions === 1, 'ask 的 intent 无数字时按 1 个问题兜底');
ok(collectToolSummary([act('write', { status: 'rejected' })], []).filesWritten === 0, '被拒绝的写文件不计入写入数');

/* ---- 展开明细按 textLen + seq 时序混排 ---- */
const items = buildToolDetailItems(
  [act('write', { textLen: 10, seq: 5 }), act('edit', { textLen: 10, seq: 2 })],
  [
    { label: 'read b', count: 1, textLen: 0, seq: 1 },
    { label: 'grep x', count: 1, textLen: 10, seq: 4 },
    { label: 'ls y', count: 1 },
  ],
);
const kinds = items.map((i) => (i.kind === 'action' ? i.action.tool : i.line.label.split(' ')[0]));
ok(JSON.stringify(kinds) === JSON.stringify(['read', 'edit', 'grep', 'write', 'ls']), '展开明细按 (textLen, seq) 穿插，缺失锚点排末尾：' + kinds.join(' -> '));

if (failures) {
  console.error(failures + ' failed');
  process.exit(1);
}
console.log('all passed');
