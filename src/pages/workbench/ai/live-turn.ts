/**
 * 分离窗口接管「已经在跑」的流式回合（无 .proto 对照；配合 ai-engine.ts「分离窗口接管流式回合」
 * 与 src-tauri/src/ai.rs 的事件 seq）。
 * pending（流式正文/工具行/动作卡）只活在各自 webview 的内存里：独立窗口新挂载时 pendingBy 为空，
 * 而 delta/tool/action 事件在无 pending 时按「回合已结束」丢弃、done 也不定稿——正在生成的回合会
 * 整个消失，随后聚合还会把缺最后一条 assistant 消息的快照当权威落盘。宿主因此回一份快照（本模块
 * 的线上形态），新窗口把它还原成 Pending，并按事件 seq 去重挂载间隙收到的事件（快照已含的不重放）。
 * 自测：node --experimental-strip-types scripts/ai-live-turn-selftest.mjs
 */
import type { ActionCard, Pending } from './ai-engine';

/** 快照的线上形态：`Pending.actions` 是 Map，经事件载荷（JSON）必须拍平成数组 */
export interface WirePending {
  phase: Pending['phase'];
  text: string;
  error?: string;
  tools: Pending['tools'];
  actions: ActionCard[];
  thinking?: Pending['thinking'];
}

/** 深度浅拷贝一份可序列化的 pending（宿主侧内存对象不能直接交给 IPC） */
export function toWirePending(p: Pending): WirePending {
  return {
    phase: p.phase,
    text: p.text,
    error: p.error,
    tools: p.tools.map((t) => ({ ...t })),
    actions: [...p.actions.values()].map((a) => ({ ...a })),
    thinking: p.thinking ? { ...p.thinking } : undefined,
  };
}

/** 线上形态还原成 Pending：宿主快照可能来自旧版本/半截数据，字段缺失按空值兜底 */
export function fromWirePending(raw: unknown): Pending | null {
  if (!raw || typeof raw !== 'object') return null;
  const w = raw as Partial<WirePending>;
  const actions = new Map<string, ActionCard>();
  for (const a of Array.isArray(w.actions) ? w.actions : []) {
    if (a && typeof a.toolCallId === 'string') actions.set(a.toolCallId, a);
  }
  const tools = (Array.isArray(w.tools) ? w.tools : []).filter(
    (t): t is Pending['tools'][number] => !!t && typeof t.label === 'string',
  );
  return {
    phase: w.phase === 'error' || w.phase === 'typing' ? w.phase : 'stream',
    text: typeof w.text === 'string' ? w.text : '',
    error: typeof w.error === 'string' ? w.error : undefined,
    tools,
    actions,
    thinking: w.thinking && typeof w.thinking.text === 'string' ? w.thinking : undefined,
  };
}

/** 快照里最大的到达序号：接管后本地计数器要推到它之后，否则新工具行/卡片会排到旧条目之前
 *  （同锚点按 seq 排序，见 renderPending 的穿插规则）。 */
export function maxPendingSeq(p: Pending): number {
  let max = 0;
  for (const t of p.tools) max = Math.max(max, t.seq ?? 0);
  for (const a of p.actions.values()) max = Math.max(max, a.seq ?? 0);
  return max;
}

/** 挂载间隙缓冲的事件里，只回放快照没覆盖的部分（seq 大于宿主已处理的最后一条）。
 *  没有 seq 的事件（后端未注入，属版本错配）一律回放：宁可重复一次，也不让正文缺前缀。 */
export function filterReplayable<T extends { seq?: number }>(buffered: T[], lastSeq: number): T[] {
  return buffered.filter((ev) => typeof ev.seq !== 'number' || ev.seq > lastSeq);
}
