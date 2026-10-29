/**
 * 终端历史补全浮层（无 .proto 对照，2026-10 新增）。
 * 数据源为 Rust command_history_complete（全局 command-history.json）；每个 TermSession
 * 持有独立实例，keep-alive 标签之间不共享候选、请求序号或计时器。
 * 敏感输入在这里做第一层拦截，记录端与后端另有同规则兜底。
 */
import type { Terminal } from '@xterm/xterm';
import { commandHistoryComplete } from '../../../api';
import type { CommandHistoryEntry } from '../../../types';

const MAX_DRAFT_LENGTH = 4000;

/** 密码/密钥提示：只拦截明确提示语，避免把普通 echo password 当成密码输入。 */
export function isSensitivePromptText(text: string): boolean {
  return /(?:password|passphrase|密码|口令|pin)(?:\s+for\s+[^:]*)?\s*[:：]\s*$/i.test(text.trim());
}

/** 疑似含秘密的命令不进入历史，也不作为补全查询发送到后端。 */
export function isSensitiveCommandText(text: string): boolean {
  const s = text.trim();
  if (!s) return false;
  return [
    /(?:^|\s)(?:export\s+)?[\w-]*(?:password|passwd|passphrase|token|secret|api[_-]?key|access[_-]?key|private[_-]?key)[\w-]*\s*=\s*\S+/i,
    /(?:^|\s)--?[\w-]*(?:password|passwd|passphrase|token|secret|api[_-]?key|access[_-]?key)[\w-]*(?:\s+|=)\S+/i,
    /\b(?:mysql|mysqldump|psql|redis-cli|sshpass)\b[^\n]*\s-p(?:\s+|=)?\S+/i,
    /\bBearer\s+\S+/i,
    /:\/\/[^\s/:@]+:[^\s/:@]+@/,
    /(?:密码|口令)\s*=\s*\S+/,
  ].some((re) => re.test(s));
}

interface CompletionOptions {
  getDraft(): string;
  getPromptText(): string;
  canSuggest(): boolean;
  isEnabled(): Promise<boolean>;
  accept(command: string): void;
}

export class TerminalHistoryCompletion {
  private el: HTMLElement | null = null;
  private items: CommandHistoryEntry[] = [];
  private active = 0;
  private draft = '';
  private timer: number | null = null;
  private seq = 0;

  constructor(
    private readonly host: HTMLElement,
    private readonly term: Terminal,
    private readonly opts: CompletionOptions,
  ) {}

  isOpen(): boolean {
    return this.el?.classList.contains('open') ?? false;
  }

  /** 返回 true 表示按键已由补全层消费；Enter/方向编辑键只收起并继续交给 Shell。 */
  handleKey(e: KeyboardEvent): boolean {
    if (!this.isOpen()) return false;
    if (e.isComposing) {
      this.close();
      return false;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      this.active = (this.active + delta + this.items.length) % this.items.length;
      this.render();
      return true;
    }
    if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      this.acceptActive();
      return true;
    }
    if (e.key === 'Escape') {
      this.close();
      return true;
    }
    if (e.key === 'Enter' || e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
      this.close();
    }
    return false;
  }

  schedule(): void {
    this.close();
    const draft = this.opts.getDraft().trim();
    if (
      !draft || draft.length > MAX_DRAFT_LENGTH || /[\r\n]/.test(draft)
      || !this.opts.canSuggest() || isSensitivePromptText(this.opts.getPromptText())
      || isSensitiveCommandText(draft)
    ) return;
    this.draft = draft;
    const seq = ++this.seq;
    this.timer = window.setTimeout(() => {
      this.timer = null;
      void this.load(draft, seq);
    }, 80);
  }

  close(): void {
    this.seq++;
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
    this.items = [];
    this.active = 0;
    this.el?.classList.remove('open');
  }

  destroy(): void {
    this.close();
    this.el?.remove();
    this.el = null;
  }

  private async load(draft: string, seq: number): Promise<void> {
    try {
      const enabled = await this.opts.isEnabled();
      if (seq !== this.seq || draft !== this.opts.getDraft().trim()) return;
      if (!enabled || !this.opts.canSuggest()) {
        this.close();
        return;
      }
      const list = await commandHistoryComplete(draft, 8);
      if (seq !== this.seq || draft !== this.opts.getDraft().trim() || !this.opts.canSuggest()) return;
      this.items = list.filter((item) => item.command !== draft && !isSensitiveCommandText(item.command)).slice(0, 8);
      this.active = 0;
      if (!this.items.length) {
        this.close();
        return;
      }
      this.render();
    } catch {
      if (seq === this.seq) this.close();
    }
  }

  private acceptActive(): void {
    const item = this.items[this.active];
    if (!item) return;
    const command = item.command;
    this.close();
    this.opts.accept(command);
  }

  private ensureEl(): HTMLElement {
    if (this.el) return this.el;
    const el = document.createElement('div');
    el.className = 'term-complete';
    el.setAttribute('aria-label', '全局历史命令补全');
    this.host.appendChild(el);
    this.el = el;
    return el;
  }

  private render(): void {
    const el = this.ensureEl();
    el.replaceChildren();
    const list = document.createElement('div');
    list.className = 'term-complete-list';
    list.setAttribute('role', 'listbox');
    this.items.forEach((item, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `term-complete-item${index === this.active ? ' active' : ''}`;
      button.setAttribute('role', 'option');
      button.setAttribute('aria-selected', String(index === this.active));
      button.title = item.command;
      const command = document.createElement('span');
      command.className = 'term-complete-command';
      const matched = document.createElement('strong');
      matched.textContent = item.command.slice(0, this.draft.length);
      command.append(matched, document.createTextNode(item.command.slice(this.draft.length)));
      const meta = document.createElement('span');
      meta.className = 'term-complete-meta';
      meta.textContent = `${item.kind === 'ssh' ? 'SSH' : '本地'} · ${item.useCount} 次`;
      button.append(command, meta);
      button.onmousedown = (e) => {
        e.preventDefault();
        this.active = index;
        this.acceptActive();
      };
      list.appendChild(button);
    });
    const foot = document.createElement('div');
    foot.className = 'term-complete-foot';
    foot.textContent = '↑↓ 选择 · Tab 补全 · Esc 关闭';
    el.append(list, foot);
    el.classList.add('open');
    this.position(el);
    const active = list.children[this.active];
    if (active instanceof HTMLElement) active.scrollIntoView({ block: 'nearest' });
  }

  private position(el: HTMLElement): void {
    const screen = this.host.querySelector<HTMLElement>('.xterm-screen');
    if (!screen || !this.term.cols || !this.term.rows) {
      el.style.left = '8px';
      el.style.bottom = '8px';
      return;
    }
    const hostRect = this.host.getBoundingClientRect();
    const screenRect = screen.getBoundingClientRect();
    const cellW = screenRect.width / this.term.cols;
    const cellH = screenRect.height / this.term.rows;
    const buffer = this.term.buffer.active;
    const cursorLeft = screenRect.left - hostRect.left + buffer.cursorX * cellW;
    const cursorBottom = screenRect.top - hostRect.top + (buffer.cursorY + 1) * cellH;
    const maxLeft = Math.max(8, this.host.clientWidth - el.offsetWidth - 8);
    el.style.left = `${Math.max(8, Math.min(cursorLeft, maxLeft))}px`;
    el.style.bottom = 'auto';
    const below = cursorBottom + 4;
    const above = cursorBottom - cellH - el.offsetHeight - 4;
    el.style.top = `${below + el.offsetHeight <= this.host.clientHeight - 4 ? below : Math.max(4, above)}px`;
  }
}
