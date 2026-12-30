/**
 * 系统设置 → MCP 页（接入第三方 MCP 服务，供 AIShell 内置 AI 助手调用）。
 * 与「功能特性」页中「MCP 服务」（AIShell 作为服务端供外部 Agent 接入）相互独立。
 * 对照规格：dev-assistant 导图 map_f93227afe301 v1.6（Q2/Q4/Q5/Q6 与服务器卡片、探测时机、审批矩阵结论）。
 * 接口点（src/api.ts）：mcp_client_list / save / delete / set_enabled / set_auto_approve / test / import_json。
 * 安全约束：环境变量与 Header 值仅经 keyring 保存，表单回显只有 hasValue；留空提交 value=null 保持原值。
 */
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type {
  McpImportOutcome,
  McpServerConfig,
  McpServerInput,
  McpServerItem,
} from '../../types';
import {
  mcpClientDelete,
  mcpClientImportJson,
  mcpClientList,
  mcpClientSave,
  mcpClientSetAutoApprove,
  mcpClientSetEnabled,
  mcpClientTest,
} from '../../api';
import { confirmDialog, toast } from '../../ui';
import { Icon } from '../../shared/Icon';
import './McpPanel.css';

type ExposureMode = 'codemode' | 'deferred' | 'direct';

interface SecretRow {
  name: string;
  value: string;
  hasValue: boolean;
}

interface FormDraft {
  id: string | null;
  name: string;
  kind: 'stdio' | 'http';
  enabled: boolean;
  autoApprove: boolean;
  exposure: ExposureMode;
  command: string;
  argsText: string;
  cwd: string;
  url: string;
  timeoutText: string;
  envRows: SecretRow[];
  headerRows: SecretRow[];
}

const EXPOSURE_OPTIONS: { value: ExposureMode; label: string; desc: string }[] = [
  { value: 'codemode', label: 'Codemode（默认）', desc: '工具经脚本编排按需调用，AI 上下文更省；也可直接调用' },
  { value: 'deferred', label: 'Deferred（按需加载）', desc: '先由 tool_search 搜索发现工具，再按需调用' },
  { value: 'direct', label: 'Direct（直接注册）', desc: '全部工具直接注入 AI 工具列表（工具多时会占用较多上下文）' },
];

const IMPORT_PLACEHOLDER = '{\n  "mcpServers": {\n    "my-service": {\n      "type": "stdio",\n      "command": "npx",\n      "args": ["-y", "some-mcp-server"],\n      "env": {\n        "API_TOKEN": "填你的密钥"\n      }\n    },\n    "remote-http": {\n      "type": "http",\n      "url": "https://example.com/mcp",\n      "headers": {\n        "Authorization": "Bearer xxx"\n      }\n    }\n  }\n}';

function draftFromConfig(cfg?: McpServerConfig): FormDraft {
  if (!cfg) {
    return {
      id: null, name: '', kind: 'stdio', enabled: true, autoApprove: true, exposure: 'codemode',
      command: '', argsText: '', cwd: '', url: '', timeoutText: '60',
      envRows: [], headerRows: [],
    };
  }
  const exp: ExposureMode = cfg.exposure === 'direct' ? 'direct' : cfg.exposure === 'deferred' ? 'deferred' : 'codemode';
  return {
    id: cfg.id,
    name: cfg.name,
    kind: cfg.kind === 'http' ? 'http' : 'stdio',
    enabled: cfg.enabled,
    autoApprove: cfg.autoApprove,
    exposure: exp,
    command: cfg.command,
    argsText: (cfg.args || []).join('\n'),
    cwd: cfg.cwd || '',
    url: cfg.url || '',
    timeoutText: String(cfg.timeout || 60),
    envRows: (cfg.env || []).map((m) => ({ name: m.name, value: '', hasValue: m.hasValue })),
    headerRows: (cfg.headers || []).map((m) => ({ name: m.name, value: '', hasValue: m.hasValue })),
  };
}

function normalizeExposure(v: string): ExposureMode {
  return v === 'direct' ? 'direct' : v === 'deferred' ? 'deferred' : 'codemode';
}

function exposureLabel(v: string): string {
  const exp = normalizeExposure(v);
  return EXPOSURE_OPTIONS.find((o) => o.value === exp)?.label ?? exp;
}

function formatTime(ms?: number): string {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function endpointSummary(cfg: McpServerConfig): string {
  if (cfg.kind === 'http') return cfg.url;
  return [cfg.command, ...(cfg.args || [])].filter(Boolean).join(' ');
}

function rowsToInput(rows: SecretRow[]): { name: string; value: string | null }[] {
  return rows
    .filter((r) => r.name.trim() !== '')
    .map((r) => ({ name: r.name.trim(), value: r.value === '' ? null : r.value }));
}

export function McpPanel() {
  const [items, setItems] = useState<McpServerItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [pageError, setPageError] = useState<string | null>(null);
  const [importErrors, setImportErrors] = useState<string[]>([]);
  const [editing, setEditing] = useState<{ open: boolean; config?: McpServerConfig }>({ open: false });
  const [importOpen, setImportOpen] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [openTools, setOpenTools] = useState<Record<string, boolean>>({});

  useEffect(() => {
    let cancelled = false;
    mcpClientList()
      .then((list) => {
        if (!cancelled) setItems(list);
      })
      .catch((e: unknown) => {
        if (!cancelled) setPageError(typeof e === 'string' ? e : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, []);

  function upsertItem(next: McpServerItem) {
    setItems((prev) => {
      const idx = prev.findIndex((x) => x.config.id === next.config.id);
      if (idx < 0) return [...prev, next];
      const copy = prev.slice();
      copy[idx] = next;
      return copy;
    });
  }

  function replaceConfig(cfg: McpServerConfig) {
    setItems((prev) => prev.map((it) => (it.config.id === cfg.id ? { ...it, config: cfg } : it)));
  }

  async function handleToggleEnabled(item: McpServerItem, enabled: boolean) {
    const id = item.config.id;
    setBusyId(id);
    try {
      const next = await mcpClientSetEnabled(id, enabled);
      upsertItem(next);
      toast(enabled ? '已启用「' + next.config.name + '」，正在进行首次连接检测' : '已停用「' + next.config.name + '」', enabled ? 'success' : 'info');
    } catch (e) {
      toast(String(e), 'error');
    } finally {
      setBusyId(null);
    }
  }

  async function handleToggleAutoApprove(cfg: McpServerConfig) {
    setBusyId(cfg.id);
    try {
      const next = await mcpClientSetAutoApprove(cfg.id, !cfg.autoApprove);
      replaceConfig(next);
    } catch (e) {
      toast(String(e), 'error');
    } finally {
      setBusyId(null);
    }
  }

  async function handleTest(item: McpServerItem) {
    const id = item.config.id;
    setTestingId(id);
    try {
      const next = await mcpClientTest(id);
      upsertItem(next);
      if (next.probe?.status === 'connected') {
        toast('连接成功，发现 ' + next.probe.tools.length + ' 个工具', 'success');
      } else {
        toast('测试连接未通过，详情见卡片错误信息', 'error');
      }
    } catch (e) {
      toast(String(e), 'error');
    } finally {
      setTestingId(null);
    }
  }

  async function handleDelete(item: McpServerItem) {
    const cfg = item.config;
    const ok = await confirmDialog({
      title: '删除 MCP 服务',
      message: '确定删除 MCP 服务「' + cfg.name + '」吗？其保存的环境变量/Header 凭据也会一并从系统凭据库移除。',
      danger: true,
      okText: '删除',
    });
    if (!ok) return;
    setBusyId(cfg.id);
    try {
      await mcpClientDelete(cfg.id);
      setItems((prev) => prev.filter((x) => x.config.id !== cfg.id));
      toast('已删除「' + cfg.name + '」', 'success');
    } catch (e) {
      toast(String(e), 'error');
    } finally {
      setBusyId(null);
    }
  }

  function handleImportDone(outcome: McpImportOutcome) {
    mcpClientList().then(setItems).catch(() => undefined);
    if (outcome.errors.length) setImportErrors(outcome.errors);
    else setImportErrors([]);
    if (outcome.imported.length) {
      toast('成功导入 ' + outcome.imported.length + ' 个 MCP 服务', outcome.errors.length ? 'info' : 'success');
      if (!outcome.errors.length) setImportOpen(false);
    } else if (!outcome.errors.length) {
      toast('没有可导入的条目', 'info');
    }
  }

  return (
    <section className='mcp-page settings-panel' id='panel-mcp'>
      <div className='panel-head mcp-page-head'>
        <div>
          <div className='panel-title'>MCP</div>
          <p className='mcp-page-desc'>接入第三方 MCP 服务（stdio / Streamable HTTP），供 AIShell 内置 AI 助手调用。此页与「功能特性」中对外开放的 MCP 服务端口互不影响。</p>
        </div>
        <div className='mcp-head-actions'>
          <button type='button' className='btn' onClick={() => { setImportErrors([]); setImportOpen(true); }}><Icon name='download' /> 导入 JSON</button>
          <button type='button' className='btn primary' onClick={() => setEditing({ open: true })}><Icon name='plus' /> 新增 MCP 服务</button>
        </div>
      </div>

      <div className='mcp-notes'>
        <p><strong>全局生效：</strong>此处配置对所有项目的 AI 会话生效。修改连接配置后，空闲 AI 会话自动重连并恢复历史记录，执行中的会话在当前轮结束后应用新配置。</p>
        <p><strong>审批规则：</strong>被服务端标记为只读（readOnlyHint）的工具在 Suggest / Agent / Yolo 下均自动放行；未标只读的写入工具在 Suggest（建议）模式禁用，在 Agent（工作）模式按各服务「自动放行」开关决定免审或弹窗确认，Yolo 模式一律放行。</p>
        <p><strong>项目配置隔离：</strong>不会加载项目目录下 .pi/mcp.json 的 MCP 配置。</p>
      </div>

      {importErrors.length > 0 ? (
        <div className='mcp-import-errors' role='alert'>
          <div className='mcp-import-errors-head'>
            <span>部分条目导入失败：</span>
            <button type='button' className='btn small' onClick={() => setImportErrors([])}>知道了</button>
          </div>
          <ul>{importErrors.map((err, i) => <li key={i}>{err}</li>)}</ul>
        </div>
      ) : null}

      {pageError ? <div className='form-error' role='alert'>{pageError}</div> : null}

      {loading ? (
        <div className='mcp-empty'>加载中…</div>
      ) : items.length === 0 ? (
        <div className='mcp-empty'>
          <p>尚未配置第三方 MCP 服务。</p>
          <p>可点击右上角「新增 MCP 服务」手动填写，或「导入 JSON」直接粘贴 Claude Desktop / Cursor 的 mcpServers 配置（仅支持导入，不提供导出）。</p>
        </div>
      ) : (
        <div className='mcp-list'>
          {items.map((item) => {
            const cfg = item.config;
            const probe = item.probe;
            const testing = testingId === cfg.id;
            const busy = busyId === cfg.id || testing;
            const toolsOpen = !!openTools[cfg.id];
            const tools = probe?.tools ?? [];
            return (
              <article key={cfg.id} className={'card mcp-card' + (cfg.enabled ? '' : ' mcp-card-disabled')}>
                <div className='mcp-card-head'>
                  <div className='mcp-card-icon'><Icon name={cfg.kind === 'http' ? 'link' : 'terminal'} /></div>
                  <div className='mcp-card-main'>
                    <div className='mcp-card-title-row'>
                      <span className='mcp-card-title'>{cfg.name}</span>
                      <span className='mcp-kind-tag'>{cfg.kind === 'http' ? 'HTTP' : 'stdio'}</span>
                    </div>
                    <div className='mcp-endpoint mono' title={endpointSummary(cfg)}>{endpointSummary(cfg)}</div>
                  </div>
                  <label className='mcp-toggle' title={cfg.enabled ? '点击停用该 MCP 服务' : '点击启用该 MCP 服务（启用时会自动测试一次连接）'}>
                    <input
                      type='checkbox'
                      checked={cfg.enabled}
                      disabled={busy}
                      onChange={(e) => void handleToggleEnabled(item, e.currentTarget.checked)}
                    />
                    <span>{cfg.enabled ? '已启用' : '已停用'}</span>
                  </label>
                </div>

                <div className='mcp-badges'>
                  <button
                    type='button'
                    className={'mcp-chip' + (cfg.autoApprove ? '' : ' warn')}
                    title='Agent 模式下，未被标记为只读的 MCP 工具是否免审批直接执行（只读工具始终免审批；点击切换，立即生效）'
                    disabled={busy}
                    onClick={() => void handleToggleAutoApprove(cfg)}
                  >
                    {cfg.autoApprove ? '自动放行：开' : '自动放行：关（Agent 每次确认）'}
                  </button>
                  <span className='mcp-chip static' title={EXPOSURE_OPTIONS.find((o) => o.value === normalizeExposure(cfg.exposure))?.desc}>{exposureLabel(cfg.exposure)}</span>
                  {cfg.cwd ? <span className='mcp-chip static' title={cfg.cwd}>目录：{cfg.cwd}</span> : null}
                  <span className='mcp-chip static'>超时 {cfg.timeout || 60}s</span>
                </div>

                <div className='mcp-probe-row'>
                  {probe ? (
                    probe.status === 'connected' ? (
                      <div className='mcp-probe-info'>
                        <span className='mcp-status ok'><i className='mcp-dot' />已连接 · {tools.length} 个工具</span>
                        <span className='mcp-tested-at'>{formatTime(probe.testedAtMs)}</span>
                        {tools.length > 0 ? (
                          <button type='button' className='btn small link-btn' onClick={() => setOpenTools((s) => ({ ...s, [cfg.id]: !s[cfg.id] }))}>
                            {toolsOpen ? '收起工具' : '预览工具' } <Icon name={toolsOpen ? 'chevronDown' : 'chevronRight'} />
                          </button>
                        ) : null}
                      </div>
                    ) : (
                      <div className='mcp-probe-fail'>
                        <div className='mcp-probe-fail-head'>
                          <span className='mcp-status fail'><i className='mcp-dot' />连接失败</span>
                          {probe.testedAtMs ? <span className='mcp-tested-at'>{formatTime(probe.testedAtMs)}</span> : null}
                        </div>
                        {probe.error ? <pre className='mcp-error-pre'>{probe.error}</pre> : null}
                      </div>
                    )
                  ) : (
                    <div className='mcp-probe-none'>未检测 · 点击「测试连接」查看可用工具与连接状态</div>
                  )}
                  {probe && toolsOpen && tools.length > 0 ? (
                    <div className='mcp-tools'>
                      {tools.map((t) => <code key={t} className='mcp-tool-chip' title={t}>{t}</code>)}
                    </div>
                  ) : null}
                </div>

                <div className='mcp-card-foot'>
                  <button type='button' className='btn small' disabled={busy} onClick={() => void handleTest(item)}>
                    <Icon name='refresh' /> {testing ? '检测中…' : '测试连接'}
                  </button>
                  <button type='button' className='btn small' disabled={busy} onClick={() => setEditing({ open: true, config: cfg })}>
                    <Icon name='pencil' /> 编辑
                  </button>
                  <button type='button' className='btn small danger-text' disabled={busy} onClick={() => void handleDelete(item)}>
                    <Icon name='trash' /> 删除
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {editing.open ? (
        <McpFormDialog
          key={editing.config?.id ?? 'new'}
          initial={editing.config}
          onClose={() => setEditing({ open: false })}
          onSaved={(next) => {
            upsertItem(next);
            setEditing({ open: false });
            if (next.probe?.status === 'failed') {
              toast('已保存，但自动连接检测未通过，请查看卡片错误详情', 'error', 6000);
            } else {
              toast(next.config.enabled ? '已保存并完成连接检测' : '已保存（服务当前停用）', 'success');
            }
          }}
        />
      ) : null}

      {importOpen ? (
        <McpImportDialog
          onClose={() => setImportOpen(false)}
          onDone={handleImportDone}
        />
      ) : null}
    </section>
  );
}

interface SecretListEditorProps {
  title: string;
  hint: string;
  namePlaceholder: string;
  rows: SecretRow[];
  busy: boolean;
  onChange: (rows: SecretRow[]) => void;
}

function SecretListEditor(props: SecretListEditorProps) {
  const { title, hint, namePlaceholder, rows, busy, onChange } = props;
  function update(idx: number, patch: Partial<SecretRow>) {
    onChange(rows.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  }
  return (
    <div className='field mcp-secret-editor'>
      <label>{title}</label>
      {rows.map((row, idx) => (
        <div className='mcp-kv-row' key={idx}>
          <input
            className='input mono'
            type='text'
            autoComplete='off'
            spellCheck={false}
            placeholder={namePlaceholder}
            value={row.name}
            disabled={busy}
            onChange={(e) => update(idx, { name: e.currentTarget.value })}
          />
          <input
            className='input mono'
            type='password'
            autoComplete='new-password'
            spellCheck={false}
            placeholder={row.hasValue ? '留空保持原值' : '输入值（留空忽略）'}
            value={row.value}
            disabled={busy}
            onChange={(e) => update(idx, { value: e.currentTarget.value })}
          />
          <button type='button' className='icon-btn' title='移除此行' aria-label='移除此行' disabled={busy} onClick={() => onChange(rows.filter((_, i) => i !== idx))}>
            <Icon name='x' />
          </button>
        </div>
      ))}
      <button type='button' className='btn small' disabled={busy} onClick={() => onChange([...rows, { name: '', value: '', hasValue: false }])}>
        <Icon name='plus' /> 添加一行
      </button>
      <p className='hint'>{hint}</p>
    </div>
  );
}

interface McpFormDialogProps {
  initial?: McpServerConfig;
  onClose: () => void;
  onSaved: (item: McpServerItem) => void;
}

function McpFormDialog({ initial, onClose, onSaved }: McpFormDialogProps) {
  const [draft, setDraft] = useState<FormDraft>(() => draftFromConfig(initial));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function patch(p: Partial<FormDraft>) {
    setDraft((d) => ({ ...d, ...p }));
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const name = draft.name.trim();
    if (!name) { setError('请填写服务名称'); return; }
    const timeout = Number(draft.timeoutText.trim() || '60');
    if (!Number.isFinite(timeout) || timeout < 1 || timeout > 3600 || !Number.isInteger(timeout)) {
      setError('超时时间需为 1 ~ 3600 之间的整数秒');
      return;
    }
    const input: McpServerInput = {
      id: draft.id,
      name,
      kind: draft.kind,
      enabled: draft.enabled,
      autoApprove: draft.autoApprove,
      exposure: draft.exposure,
      command: draft.kind === 'stdio' ? draft.command.trim() : '',
      args: draft.kind === 'stdio' ? draft.argsText.split('\n').map((s) => s.trim()).filter((s) => s !== '') : [],
      cwd: draft.kind === 'stdio' ? draft.cwd.trim() : '',
      url: draft.kind === 'http' ? draft.url.trim() : '',
      timeout,
      env: draft.kind === 'stdio' ? rowsToInput(draft.envRows) : [],
      headers: draft.kind === 'http' ? rowsToInput(draft.headerRows) : [],
    };
    setBusy(true);
    try {
      const item = await mcpClientSave(input);
      onSaved(item);
    } catch (err) {
      setError(typeof err === 'string' ? err : String(err));
      setBusy(false);
    }
  }

  return (
    <div className='modal-mask open' onMouseDown={(e) => { if (!busy && e.target === e.currentTarget) onClose(); }}>
      <form className='modal mcp-dialog' role='dialog' aria-modal='true' aria-label={initial ? '编辑 MCP 服务' : '新增 MCP 服务'} onSubmit={(e) => void submit(e)}>
        <div className='modal-head'>
          <h3>{initial ? '编辑 MCP 服务' : '新增 MCP 服务'}</h3>
          <button type='button' className='icon-btn' title='关闭' aria-label='关闭' disabled={busy} onClick={onClose}><Icon name='x' /></button>
        </div>
        <div className='modal-body'>
          <div className='field'>
            <label htmlFor='mcp-form-name'>服务名称<span className='req'>*</span></label>
            <input id='mcp-form-name' className='input' autoFocus maxLength={80} disabled={busy} value={draft.name} placeholder='例如：数据库查询 / 文件系统' onChange={(e) => patch({ name: e.currentTarget.value })} />
            <p className='hint'>仅作显示名称，可使用中文；AI 工具前缀使用内部自动生成的稳定标识，重命名不影响历史工具名映射之外的连接。</p>
          </div>

          <div className='field'>
            <label>连接类型</label>
            <div className='mcp-seg'>
              <button type='button' className={'btn' + (draft.kind === 'stdio' ? ' primary' : '')} disabled={busy} onClick={() => patch({ kind: 'stdio' })}>本地命令（stdio）</button>
              <button type='button' className={'btn' + (draft.kind === 'http' ? ' primary' : '')} disabled={busy} onClick={() => patch({ kind: 'http' })}>远程服务（Streamable HTTP）</button>
            </div>
            <p className='hint'>{draft.kind === 'stdio' ? '需要本机已安装对应运行环境（如 Node.js / npx、uvx 等）；找不到命令时会给出明确提示。' : '通过 Streamable HTTP 连接第三方 MCP 服务端点（不支持旧版 HTTP+SSE 端点）。'}</p>
          </div>

          {draft.kind === 'stdio' ? (
            <>
              <div className='field'>
                <label htmlFor='mcp-form-cmd'>启动命令<span className='req'>*</span></label>
                <input id='mcp-form-cmd' className='input mono' autoComplete='off' spellCheck={false} disabled={busy} value={draft.command} placeholder='例如：npx、node、uvx 或命令完整路径' onChange={(e) => patch({ command: e.currentTarget.value })} />
              </div>
              <div className='field'>
                <label htmlFor='mcp-form-args'>启动参数（每行一个）</label>
                <textarea id='mcp-form-args' className='input mono mcp-args-area' rows={4} spellCheck={false} disabled={busy} value={draft.argsText} placeholder={'例如：\n-y\n@modelcontextprotocol/server-filesystem\nD:\\workspace'} onChange={(e) => patch({ argsText: e.currentTarget.value })} />
              </div>
              <div className='field'>
                <label htmlFor='mcp-form-cwd'>工作目录（可选）</label>
                <input id='mcp-form-cwd' className='input mono' autoComplete='off' spellCheck={false} disabled={busy} value={draft.cwd} placeholder='留空默认跟随当前 AI 会话的项目根目录' onChange={(e) => patch({ cwd: e.currentTarget.value })} />
              </div>
              <SecretListEditor
                title='环境变量'
                hint='变量值全部存入系统凭据管理器（keyring），不会明文写入 mcp.json；已保存的值不回显，留空表示保持原值。值不能以 ! 开头。'
                namePlaceholder='变量名，如 API_TOKEN'
                rows={draft.envRows}
                busy={busy}
                onChange={(envRows) => patch({ envRows })}
              />
            </>
          ) : (
            <>
              <div className='field'>
                <label htmlFor='mcp-form-url'>服务地址（URL）<span className='req'>*</span></label>
                <input id='mcp-form-url' className='input mono' autoComplete='off' spellCheck={false} disabled={busy} value={draft.url} placeholder='https://example.com/mcp' onChange={(e) => patch({ url: e.currentTarget.value })} />
              </div>
              <SecretListEditor
                title='请求 Headers（可选）'
                hint='如 Authorization 填 Bearer <token>；Header 值全部存入系统凭据管理器，不回显明文，留空保持原值，不能以 ! 开头。'
                namePlaceholder='Header 名，如 Authorization'
                rows={draft.headerRows}
                busy={busy}
                onChange={(headerRows) => patch({ headerRows })}
              />
            </>
          )}

          <div className='mcp-form-2col'>
            <div className='field'>
              <label htmlFor='mcp-form-timeout'>超时时间（秒）</label>
              <input id='mcp-form-timeout' className='input' type='number' min={1} max={3600} disabled={busy} value={draft.timeoutText} onChange={(e) => patch({ timeoutText: e.currentTarget.value })} />
            </div>
            <div className='field'>
              <label htmlFor='mcp-form-exposure'>工具暴露方式（exposure）</label>
              <select id='mcp-form-exposure' className='input' disabled={busy} value={draft.exposure} onChange={(e) => patch({ exposure: normalizeExposure(e.currentTarget.value) })}>
                {EXPOSURE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
              <p className='hint'>{EXPOSURE_OPTIONS.find((o) => o.value === draft.exposure)?.desc}</p>
            </div>
          </div>

          <div className='field mcp-checks'>
            <label className='mcp-check-row'><input type='checkbox' disabled={busy} checked={draft.enabled} onChange={(e) => patch({ enabled: e.currentTarget.checked })} /><span>启用此 MCP 服务（保存后立即对所有项目 AI 会话生效，并自动测试连接）</span></label>
            <label className='mcp-check-row'><input type='checkbox' disabled={busy} checked={draft.autoApprove} onChange={(e) => patch({ autoApprove: e.currentTarget.checked })} /><span>Agent 模式下自动放行未标记只读的工具（不勾选则每次弹审批卡确认）</span></label>
          </div>

          {error ? <div className='form-error' role='alert'>{error}</div> : null}
        </div>
        <div className='modal-foot'>
          <button type='button' className='btn' onClick={onClose} disabled={busy}>取消</button>
          <button type='submit' className='btn primary' disabled={busy}>{busy ? (draft.enabled ? '保存并检测中…' : '保存中…') : '保存'}</button>
        </div>
      </form>
    </div>
  );
}

interface McpImportDialogProps {
  onClose: () => void;
  onDone: (outcome: McpImportOutcome) => void;
}

function McpImportDialog({ onClose, onDone }: McpImportDialogProps) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<McpImportOutcome | null>(null);

  async function submit() {
    setError(null);
    if (!text.trim()) {
      setError('请粘贴包含 mcpServers 的 JSON 配置');
      return;
    }
    setBusy(true);
    try {
      const outcome = await mcpClientImportJson(text);
      setResult(outcome);
      onDone(outcome);
      if (!outcome.errors.length) {
        // 全部成功时延迟短暂关闭由父层处理（父层会关闭弹窗），此处也保持关闭逻辑一致
      }
    } catch (err) {
      setError(typeof err === 'string' ? err : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className='modal-mask open' onMouseDown={(e) => { if (!busy && e.target === e.currentTarget) onClose(); }}>
      <div className='modal mcp-dialog' role='dialog' aria-modal='true' aria-label='导入 MCP 配置 JSON'>
        <div className='modal-head'>
          <h3>导入 MCP 服务 JSON</h3>
          <button type='button' className='icon-btn' title='关闭' aria-label='关闭' disabled={busy} onClick={onClose}><Icon name='x' /></button>
        </div>
        <div className='modal-body'>
          <p className='hint'>粘贴标准 <code>mcpServers</code> JSON（兼容 Claude Desktop / Cursor）。仅支持导入，不支持导出；env 或 Header 值若以 ! 开头会被拒绝（防止被当作 shell 命令执行）。同名服务会自动加序号后缀，导入后默认启用但不自动检测，可逐个点「测试连接」。</p>
          <div className='field'>
            <label htmlFor='mcp-import-json'>JSON 内容<span className='req'>*</span></label>
            <textarea id='mcp-import-json' className='input mono mcp-import-area' rows={12} spellCheck={false} disabled={busy} value={text} placeholder={IMPORT_PLACEHOLDER} onChange={(e) => { setText(e.currentTarget.value); setResult(null); }} />
          </div>
          {result && result.imported.length > 0 ? (
            <div className='mcp-import-ok'>已导入：{result.imported.join('、')}</div>
          ) : null}
          {result && result.errors.length > 0 ? (
            <div className='form-error' role='alert'>
              <div>部分条目未导入：</div>
              <ul>{result.errors.map((err, i) => <li key={i}>{err}</li>)}</ul>
            </div>
          ) : null}
          {error ? <div className='form-error' role='alert'>{error}</div> : null}
        </div>
        <div className='modal-foot'>
          <button type='button' className='btn' onClick={onClose} disabled={busy}>{result ? '关闭' : '取消'}</button>
          <button type='button' className='btn primary' disabled={busy} onClick={() => void submit()}>{busy ? '导入中…' : '导入'}</button>
        </div>
      </div>
    </div>
  );
}
