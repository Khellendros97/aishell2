/**
 * 环境变量设置面板（无独立 .proto 对照；复用设置页导航、卡片、弹窗及错误提示）。
 * 接口：env_var_list / env_var_save / env_var_delete；清单只保存 id 和 name。
 * 值仅在保存请求的本次输入中存在，成功、取消、关闭或卸载即清空，不回显也不持久化。
 */
import { useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import type { EnvVarInfo } from '../../types';
import { envVarDelete, envVarList, envVarSave } from '../../api';
import { confirmDialog, toast } from '../../ui';
import { Icon } from '../../shared/Icon';

interface EnvVarFields {
  name: string;
  value: string;
}

interface EnvVarDialog {
  editing: EnvVarInfo | null;
  fields: EnvVarFields;
}

const EMPTY_FIELDS: EnvVarFields = { name: '', value: '' };

/** 后端负责命名规则和重名校验；输入框先拦住空名、等号和空字符。 */
function envVarNameError(name: string): string | null {
  if (!name) return '请填写变量名';
  if (name.startsWith('=') || /[=\u0000]/.test(name)) return '变量名不能包含等号或空字符，且不能以等号开头';
  return null;
}

export function EnvVarPanel(): JSX.Element {
  const [variables, setVariables] = useState<EnvVarInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<EnvVarDialog | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const alive = useRef(true);
  const requestSeq = useRef(0);
  const submitting = useRef(false);
  const busyRef = useRef(false);
  const listRef = useRef<EnvVarInfo[]>([]);
  const dialogRef = useRef<EnvVarDialog | null>(null);
  const pendingDeletes = useRef(new Set<Promise<void>>());

  /** 每次更新清单同时维护引用，累计中的删除据此避免旧列表把已删条目带回来。 */
  const replaceList = (next: EnvVarInfo[]): void => {
    listRef.current = next;
    setVariables(next);
  };
  const changeDialog = (next: EnvVarDialog | null): void => {
    dialogRef.current = next;
    setDialog(next);
  };
  const setPending = (next: boolean): void => {
    busyRef.current = next;
    setBusy(next);
  };

  const refresh = async (): Promise<void> => {
    const seq = ++requestSeq.current;
    setLoading(true);
    setLoadError(null);
    try {
      const next = await envVarList();
      if (!alive.current || seq !== requestSeq.current) return;
      // 删除也会写凭据库，等待已发出的删除，避免列表刷新与删除竞态。
      await Promise.all(pendingDeletes.current);
      if (!alive.current || seq !== requestSeq.current) return;
      replaceList(next);
    } catch (err) {
      if (!alive.current || seq !== requestSeq.current) return;
      // 重载失败不能拿旧的变量清单冒充当前状态。
      replaceList([]);
      setLoadError(String(err));
    } finally {
      if (alive.current && seq === requestSeq.current) setLoading(false);
    }
  };

  useEffect(() => {
    alive.current = true;
    void refresh();
    return () => {
      alive.current = false;
      submitting.current = false;
      busyRef.current = false;
      // 同时清除待处理值与表单引用，关闭设置页不保留本次输入的机密。
      if (dialogRef.current?.fields.value) changeDialog({ editing: dialogRef.current.editing, fields: EMPTY_FIELDS });
      dialogRef.current = null;
    };
  }, []);

  const openDialog = (editing: EnvVarInfo | null): void => {
    if (busyRef.current) return;
    setError(null);
    changeDialog({ editing, fields: editing ? { name: editing.name, value: '' } : EMPTY_FIELDS });
  };
  const closeDialog = (): void => {
    if (busyRef.current) return;
    setError(null);
    changeDialog(null);
  };
  const updateName = (name: string): void => {
    if (submitting.current || !dialogRef.current) return;
    changeDialog({ ...dialogRef.current, fields: { ...dialogRef.current.fields, name } });
    // 修正变量名时清除旧校验错误；保存失败会保留其余字段。
    if (error) setError(null);
  };
  const updateValue = (value: string): void => {
    if (submitting.current || !dialogRef.current) return;
    changeDialog({ ...dialogRef.current, fields: { ...dialogRef.current.fields, value } });
    if (error) setError(null);
  };

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const form = dialogRef.current;
    if (!form || submitting.current) return;
    const name = form.fields.name.trim();
    // 值不裁剪，不转换空串。编辑留空传 null 保留原值；新建走后端校验，不允许空值。
    const value = form.fields.value === '' ? null : form.fields.value;
    const validation = envVarNameError(name);
    if (validation) { setError(validation); return; }
    if (!form.editing && value === null) { setError('请填写变量值'); return; }
    submitting.current = true;
    setPending(true);
    setError(null);
    try {
      await envVarSave(form.editing?.id ?? null, name, value);
      toast(form.editing ? '环境变量已更新' : '环境变量已添加', 'success');
      if (alive.current && dialogRef.current === form) changeDialog(null);
      await refresh();
    } catch (err) {
      // 保留已填写的表单便于修正；提交被后端拒绝时不重复提交。
      if (alive.current && dialogRef.current === form) setError(String(err));
    } finally {
      submitting.current = false;
      if (alive.current) setPending(false);
    }
  };

  const remove = async (item: EnvVarInfo): Promise<void> => {
    if (busyRef.current) return;
    setPending(true);
    try {
      const confirmed = await confirmDialog({
        title: '删除环境变量',
        message: `确定删除环境变量「${item.name}」吗？此操作将移除系统凭据管理器中的值，不可撤销。`,
        danger: true, okText: '删除',
      });
      if (!alive.current) return;
      if (!confirmed) { setPending(false); return; }
      setRemovingId(item.id);
      requestSeq.current += 1; // 作废删除前已发出的读取，成功后只使用新清单。
      const request = envVarDelete(item.id);
      const settled = request.then(() => undefined, () => undefined);
      pendingDeletes.current.add(settled);
      try {
        await request;
        if (alive.current) {
          replaceList(listRef.current.filter((variable) => variable.id !== item.id));
          toast(`已删除环境变量「${item.name}」`, 'success');
        }
      } catch (err) {
        if (alive.current) toast(String(err), 'error');
        // 删除异常也重新读取，凭据可能已移除，不能继续显示过期条目。
        if (alive.current) await refresh();
      } finally {
        pendingDeletes.current.delete(settled);
      }
    } finally {
      if (alive.current) { setPending(false); setRemovingId(null); }
    }
  };

  const dismissOnEscape = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget || event.key !== 'Escape') return;
    event.stopPropagation();
    if (busyRef.current) return;
    event.preventDefault();
    closeDialog();
  };

  return (
    <section id="panel-env" className="settings-panel env-panel" aria-labelledby="env-panel-title">
      <div className="panel-head">
        <div>
          <h2 id="env-panel-title" className="panel-title"><Icon name="terminal" />环境变量设置</h2>
          <p className="hint">值仅保存在系统凭据管理器；新开的本地终端生效；AI 只能看到变量名</p>
        </div>
        <button type="button" className="btn primary" onClick={() => openDialog(null)} disabled={busy || loading}>
          <Icon name="plus" />新增变量
        </button>
      </div>
      {loading && variables.length > 0 ? <div className="hint env-refreshing" role="status">正在刷新变量列表中…</div> : null}
      {loading && variables.length === 0 ? (
        <div className="env-empty" role="status">正在加载环境变量…</div>
      ) : loadError ? (
        <div className="env-empty env-load-error" role="alert">
          <Icon name="alert" /><p>无法读取环境变量：{loadError}</p>
          <button type="button" className="btn" onClick={() => void refresh()}>重试</button>
        </div>
      ) : variables.length === 0 ? (
        <div className="env-empty">
          <Icon name="terminal" />
          <p>暂无环境变量</p>
          <span className="hint">点击「新增变量」添加环境变量。</span>
        </div>
      ) : (
        <div className="env-list" aria-label="已保存的环境变量">
          {variables.map((item) => {
            const removing = removingId === item.id;
            return (
              <article className="card env-card" key={item.id} aria-busy={removing}>
                <div className="env-card-name">
                  <Icon name="terminal" />
                  <code title={item.name}>{item.name}</code>
                </div>
                <div className="env-card-actions">
                  <button type="button" className="btn small ghost env-value-button" onClick={() => openDialog(item)} disabled={busy || loading}>
                    <Icon name="key" />设置值 / 编辑
                  </button>
                  <button type="button" className="icon-btn danger" title={`删除环境变量 ${item.name}`} aria-label={`删除环境变量 ${item.name}`} onClick={() => void remove(item)} disabled={busy || loading}>
                    <Icon name="trash" />
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}
      {dialog ? (
        <div className="modal-mask open" onMouseDown={(event) => { if (event.target === event.currentTarget) closeDialog(); }} onKeyDown={dismissOnEscape}>
          <form className="modal env-dialog" role="dialog" aria-modal="true" aria-labelledby="env-dialog-title" onSubmit={(event) => void submit(event)}>
            <div className="modal-head">
              <h3 id="env-dialog-title">{dialog.editing ? '编辑环境变量' : '新增环境变量'}</h3>
              <button type="button" className="icon-btn" title="关闭" aria-label="关闭" onClick={closeDialog} disabled={busy}><Icon name="x" /></button>
            </div>
            <div className="modal-body">
              <div className="field">
                <label htmlFor="env-var-name">变量名<span className="req">*</span></label>
                <input id="env-var-name" name="env-name" className="input mono" autoFocus autoComplete="off" spellCheck={false} maxLength={255} disabled={busy} value={dialog.fields.name} placeholder="例如：DEEPSEEK_API_KEY" onChange={(event) => updateName(event.currentTarget.value)} />
              </div>
              <div className="field env-value-field">
                <label htmlFor="env-var-value">变量值{dialog.editing ? null : <span className="req">*</span>}</label>
                <input id="env-var-value" name="env-value" className="input mono" type="password" autoComplete="new-password" spellCheck={false} disabled={busy} value={dialog.fields.value} placeholder={dialog.editing ? '留空表示保持原值' : '输入变量值'} onChange={(event) => updateValue(event.currentTarget.value)} />
                <p className="hint env-value-hint">{dialog.editing ? '已保存的值不会显示；留空保存将保持原值。' : '保存后不再显示已保存的值。'}</p>
              </div>
              {error ? <div className="form-error" role="alert">{error}</div> : null}
            </div>
            <div className="modal-foot">
              <button type="button" className="btn" onClick={closeDialog} disabled={busy}>取消</button>
              <button type="submit" className="btn primary" disabled={busy}>{busy ? '保存中…' : '保存'}</button>
            </div>
          </form>
        </div>
      ) : null}
    </section>
  );
}
