/**
 * 回合结束后的工具调用折叠摘要（纯函数模块，不依赖 Tauri/DOM，便于 node 自测）：
 * 汇总「调用了 N 个工具，询问了 N 个问题，写入了 N 个文件」小字摘要，并组装展开明细时序。
 * 无 .proto 对照（新增交互）；由 ai-engine.ts 的历史消息渲染调用。
 * 自测：node --experimental-strip-types scripts/ai-tool-summary-selftest.mjs
 */
import type { AiActionRecord, AiToolLineRecord } from '../../../types';

export interface ToolSummaryCounts {
  /** 非提问类工具调用次数（非受控工具行按折叠计数累加 + 非 ask 动作卡） */
  toolCalls: number;
  /** ask 工具提出的问题总数（从 intent「N 个问题」解析，缺失按每次 1 问兜底） */
  questions: number;
  /** write/edit 成功写入的文件次数（失败与被拒绝的不计入） */
  filesWritten: number;
  /** 失败的动作卡数量 */
  failed: number;
  /** 被拒绝的动作卡数量 */
  rejected: number;
}

function toolNameOfLine(line: Pick<AiToolLineRecord, 'tool' | 'label'>): string {
  return line.tool || (line.label || '').trim().split(/\s+/)[0] || '';
}

/** ask 动作对应的问题数：intent 形如「AI 助手提出了 3 个问题」，旧/异常数据兜底 1 个问题 */
export function askQuestionCount(a: Pick<AiActionRecord, 'tool' | 'intent'>): number {
  if (a.tool !== 'ask') return 0;
  const m = /(\d+)\s*个问题/.exec(a.intent ?? '');
  const n = m ? Number(m[1]) : 0;
  return Number.isFinite(n) && n > 0 ? n : 1;
}

/** 统计一轮回复里的工具摘要计数；只有非零项才写进小字摘要文案 */
export function collectToolSummary(
  actions: readonly AiActionRecord[] = [],
  toolLines: readonly AiToolLineRecord[] = [],
): ToolSummaryCounts {
  let toolCalls = 0;
  let questions = 0;
  let filesWritten = 0;
  let failed = 0;
  let rejected = 0;
  for (const line of toolLines) {
    const name = toolNameOfLine(line);
    const count = Number.isFinite(line.count) && line.count > 0 ? line.count : 1;
    /* 「自动重试」是重试提示而非真实工具调用，不计入工具数 */
    if (name === '自动重试') continue;
    if (name === 'ask') {
      questions += count;
      continue;
    }
    toolCalls += count;
  }
  for (const a of actions) {
    if (a.tool === 'ask') {
      questions += askQuestionCount(a);
      continue;
    }
    toolCalls += 1;
    if (a.status === 'failed') failed += 1;
    if (a.status === 'rejected') rejected += 1;
    if ((a.tool === 'write' || a.tool === 'edit') && a.status !== 'failed' && a.status !== 'rejected') {
      filesWritten += 1;
    }
  }
  return { toolCalls, questions, filesWritten, failed, rejected };
}

/** 小字摘要文案：非零项用中文逗号连接，如「调用了 5 个工具，询问了 2 个问题，写入了 3 个文件」 */
export function formatToolSummaryText(c: ToolSummaryCounts): string {
  const parts: string[] = [];
  if (c.toolCalls > 0) parts.push(`调用了 ${c.toolCalls} 个工具`);
  if (c.questions > 0) parts.push(`询问了 ${c.questions} 个问题`);
  if (c.filesWritten > 0) parts.push(`写入了 ${c.filesWritten} 个文件`);
  return parts.length ? parts.join('，') : '工具调用记录';
}

export type ToolDetailItem =
  | { kind: 'action'; action: AiActionRecord }
  | { kind: 'toolLine'; line: AiToolLineRecord };

/** 展开明细排序：与生成中一致，按 textLen 锚点升序、同锚点按到达 seq 升序（缺失排末尾并保持原顺序） */
export function buildToolDetailItems(
  actions: readonly AiActionRecord[] = [],
  toolLines: readonly AiToolLineRecord[] = [],
): ToolDetailItem[] {
  const decorated: Array<{ item: ToolDetailItem; textLen: number; seq: number; order: number }> = [];
  let order = 0;
  for (const a of actions) {
    decorated.push({
      item: { kind: 'action', action: a },
      textLen: a.textLen ?? Number.MAX_SAFE_INTEGER,
      seq: a.seq ?? 0,
      order: order++,
    });
  }
  for (const line of toolLines) {
    decorated.push({
      item: { kind: 'toolLine', line },
      textLen: line.textLen ?? Number.MAX_SAFE_INTEGER,
      seq: line.seq ?? 0,
      order: order++,
    });
  }
  decorated.sort((a, b) => (a.textLen - b.textLen) || (a.seq - b.seq) || (a.order - b.order));
  return decorated.map((d) => d.item);
}
