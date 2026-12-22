/**
 * AI 申请环境变量的命令式对话框（由 ai-engine.ts 消费）。
 * 对照 .proto/workbench-ai.js；交互遵循 AiDbApproval.tsx 的全局 .modal。
 * 接口点：回调由引擎接 aiSaveEnvRequest / aiRejectEnvRequest，后端保存 keyring 后直回 pi。
 * 待填值只在本次弹窗密码输入框和临时参数：不进 React/zustand/历史/快照或存储。
 * 成功、取消、拒绝后清空；保存失败保留可重试。X/遮罩/Esc 不回执，可重开。
 */
import { icon } from '../../../icons';
import { toast } from '../../../ui';

/** 已打开的对话框（同一时刻只允许一个实例） */
let activeModal: { close: () => void } | null = null;

export function openAiEnvRequestModal(opts: {
  name: string;
  reason: string;
  onSave: (value: string) => Promise<{ ok: boolean; message?: string }>;
  onReject: () => Promise<boolean>;
}): void {
  if (activeModal) return;
  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  const root = document.createElement('div');
  root.className = 'modal';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-labelledby', 'ai-env-request-title');
  root.style.width = '500px';
  mask.appendChild(root);
  document.body.appendChild(mask);
  requestAnimationFrame(() => mask.classList.add('open'));
  let saving = false;
  let rejecting = false;
  let closed = false;
  const input = document.createElement('input');
  input.type = 'password';
  input.className = 'input mono';
  input.id = 'ai-env-request-value';
  input.autocomplete = 'off';
  input.setAttribute('autocomplete', 'off');
  input.setAttribute('aria-label', '环境变量值');
  input.placeholder = '请输入变量值（仅本次填写）';
  const clear = (): void => { input.value = ''; };
  const close = (): void => {
    if (closed || activeModal !== modal || saving) return;
    closed = true;
    activeModal = null;
    clear();
    window.removeEventListener('keydown', onKeydown);
    mask.classList.remove('open');
    setTimeout(() => mask.remove(), 160);
  };
  const modal = { close };
  activeModal = modal;
  const onKeydown = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
  };
  window.addEventListener('keydown', onKeydown);
  mask.addEventListener('mousedown', (e) => { if (e.target === mask) close(); });

  /** 只通过 DOM API 构造字段；名称/理由由模型生成，不能拼进 HTML 属性。 */
  const head = document.createElement('div');
  head.className = 'modal-head';
  const title = document.createElement('h3');
  title.id = 'ai-env-request-title';
  title.textContent = '填写环境变量';
  const closeBtn = document.createElement('button');
  closeBtn.className = 'icon-btn';
  closeBtn.type = 'button';
  closeBtn.dataset.act = 'close';
  closeBtn.title = '关闭';
  closeBtn.setAttribute('aria-label', '关闭');
  closeBtn.innerHTML = icon('x');
  head.append(title, closeBtn);

  const body = document.createElement('div');
  body.className = 'modal-body';
  const tip = document.createElement('div');
  tip.className = 'db-approval-tip';
  tip.style.alignItems = 'flex-start';
  const tipText = document.createElement('span');
  tipText.textContent = 'AI 助手申请填写环境变量，值只会保存到系统凭据库，AI 不能读取变量值。';
  tip.append(tipText);
  const grid = document.createElement('div');
  grid.className = 'server-form-grid';
  const addField = (labelText: string, control: HTMLInputElement | HTMLTextAreaElement): void => {
    const field = document.createElement('div');
    field.className = 'field';
    field.style.gridColumn = '1 / -1';
    const label = document.createElement('label');
    label.textContent = labelText;
    label.htmlFor = control.id;
    field.append(label, control);
    grid.appendChild(field);
  };
  const name = document.createElement('input');
  name.className = 'input mono';
  name.id = 'ai-env-request-name';
  name.readOnly = true;
  name.tabIndex = -1;
  name.value = opts.name;
  const reason = document.createElement('textarea');
  reason.className = 'input mono';
  reason.id = 'ai-env-request-reason';
  reason.rows = 3;
  reason.readOnly = true;
  reason.tabIndex = -1;
  reason.style.resize = 'vertical';
  reason.value = opts.reason;
  addField('变量名', name);
  addField('申请理由', reason);
  addField('变量值', input);
  const hint = document.createElement('div');
  hint.className = 'hint';
  hint.style.marginTop = '8px';
  hint.textContent = '保存成功后即提交给 AI 继续处理；AI 只能获知是否已保存。';
  body.append(tip, grid, hint);

  const foot = document.createElement('div');
  foot.className = 'modal-foot';
  const rejectBtn = document.createElement('button');
  rejectBtn.className = 'btn';
  rejectBtn.type = 'button';
  rejectBtn.dataset.act = 'reject';
  rejectBtn.textContent = '拒绝';
  const saveBtn = document.createElement('button');
  saveBtn.className = 'btn primary';
  saveBtn.type = 'submit';
  saveBtn.dataset.act = 'save';
  saveBtn.textContent = '保存';
  foot.append(rejectBtn, saveBtn);
  const form = document.createElement('form');
  form.noValidate = true;
  const setDisabled = (disabled: boolean): void => {
    for (const button of [closeBtn, rejectBtn, saveBtn]) button.disabled = disabled;
  };
  closeBtn.addEventListener('click', close);
  rejectBtn.addEventListener('click', () => {
    if (saving || rejecting || closed) return;
    rejecting = true;
    clear();
    setDisabled(true);
    void opts.onReject().then((done) => {
      rejecting = false;
      if (done) close();
      else if (!closed) setDisabled(false);
    });
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (saving || rejecting || closed) return;
    if (!input.value) {
      toast('请填写环境变量值', 'error');
      input.focus();
      return;
    }
    saving = true;
    setDisabled(true);
    void (async () => {
      // 同步从输入框读取，值不复制到闭包、状态或错误信息。
      let result: { ok: boolean; message?: string };
      try {
        result = await opts.onSave(input.value);
      } catch {
        result = { ok: false, message: '保存环境变量失败，请重试' };
      }
      clear();
      saving = false;
      if (result.ok) {
        close();
        return;
      }
      if (closed) return;
      setDisabled(false);
      toast(result.message ?? '保存环境变量失败，请重试', 'error');
      input.focus();
    })();
  });
  form.append(head, body, foot);
  root.appendChild(form);
  input.focus();
}
