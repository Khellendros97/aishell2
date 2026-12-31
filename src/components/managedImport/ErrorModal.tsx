/**
 * 第三方网站托管导入：非阻塞错误提示弹窗。
 * 对照说明：新增功能（无对应 .proto 原型文件）。
 * 与后端接口点：展示 "managed-import:incoming-error" 事件的中文错误文本；不阻断底层主弹窗交互。
 */
import { Icon } from '../../shared/Icon';

export interface ErrorModalProps {
  message: string;
  onClose: () => void;
}

export function ErrorModal({ message, onClose }: ErrorModalProps): JSX.Element {
  return (
    <div className="modal-mask open mi-error-mask" role="presentation">
      <div className="modal mi-error-modal" role="alertdialog" aria-modal="false" aria-label="托管导入错误提示">
        <div className="modal-head">
          <h3>托管导入提示</h3>
        </div>
        <div className="modal-body">
          <div className="mi-error-box">
            <span className="mi-error-icon"><Icon name="alert" /></span>
            <div className="mi-error-body">{message}</div>
          </div>
        </div>
        <div className="modal-foot">
          <button type="button" className="btn primary" onClick={onClose}>关闭</button>
        </div>
      </div>
    </div>
  );
}
