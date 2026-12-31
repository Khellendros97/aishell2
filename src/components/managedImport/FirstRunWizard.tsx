/**
 * 第三方网站托管导入：首次配置向导（工作区必填 + DeepSeek API Key 可稍后配置）。
 * 对照说明：新增功能（无对应 .proto 原型文件）；视觉复用 design.css 的 modal / field / input / btn。
 * 与后端接口点：
 * - getState()（get_state）读取 settings 初始化表单；
 * - openDialog({ directory: true }) 选择工作区目录；
 * - saveSettings(settings, apiKey | null, null)（save_settings）保存，apiKey 留空传 null 表示不改已存密钥；
 * - 保存成功后派发 window 'aishell:data-changed' 并回调 onDone()。
 */
import { useEffect, useRef, useState } from 'react';
import type { Settings } from '../../types';
import { getState, openDialog, saveSettings } from '../../api';
import { Icon } from '../../shared/Icon';
import { extractErrorMessage } from './util';

export interface FirstRunWizardProps {
  workspaceConfigured: boolean;
  hasLlmApiKey: boolean;
  onDone: () => void;
  onSkip?: () => void;
}

export function FirstRunWizard({ workspaceConfigured, hasLlmApiKey, onDone, onSkip }: FirstRunWizardProps): JSX.Element {
  const loadedRef = useRef(false);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [ws, setWs] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [baseUrl, setBaseUrl] = useState('');
  const [modelId, setModelId] = useState('');
  const [wsError, setWsError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [saving, setSaving] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  // 挂载时拉取 settings 初始化目录 / API 地址 / 模型名（防重复取；失败支持重试）
  useEffect(() => {
    if (loadedRef.current) return;
    loadedRef.current = true;
    let cancelled = false;
    getState().then(
      (st) => {
        if (cancelled) return;
        setSettings(st.settings);
        setWs(st.settings.workspaceDir || '');
        setBaseUrl(st.settings.llm.baseUrl || 'https://api.deepseek.com/v1');
        setModelId(st.settings.llm.modelId || 'deepseek-flash');
        setLoadError('');
      },
      (err: unknown) => {
        if (cancelled) return;
        setLoadError(extractErrorMessage(err, '读取配置失败'));
      }
    );
    return () => {
      cancelled = true;
      loadedRef.current = false;
    };
  }, [reloadTick]);

  const handleBrowse = async (): Promise<void> => {
    if (browsing) return;
    setBrowsing(true);
    try {
      const picked = await openDialog({ directory: true });
      if (typeof picked === 'string' && picked) {
        setWs(picked);
        setWsError('');
      }
    } catch (err) {
      setSaveError(extractErrorMessage(err, '选择目录失败'));
    } finally {
      setBrowsing(false);
    }
  };

  const handleSave = async (): Promise<void> => {
    if (saving) return;
    const trimmedWs = ws.trim();
    if (!trimmedWs) {
      setWsError('请填写工作区目录');
      return;
    }
    if (!settings) {
      setLoadError('配置尚未加载完成，请稍后重试');
      return;
    }
    setWsError('');
    setSaveError('');
    setSaving(true);
    try {
      await saveSettings(
        {
          ...settings,
          workspaceDir: trimmedWs,
          llm: {
            ...settings.llm,
            baseUrl: baseUrl.trim() || settings.llm.baseUrl,
            modelId: modelId.trim() || settings.llm.modelId,
          },
        },
        apiKey.trim() || null,
        null
      );
      window.dispatchEvent(new CustomEvent('aishell:data-changed'));
      if (window.location.hash.includes('reason=missing-config')) {
        window.location.hash = '#/settings';
      }
      onDone();
    } catch (err) {
      setSaveError(extractErrorMessage(err, '保存设置失败'));
      setSaving(false);
    }
  };

  return (
    <div className="modal-mask open mi-mask" role="presentation">
      <div className="modal mi-wizard-modal" role="dialog" aria-modal="true" aria-label="初始配置向导">
        <div className="modal-head">
          <h3>初始配置（首次使用）</h3>
        </div>
        <div className="modal-body">
          <p className="mi-lead">欢迎使用 AIShell。首次使用需先配置工作区目录，也可以一并填写 AI 接口密钥。</p>

          {loadError ? (
            <div className="mi-inline-error" role="alert">
              <div className="mi-error-text">{loadError}</div>
              <button
                type="button"
                className="btn small"
                onClick={() => {
                  setSettings(null);
                  setLoadError('');
                  setReloadTick((n) => n + 1);
                }}
              >
                重新加载
              </button>
            </div>
          ) : null}

          <div className="field">
            <label>工作区目录</label>
            <div className="path-row">
              <input
                type="text"
                className={wsError ? 'input invalid' : 'input'}
                value={ws}
                placeholder="请选择或输入工作区目录"
                onChange={(e) => {
                  setWs(e.target.value);
                  if (wsError) setWsError('');
                }}
              />
              <button type="button" className="btn mi-inline-btn" onClick={() => void handleBrowse()} disabled={browsing || saving}>
                <Icon name="folderOpen" />
                <span>{browsing ? '选择中…' : '浏览…'}</span>
              </button>
            </div>
            <div className="hint">项目与全局技能将保存在此目录下</div>
            {wsError ? <div className="mi-field-error">{wsError}</div> : null}
          </div>

          <div className="field">
            <label>DeepSeek API Key</label>
            <div className="path-row">
              <input
                type={showKey ? 'text' : 'password'}
                className="input"
                value={apiKey}
                autoComplete="new-password"
                placeholder={hasLlmApiKey ? '已配置 API Key，留空表示不修改已保存 Key' : '请输入 DeepSeek API Key（可稍后设置）'}
                onChange={(e) => setApiKey(e.target.value)}
              />
              <button
                type="button"
                className="btn mi-inline-btn"
                onClick={() => setShowKey((v) => !v)}
                title={showKey ? '隐藏 API Key' : '显示 API Key'}
              >
                <Icon name={showKey ? 'eyeOff' : 'eye'} />
                <span>{showKey ? '隐藏' : '显示'}</span>
              </button>
            </div>
            <div className="hint">留空表示不修改已保存 Key</div>
            {!hasLlmApiKey ? (
              <div className="mi-soft-tip">未配置 API Key 时 AI 助手暂不可用，可点击「稍后设置」稍后在设置页配置</div>
            ) : null}
          </div>

          <details className="mi-details">
            <summary>高级设置</summary>
            <div className="mi-details-body">
              <div className="field">
                <label>API 地址</label>
                <input
                  type="text"
                  className="input"
                  value={baseUrl}
                  placeholder="https://api.deepseek.com/v1"
                  onChange={(e) => setBaseUrl(e.target.value)}
                />
              </div>
              <div className="field mi-last-field">
                <label>模型名称</label>
                <input
                  type="text"
                  className="input"
                  value={modelId}
                  placeholder="deepseek-flash"
                  onChange={(e) => setModelId(e.target.value)}
                />
              </div>
            </div>
          </details>

          {saveError ? <div className="mi-field-error mi-save-error" role="alert">{saveError}</div> : null}
        </div>
        <div className="modal-foot">
          {workspaceConfigured && onSkip ? (
            <button type="button" className="btn" onClick={onSkip} disabled={saving}>稍后设置</button>
          ) : null}
          <button type="button" className="btn primary" onClick={() => void handleSave()} disabled={saving || !settings}>
            {saving ? '正在保存…' : '保存并继续'}
          </button>
        </div>
      </div>
    </div>
  );
}
