/**
 * 第三方网站托管导入：导入清单预览与选择弹窗。
 * 对照说明：新增功能（无对应 .proto 原型文件）。
 * 与后端接口点：
 * - managedImportApply(request)（managed_import_apply）提交用户确认的服务器与 Skill 选择；
 * - 导入成功后派发 window 'aishell:data-changed'、wbEvents.emit('project-changed')，并回调 onImported(projectId) 跳转工作台；
 * - 密码仅存本组件内存 state，弹窗卸载（导入完成/取消）即销毁，不写 localStorage。
 */
import { useState } from 'react';
import type {
  ApplyImportRequest,
  ManagedImportPreview,
  ManagedImportPreviewServer,
  ManagedImportPreviewSkill,
} from '../../types';
import { managedImportApply } from '../../api';
import { wbEvents } from '../../stores/workbench';
import { Icon } from '../../shared/Icon';
import { extractErrorMessage } from './util';

export interface ImportPreviewModalProps {
  preview: ManagedImportPreview;
  onCancel: () => void;
  onImported: (projectId: string) => void;
}

type AuthType = ManagedImportPreviewServer['authType'];

interface ServerEdit {
  include: boolean;
  name: string;
  port: string;
  username: string;
  authType: AuthType;
  keyPath: string;
  password: string;
}

function initServerEdits(servers: ManagedImportPreviewServer[]): Record<string, ServerEdit> {
  const map: Record<string, ServerEdit> = {};
  for (const s of servers) {
    map[s.externalId] = {
      include: s.status !== 'deleted_local',
      name: s.name,
      port: String(s.port),
      username: s.username,
      authType: s.authType,
      keyPath: '',
      password: '',
    };
  }
  return map;
}

function initSkillSelected(skills: ManagedImportPreviewSkill[]): Record<string, boolean> {
  const map: Record<string, boolean> = {};
  for (const sk of skills) {
    map[sk.externalId] = sk.status === 'new' || sk.status === 'update_clean';
  }
  return map;
}

function skillStatusInfo(status: ManagedImportPreviewSkill['status']): { text: string; warning: boolean } {
  switch (status) {
    case 'new':
      return { text: '新安装（项目级技能）', warning: false };
    case 'update_clean':
      return { text: '托管技能更新且本地未修改，将自动更新', warning: false };
    case 'conflict_local_modified':
      return { text: '本地已修改过此技能，勾选后将覆盖你的修改', warning: true };
    case 'conflict_existing':
      return { text: '已存在同名技能（非本次托管），勾选后将覆盖原内容', warning: true };
  }
}

export function ImportPreviewModal({ preview, onCancel, onImported }: ImportPreviewModalProps): JSX.Element {
  const [projectName, setProjectName] = useState(preview.projectName);
  const [serverEdits, setServerEdits] = useState<Record<string, ServerEdit>>(() => initServerEdits(preview.servers));
  const [skillSelected, setSkillSelected] = useState<Record<string, boolean>>(() => initSkillSelected(preview.skills));
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState('');

  const updateServer = (externalId: string, patch: Partial<ServerEdit>): void => {
    setServerEdits((cur) => {
      const prev = cur[externalId];
      if (!prev) return cur;
      return { ...cur, [externalId]: { ...prev, ...patch } };
    });
  };

  const rowErrors = (s: ManagedImportPreviewServer, ed: ServerEdit): string[] => {
    if (!ed.include) return [];
    const errs: string[] = [];
    if (!ed.username.trim()) errs.push('用户名不能为空');
    const portStr = ed.port.trim();
    const portNum = Number(portStr);
    if (!portStr || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      errs.push('端口须为 1~65535 的整数');
    }
    if (ed.authType === 'password') {
      const hasInputPassword = ed.password.length > 0 && ed.password.trim().length > 0;
      const canKeepSaved = s.hasSavedPassword && s.status === 'update';
      if (!hasInputPassword && !canKeepSaved) errs.push('请填写 SSH 密码');
    } else if (!ed.keyPath.trim()) {
      errs.push(ed.authType === 'publickey' ? '请填写密钥对目录路径' : '请填写私钥文件路径');
    }
    if (s.bastionExternalId) {
      const linked = preview.servers.find((b) => b.externalId === s.bastionExternalId);
      if (linked && !serverEdits[linked.externalId]?.include) {
        errs.push('关联堡垒机未勾选导入');
      }
    }
    return errs;
  };

  const serverErrorMap: Record<string, string[]> = {};
  for (const s of preview.servers) {
    const ed = serverEdits[s.externalId];
    serverErrorMap[s.externalId] = ed ? rowErrors(s, ed) : [];
  }
  const projectNameError = projectName.trim() ? '' : '请填写项目名称';
  const allServersValid = preview.servers.every((s) => serverErrorMap[s.externalId].length === 0);
  const valid = !projectNameError && allServersValid;

  const selectedServersCount = preview.servers.reduce((acc, s) => acc + (serverEdits[s.externalId]?.include ? 1 : 0), 0);
  const selectedSkillsCount = preview.skills.reduce((acc, sk) => acc + (skillSelected[sk.externalId] ? 1 : 0), 0);

  const handleApply = async (): Promise<void> => {
    if (!valid || applying) return;
    setApplying(true);
    setApplyError('');
    const request: ApplyImportRequest = {
      sessionId: preview.sessionId,
      projectName: projectName.trim(),
      servers: preview.servers.map((s) => {
        const ed = serverEdits[s.externalId];
        const rawPort = Number(ed.port.trim());
        const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : s.port;
        const password = ed.include && ed.password.length > 0 && ed.password.trim().length > 0 ? ed.password : null;
        return {
          externalId: s.externalId,
          include: ed.include,
          restore: s.status === 'deleted_local' ? ed.include : false,
          name: ed.name,
          host: s.host,
          username: ed.username,
          port,
          authType: ed.authType,
          keyPath: ed.keyPath,
          password,
        };
      }),
      skills: preview.skills.map((sk) => ({
        externalId: sk.externalId,
        selected: Boolean(skillSelected[sk.externalId]),
      })),
    };
    try {
      const result = await managedImportApply(request);
      window.dispatchEvent(new CustomEvent('aishell:data-changed'));
      wbEvents.emit('project-changed');
      onImported(result.projectId);
    } catch (err) {
      setApplyError(extractErrorMessage(err, '导入失败，请稍后重试'));
      setApplying(false);
    }
  };

  return (
    <div className="modal-mask open mi-mask" role="presentation">
      <div className="modal mi-preview-modal" role="dialog" aria-modal="true" aria-label="确认托管导入">
        <div className="modal-head mi-preview-head">
          <h3>确认托管导入</h3>
          <div className="mi-head-origin">
            <Icon name="globe" />
            <span className="mono mi-origin-text">{preview.origin}</span>
            {preview.isHttp ? <span className="mi-badge mi-badge-http">HTTP 明文</span> : null}
          </div>
        </div>

        <div className="modal-body mi-preview-body">
          <section className="mi-section">
            <div className="mi-section-title">项目信息</div>
            <div className="field">
              <label>项目名称</label>
              <input
                type="text"
                className={projectNameError ? 'input invalid' : 'input'}
                value={projectName}
                onChange={(e) => setProjectName(e.target.value)}
              />
              {projectNameError ? <div className="mi-field-error">{projectNameError}</div> : null}
            </div>
            <div className="mi-merge-hint">
              {preview.existingProjectId
                ? '将增量合并到已有项目（保留已有服务器与本地配置）'
                : '将创建新项目'}
            </div>
            {preview.description ? <div className="mi-project-desc">{preview.description}</div> : null}
          </section>

          <section className="mi-section">
            <div className="mi-section-title"><Icon name="server" /><span>服务器（{preview.servers.length}）</span></div>
            {preview.servers.length === 0 ? (
              <div className="mi-empty">清单中没有服务器</div>
            ) : (
              <div className="mi-server-grid">
                {preview.servers.map((s) => {
                  const ed = serverEdits[s.externalId];
                  const errs = serverErrorMap[s.externalId];
                  const isDeleted = s.status === 'deleted_local';
                  return (
                    <div key={s.externalId} className={ed.include ? 'mi-server-card' : 'mi-server-card mi-card-muted'}>
                      <div className="mi-card-top">
                        <label className="mi-check-inline">
                          <input
                            type="checkbox"
                            checked={ed.include}
                            onChange={(e) => updateServer(s.externalId, { include: e.target.checked })}
                          />
                          <span>{isDeleted ? '恢复导入' : '导入'}</span>
                        </label>
                        <div className="mi-badges">
                          {isDeleted ? <span className="mi-badge mi-badge-deleted">本地已删除</span> : null}
                          {!isDeleted && s.status === 'new' ? <span className="tag blue">新增</span> : null}
                          {!isDeleted && s.status === 'update' ? <span className="tag">更新</span> : null}
                          {s.isBastion ? <span className="mi-badge mi-badge-bastion">堡垒机</span> : null}
                          {s.tags.map((t) => (
                            <span key={t} className="tag">{t}</span>
                          ))}
                        </div>
                      </div>

                      <div className="mi-card-fields">
                        <div className="mi-field">
                          <label>名称</label>
                          <input
                            type="text"
                            className="input"
                            value={ed.name}
                            onChange={(e) => updateServer(s.externalId, { name: e.target.value })}
                          />
                        </div>
                        <div className="mi-field">
                          <label>主机 / 端口</label>
                          <div className="mi-host-port">
                            <input type="text" className="input mono" value={s.host} readOnly title="主机地址不可修改" />
                            <input
                              type="number"
                              className={ed.include && errs.some((m) => m.indexOf('端口') >= 0) ? 'input invalid' : 'input'}
                              min={1}
                              max={65535}
                              step={1}
                              value={ed.port}
                              placeholder="端口"
                              onChange={(e) => updateServer(s.externalId, { port: e.target.value })}
                            />
                          </div>
                        </div>
                        <div className="mi-field">
                          <label>用户名</label>
                          <input
                            type="text"
                            className="input"
                            value={ed.username}
                            onChange={(e) => updateServer(s.externalId, { username: e.target.value })}
                          />
                        </div>
                        <div className="mi-field">
                          <label>认证方式</label>
                          <select
                            className="select"
                            value={ed.authType}
                            onChange={(e) => updateServer(s.externalId, { authType: e.target.value as AuthType })}
                          >
                            <option value="password">密码认证</option>
                            <option value="key">私钥认证</option>
                            {s.authType === 'publickey' ? <option value="publickey">公钥认证</option> : null}
                          </select>
                        </div>
                        {ed.authType === 'password' ? (
                          <div className="mi-field mi-field-full">
                            <label>密码</label>
                            <input
                              type="password"
                              className="input"
                              autoComplete="new-password"
                              value={ed.password}
                              placeholder={s.hasSavedPassword && s.status === 'update' ? '已保存密码，留空保持不变' : '请输入 SSH 密码（必填）'}
                              onChange={(e) => updateServer(s.externalId, { password: e.target.value })}
                            />
                          </div>
                        ) : (
                          <div className="mi-field mi-field-full">
                            <label>{ed.authType === 'publickey' ? '密钥对目录' : '私钥路径'}</label>
                            <input
                              type="text"
                              className="input"
                              value={ed.keyPath}
                              placeholder={ed.authType === 'publickey' ? '密钥对目录路径（必填）' : '私钥文件路径（必填）'}
                              onChange={(e) => updateServer(s.externalId, { keyPath: e.target.value })}
                            />
                          </div>
                        )}
                      </div>

                      {s.bastionExternalId ? (
                        <div className="mi-bastion-note">{'经堡垒机：' + (s.bastionName || s.bastionExternalId)}</div>
                      ) : null}

                      {errs.length > 0 ? (
                        <div className="mi-card-errors">
                          {errs.map((msg) => (
                            <div key={msg} className="mi-field-error">{msg}</div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section className="mi-section mi-last-section">
            <div className="mi-section-title"><Icon name="package" /><span>Skill（{preview.skills.length}）</span></div>
            {preview.skills.length === 0 ? (
              <div className="mi-empty">清单中没有 Skill</div>
            ) : (
              <div className="mi-skill-list">
                {preview.skills.map((sk) => {
                  const info = skillStatusInfo(sk.status);
                  return (
                    <label key={sk.externalId} className="mi-skill-item">
                      <input
                        type="checkbox"
                        checked={Boolean(skillSelected[sk.externalId])}
                        onChange={(e) => setSkillSelected((cur) => ({ ...cur, [sk.externalId]: e.target.checked }))}
                      />
                      <div className="mi-skill-body">
                        <div className="mi-skill-title-row">
                          <span className="mi-skill-name">{sk.name}</span>
                          <span className="tag">{sk.kind === 'markdown' ? 'SKILL.md' : 'ZIP 包'}</span>
                          {sk.version ? <span className="mi-skill-version mono">{sk.version}</span> : null}
                        </div>
                        <div className={info.warning ? 'mi-skill-status mi-warn-text' : 'mi-skill-status'}>{info.text}</div>
                      </div>
                    </label>
                  );
                })}
              </div>
            )}
            <div className="mi-skill-note">
              Skill 默认安装到项目 .aishell/skills 目录并启用；其中脚本的执行仍受 AIShell 现有审批模式约束。
            </div>
          </section>
        </div>

        <div className="modal-foot mi-preview-foot">
          {applyError ? <div className="mi-footer-error" role="alert">{applyError}</div> : null}
          <div className="mi-foot-bar">
            <span className="mi-foot-counts">
              {'服务器已选 ' + selectedServersCount + '/' + preview.servers.length + ' · Skill 已选 ' + selectedSkillsCount + '/' + preview.skills.length}
            </span>
            <div className="mi-foot-btns">
              <button type="button" className="btn" onClick={onCancel} disabled={applying}>取消</button>
              <button type="button" className="btn primary" disabled={!valid || applying} onClick={() => void handleApply()}>
                {applying ? '正在导入…' : '确认导入'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
