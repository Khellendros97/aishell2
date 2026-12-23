/**
 * 导入已有主机选择列表：在「新建服务器连接」对话框的「导入已有主机」标签页中使用。
 * 列出全局 AppState.servers 中的全部主机配置（已绑定到当前项目的标记「已绑定」并禁选），
 * 支持关键字 / #标签 搜索过滤、一键全选当前可导入结果，供多选后并入项目 serverIds。
 */
import { useState } from 'react';
import type { Server } from '../types';
import { matchServer, parseSearchQuery } from '../shared/search';
import { Icon } from '../shared/Icon';
import './import-servers.css';

export interface ImportServersPanelProps {
  /** 全局全部服务器配置 */
  servers: Server[];
  /** 当前项目已绑定的服务器 id（列表中标记「已绑定」且不可重复勾选） */
  boundIds: readonly string[];
  /** 当前已勾选待导入的服务器 id */
  selectedIds: string[];
  onSelectedChange: (ids: string[]) => void;
}

export function ImportServersPanel({
  servers, boundIds, selectedIds, onSelectedChange,
}: ImportServersPanelProps): JSX.Element {
  const [query, setQuery] = useState('');
  const boundSet = new Set(boundIds);
  const selectedSet = new Set(selectedIds);
  const parsed = parseSearchQuery(query);
  const searching = !!query.trim();

  // 未绑定排前（可按需勾选），已绑定排后仅展示状态；各段内按名称中文字序排列
  const candidates = servers
    .filter((s) => !searching || matchServer(s, parsed))
    .sort((a, b) => {
      const ab = boundSet.has(a.id) ? 1 : 0;
      const bb = boundSet.has(b.id) ? 1 : 0;
      return ab - bb || a.name.localeCompare(b.name, 'zh') || a.host.localeCompare(b.host, 'zh', { numeric: true });
    });
  const importable = candidates.filter((s) => !boundSet.has(s.id));
  const totalUnbound = servers.filter((s) => !boundSet.has(s.id)).length;
  const importableIds = importable.map((s) => s.id);
  const allImportableSelected = importableIds.length > 0 && importableIds.every((id) => selectedSet.has(id));

  const toggle = (id: string): void => {
    if (boundSet.has(id)) return;
    onSelectedChange(selectedSet.has(id) ? selectedIds.filter((x) => x !== id) : [...selectedIds, id]);
  };

  const toggleAllImportable = (): void => {
    if (allImportableSelected) {
      const drop = new Set(importableIds);
      onSelectedChange(selectedIds.filter((id) => !drop.has(id)));
    } else {
      const next = new Set(selectedIds);
      for (const id of importableIds) next.add(id);
      onSelectedChange([...next]);
    }
  };

  return (
    <div className="import-servers-panel">
      <div className="import-servers-toolbar">
        <input
          className="input"
          placeholder="搜索主机名 / IP / 账号 / #标签…"
          value={query}
          onChange={(e) => setQuery(e.currentTarget.value)}
        />
        <button
          type="button"
          className="btn small"
          disabled={importableIds.length === 0}
          onClick={toggleAllImportable}
        >
          {allImportableSelected ? '取消全选' : '全选可导入'}
        </button>
      </div>
      <div className="import-servers-summary">
        <span>全局共 {servers.length} 台 · 可导入 {totalUnbound} 台</span>
        <span className="import-servers-selected-count">已选 {selectedIds.length} 台</span>
      </div>
      <div className="import-servers-list">
        {servers.length === 0 ? (
          <div className="import-servers-empty">暂无已保存的主机配置，请切换到「新增主机」创建</div>
        ) : candidates.length === 0 ? (
          <div className="import-servers-empty">没有匹配的主机配置，试试其他关键词或 #标签</div>
        ) : (
          candidates.map((s) => {
            const bound = boundSet.has(s.id);
            const checked = !bound && selectedSet.has(s.id);
            return (
              <div
                key={s.id}
                className={`import-server-row${checked ? ' selected' : ''}${bound ? ' bound' : ' clickable'}`}
                onClick={() => toggle(s.id)}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={bound}
                  onClick={(e) => e.stopPropagation()}
                  onChange={() => toggle(s.id)}
                />
                <div className="import-server-main">
                  <div className="import-server-name ellipsis" title={s.name}>{s.name}</div>
                  <div className="import-server-meta mono ellipsis" title={`${s.username ? s.username + '@' : ''}${s.host}:${s.port}`}>
                    {s.host}:{s.port}{s.username ? ` · ${s.username}` : ''}
                  </div>
                </div>
                <div className="import-server-tags">
                  {s.authType === 'password' ? <span className="tag blue">密码</span> : <span className="tag yellow">{s.authType === 'publickey' ? 'SSH 公钥' : '密钥'}</span>}
                  {s.tags.slice(0, 3).map((t) => <span key={t} className="tag blue"><Icon name="hash" />{t}</span>)}
                  {bound ? <span className="tag">已绑定</span> : null}
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
