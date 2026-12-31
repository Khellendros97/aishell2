/**
 * 第三方网站托管导入：顶层宿主（统一调度首配向导、来源确认、导入预览与非阻塞错误弹窗）。
 * 对照说明：新增功能（无对应 .proto 原型文件）；挂载于 src/App.tsx 主窗口根 fragment（与工作台 keep-alive 容器同级）。
 * 与后端接口点：
 * - managedImportFirstRunStatus()（managed_import_first_run_status）：启动与处理队列前查询首配状态；
 * - managedImportTakeIncoming()（managed_import_take_incoming）：拉取冷启动积压请求；
 * - 事件 "managed-import:incoming"（payload 为 ManagedImportIncoming）与 "managed-import:incoming-error"（string 或 {message:string}）；
 * - 队列按 nonce 用 Set 去重（超过 200 清理早期项），显式 handleNext 事件驱动推进，避免 effect 循环重查。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ManagedFirstRunStatus, ManagedImportIncoming, ManagedImportPreview } from '../../types';
import {
  managedImportConfirmSource,
  managedImportFirstRunStatus,
  managedImportTakeIncoming,
  onManagedImportIncoming,
  onManagedImportIncomingError,
} from '../../api';
import { FirstRunWizard } from './FirstRunWizard';
import { SourceConfirmModal } from './SourceConfirmModal';
import { ImportPreviewModal } from './ImportPreviewModal';
import { ErrorModal } from './ErrorModal';
import { extractErrorMessage } from './util';
import './managedImport.css';

const NONCE_SEEN_LIMIT = 200;

export function ManagedImportHost(): JSX.Element {
  const queueRef = useRef<ManagedImportIncoming[]>([]);
  const seenNoncesRef = useRef<Set<string>>(new Set());
  const sessionDismissedRef = useRef(false);

  const [wizard, setWizard] = useState<ManagedFirstRunStatus | null>(null);
  const wizardRef = useRef<ManagedFirstRunStatus | null>(null);

  const [activeItem, setActiveItem] = useState<ManagedImportIncoming | null>(null);
  const activeItemRef = useRef<ManagedImportIncoming | null>(null);

  const [preview, setPreview] = useState<ManagedImportPreview | null>(null);
  const previewRef = useRef<ManagedImportPreview | null>(null);

  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const busyNextRef = useRef(false);
  const kickAgainRef = useRef(false);

  const openWizard = useCallback((st: ManagedFirstRunStatus): void => {
    wizardRef.current = st;
    setWizard(st);
  }, []);

  const closeWizard = useCallback((): void => {
    wizardRef.current = null;
    setWizard(null);
  }, []);

  const openIncoming = useCallback((item: ManagedImportIncoming): void => {
    activeItemRef.current = item;
    setActiveItem(item);
  }, []);

  const closeIncoming = useCallback((): void => {
    activeItemRef.current = null;
    setActiveItem(null);
  }, []);

  const openPreview = useCallback((p: ManagedImportPreview): void => {
    previewRef.current = p;
    setPreview(p);
  }, []);

  const closePreview = useCallback((): void => {
    previewRef.current = null;
    setPreview(null);
  }, []);

  const enqueueItems = useCallback((items: ManagedImportIncoming[]): void => {
    const seen = seenNoncesRef.current;
    for (const item of items) {
      if (!item || typeof item.nonce !== 'string' || !item.nonce) continue;
      if (seen.has(item.nonce)) continue;
      seen.add(item.nonce);
      queueRef.current.push(item);
    }
    while (seen.size > NONCE_SEEN_LIMIT) {
      const oldest = seen.values().next();
      if (oldest.done) break;
      seen.delete(oldest.value);
    }
  }, []);

  const handleNext = useCallback((): void => {
    if (busyNextRef.current) {
      kickAgainRef.current = true;
      return;
    }
    busyNextRef.current = true;
    void (async () => {
      try {
        do {
          kickAgainRef.current = false;
          if (wizardRef.current || activeItemRef.current || previewRef.current) break;
          if (queueRef.current.length === 0) break;

          let st: ManagedFirstRunStatus | null = null;
          try {
            st = await managedImportFirstRunStatus();
          } catch {
            st = null;
          }

          if (wizardRef.current || activeItemRef.current || previewRef.current) break;
          if (queueRef.current.length === 0) break;

          if (st && st.needsWizard) {
            const canSkipWizard = sessionDismissedRef.current && st.workspaceConfigured;
            if (!canSkipWizard) {
              openWizard(st);
              break;
            }
          }

          const next = queueRef.current.shift();
          if (!next) continue;
          if (next.trusted) {
            // 已信任来源跳过来源确认弹窗，直接拉取清单进入导入预览确认
            try {
              const p = await managedImportConfirmSource(next.nonce, true);
              if (wizardRef.current || activeItemRef.current || previewRef.current) {
                queueRef.current.unshift(next);
                break;
              }
              openPreview(p);
            } catch (err) {
              setErrorMessage(extractErrorMessage(err, '拉取导入清单失败'));
            }
            continue;
          }
          openIncoming(next);
        } while (kickAgainRef.current);
      } finally {
        busyNextRef.current = false;
      }
    })();
  }, [openIncoming, openPreview, openWizard]);

  useEffect(() => {
    let disposed = false;
    let unIncoming: (() => void) | undefined;
    let unIncomingError: (() => void) | undefined;

    onManagedImportIncoming((item) => {
      if (disposed) return;
      enqueueItems([item]);
      handleNext();
    })
      .then((f) => {
        if (disposed) f();
        else unIncoming = f;
      })
      .catch(() => {});

    onManagedImportIncomingError((msg) => {
      if (disposed) return;
      setErrorMessage(msg);
    })
      .then((f) => {
        if (disposed) f();
        else unIncomingError = f;
      })
      .catch(() => {});

    void (async () => {
      try {
        const st = await managedImportFirstRunStatus();
        if (!disposed && st.needsWizard) {
          openWizard(st);
        }
      } catch {
        // 首配状态查询失败不阻塞后续流程
      }

      try {
        const pending = await managedImportTakeIncoming();
        // take_incoming 会取走并清空后端积压：即使旧 effect 已清理（如重挂载竞态），
        // 结果也必须并入共享队列 ref（按 nonce 去重），避免被丢弃而第二次拉取为空；仅触发推进受 disposed 保护。
        if (Array.isArray(pending)) {
          enqueueItems(pending);
        }
      } catch {
        // 冷启动积压拉取失败不影响事件订阅
      }

      if (!disposed) handleNext();
    })();

    return () => {
      disposed = true;
      unIncoming?.();
      unIncomingError?.();
    };
  }, [enqueueItems, handleNext, openWizard]);

  const handleWizardDone = (): void => {
    sessionDismissedRef.current = true;
    closeWizard();
    handleNext();
  };

  const handleWizardSkip = (): void => {
    sessionDismissedRef.current = true;
    closeWizard();
    handleNext();
  };

  const handleSourceCancel = (): void => {
    closeIncoming();
    handleNext();
  };

  const handleSourcePreview = (p: ManagedImportPreview): void => {
    closeIncoming();
    openPreview(p);
  };

  const handlePreviewCancel = (): void => {
    closePreview();
    handleNext();
  };

  const handleImported = (projectId: string): void => {
    closePreview();
    window.location.hash = '#/workbench?project=' + encodeURIComponent(projectId);
    handleNext();
  };

  return (
    <>
      {wizard ? (
        <FirstRunWizard
          workspaceConfigured={wizard.workspaceConfigured}
          hasLlmApiKey={wizard.hasLlmApiKey}
          onDone={handleWizardDone}
          onSkip={handleWizardSkip}
        />
      ) : activeItem ? (
        <SourceConfirmModal
          key={activeItem.nonce}
          item={activeItem}
          onCancel={handleSourceCancel}
          onPreview={handleSourcePreview}
        />
      ) : preview ? (
        <ImportPreviewModal
          key={preview.sessionId}
          preview={preview}
          onCancel={handlePreviewCancel}
          onImported={handleImported}
        />
      ) : null}

      {errorMessage !== null ? (
        <ErrorModal message={errorMessage} onClose={() => setErrorMessage(null)} />
      ) : null}
    </>
  );
}
