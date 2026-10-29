/**
 * 全局命令历史标签页（无 .proto 对照；Ctrl+P 输入 history 打开）。
 * 数据源为 Rust command_history_list/delete/clear（独立 command-history.json），跨项目、
 * 跨本地/SSH 终端共享。插入动作复用 TerminalApi.paste，只粘贴不自动执行。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { commandHistoryClear, commandHistoryDelete, commandHistoryList } from '../../../api';
import type { CommandHistoryEntry, CommandHistoryKind } from '../../../types';
import { confirmDialog, toast } from '../../../ui';
import { Icon } from '../../../shared/Icon';
import { tabApis, useWorkbench, type TabProps, type TerminalApi } from '../../../stores/workbench';
import '../history.css';

function fmtTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function HistoryTab({ active }: TabProps): JSX.Element {
  const [entries, setEntries] = useState<CommandHistoryEntry[]>([]);
  const [search, setSearch] = useState('');
  const [kind, setKind] = useState<CommandHistoryKind | null>(null);
  const [loading, setLoading] = useState(false);
  const seqRef = useRef(0);

  const load = useCallback(async () => {
    const seq = ++seqRef.current;
    setLoading(true);
    try {
      const list = await commandHistoryList(search.trim(), kind, 500);
      if (seq === seqRef.current) setEntries(list);
    } catch (err) {
      if (seq === seqRef.current) toast(`加载全局历史失败: ${String(err)}`, 'error');
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [search, kind]);

  /* 搜索防抖；keep-alive 下切回标签立即刷新，隐藏时不发查询。 */
  useEffect(() => {
    if (!active) return;
    const timer = window.setTimeout(() => void load(), search ? 180 : 0);
    return () => window.clearTimeout(timer);
  }, [active, load, search]);

  const insertToTerminal = (command: string): void => {
    const s = useWorkbench.getState();
    const target = [...s.tabs].reverse().find((tab) => tab.type === 'terminal');
    const api = target ? tabApis.get(target.id) as TerminalApi | undefined : null;
    if (!target || !api) {
      toast('没有可用的终端标签页', 'error');
      return;
    }
    s.activateTab(target.id);
    api.paste(command);
    api.focus();
  };

  const remove = async (command: string): Promise<void> => {
    try {
      await commandHistoryDelete(command);
      setEntries((list) => list.filter((item) => item.command !== command));
      toast('已删除历史命令', 'success');
    } catch (err) {
      toast(String(err), 'error');
    }
  };

  const clear = async (): Promise<void> => {
    const ok = await confirmDialog({
      title: '清空全局命令历史',
      message: '将删除所有项目和终端已记录的全局命令历史，现有终端中的会话内历史不受影响。此操作不可恢复，确定继续吗？',
      danger: true,
      okText: '清空',
    });
    if (!ok) return;
    try {
      await commandHistoryClear();
      setEntries([]);
      toast('已清空全局命令历史', 'success');
    } catch (err) {
      toast(String(err), 'error');
    }
  };

  return (
    <div className="history-tab">
      <div className="history-toolbar">
        <span className="history-title"><Icon name="history" /> 全局命令历史</span>
        <span className="history-search">
          <Icon name="search" />
          <input
            className="input"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索历史命令…"
            spellCheck={false}
          />
        </span>
        <select
          className="input history-kind"
          value={kind ?? ''}
          onChange={(e) => setKind((e.target.value || null) as CommandHistoryKind | null)}
          aria-label="按终端来源筛选"
        >
          <option value="">全部来源</option>
          <option value="local">本地终端</option>
          <option value="ssh">SSH 终端</option>
        </select>
        <button className="btn small ghost" onClick={() => void load()} title="刷新">
          <Icon name="refresh" /> 刷新
        </button>
        <button className="btn small ghost history-clear" onClick={() => void clear()} title="清空全部全局历史">
          <Icon name="trash" /> 清空
        </button>
      </div>
      <div className="history-body">
        {entries.length ? entries.map((item) => (
          <div className="history-row" key={item.command} onDoubleClick={() => insertToTerminal(item.command)}>
            <div className="history-command" title={item.command}>{item.command}</div>
            <span className={`history-source ${item.kind}`}>{item.kind === 'ssh' ? 'SSH' : '本地'}</span>
            <span className="history-count">{item.useCount} 次</span>
            <span className="history-time">{fmtTime(item.lastUsedAt)}</span>
            <div className="history-actions">
              <button className="btn small ghost" onClick={() => insertToTerminal(item.command)} title="粘贴到最近终端，不自动执行">
                <Icon name="terminal" /> 插入终端
              </button>
              <button className="icon-btn history-delete" onClick={() => void remove(item.command)} title="删除此历史命令" aria-label="删除此历史命令">
                <Icon name="trash" />
              </button>
            </div>
          </div>
        )) : (
          <div className="history-empty">
            {loading ? '正在加载…' : search || kind ? '没有匹配的历史命令' : '暂无全局命令历史。在本地或 SSH 终端执行单行命令后会记录在这里。'}
          </div>
        )}
      </div>
      <div className="history-status">
        {loading ? '正在刷新 · ' : ''}显示 {entries.length} 条{entries.length >= 500 ? '（已达本次显示上限，可搜索缩小范围）' : ''}
        <span>只保存单行命令；密码、令牌和 API Key 等敏感输入不记录</span>
      </div>
    </div>
  );
}
