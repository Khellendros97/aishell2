/**
 * 工作台页面外壳(React 版):对照 src/pages/workbench/workbench.ts + core.ts 的标签栏。
 * 结构照 .proto/workbench.html,DOM id/class 不变(workbench.css 直接复用):
 * - activity-bar 面板按钮(explorer/servers/commands/skills)+ 浏览器入口(打开中央标签页)+
 *   底部 AI 面板开关;浏览器是主工作区标签页而非侧栏面板(用户要求窗口大),固定 id 'browser'
 *   单实例,openTab 同 id 去重激活;
 * - commands 准入在 store.setPanel(活跃标签须为终端);活跃标签变为非终端时自动切回 explorer;
 * - 侧栏/ AI 面板可拖宽(语义同旧版 bindPanelResize:指针拖拽 + 键盘方向键 + 出屏钳制,
 *   交互逻辑在 shared/panelResize.ts 共享钩子,本组件只负责钳制与落地);
 * - 标签栏:同 id 去重激活、终端同名自动编号、拖拽排序(HTML5 DnD,悬停半区显示插入位置
 *   指示线,拖到空白区移到末尾;store.moveTab 仅调序保留 Tab 引用)、终端右键菜单
 *   (添加到对话/重命名/复制 SSH 渠道/关闭);
 * - panes 常驻挂载(keep-alive),active 仅切显隐 —— 终端/SSH/AI 会话不随标签切换销毁。
 * 项目装载失败自行导航回欢迎页并 onFail();实例销毁(换项目)时关闭全部标签并复位 store。
 */
import { useState, useEffect, useRef, useSyncExternalStore } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { getState, touchProjectOpened } from '../../api';
import { navigate } from '../../router';
import { toast, promptDialog, showContextMenu, uid, type CtxMenuItems } from '../../ui';
import type { Project, ServerRef } from '../../types';
import { Topbar } from '../../components/Topbar';
import { Statusbar } from '../../components/Statusbar';
import { Icon } from '../../shared/Icon';
import { usePanelResize } from '../../shared/panelResize';
import {
  useWorkbench, wbEvents, wbHandles, type PanelKey, type Tab,
} from '../../stores/workbench';
import { isAiDetached, subscribeAiDetach } from './ai/ai-engine';
import { PANELS } from './sidebar/panels';
import { TAB_TYPES } from './tabs/registry';
import { setWorkbenchActive } from './tabs/browser-engine';
import { AiPanel } from './ai/AiPanel';
import { consumePendingHistoryTab } from './history-open';
import './workbench.css';

/** 路由参数指定打开某台服务器 SSH 终端：校验服务器仍在；同服务器已有 SSH 标签则复用激活，否则新建并激活 */
async function openServerSshTab(serverId: string): Promise<void> {
  try {
    const st = await getState();
    const srv = st.servers.find((s) => s.id === serverId);
    if (!srv) {
      toast('该服务器配置已不存在，无法直接连接', 'error');
      return;
    }
    const s = useWorkbench.getState();
    const existing = s.tabs.find(
      (t) => t.type === 'terminal' && t.data.kind === 'ssh' && t.data.serverId === serverId,
    );
    if (existing) {
      s.activateTab(existing.id);
      return;
    }
    s.openTab({
      id: 'term:' + srv.id + ':' + uid('t'),
      type: 'terminal',
      title: srv.name,
      data: { kind: 'ssh', serverId: srv.id },
    });
  } catch (err) {
    toast('打开服务器 SSH 终端失败: ' + String(err), 'error');
  }
}

/** 工作台 AI 面板的分离模式常量（模块级，避免每次渲染生成新对象触发 AiPanel 重挂） */
const HOST_DETACH = { role: 'host', host: 'workbench' } as const;

/* ---------- 标签拖拽排序（HTML5 DnD，类浏览器标签页） ----------
   dataTransfer 仅作 effectAllowed/dropEffect 载体（dragover 期间 getData 被安全策略禁读），
   拖拽中的标签 id 记在模块级 tabDragId；插入位置指示线用 DOM class 直改——拖拽 dragover
   是高频事件，不走 React 状态避免整栏重渲。落点计算见 dropIndexFor。 */
const DND_TAB_MIME = 'application/x-aishell-tab';
let tabDragId: string | null = null;
let dropIndicator: { el: HTMLElement; side: 'before' | 'after' } | null = null;

function clearDropIndicator(): void {
  if (!dropIndicator) return;
  dropIndicator.el.classList.remove('drop-before', 'drop-after');
  dropIndicator = null;
}

function setDropIndicator(el: HTMLElement, side: 'before' | 'after'): void {
  if (dropIndicator && dropIndicator.el === el && dropIndicator.side === side) return;
  clearDropIndicator();
  el.classList.add(side === 'before' ? 'drop-before' : 'drop-after');
  dropIndicator = { el, side };
}

/** 悬停半区 → 最终数组下标：左半 = 插到悬停标签之前，右半 = 之后；
 *  from 与 hover 同一标签时两侧都折算回原位（no-op）。 */
function dropIndexFor(from: number, hoverIndex: number, before: boolean): number {
  if (from < hoverIndex) return before ? hoverIndex - 1 : hoverIndex;
  return before ? hoverIndex : hoverIndex + 1;
}

/* ---------- 面板宽度钳制与应用(语义同旧版 bindPanelResize;交互在共享钩子) ---------- */
function applyPanelWidth(
  workbench: HTMLDivElement,
  handle: HTMLElement | null,
  side: 'left' | 'right',
  width: number,
  occupiedByOther: number,
): void {
  const minimum = side === 'left' ? 180 : 280;
  const maximum = side === 'left' ? 520 : 560;
  const availableMaximum = Math.max(minimum, workbench.clientWidth - occupiedByOther - 360);
  const next = Math.round(Math.max(minimum, Math.min(maximum, Math.min(width, availableMaximum))));
  workbench.style.setProperty(side === 'left' ? '--sidebar-w' : '--ai-panel-w', `${next}px`);
  handle?.setAttribute('aria-valuenow', String(next));
}

/** 终端标签重命名:promptDialog 输入新名,空串/路径分隔符由弹窗校验拦截 */
function renameTerminalTab(tab: Tab): void {
  void promptDialog({
    title: '重命名终端标签',
    label: '标签名称(会话级,仅当前窗口有效)',
    defaultValue: tab.title,
    placeholder: '例如:抓包终端',
    okText: '重命名',
  }).then((name: string | null) => {
    const trimmed = (name ?? '').trim();
    if (trimmed) useWorkbench.getState().setTabTitle(tab.id, trimmed);
  });
}

export interface WorkbenchProps {
  /** 路由当前是否停留在工作台(false = 保活隐藏) */
  active: boolean;
  /** 本实例创建时的路由目标项目参数(App 的 key 机制保证实例内稳定) */
  targetParam: string | null;
  /** 路由 &server= 参数：打开该项目后直接新建并激活指定服务器的 SSH 终端 */
  targetServerParam: string | null;
  /** 项目装载成功(登记保活 id) */
  onReady(projectId: string): void;
  /** 装载失败(已自行导航离开,App 销毁实例) */
  onFail(): void;
}

export default function Workbench({ active, targetParam, targetServerParam, onReady, onFail }: WorkbenchProps): JSX.Element {
  const panel = useWorkbench((s) => s.panel);
  const aiVisible = useWorkbench((s) => s.aiVisible);
  const sidebarCollapsed = useWorkbench((s) => s.sidebarCollapsed);
  const tabs = useWorkbench((s) => s.tabs);
  const activeId = useWorkbench((s) => s.activeId);
  const project = useWorkbench((s) => s.project);
  /* 当前项目 AI 是否已分离到独立窗口（引擎模块级状态 + ai:window-changed 广播驱动） */
  const aiDetached = useSyncExternalStore(subscribeAiDetach, () => isAiDetached(project?.id));
  const activeTab = tabs.find((t) => t.id === activeId) ?? null;

  const workbenchRef = useRef<HTMLDivElement>(null);
  const activityBarRef = useRef<HTMLDivElement>(null);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const sidebarResizerRef = useRef<HTMLDivElement>(null);
  const aiPanelRef = useRef<HTMLDivElement>(null);
  const aiResizerRef = useRef<HTMLDivElement>(null);
  /* 服务器直达打开状态：记录项目装载完成与已处理过的 server 参数，支持工作台保活复用 */
  const [loadedProjectId, setLoadedProjectId] = useState<string | null>(null);
  const handledServerRef = useRef<string | null>(null);

  usePanelResize(sidebarResizerRef, sidebarRef, 'left', (width) => {
    const workbench = workbenchRef.current;
    if (!workbench) return;
    applyPanelWidth(workbench, sidebarResizerRef.current, 'left', width,
      (activityBarRef.current?.offsetWidth ?? 0) + (aiPanelRef.current?.offsetWidth ?? 0)
        + (sidebarResizerRef.current?.offsetWidth ?? 0) + (aiResizerRef.current?.offsetWidth ?? 0));
  });
  usePanelResize(aiResizerRef, aiPanelRef, 'right', (width) => {
    const workbench = workbenchRef.current;
    if (!workbench) return;
    applyPanelWidth(workbench, aiResizerRef.current, 'right', width,
      (activityBarRef.current?.offsetWidth ?? 0) + (sidebarRef.current?.offsetWidth ?? 0)
        + (sidebarResizerRef.current?.offsetWidth ?? 0) + (aiResizerRef.current?.offsetWidth ?? 0));
  });

  /* ---------- 项目装载(异步;对照旧版 workbench.ts 装载段) ---------- */
  useEffect(() => {
    let alive = true;
    void (async () => {
      let project: Project | null = null;
      try {
        const state = await getState();
        project = state.projects.find((p) => p.id === targetParam) ?? state.projects[0] ?? null;
      } catch (err) {
        toast(`加载项目数据失败: ${String(err)}`, 'error');
      }
      if (!alive) return; // 装载期间路由已离开:实例将被销毁,迟到结果丢弃
      if (!project) {
        toast('没有可用项目,请先在欢迎页创建项目', 'error');
        navigate('#/welcome');
        onFail();
        return;
      }
      const s = useWorkbench.getState();
      s.setProject(project);
      // 记录打开（欢迎页「最近打开」MRU）：失败不影响进入工作台（如项目刚被删除等边缘态）
      void touchProjectOpened(project.id).catch(() => { /* 最近打开记录失败静默 */ });
      s.setPanel('explorer'); // 默认面板
      s.setAiVisible(true);   // AI 面板默认开(原型 #ai-panel 常驻布局)
      const openHistory = consumePendingHistoryTab();
      // 指定服务器直达时只打开目标 SSH 终端，不额外新建本地终端；普通进入仍默认打开本地终端
      if (!targetServerParam) {
        s.openTab({
          id: 'term-local',
          type: 'terminal',
          title: '本地终端',
          data: { kind: 'local', cwd: project.path },
          activate: !openHistory,
        });
      }
      if (openHistory) s.openTab({ id: 'global-history', type: 'history', title: '全局历史' });
      handledServerRef.current = targetServerParam;
      if (targetServerParam) void openServerSshTab(targetServerParam);
      setLoadedProjectId(project.id);
      onReady(project.id);
    })();
    return () => { alive = false; };
    // targetParam 经 App 的 key 机制保证实例内稳定,无需入依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* 工作台已挂载时（同项目保活复用）路由带 &server= 进入：直接打开对应 SSH 终端；
     离开工作台路由时重置已处理标记，下次点击同一台服务器也能再次触发。 */
  useEffect(() => {
    if (!active) {
      handledServerRef.current = null;
      return;
    }
    if (!loadedProjectId || !targetServerParam || handledServerRef.current === targetServerParam) return;
    // 二次兜底：store 当前项目须已切换到本实例装载的项目，杜绝旧实例残留回调写入新标签
    if (useWorkbench.getState().project?.id !== loadedProjectId) return;
    handledServerRef.current = targetServerParam;
    void openServerSshTab(targetServerParam);
  }, [active, targetServerParam, loadedProjectId]);

  /* ---------- 项目数据变更(欢迎页/设置/命令面板广播 aishell:data-changed):重同步项目 ----------
     keep-alive 下本组件常驻挂载,编辑项目路径/名称/绑定服务器后返回工作台必须用最新值:
     重拉项目 → setProject 覆盖内存单例 → 再触发 project-changed 让 explorer/服务器等面板
     重建根与刷新(对照 ServersPanel 的 setProject 语义)。已在跑会话不销毁,仅后续操作用新路径。 */
  useEffect(() => {
    const onDataChanged = (): void => {
      void (async () => {
        try {
          const state = await getState();
          const cur = useWorkbench.getState().project;
          if (!cur) return;
          const next = state.projects.find((p) => p.id === cur.id);
          if (!next) return; // 项目被删:删除动作走实例销毁路径,此处保持现状
          const changed = next.path !== cur.path
            || next.name !== cur.name
            || (next.serverIds ?? []).join() !== (cur.serverIds ?? []).join()
            || next.folder !== cur.folder;
          if (changed) {
            useWorkbench.getState().setProject(next);
            wbEvents.emit('project-changed');
          }
        } catch {
          /* getState 失败(后端未就绪)静默 */
        }
      })();
    };
    window.addEventListener('aishell:data-changed', onDataChanged);
    return () => window.removeEventListener('aishell:data-changed', onDataChanged);
  }, []);

  /* ---------- 实例销毁:关闭全部标签(触发各组件清理→term_close 等后端回收)并复位 ---------- */
  useEffect(() => () => {
    const s = useWorkbench.getState();
    s.tabs.slice().forEach((t) => s.closeTab(t.id));
    s.reset();
  }, []);

  /* ---------- 保活隐藏联动:路由离开工作台(设置/欢迎页)时工作台 display:none,
     浏览器子 webview 必须跟随隐藏,否则永远浮在主 webview 上盖住其他页面 ---------- */
  useEffect(() => {
    setWorkbenchActive(active);
  }, [active]);

  /* ---------- 正在显示 commands 时活跃标签变为非终端(或 null)→ 自动切回 explorer ---------- */
  useEffect(() => {
    const s = useWorkbench.getState();
    const activeTab = s.tabs.find((t) => t.id === s.activeId);
    if (s.panel === 'commands' && (!activeTab || activeTab.type !== 'terminal')) s.setPanel('explorer');
  }, [activeId, panel]);

  /* ---------- 菜单栏默认打开(设置-外观「菜单栏默认打开」):工作台实例挂载时应用一次 ---------- */
  useEffect(() => {
    void getState().then((st) => {
      const def = st.settings.sidebarDefault ?? 'explorer';
      const s = useWorkbench.getState();
      if (def === 'collapsed') s.setSidebarCollapsed(true);
      else if (def === 'dashboard' || def === 'servers') s.setPanel(def);
      // explorer 是 store 默认值,无需处理
    }).catch(() => { /* 无 Tauri 环境(纯浏览器冒烟)静默 */ });
  }, []);

  /* ---------- activity-bar 点击:面板切换 / 浏览器标签页入口 / AI 面板开关 / 侧栏折叠 ---------- */
  const onActivityClick = (e: ReactMouseEvent<HTMLDivElement>): void => {
    const iconEl = (e.target as HTMLElement).closest('.activity-icon');
    if (!iconEl) return;
    const p = iconEl.getAttribute('data-panel');
    const s = useWorkbench.getState();
    if (p === 'sidebar-toggle') { s.setSidebarCollapsed(!s.sidebarCollapsed); return; }
    if (p === 'ai') {
      // AI 已分离到独立窗口：面板不随 aiVisible 显隐，提示后聚焦路径由状态栏提示代替
      if (isAiDetached(s.project?.id)) { toast('AI 助手已分离到独立窗口'); return; }
      s.setAiVisible(!s.aiVisible);
      return;
    }
    if (p === 'browser') {
      // 浏览器是中央标签页(非侧栏面板):固定 id 单实例,openTab 同 id 去重激活
      s.openTab({ id: 'browser', type: 'browser', title: '浏览器' });
      return;
    }
    if (p === 'timeline') {
      // 时间线同为中央标签页:固定 id 单实例
      s.openTab({ id: 'timeline', type: 'timeline', title: '时间线' });
      return;
    }
    if (!p) return;
    // 侧栏折叠时点击任意面板图标:先展开侧栏再切换面板
    if (s.sidebarCollapsed) s.setSidebarCollapsed(false);
    if (p === s.panel) return;
    s.setPanel(p as PanelKey);
  };

  /* ---------- 终端标签右键菜单(原生右键已全局禁用;语义对照旧版 core.ts) ---------- */
  const onTabContextMenu = (e: ReactMouseEvent<HTMLDivElement>, tab: Tab): void => {
    if (tab.type !== 'terminal') return;
    e.preventDefault();
    e.stopPropagation();
    const kind = tab.data.kind === 'ssh' ? 'ssh' : 'local';
    const serverId = tab.data.serverId as string | undefined;
    const ref: ServerRef = kind === 'ssh' && serverId
      ? { serverId, name: tab.title }
      : { serverId: null, name: '本地终端' };
    const items: CtxMenuItems = [
      { label: '添加到对话', iconName: 'chatPlus', action: () => wbHandles.ai?.addServerRef?.(ref) },
      { label: '重命名', iconName: 'pencil', action: () => renameTerminalTab(tab) },
    ];
    if (kind === 'ssh') {
      items.push(
        {
          label: '复制 SSH 渠道', iconName: 'copy',
          action: () => useWorkbench.getState().openTab({
            id: `term:${serverId}:${uid('t')}`, type: 'terminal', title: tab.title, data: { kind: 'ssh', serverId },
          }),
        },
        'sep',
      );
    }
    items.push({ label: '关闭标签', iconName: 'x', action: () => useWorkbench.getState().closeTab(tab.id) });
    showContextMenu(e.clientX, e.clientY, items);
  };

  const def = PANELS[panel] ?? PANELS.explorer;
  const HeadActions = def.HeadActions;

  return (
    <>
      <Topbar activePage={null} />
      <div id="workbench-shell">
        <div id="workbench" ref={workbenchRef} aria-hidden={!active} className={sidebarCollapsed ? 'sidebar-collapsed' : ''}>
          <div id="activity-bar" ref={activityBarRef} onClick={onActivityClick}>
            <div
              className="activity-icon"
              data-panel="sidebar-toggle"
              title={sidebarCollapsed ? '展开侧栏' : '折叠侧栏'}
              aria-label={sidebarCollapsed ? '展开侧栏' : '折叠侧栏'}
            ><Icon name={sidebarCollapsed ? 'chevronRight' : 'chevronLeft'} /></div>
            <div className={`activity-icon${panel === 'dashboard' ? ' active' : ''}`} data-panel="dashboard" title="仪表盘"><Icon name="compass" /></div>
            <div className={`activity-icon${panel === 'explorer' ? ' active' : ''}`} data-panel="explorer" title="文件资源管理器"><Icon name="folder" /></div>
            <div className={`activity-icon${panel === 'servers' ? ' active' : ''}`} data-panel="servers" title="服务器列表"><Icon name="monitor" /></div>
            <div className={`activity-icon${panel === 'commands' ? ' active' : ''}`} data-panel="commands" title="命令收藏"><Icon name="star" /></div>
            <div className={`activity-icon${panel === 'skills' ? ' active' : ''}`} data-panel="skills" title="Skill"><Icon name="sparkles" /></div>
            <div className={`activity-icon${panel === 'notes' ? ' active' : ''}`} data-panel="notes" title="笔记"><Icon name="pencil" /></div>
            <div className="activity-icon" data-panel="timeline" title="项目时间线(在标签页中打开)"><Icon name="timeline" /></div>
            <div className="activity-icon" data-panel="browser" title="浏览器(在标签页中打开)"><Icon name="globe" /></div>
          </div>
        <div id="sidebar" ref={sidebarRef}>
          <div id="sidebar-head">
            <span id="sidebar-title">{def.title}</span>
            <span id="sidebar-actions">{HeadActions ? <HeadActions /> : null}</span>
          </div>
          <div id="sidebar-content">
            <div className="wbs-panel-root"><def.Panel /></div>
          </div>
        </div>
        <div id="sidebar-resizer" ref={sidebarResizerRef} className="wb-resize-handle" role="separator" aria-orientation="vertical" aria-label="调整左侧边栏宽度" tabIndex={0}></div>
        <div id="center">
          <div
            id="tab-bar"
            onDragOver={(e) => { if (tabDragId) e.preventDefault(); }}
            onDrop={(e) => {
              /* 空白区落点 = 移到末尾;子标签的 drop 已 stopPropagation 不会走到这里 */
              if (!tabDragId) return;
              e.preventDefault();
              const dragId = tabDragId;
              clearDropIndicator();
              useWorkbench.getState().moveTab(dragId, useWorkbench.getState().tabs.length - 1);
            }}
          >
            {tabs.map((t) => (
              <div
                key={t.id}
                className={`wb-tab${t.id === activeId ? ' active' : ''}`}
                draggable
                onDragStart={(e) => {
                  tabDragId = t.id;
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData(DND_TAB_MIME, t.id);
                }}
                onDragOver={(e) => {
                  if (!tabDragId || tabDragId === t.id) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  const rect = e.currentTarget.getBoundingClientRect();
                  setDropIndicator(e.currentTarget, e.clientX < rect.left + rect.width / 2 ? 'before' : 'after');
                }}
                onDrop={(e) => {
                  if (!tabDragId) return;
                  e.preventDefault();
                  e.stopPropagation();
                  const dragId = tabDragId;
                  clearDropIndicator();
                  const list = useWorkbench.getState().tabs;
                  const from = list.findIndex((x) => x.id === dragId);
                  const hover = list.findIndex((x) => x.id === t.id);
                  if (from < 0 || hover < 0) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  useWorkbench.getState().moveTab(dragId, dropIndexFor(from, hover, e.clientX < rect.left + rect.width / 2));
                }}
                onDragEnd={() => {
                  tabDragId = null;
                  clearDropIndicator();
                }}
                onClick={(e) => { if (!(e.target as HTMLElement).closest('.tab-close')) useWorkbench.getState().activateTab(t.id); }}
                onContextMenu={(e) => onTabContextMenu(e, t)}
              >
                <span className="tab-icon"><Icon name={t.icon} /></span>
                <span className="tab-title">{t.title}</span>
                <button className="tab-close" title="关闭" onClick={() => useWorkbench.getState().closeTab(t.id)}><Icon name="x" /></button>
              </div>
            ))}
          </div>
          <div id="tab-content">
            {tabs.map((t) => {
              const Comp = TAB_TYPES[t.type];
              return (
                <div key={t.id} className={`tab-pane${t.id === activeId ? ' active' : ''}`} data-tab-id={t.id}>
                  {Comp
                    ? <Comp tab={t} active={t.id === activeId} />
                    : <div style={{ padding: 24, color: 'var(--text-2)' }}>未注册的标签类型: {t.type}</div>}
                </div>
              );
            })}
          </div>
        </div>
        <div
          id="ai-resizer"
          ref={aiResizerRef}
          className={`wb-resize-handle${aiVisible && !aiDetached ? '' : ' hidden'}`}
          role="separator" aria-orientation="vertical" aria-label="调整 AI 面板宽度" tabIndex={0}
        ></div>
        {/* AI 面板须在项目装载完成后才挂载(对照旧版 workbench.ts:装载段完成后才 setAiVisible(true)→mountAiPanel):
            ai-engine 在挂载时一次性快照 useWorkbench.getState().project,渲染即挂载会早于异步装载读到 null,
            导致发送消息恒报「项目未加载」。project 门控恢复旧版时序;换项目时整树经 key 重建,AiPanel 随之重挂。
            AI 分离到独立窗口期间(aiDetached)整块隐藏,聚合后经 ai:window-changed 事件重挂还原。 */}
        <div id="ai-panel" ref={aiPanelRef} className={aiVisible && !aiDetached ? '' : 'hidden'}>
          {project && active && !aiDetached ? <AiPanel detach={HOST_DETACH} /> : null}
        </div>
        </div>
        {/* 底栏为三页共用组件(components/Statusbar):进度区/隧道角标在组件内自持,
            这里只传工作台特有的左信息区与 AI 面板开关 */}
        <Statusbar
          left={
            <>
              {project && <span className="statusbar-item" title={`当前项目：${project.name}`}><Icon name="folder" />{project.name}</span>}
              <span className="statusbar-item statusbar-active-tab" title={activeTab ? `当前标签页：${activeTab.title}` : '当前没有活跃标签页'}>
                {activeTab ? <><Icon name={activeTab.icon} />{activeTab.title}</> : '无活动标签页'}
              </span>
            </>
          }
          aiVisible={aiVisible}
          aiControls="ai-panel"
          aiDisabled={aiDetached}
          aiDisabledHint="AI 助手已分离到独立窗口"
          onToggleAi={() => useWorkbench.getState().setAiVisible(!aiVisible)}
        />
      </div>
    </>
  );
}
