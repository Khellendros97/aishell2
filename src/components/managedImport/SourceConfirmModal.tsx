/**
 * 第三方网站托管导入：深链来源确认弹窗。
 * 对照说明：新增功能（无对应 .proto 原型文件）。
 * 与后端接口点：managedImportConfirmSource(item.nonce, trust)（managed_import_confirm_source）拉取导入预览。
 */
import { useState } from 'react';
import type { ManagedImportIncoming, ManagedImportPreview } from '../../types';
import { managedImportConfirmSource } from '../../api';
import { Icon } from '../../shared/Icon';
import { extractErrorMessage } from './util';

export interface SourceConfirmModalProps {
  item: ManagedImportIncoming;
  onCancel: () => void;
  onPreview: (p: ManagedImportPreview) => void;
}

export function SourceConfirmModal({ item, onCancel, onPreview }: SourceConfirmModalProps): JSX.Element {
  const [trust, setTrust] = useState(!item.isHttp);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const handleFetch = async (): Promise<void> => {
    if (loading) return;
    setLoading(true);
    setError('');
    try {
      const preview = await managedImportConfirmSource(item.nonce, trust);
      onPreview(preview);
    } catch (err) {
      setError(extractErrorMessage(err, '拉取导入清单失败'));
      setLoading(false);
    }
  };

  return (
    <div className="modal-mask open mi-mask" role="presentation">
      <div className="modal mi-source-modal" role="dialog" aria-modal="true" aria-label="来源确认">
        <div className="modal-head">
          <h3>网站托管导入确认</h3>
        </div>
        <div className="modal-body">
          <div className="field">
            <label>请求来源</label>
            <div className="mi-origin-row">
              <span className="mi-origin-icon"><Icon name="globe" /></span>
              <span className="mono mi-origin-text">{item.origin}</span>
              {item.trusted ? <span className="mi-badge mi-badge-trusted">已信任来源</span> : null}
            </div>
          </div>

          <p className="mi-desc">该网站请求将项目、服务器与技能配置托管到 AIShell</p>

          {item.isHttp ? (
            <div className="mi-http-warning" role="alert">
              高危警告：该来源使用 HTTP 明文连接，导入清单与 Skill 在传输过程中可能被窃听或篡改。请确认你完全信任此网站，否则请勿继续。
            </div>
          ) : null}

          <label className="mi-check-line">
            <input
              type="checkbox"
              checked={trust}
              disabled={loading}
              onChange={(e) => setTrust(e.target.checked)}
            />
            <span>信任此来源，下次唤起免来源确认（仍保留导入预览确认）</span>
          </label>

          {error ? (
            <div className="mi-inline-error-col" role="alert">
              <div className="mi-error-text">{error}</div>
              <div className="mi-error-sub">若票据已失效，请回到来源网站重新点击按钮</div>
            </div>
          ) : null}
        </div>
        <div className="modal-foot">
          <button type="button" className="btn" onClick={onCancel} disabled={loading}>取消</button>
          <button type="button" className="btn primary" onClick={() => void handleFetch()} disabled={loading}>
            {loading ? '正在拉取…' : '拉取清单'}
          </button>
        </div>
      </div>
    </div>
  );
}
