/**
 * AI 助手面板引擎（React 迁移：命令式引擎 + 薄壳，由 AiPanel.tsx 挂载/清理）。
 * 对照 legacy/pages/workbench/ai.ts 逐行移植，逻辑/交互/DOM 类名/文案逐条一致
 * （.proto/workbench-ai.js 为交互规格；mock 回复换成 pi 子进程流式事件
 * ai:event:<key>，见 src/api.ts）。挂载时写 wbHandles.ai = { addSnapshot, addFileRef,
 * addServerRef, addPathRef, addBrowserRef, currentSessionId }，清理时仅回收当前面板 DOM 监听；
 * 项目上下文与 AI 事件订阅在模块级保留，切换会话/项目不停止 pi 进程。
 * 基础工具远程化：actionStart 的 args 携带 serverId 表示远程 write/edit/delete_path（guard
 * 覆盖版工具经动作桥执行，见 aishell-guard.ts）；这类动作完成后额外广播 staging-changed
 * （远程写入/删除已进会话暂存自动备份），且不发 fs:changed（后端已按 serverId 跳过）。
 * 数据库连接申请（request_db_connection）：approval 事件携带 connection 字段 → 插入审批卡片
 * （只读展示 AI 填写的连接信息）→ 点【审批】打开审批对话框（./AiDbApproval，用户只填密码 +
 * 勾查询权限）→ 通过先 saveDbConnection 落库再 aiRespondDbRequest 回执 connectionId；
 * 关闭对话框不回执，卡片可重开。
 * 环境变量申请（envRequest）：申请卡只存名称/理由；密码弹窗提交 aiSaveEnvRequest，
 * Rust 保存 keyring 成功后直回 pi；拒绝调用 aiRejectEnvRequest，关闭弹窗不回执。
 * 前端不存值、不追加含值回执；值不入卡片/历史/快照/浏览器存储。
 * 输入区引用 tag 内嵌于输入框（contenteditable）：终端快照 @term:<id>、文件引用 @文件名_起_止、
 * 服务器/本地终端引用 @remote:服务器名称 / @local、文件/目录路径引用 @file:文件名 / @path:目录名、
 * 浏览器元素引用 @browser:#id 或标签名、浏览器页面引用 @page:页面标题（多页面模型）、
 * 技能引用 @skill:名称 —— chip 可穿插在文字中，发送时按输入框内的先后顺序展开进 prompt
 * （content 字段落盘保留 token，历史消息按 token 原位还原内嵌 chip；旧会话回退为消息上方 chip 行）；
 * 输入 @ 唤起自动补全：浏览器页面 / 远程服务器 / 终端最后一条命令（本地文件/目录引用仍走
 * explorer 右键与拖入入口，不进补全）；
 * 图片附件缩略图 chip（粘贴剪贴板 / explorer/SFTP 拖入 / 右键「添加到对话」，
 * 经 ai_attach_images 物化到 <project>/.aishell/ai-images/，发送时不进 prompt 而是随
 * ai_chat 的 images 参数经 pi RPC images 字段传给多模态模型；单条 ≤9 张、单张 ≤10MB）；
 * Settings.autoSwitchAiWorkdir 开启时输入框上方 chip 行首位固定显示
 * 工作区域标签（不可移除），随激活终端自动切换并作为当前目标上下文带入。
 * 发送无独立按钮：Enter 发送（输入盒右下角小字提示），生成中 Enter 暂存插话，右下角中断按钮仅用于停止。
 * AI 回复中的链接：普通点击在内置浏览器标签页打开（活跃页面导航 + openTab('browser')），
 * Ctrl/Shift+点击仍走系统浏览器（openUrl）。
 *
 * React 差异（语义对齐 legacy，对照 stores/workbench.ts）：
 * - 旧 bus 'tab-activated' → useWorkbench.subscribe 按 activeId 变化推导（激活标签变化时
 *   以 getActiveTab(state) 回调，与 legacy 传激活 Tab 同语义），清理函数退订；
 * - 旧 bus 'staging-changed' → wbEvents.on/emit；
 * - Workbench.state.project → useWorkbench.getState().project；Workbench.ai → wbHandles.ai；
 * - openTab / activateTab / getActiveTab / getTabs → useWorkbench.getState().* 对应方法；
 * - 旧 Tab.api 字段（openTab 返回的渲染器句柄）→ tabApis 注册表（tabApis.get(tab.id)）；
 * - MutationObserver 容器移除守卫删除：React keep-alive 常驻挂载，卸载由 useEffect cleanup
 *   调 mountAiPanel 返回的清理函数完成；
 * - mountAiPanel(container, options) 返回面板控制器（cleanup + 程序化新会话发送）。
 * 瞬时错误自动重试：pi 默认对限流/过载瞬时错误自动重试，失败尝试的错误气泡会被重试
 * 恢复的流式内容取代（delta 分支复活错误 pending）；重试以「自动重试」瞬时工具行提示，
 * 回合结束仍会收到 done（ai.rs 在 delta 恢复时重置终态抑制）。停止键不等后端事件，
 * 本地立即定稿（leaveSession 同语义），任何终止事件丢失都不会卡死输入区。
 * 流式渲染性能（曾因每个 delta 全量重建聊天区导致长对话整机卡顿）：delta 事件 rAF
 *   合帧（schedulePendingRender），一帧至多增量更新一次流式气泡，历史节点不动；低频
 *   事件（工具/审批/done）走 refreshActive 增量追加新消息节点；气泡内文本段按锚点
 *   偏移缓存（segCache，段完成即命中）、段内 ``` 围栏 parts 前缀缓存（fixedParts，
 *   每帧只重渲最后一个 part）、动作卡 DOM 按 toolCallId 复用（cardEls，低频事件重建
 *   气泡时作废）。渲染产出与全量 innerHTML 版逐节点一致（同一 renderAI/renderActionCard）。
 * 思维链预览：thinking 事件只保留最近 THINK_PREVIEW_MAX 字符（第一行「深度思考 n 秒」、
 *   第二行单行尾部跟随，滚动速度 = 模型输出速度）；任何非 thinking 事件即清除，不进历史。
 *
 * 与后端的接口点（src/api.ts）：sessions_get / session_upsert / ai_chat / ai_steer /
 *   ai_cancel_steer / ai_staged_list / ai_abort /
 *   ai_kill_project / ai_set_thinking / ai_respond_approval / ai_respond_db_request /
 *   ai_save_env_request / ai_reject_env_request /
 *   ai_debug_info / set_ai_mode / get_state / save_settings / save_db_connection /
 *   ai_generate_session_title（首条消息异步标题）/ staging_list /
 *   ai_attach_images（图片附件物化）/ ai_read_image（缩略图/预览回读），事件 on_ai_event（ai:event:<key>）。
 *  AI 事件订阅按 projectId:sessionId 常驻在模块级项目上下文中：切换会话/项目只切换视图，
 *  不退订、不 abort；卸载仅回收当前面板 DOM 监听，不杀项目 pi 进程。
 *  窗口分离（ai_window.rs）采用双端订阅：分离后宿主与独立窗口的项目上下文都在线接收
 *  同一事件流（各自独立 ctx，无交接空窗，流式中的对话跨窗口无缝），宿主侧抑制系统
 *  通知与整份快照落盘（独立窗口才持有完整用户消息）；聚合前独立窗口 flush 正式消息，
 *  聚合事件带回当前会话 id，宿主再以持久化快照重对账并恢复显示。分离状态按项目 id
 *  记录在模块级 detachedProjects（ai:window-changed 驱动），isAiDetached/subscribeAiDetach
 *  供宿主 React 外部订阅显隐 AI 面板；宿主「添加到对话」经转发桩送达独立窗口。
 *  流式 pending 只活在各自 webview 内存里：独立窗口新挂载时是空的（delta/tool 在无 pending
 *  时按「回合已结束」丢弃、done 也不定稿——正在跑的回合会整个消失），故挂载后向宿主取一次
 *  快照并按事件 seq 去重回放挂载间隙的事件（见「分离窗口接管流式回合」）。
 */
import type { UnlistenFn } from '@tauri-apps/api/event';
import { openUrl } from '@tauri-apps/plugin-opener';
import MarkdownIt from 'markdown-it';
import type { AiActionRecord, AiMode, AiToolLineRecord, AppState, AttachImageItem, BrowserPageRef, BrowserRef, ChatMsg, ChatSession, FileRef, ImageRef, LlmConfig, NoteRef, PathRef, PcapRef, Project, Server, ServerRef, SkillRef, TermSnapshot } from '../../../types';
import { icon, type IconName } from '../../../icons';
import {
  aiAbort, aiAttachImages, aiCancelSteer, aiChat, aiDebugInfo, aiForwardRef, aiGenerateSessionTitle, aiLiveReply, aiLiveRequest, aiReadImage, aiRejectEnvRequest, aiRepairSession, aiSaveEnvRequest, aiRespondApproval, aiRespondAsk, aiRespondConfirm, aiRespondDbRequest, aiSetThinking, aiStagedList, aiSteer, aiWindowClose, aiWindowOpen, getState, onAiEvent, onAiForwardRef, onAiLiveReply, onAiLiveRequest, onAiSessionTitle, onAiWindowChanged, saveDbConnection, saveSettings,
  sessionArchive, sessionNote, sessionUpsert, sessionsGet, setAiMode, stagingAccept, stagingList, traceStatus,
  type AiEvent,
  type AiLiveTurnEntry,
  type AiSessionTitleEvent,
  type AiStagedItem,
} from '../../../api';
import { DND_MIME, getActiveTab, getActiveTerminalApi, tabApis, useWorkbench, wbEvents, wbHandles, type AiHandle, type Tab, type TerminalApi, type TimelineAnalysisScopeItem } from '../../../stores/workbench';
import { getBrowserPagesForMention, openInActivePage } from '../tabs/browser-engine';
import { addQuickCommandModal } from '../tabs/useTerminal';
import { hideProgress } from '../statusbar-progress';
import { clipBody, notifyAi } from '../../../shared/notify';
import { confirmDialog, copyText, showContextMenu, toast, uid } from '../../../ui';
import { openAiDbApprovalModal, type DbRequestDetail } from './AiDbApproval';
import { openAiEnvRequestModal } from './AiEnvRequest';
import { openArchiveModal } from './ArchiveModal';
import { openNote } from '../tabs/NoteTab';
import { DB_DEFAULT_PORTS, DB_KIND_LABEL } from '../db';
import { sessionSetMeta, onAiSessionMeta, type AiSessionMetaEvent } from '../../../api';
import { reconcileSessionSnapshot } from './session-sync';
import { filterReplayable, fromWirePending, maxPendingSeq, toWirePending } from './live-turn';
import { buildToolDetailItems, collectToolSummary, formatToolSummaryText } from './tool-summary';

/* ---------- 面板样式（原型 workbench-ai.js 注入的样式 + 错误气泡红边） ---------- */
const STYLE = `
#ai-session-bar {
  position: relative;
  height: 40px; flex: none; display: flex; align-items: center; gap: 6px;
  padding: 0 8px; border-bottom: 1px solid var(--border);
}
#ai-session-picker { position: relative; flex: 1; min-width: 0; }
#ai-session-select { width: 100%; height: 26px; display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 0 8px; font-size: 12px; text-align: left; }
#ai-session-select .ai-session-current { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#ai-session-select .ai-session-chevron { flex: none; }
#ai-session-menu {
  position: absolute; z-index: 20; left: 0; right: 0; top: calc(100% + 4px); max-height: 240px; overflow-y: auto;
  padding: 4px; background: var(--bg-1); border: 1px solid var(--border-strong); border-radius: 6px; box-shadow: 0 8px 24px rgba(0,0,0,.28);
}
#ai-session-menu[hidden] { display: none; }
.ai-session-option { width: 100%; min-height: 28px; display: flex; align-items: center; gap: 6px; border: 0; border-radius: 4px; padding: 4px 7px; color: var(--text-0); background: transparent; text-align: left; cursor: pointer; font-size: 12px; }
.ai-session-option:hover, .ai-session-option:focus-visible { background: var(--bg-3); outline: none; }
.ai-session-option .ai-session-title { min-width: 0; }
.ai-session-option[aria-current="true"] { background: var(--accent-dim); }
.ai-session-option .ai-session-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ai-session-option .ai-session-loading { margin-left: auto; color: var(--accent); }
.ai-session-loading .ic { width: 13px; height: 13px; animation: ai-session-spin .8s linear infinite; }
@keyframes ai-session-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .ai-session-loading .ic { animation-duration: 1.8s; } }

#ai-session-manage[aria-expanded="true"] { color: var(--accent-hover); background: var(--bg-3); }
.ai-session-pin-tag { flex: none; display: inline-flex; color: var(--accent-hover); }
.ai-session-pin-tag .ic { width: 12px; height: 12px; }
.ai-session-menu-more { width: 100%; display: flex; align-items: center; justify-content: center; gap: 5px; margin-top: 4px; padding: 6px 8px 4px; border: 0; border-top: 1px solid var(--border); background: transparent; color: var(--text-1); font-size: 11.5px; cursor: pointer; }
.ai-session-menu-more:hover { color: var(--accent-hover); background: var(--bg-3); }
.ai-session-menu-more .ic { width: 12px; height: 12px; }
#ai-session-manage-panel { position: absolute; z-index: 30; left: 8px; right: 8px; top: calc(100% + 4px); max-height: min(440px, 72vh); display: flex; flex-direction: column; background: var(--bg-1); border: 1px solid var(--border-strong); border-radius: 8px; box-shadow: 0 10px 28px rgba(0,0,0,.32); overflow: hidden; }
#ai-session-manage-panel[hidden] { display: none; }
.ai-manage-head { display: flex; align-items: center; justify-content: space-between; padding: 6px 8px 6px 12px; border-bottom: 1px solid var(--border); flex: none; }
.ai-manage-title { font-size: 12.5px; font-weight: 600; color: var(--text-0); }
.ai-manage-search-wrap { padding: 6px 10px; border-bottom: 1px solid var(--border); flex: none; }
#ai-session-manage-search { width: 100%; height: 26px; font-size: 12px; padding: 0 8px; box-sizing: border-box; }
.ai-manage-list { overflow-y: auto; padding: 4px; flex: 1; min-height: 0; }
.ai-manage-group { padding: 5px 8px 3px; font-size: 11px; color: var(--text-2); }
.ai-manage-row { display: flex; align-items: center; gap: 3px; padding: 2px 4px 2px 6px; border-radius: 5px; }
.ai-manage-row:hover { background: var(--bg-3); }
.ai-manage-row.is-active { background: var(--accent-dim); }
.ai-manage-main { flex: 1; min-width: 0; display: flex; align-items: center; gap: 6px; border: 0; background: transparent; color: var(--text-0); text-align: left; padding: 4px 2px; cursor: pointer; font-size: 12px; }
.ai-manage-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ai-manage-act { flex: none; width: 24px; height: 24px; display: inline-flex; align-items: center; justify-content: center; border: 0; border-radius: 4px; background: transparent; color: var(--text-2); cursor: pointer; padding: 0; }
.ai-manage-act:hover:not(:disabled) { background: var(--bg-1); color: var(--text-0); }
.ai-manage-act.is-pinned { color: var(--accent-hover); }
.ai-manage-act.is-pinned .ic { fill: currentColor; }
.ai-manage-act:disabled { opacity: .4; cursor: not-allowed; }
.ai-manage-act .ic { width: 13px; height: 13px; }
.ai-manage-empty { padding: 18px 10px; text-align: center; font-size: 12px; color: var(--text-2); }
.ai-session-rename-input { width: 100%; height: 24px; font-size: 12px; padding: 1px 6px; box-sizing: border-box; flex: 1; }

/* 思考强度快捷入口（输入区上方一行） */
#ai-effort-bar {
  display: flex; align-items: center; gap: 6px;
  padding: 6px 10px 0; font-size: 11px; color: var(--text-2);
}
#ai-effort-bar .ai-effort-label { display: inline-flex; align-items: center; gap: 4px; }
#ai-effort-bar .select {
  height: 22px; width: 78px; font-size: 11px; padding: 0 20px 0 6px;
  color: var(--text-0);
}
#ai-effort-bar .ai-mode-label { display: inline-flex; align-items: center; gap: 4px; }
#ai-mode-select { width: 74px; }
#ai-staging-notice {
  min-height: 30px;
  margin: 0 10px 8px;
  padding: 5px 9px;
  display: none;
  align-items: center;
  gap: 6px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-2);
  color: var(--text-1);
  font-size: 11.5px;
  cursor: pointer;
  text-align: left;
  transition: border-color .12s, background .12s, color .12s;
}
#ai-staging-notice.visible { display: flex; }
#ai-staging-notice:hover { border-color: var(--accent); background: var(--accent-dim); color: var(--text-0); }
#ai-staging-notice .ic { flex: none; color: var(--accent); }
#ai-staging-notice .ai-staging-link { margin-left: auto; color: var(--accent); }
/* 动作卡（Agent 审批卡 / YOLO 自动执行卡 / 历史只读审计卡） */
.ai-action-card {
  background: var(--bg-2); border: 1px solid var(--border); border-radius: 8px;
  padding: 8px 10px; margin: 6px 0; display: flex; flex-direction: column; gap: 5px;
}
.ai-action-card .ai-action-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  font-size: 11.5px;
}
.ai-action-card .ai-action-name { font-weight: 600; display: inline-flex; align-items: center; gap: 4px; }
.ai-action-card .ai-action-name svg { flex: none; }
.ai-action-card .ai-action-intent { font-size: 12px; color: var(--text-1); word-break: break-all; }
.ai-action-card .ai-action-cmd {
  background: var(--code-bg); border: 1px solid var(--border); border-radius: 6px;
  padding: 6px 8px; font-family: var(--font-mono); font-size: 11.5px; color: var(--green);
  white-space: pre-wrap; word-break: break-all;
}
.ai-action-card .ai-action-actions { display: flex; gap: 6px; }
.ai-action-card .ai-action-status { font-size: 11px; color: var(--text-2); display: inline-flex; align-items: center; gap: 5px; }
.ai-action-spinner {
  width: 11px; height: 11px; flex: none; border: 1.5px solid var(--border-strong);
  border-top-color: var(--accent); border-radius: 50%;
  animation: ai-action-spin .75s linear infinite;
}
@keyframes ai-action-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .ai-action-spinner { animation-duration: 1.8s; } }
.ai-action-card .ai-action-result {
  font-size: 11px; color: var(--text-2); max-height: 90px; overflow-y: auto;
  white-space: pre-wrap; word-break: break-all;
}
.ai-action-card.succeeded { border-left: 3px solid var(--green); }
.ai-action-card.failed { border-left: 3px solid var(--red); }
.ai-action-card.rejected { border-left: 3px solid var(--yellow); opacity: 0.75; }
/* 回合结束后的工具摘要：小字一行默认收起（调用了 N 个工具…），点击展开全部工具明细 */
.ai-action-group { margin: 0 0 6px; }
.ai-action-group-head {
  display: inline-flex; align-items: center; gap: 6px; max-width: 100%;
  background: transparent; border: 1px solid transparent; border-radius: 6px;
  padding: 3px 6px 3px 4px; font-size: 11px; color: var(--text-2);
  cursor: pointer; user-select: none; transition: background 0.12s, border-color 0.12s;
}
.ai-action-group-head:hover { background: var(--bg-3); border-color: var(--border); }
.ai-action-group-title { font-weight: 400; display: inline-flex; align-items: center; gap: 5px; min-width: 0; }
.ai-action-group-title svg { flex: none; width: 12px; height: 12px; opacity: 0.8; }
.ai-action-group-meta { display: inline-flex; align-items: center; gap: 6px; color: var(--text-2); font-size: 11px; }
.ai-action-group-bad { color: var(--red); }
.ai-action-group-warn { color: var(--yellow); }
.ai-action-group-body {
  display: flex; flex-direction: column; gap: 4px;
  margin: 2px 0 8px 7px; padding: 2px 0 2px 9px; border-left: 2px solid var(--border);
}
.ai-action-group.collapsed .ai-action-group-body { display: none; }
.ai-action-group-body .ai-action-card { margin: 2px 0; }
.ai-mcp-fold { margin: 4px 0; font-size: 11.5px; color: var(--text-2); }
.ai-mcp-fold summary { cursor: pointer; user-select: none; }
.ai-mcp-pre { margin: 4px 0 0; padding: 6px 8px; background: var(--code-bg); border: 1px solid var(--border); border-radius: 6px; font-family: var(--font-mono); font-size: 11px; color: var(--text-1); max-height: 240px; overflow: auto; white-space: pre-wrap; word-break: break-all; }
.ai-mcp-calls { display: flex; flex-direction: column; gap: 6px; margin: 4px 0; }
.ai-mcp-call { border: 1px solid var(--border); border-radius: 6px; padding: 6px 8px; }
.ai-mcp-call-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 11.5px; }
.ai-mcp-call-title { font-weight: 600; display: inline-flex; align-items: center; gap: 4px; min-width: 0; word-break: break-all; }
.ai-mcp-call-status { font-size: 11px; color: var(--text-2); flex: none; }
.ai-mcp-muted { font-size: 11.5px; color: var(--text-2); }
.ai-action-group-body .ai-tool-line { margin-bottom: 0; }
.ai-action-group-toggle {
  display: inline-flex; align-items: center; flex: none;
  color: var(--text-2);
}
.ai-action-group-toggle svg { width: 12px; height: 12px; }
.ai-action-card .ai-action-detail { display: flex; flex-direction: column; gap: 5px; }
/* ask 问答卡：问题正文 + 候选选项（radio）+ 自由输入框 */
.ai-ask-question { display: flex; flex-direction: column; gap: 5px; padding: 4px 0; }
.ai-ask-question + .ai-ask-question { border-top: 1px dashed var(--border); }
.ai-ask-qtext { font-size: 12px; color: var(--text-0); word-break: break-all; white-space: pre-wrap; }
.ai-ask-options { display: flex; flex-direction: column; gap: 3px; }
.ai-ask-option {
  display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--text-1);
  cursor: pointer; padding: 2px 0;
}
.ai-ask-option:hover { color: var(--text-0); }
.ai-ask-option input[type="radio"] { margin: 0; accent-color: var(--accent); }
.ai-ask-input {
  background: var(--bg-3); border: 1px solid var(--border); border-radius: 6px;
  padding: 5px 8px; font-size: 12px; color: var(--text-0); outline: none;
}
.ai-ask-input:focus { border-color: var(--accent); }
.ai-action-impact-warn { color: var(--yellow); display: inline-flex; align-items: flex-start; gap: 4px; }
.ai-action-impact-warn svg { flex: none; width: 12px; height: 12px; margin-top: 2px; }
.ai-action-impact-ok { color: var(--green); }
#ai-chat {
  flex: 1; overflow-y: auto; padding: 12px 10px;
  display: flex; flex-direction: column; gap: 10px;
}
.ai-msg { display: flex; }
.ai-msg.user { justify-content: flex-end; }
.ai-bubble {
  max-width: 88%; padding: 8px 11px; border-radius: 10px;
  font-size: 12.5px; line-height: 1.6; word-break: break-word; min-width: 0;
}
.ai-msg.user .ai-bubble { background: var(--accent-dim); border-bottom-right-radius: 3px; }
.ai-msg.ai .ai-bubble { background: var(--bg-2); border-bottom-left-radius: 3px; }
.ai-msg.ai .ai-bubble.error { border: 1px solid var(--red); }
/* 错误气泡内的报错说明：与上方已流出的正文区分（正文正常色，报错红字小字） */
.ai-msg.ai .ai-bubble.error .ai-error-note {
  color: var(--red); font-size: 11.5px; margin-top: 6px; padding-top: 6px;
  border-top: 1px dashed var(--border);
}
.ai-msg.ai .ai-bubble.error .ai-error-note:only-child { margin-top: 0; padding-top: 0; border-top: 0; font-size: 12.5px; }
.ai-text { white-space: normal; overflow-wrap: anywhere; }
/* Markdown 渲染元素（md 输出嵌在 .ai-text 内） */
.ai-text h1, .ai-text h2, .ai-text h3, .ai-text h4 {
  font-weight: 600; margin: 10px 0 6px; line-height: 1.4;
}
.ai-text h1 { font-size: 16px; }
.ai-text h2 { font-size: 14.5px; }
.ai-text h3 { font-size: 13.5px; }
.ai-text h4 { font-size: 13px; }
.ai-text p { margin: 0 0 6px; }
.ai-text p:last-child, .ai-text ul:last-child, .ai-text ol:last-child, .ai-text blockquote:last-child { margin-bottom: 0; }
/* 列表标记放入气泡内容区，避免 marker 溢出边界；嵌套列表保留层级缩进。 */
.ai-text ul, .ai-text ol { margin: 0 0 6px; padding-left: 0; list-style-position: inside; }
.ai-text li { margin: 2px 0; padding-left: 0; }
.ai-text li > ul, .ai-text li > ol { margin-top: 2px; margin-bottom: 0; padding-left: 1.25em; }
.ai-text blockquote {
  border-left: 3px solid var(--border-strong); margin: 6px 0; padding: 2px 10px;
  color: var(--text-1);
}
.ai-text hr { border: none; border-top: 1px solid var(--border); margin: 10px 0; }
.ai-text a { color: var(--link); text-decoration: underline; text-decoration-thickness: 1px; text-underline-offset: 2px; }
.ai-text :not(pre) > code { background: var(--inline-code-bg); border: 1px solid var(--border); border-radius: 3px; padding: 0 4px; font-family: var(--font-mono); font-size: 11.5px; color: var(--yellow); }
.ai-text table { border-collapse: collapse; margin: 6px 0; }
.ai-text th, .ai-text td { border: 1px solid var(--border); padding: 4px 10px; font-size: 12.5px; }
.ai-text th { background: var(--bg-3); font-weight: 600; }
.ai-text strong { font-weight: 600; }
/* 工具活动行（流式气泡内，瞬时展示） */
.ai-code-block {
  background: var(--code-bg); border: 1px solid var(--border); border-radius: 6px;
  padding: 10px 12px; margin: 6px 0; overflow-x: auto; position: relative;
}
.ai-code-block code { font-family: var(--font-mono); font-size: 12px; color: var(--text-0); white-space: pre; }
.ai-code-lang { position: absolute; top: 5px; right: 8px; font-size: 10px; color: var(--text-2); }
.ai-suggest {
  position: relative;
  display: flex; flex-direction: column; gap: 6px; margin: 6px 0;
  background: var(--bg-2); border: 1px solid var(--border); border-radius: 8px;
  padding: 8px 10px; cursor: pointer;
  transition: border-color 0.12s, background 0.12s;
}
.ai-suggest:hover { border-color: var(--border-strong); background: var(--bg-3); }
.ai-suggest.cmd { border-left: 3px solid var(--green); }
.ai-suggest.text { border-left: 3px solid var(--accent); }
.ai-suggest-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.ai-suggest-head .ai-suggest-icon { font-size: 14px; }
.ai-suggest-actions { display: flex; align-items: center; gap: 6px; }
.ai-suggest-actions .icon-btn { width: 24px; height: 24px; font-size: 13px; }
/* 命令卡片：图钉收藏按钮固定右上角（脱离操作区，hover 时显形避免遮挡粘贴按钮） */
.ai-suggest.cmd .ai-suggest-head { padding-right: 26px; }
.ai-suggest.cmd .ai-qc-fav {
  position: absolute; top: 7px; right: 8px;
  width: 22px; height: 22px; opacity: 0.35; transition: opacity 0.12s;
}
.ai-suggest.cmd:hover .ai-qc-fav { opacity: 1; }
/* 工具活动行（流式气泡内，瞬时展示） */
.ai-tool-line {
  display: flex; align-items: center; gap: 5px;
  font-size: 11px; color: var(--text-2); margin-bottom: 3px;
  font-family: var(--font-mono); word-break: break-all;
}
.ai-tool-line svg { flex: none; }
.ai-suggest-main {
  font-size: 12px;
  white-space: pre-wrap; word-break: break-all;
}
.ai-suggest.cmd .ai-suggest-main { font-family: var(--font-mono); color: var(--green); }
#ai-input-area {
  flex: none; border-top: 1px solid var(--border);
  padding: 8px; display: flex; flex-direction: column; gap: 6px;
}
/* 工作区域固定 chip 行(输入框上方):引用 tag 已内嵌输入框,图片附件 chip 也在本行;
   无任何 chip 时行高塌为 0(slot 空内容),仅余 #ai-input-area 的 6px gap */
#ai-chip-row { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
#ai-staged-row { display: flex; flex-direction: column; gap: 4px; }
#ai-staged-row:empty { display: none; }
.ai-staged-message {
  display: flex; align-items: center; gap: 7px; min-width: 0;
  padding: 6px 7px; border: 1px solid var(--accent); border-radius: 6px;
  background: var(--accent-dim); color: var(--text-0); font-size: 11.5px;
}
.ai-staged-message.cancelling { opacity: 0.55; pointer-events: none; }
.ai-staged-label { flex: none; color: var(--accent-hover); user-select: none; }
.ai-staged-text {
  flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: var(--text-1);
}
.ai-staged-cancel {
  width: 22px; height: 22px; flex: none; display: inline-flex; align-items: center; justify-content: center;
  border: 0; border-radius: 4px; background: transparent; color: var(--text-2); cursor: pointer;
}
.ai-staged-cancel:hover { background: var(--bg-3); color: var(--text-0); }
.ai-staged-cancel svg { width: 13px; height: 13px; }
#ai-workarea-slot { flex: none; display: inline-flex; }
#ai-input-row { position: relative; }
/* 输入盒:外框承担旧 textarea 的边框/背景/滚动,内部是 contenteditable + 右下角状态区 */
#ai-input-box {
  position: relative;
  display: flex; align-items: flex-start;
  min-height: 70px; /* 初始约两行 + 底部提示预留(58px 输入区 + 上下 padding) */
  max-height: 120px; overflow-y: auto;
  background: var(--bg-2); border: 1px solid var(--border); border-radius: 6px;
  color: var(--text-0); padding: 6px 8px;
  font-family: var(--font-ui); font-size: 12.5px; line-height: 1.5;
}
#ai-input-box:focus-within { border-color: var(--accent); }
#ai-input {
  flex: 1; min-width: 0; outline: none; border: 0; background: transparent;
  color: var(--text-0); font: inherit; white-space: pre-wrap; word-break: break-word;
  min-height: 58px; /* 初始约两行(2×19px 行高) + 底部 20px 提示预留 */
  padding: 0 4px 20px 0; /* 底部留白:右下角「Enter 发送」/中断按钮不压正文 */
}
#ai-input:empty::before {
  content: attr(data-placeholder); color: var(--text-2); pointer-events: none;
}
/* 右下角状态区:空闲显示「Enter 发送」小字提示,生成中切换为中断图标按钮(带背景防文字穿透) */
.ai-input-corner {
  position: absolute; right: 6px; bottom: 4px;
  display: inline-flex; align-items: center; gap: 4px;
  padding-left: 6px; background: var(--bg-2); border-radius: 4px;
}
.ai-input-hint { font-size: 10.5px; color: var(--text-2); user-select: none; padding: 0 2px; }
.ai-abort-btn {
  width: 22px; height: 22px; flex: none;
  display: inline-flex; align-items: center; justify-content: center;
  border: 1px solid var(--border-strong); border-radius: 4px;
  background: var(--bg-3); color: var(--red); cursor: pointer;
}
.ai-abort-btn:hover { border-color: var(--red); background: var(--bg-2); }
.ai-abort-btn[hidden] { display: none; }
/* 内嵌引用 chip:原子元素(contenteditable=false),✕ 移除 */
.ai-inline-chip {
  display: inline-flex; align-items: center; gap: 3px;
  padding: 0 5px; margin: 0 1px; border-radius: 4px;
  background: var(--accent-dim); border: 1px solid var(--accent);
  color: var(--accent-hover); font-size: 11.5px; cursor: pointer; user-select: none;
  max-width: 220px;
}
.ai-inline-chip .ai-chip-label {
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 180px;
}
.ai-inline-chip .ai-chip-x { flex: none; opacity: 0.6; cursor: pointer; display: inline-flex; }
.ai-inline-chip .ai-chip-x:hover { opacity: 1; }
.ai-inline-chip .ai-chip-x svg { width: 11px; height: 11px; }
/* @ 自动补全弹层:输入行上方,分组 + 项(图标 + 标签 + 右侧提示) */
.ai-mention-pop {
  position: absolute; left: 0; right: 0; bottom: calc(100% + 4px); z-index: 30;
  max-height: 264px; overflow-y: auto; padding: 4px;
  background: var(--bg-1); border: 1px solid var(--border-strong); border-radius: 6px;
  box-shadow: 0 8px 24px rgba(0,0,0,.28);
}
.ai-mention-group { font-size: 10.5px; color: var(--text-2); padding: 5px 7px 2px; }
.ai-mention-item {
  width: 100%; min-height: 28px; display: flex; align-items: center; gap: 6px;
  border: 0; border-radius: 4px; padding: 4px 7px; text-align: left; cursor: pointer;
  background: transparent; color: var(--text-0); font-size: 12px;
}
.ai-mention-item:hover, .ai-mention-item.active { background: var(--accent-dim); outline: none; }
.ai-mention-item .ic { flex: none; color: var(--text-2); }
.ai-mention-item.active .ic { color: var(--accent); }
.ai-mention-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ai-mention-hint { flex: none; max-width: 45%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 10.5px; color: var(--text-2); }
.ai-msg-chip-inline { display: inline-flex; vertical-align: baseline; }
.ai-snap-chip { cursor: pointer; user-select: none; }
.ai-snap-chip .ai-chip-x { margin-left: 5px; opacity: 0.7; cursor: pointer; }
.ai-snap-chip .ai-chip-x:hover { opacity: 1; }
/* 固定工作区域标签：随激活终端自动切换、不可移除，图标与文字对齐 */
.ai-workarea-chip {
  cursor: default; display: inline-flex; align-items: center; gap: 4px;
  border-color: var(--accent); color: var(--accent-hover);
}
.ai-workarea-chip .ic { flex: none; }
.ai-msg-chips { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 6px; }
.ai-typing { display: inline-flex; align-items: center; gap: 4px; }
.ai-typing .ai-typing-label { font-size: 11px; color: var(--text-2); margin-right: 2px; white-space: nowrap; }
.ai-typing .ai-typing-dot {
  width: 5px; height: 5px; border-radius: 50%; background: var(--text-2);
  animation: ai-blink 1.2s infinite;
}
.ai-typing .ai-typing-dot:nth-child(3) { animation-delay: 0.2s; }
.ai-typing .ai-typing-dot:nth-child(4) { animation-delay: 0.4s; }
/* 思维链临时预览：第一行秒表，第二行单行尾部跟随（滚动速度 = 模型输出速度）；
   正文/工具开始后组件整体移除 */
.ai-think { display: flex; flex-direction: column; gap: 2px; min-width: 0; margin: 2px 0 1px; }
.ai-think-label {
  display: inline-flex; align-items: center; gap: 5px;
  font-size: 11px; color: var(--text-2); white-space: nowrap;
}
.ai-think-label::before {
  content: ''; width: 6px; height: 6px; border-radius: 50%; flex: none;
  background: var(--accent); animation: ai-think-pulse 1.4s ease-in-out infinite;
}
.ai-think-line {
  overflow: hidden; white-space: nowrap; max-width: 100%;
  -webkit-mask-image: linear-gradient(90deg, transparent 0, #000 10%);
  mask-image: linear-gradient(90deg, transparent 0, #000 10%);
}
.ai-think-text {
  display: inline-block;
  font-size: 11.5px; color: var(--text-1); line-height: 1.5;
}
@keyframes ai-think-pulse {
  0%, 100% { opacity: .35; transform: scale(.8); }
  50% { opacity: 1; transform: scale(1); }
}
@keyframes ai-blink {
  0%, 60%, 100% { opacity: 0.25; transform: translateY(0); }
  30% { opacity: 1; transform: translateY(-2px); }
}
.ai-snap-command {
  background: var(--inline-code-bg); border: 1px solid var(--border); border-radius: 6px;
  padding: 7px 10px; margin-bottom: 10px; font-size: 12px; color: var(--green);
}
.ai-snap-pre {
  background: var(--code-bg); border: 1px solid var(--border); border-radius: 6px;
  padding: 12px; overflow: auto; max-height: 60vh;
  font-family: var(--font-mono); font-size: 12px; line-height: 1.6; color: var(--text-0);
  white-space: pre-wrap; word-break: break-all;
}
/* 数据库连接申请审批对话框（AiDbApproval.tsx） */
.db-approval-tip {
  display: flex; align-items: center; gap: 6px;
  margin-bottom: 12px; padding: 8px 10px;
  border: 1px solid var(--border); border-radius: 8px;
  background: var(--bg-2); color: var(--text-0); font-size: 12.5px;
}
.db-approval-tip svg { flex: none; color: var(--accent); }
.db-approval-warn {
  display: flex; align-items: flex-start; gap: 6px;
  margin-top: 10px; font-size: 11.5px; color: var(--yellow); line-height: 1.5;
}
.db-approval-warn svg { flex: none; width: 12px; height: 12px; margin-top: 2px; }
/* 图片附件：输入区 chip 缩略图（22px）与历史消息缩略图行（110px，点开大图）。
   缩略图容器固定尺寸，加载中显示浅色占位，失败红边显示文件名。 */
.ai-img-chip { display: inline-flex; align-items: center; gap: 5px; padding: 2px 7px 2px 3px; }
.ai-img-chip .ai-img-name { max-width: 130px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ai-img-chip-thumb {
  width: 22px; height: 22px; flex: none; overflow: hidden;
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: 4px; border: 1px solid var(--border); background: var(--bg-3);
  font-size: 0; color: transparent;
}
.ai-img-chip-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
.ai-msg-images { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
.ai-img-thumb {
  width: 110px; height: 110px; padding: 0; overflow: hidden; cursor: zoom-in;
  display: inline-flex; align-items: center; justify-content: center;
  border: 1px solid var(--border); border-radius: 8px; background: var(--bg-3);
  font-size: 10.5px; color: var(--text-2); text-align: center; line-height: 1.3;
  transition: border-color 0.12s;
}
.ai-img-thumb:hover { border-color: var(--accent); }
.ai-img-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
.ai-img-thumb.ai-img-error, .ai-img-chip-thumb.ai-img-error { border-color: var(--red); }
/* 图片预览对话框：等比缩放居中，超大图不撑破 modal */
.ai-img-view {
  display: flex; align-items: center; justify-content: center;
  min-height: 160px; max-height: 68vh; overflow: hidden;
  border: 1px solid var(--border); border-radius: 8px; background: var(--bg-1);
  color: var(--text-2); font-size: 12px;
}
.ai-img-view img { max-width: 100%; max-height: 68vh; object-fit: contain; display: block; }
/* 输入区拖拽图片高亮 */
#ai-input-area.ai-drag-over {
  outline: 1.5px dashed var(--accent); outline-offset: -3px;
  border-radius: 6px; background: var(--accent-dim);
}
`;

/* ---------- Markdown 渲染（AI 回复正文；html:false 转义原始 HTML 防 XSS，breaks 保留单换行） ---------- */
const md = new MarkdownIt({
  html: false,
  breaks: true,
  linkify: true,
  typographer: false,
});
// 外链：新标签打开（点击由 chat 容器委托 openUrl 走系统浏览器）
const defaultLinkOpen = md.renderer.rules.link_open ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  tokens[idx].attrSet('target', '_blank');
  tokens[idx].attrSet('rel', 'noopener');
  return defaultLinkOpen(tokens, idx, options, env, self);
};

/* ---------- 状态 ---------- */
/** 受控工具动作卡（Agent 审批 / YOLO 自动执行 / 历史只读），按 toolCallId 索引；
 *  finalize 时随 assistant 消息持久化，textLen/seq 只用于时序穿插。
 *  导出仅给 live-turn.ts 的线上形态用（type-only import，无运行时依赖）。 */
export interface ActionCard {
  toolCallId: string;
  tool: string;
  intent: string;
  summary: string;
  /** run_command 展示命令原文 */
  command?: string;
  /** run_command 整体超时秒数（未传时后端默认 10 秒） */
  timeoutSeconds?: number;
  /** 远程操作（基础工具 serverId 模式）：携带目标服务器 id；actionEnd 据此广播 staging-changed */
  serverId?: string;
  /** 审批事件携带的 requestId（批准/拒绝回执用） */
  requestId?: string;
  /** 数据库连接申请（request_db_connection）：AI 填写的连接信息，卡片只读展示、审批对话框复用 */
  dbRequest?: DbRequestDetail;
  /** 环境变量申请：仅含名称/理由，待填值永不进入卡片、历史或快照。 */
  envRequest?: { name: string; reason: string };
  /** ask 工具问答卡：问题列表（每问可有候选选项；界面自动为每问附自由输入框；multi=true 时选项为多选勾选框） */
  askRequest?: { questions: Array<{ question: string; options?: string[]; multi?: boolean }> };
  /** ask 提交后的逐问回答（picked = 点选的选项，free = 自由输入，pickedList = 多选勾选的全部选项）：卡片终态渲染时还原选中态/自定义回答 */
  askAnswers?: Array<{ picked: string; free: string; pickedList?: string[] }>;
  /** confirm 工具确认卡：单一是非问题 */
  confirmRequest?: { question: string };
  /** 智能审批自动放行：status='smart' 时展示判定理由 */
  smartReason?: string;
  /** 影响计划（自动备份开启时审批事件携带）：unbounded 卡片展示「不保证完整备份」 */
  impact?: { effect: 'none' | 'bounded' | 'unbounded'; changes: Array<{ operation: string; path: string; destination?: string | null }>; reason: string };
  status: 'approving' | 'approved' | 'rejected' | 'running' | 'succeeded' | 'failed' | 'smart';
  /** actionEnd 的截断结果 */
  result?: string;
  /** 动作开始时已生成文本长度(text 内时序锚点,渲染时把卡片穿插到该位置) */
  textLen?: number;
  /** 创建序号（同 textLen 锚点的工具行/动作卡按到达先后排序；瞬时字段，不落盘） */
  seq?: number;
  /** 第三方 MCP 展示名 */
  mcpServer?: string;
  /** mcp__ 工具短名 */
  toolShort?: string;
  /** 嵌套在 codemode 内的调用：外层 codemode toolCallId */
  parentToolCallId?: string;
  /** 脱敏后的参数 JSON 文本 */
  argsText?: string;
  /** MCP / codemode 结果正文（截断脱敏） */
  mcpResult?: string;
  /** codemode 原始 JS 源码 */
  codemodeJs?: string;
  /** codemode details.calls 摘要（内层卡兜底与耗时来源） */
  codemodeCalls?: McpCallItem[];
  /** 执行耗时毫秒 */
  durationMs?: number;
}

interface McpCallItem {
  id: string;
  name: string;
  args?: string;
  status?: string;
  durationMs?: number;
  error?: string;
}

/** 非受控工具活动行（生成中穿插展示，回合结束后随消息持久化为折叠摘要明细） */
interface ToolLine {
  /** 工具名（如 read/grep）；旧快照或线上兼容数据可能缺省，统计时从 label 首词兜底 */
  tool?: string;
  label: string;
  /** 相邻同行折叠计数（显示为 ×N） */
  count: number;
  /** 发生时 p.text 长度（穿插锚点） */
  textLen: number;
  /** 到达序号（同锚点排序用） */
  seq: number;
}

/** 生成中/错误气泡的瞬时状态（不进 ChatSession.messages，不落盘）；tools 为工具活动行（同上）。
 *  导出仅给 live-turn.ts 的线上形态用（type-only import，无运行时依赖）。 */
export interface Pending {
  phase: 'typing' | 'stream' | 'error';
  text: string;
  error?: string;
  tools: ToolLine[];
  /** 受控工具动作卡（本轮可观察审计，finalize 时随消息持久化） */
  actions: Map<string, ActionCard>;
  /** 思维链临时预览（只保留最近一段；正文/工具/回合结束事件到达后清空） */
  thinking?: { text: string; startedAt: number };
}

const ACTION_NAMES: Record<string, string> = {
  write: '写文件',
  edit: '编辑文件',
  delete_path: '删除文件',
  run_command: '执行命令',
  sftp_upload: '上传文件',
  sftp_download: '下载文件',
  staging_list: '查看暂存列表',
  staging_diff: '查看暂存 diff',
  staging_restore: '还原暂存文件',
  staging_add: '主动暂存文件',
  staging_clear: '清理无变更暂存',
  request_db_connection: '申请数据库连接',
  request_env_var: '申请环境变量',
  py: '执行 Python 脚本',
  dashboard_reload: '重载仪表盘',
  dashboard_view: '查看仪表盘',
  ask: '向用户提问',
  confirm: '请求确认',
};

/** 仅记待处理请求标识/代号，不存值；旧请求失败不碰新卡片，重连取消旧代号。 */
const envRequestGen = new Map<string, { toolCallId: string; requestId: string; gen: symbol; busy?: 'save' | 'reject' }>();
const envRequestGens = new WeakMap<ActionCard, symbol>();

/** 清理已终止申请的 requestId，并作废相关弹窗操作。 */
function envRequestFinish(key: string, card: ActionCard): void {
  card.requestId = undefined;
  envRequestGens.delete(card);
  if (envRequestGen.get(key)?.toolCallId === card.toolCallId) envRequestGen.delete(key);
}
const ACTION_STATUS: Record<ActionCard['status'], string> = {
  approving: '等待批准',
  approved: '已批准',
  smart: '已智能放行',
  running: '执行中…',
  succeeded: '成功',
  failed: '失败',
  rejected: '已拒绝',
};

/** 由 actionStart 的 args 计算动作意图（审批事件到达前占位；审批事件会覆盖）。
 *  基础工具远程化：args.serverId 存在时标注「远程/服务器」文案。 */
function argsIntent(tool: string, args: Record<string, unknown>): string {
  const server = typeof args.serverId === 'string' && args.serverId ? `（服务器 ${args.serverId}）` : '';
  const remote = args.serverId ? '远程' : '';
  switch (tool) {
    case 'write':
      return `写${remote}文件 ${String(args.path ?? '')}${server}`;
    case 'edit':
      return `编辑${remote}文件 ${String(args.path ?? '')}${server}`;
    case 'delete_path':
      return `删除${remote} ${String(args.path ?? '')}${server}`;
    case 'run_command':
      return String(args.intent ?? '');
    case 'sftp_upload': {
      const items = Array.isArray(args.items) ? args.items : [];
      if (items.length > 0) {
        const first = (items[0] ?? {}) as Record<string, unknown>;
        const overwrite = items.some((item) => (item as Record<string, unknown>)?.overwrite === true);
        return `批量上传 ${items.length} 项${first.localPath ? `（首项：${String(first.localPath)}）` : ''} 到 ${String(first.remoteDir ?? '')}${overwrite ? '（含覆盖项）' : ''}${server}`;
      }
      return `上传 ${String(args.localPath ?? '')} 到 ${String(args.remoteDir ?? '')}${args.overwrite ? '（覆盖同名）' : ''}${server}`;
    }
    case 'sftp_download': {
      const items = Array.isArray(args.items) ? args.items : [];
      if (items.length > 0) {
        const first = (items[0] ?? {}) as Record<string, unknown>;
        return `批量下载 ${items.length} 项${first.remotePath ? `（首项：${String(first.remotePath)}）` : ''} 到 ${String(first.localDir ?? '')}${server}`;
      }
      return `下载 ${String(args.remotePath ?? '')} 到 ${String(args.localDir ?? '')}${server}`;
    }
    case 'staging_list':
      return '查看当前会话文件暂存列表';
    case 'staging_diff':
      return `查看暂存条目 diff（${String(args.entryId ?? '')}）`;
    case 'staging_restore':
      return `还原暂存条目（${String(args.entryId ?? '')}）`;
    case 'staging_add':
      return `主动暂存 ${String(args.remotePath ?? '')}（服务器 ${String(args.serverId ?? '')}）`;
    case 'staging_clear':
      return '清理暂存区无变更条目';
    case 'py': {
      const p = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '';
      if (p) return `执行 Python 脚本 ${p}`;
      const code = typeof args.code === 'string' ? args.code.trim() : '';
      const lines = code ? code.split('\n').length : 0;
      return `执行内联 Python 脚本（${lines} 行）`;
    }
    case 'dashboard_reload':
      return '执行 dashboard.py 并重渲染仪表盘';
    case 'dashboard_view':
      return '查看仪表盘组件树';
    default:
      return '';
  }
}

const emptyPending = (): Pending => ({ phase: 'typing', text: '', tools: [], actions: new Map() });

/** 思维链预览只保留最近 N 个字符：长思考（数万 token）全量塞进单行 DOM/跑马灯没有意义，
 *  也避免每次 delta 重排超长文本。 */
const THINK_PREVIEW_MAX = 300;

/** 首条消息的即时临时标题：模型标题回来前也不超过 20 个用户可见字符。 */
function temporarySessionTitle(text: string, fallback: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return fallback;
  if (typeof Intl.Segmenter === 'undefined') return Array.from(normalized).slice(0, 20).join('');
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  return Array.from(segmenter.segment(normalized), ({ segment }) => segment).slice(0, 20).join('');
}

/** session_upsert 的入参快照：后续流式事件继续修改内存对象时不影响排队中的写入。 */
function cloneChatSession(s: ChatSession): ChatSession {
  return {
    id: s.id,
    title: s.title,
    autoTitleTriggered: s.autoTitleTriggered === true,
    pinned: s.pinned === true,
    messages: s.messages.map((m) => ({
      role: m.role,
      content: m.content,
      snapshots: m.snapshots.map((snap) => ({ ...snap })),
      fileRefs: m.fileRefs.map((ref) => ({ ...ref })),
      serverRefs: m.serverRefs.map((ref) => ({ ...ref })),
      pathRefs: m.pathRefs.map((ref) => ({ ...ref })),
      pcapRefs: (m.pcapRefs ?? []).map((ref) => ({ ...ref, lines: [...ref.lines] })),
      browserRefs: m.browserRefs.map((ref) => ({ ...ref })),
      browserPageRefs: (m.browserPageRefs ?? []).map((ref) => ({ ...ref })),
      skillRefs: m.skillRefs.map((ref) => ({ ...ref, scope: [...ref.scope] })),
      noteRefs: (m.noteRefs ?? []).map((ref) => ({ ...ref })),
      imageRefs: (m.imageRefs ?? []).map((ref) => ({ ...ref })),
      actions: m.actions.map((action) => ({ ...action, envRequest: undefined })),
      toolLines: (m.toolLines ?? []).map((t) => ({ ...t })),
      ts: m.ts,
    })),
  };
}

export interface AiPanelOptions {
  /** 显式 AI 上下文；工作台不传时沿用 zustand 当前项目。 */
  project?: Project;
  /** 是否接入工作台标签、暂存区和 wbHandles；欢迎页任务上下文关闭。 */
  workbenchIntegration?: boolean;
  /** 固定本地工作区域说明；设置后不跟随工作台标签切换。 */
  fixedWorkareaPath?: string;
  /** 锁定模式选择；系统任务上下文固定为工作模式。 */
  lockedMode?: AiMode;
  /** 窗口分离模式（不传 = 不渲染分离按钮，如隐藏系统任务上下文）：
   *  - host：宿主窗口面板（工作台/欢迎页），会话条显示「分离到独立窗口」按钮；
   *  - detached：分离出来的独立窗口本体，会话条显示「聚合回主窗口」按钮。 */
  detach?: AiDetachMode;
  /** 分离窗口打开时定位的会话（缺省回落到分离瞬间记录的 lastSessionByProject） */
  initialSessionId?: string;
}

/** 窗口分离模式（见 AiPanelOptions.detach） */
export type AiDetachMode = { role: 'host'; host: 'workbench' | 'welcome' } | { role: 'detached' };

export interface AiPanelController {
  cleanup(): void;
  /** 新建独立会话并发送首条纯文本消息。 */
  startConversation(prompt: string): Promise<void>;
}

interface ProjectContext {
  project: Project;
  sessions: Map<string, ChatSession>;
  pendingBy: Map<string, Pending | null>;
  /** 后端已接受、尚未投递的插话；只用于卡片展示，收到 delivered 才进正式历史。 */
  stagedBy: Map<string, AiStagedItem[]>;
  /** 已乐观上卡、仍在准备或等待后端接受的 id；后端快照到达时保留这些本地项。 */
  stagedSubmitting: Map<string, Set<string>>;
  /** 用户在后端接受前已取消的 id；提交链在写入前/接受后分别兜底取消。 */
  stagedCancelRequested: Map<string, Set<string>>;
  /** 每个会话串行准备并提交插话，UI 不等待，顺序不受异步知识库/图片读取影响。 */
  stagedSubmitQueues: Map<string, Promise<void>>;
  /** 每次后端队列事件递增；防止较旧的 list 回包覆盖较新的事件快照。 */
  stagedVersions: Map<string, number>;
  /** 本窗口显式停止的会话；与新挂载窗口「尚无 pending」区分，后者仍需接收插话后续流。 */
  stoppedSessions: Set<string>;
  /** 用户手动展开的工具调用组（key = `<sid>:<消息ts>`） */
  expandedGroups: Set<string>;
  activeSessionId: string;
  loaded: boolean;
  loading: boolean;
  loadPromise: Promise<void> | null;
  loadGeneration: number;
  /** 同一项目的每个会话只订阅一次；切换会话/项目不退订。 */
  subscriptions: Map<string, UnlistenFn>;
  subscribing: Set<string>;
  /** 按 projectId:sessionId 串行化 session_upsert，确保快照按产生顺序落盘。 */
  persistQueues: Map<string, Promise<void>>;
  /** 每个会话已处理到的最后一条事件 seq（后端注入）：分离窗口索取快照时回传，
   *  新窗口据此去重挂载间隙的事件（见「分离窗口接管流式回合」）。 */
  lastEventSeq: Map<string, number>;
}

/** 项目上下文模块级常驻：工作台 React 面板重挂时只换视图，不丢历史、pending 或事件订阅。 */
const projectContexts = new Map<string, ProjectContext>();
let viewContext: ProjectContext | null = null;
let eventContext: ProjectContext | null = null;
let project: Project | null = null;
let panelOptions: Required<Pick<AiPanelOptions, 'workbenchIntegration'>> & Omit<AiPanelOptions, 'workbenchIntegration' | 'project'> = {
  workbenchIntegration: true,
};

/* ---------- AI 窗口分离状态（模块级，本窗口的 JS 堆内） ----------
   分离状态按项目 id 记录，由后端 ai:window-changed 广播驱动（建窗/窗口销毁都会发），
   发起分离的窗口在命令成功后乐观置位（避免等事件期间面板闪烁）。宿主 React 通过
   isAiDetached + subscribeAiDetach（useSyncExternalStore）显隐 AI 面板。
   分离是双端订阅（见「窗口分离」段落），上下文不释放，宿主重挂即无缝还原。 */
const detachedProjects = new Set<string>();
const detachListeners = new Set<() => void>();
let detachListenerStarted = false;

/** 后端分离状态广播（全局单例订阅，同 session-title listener 模式） */
function ensureDetachListener(): void {
  if (detachListenerStarted) return;
  detachListenerStarted = true;
  onAiWindowChanged((ev) => markDetached(ev.projectId, ev.detached, ev.sessionId)).catch(() => {
    detachListenerStarted = false;
  });
}

function markDetached(projectId: string, detached: boolean, sessionId?: string | null): void {
  const changed = detached ? !detachedProjects.has(projectId) : detachedProjects.has(projectId);
  if (detached) detachedProjects.add(projectId);
  else detachedProjects.delete(projectId);
  if (!changed) return;
  /* 聚合时以独立窗口刚落盘的快照重对账：宿主后台上下文只收到流式事件，用户消息
     不广播，不能继续把宿主的旧 messages 当权威；同时恢复独立窗口最后停留的会话。 */
  if (!detached) {
    const ctx = projectContexts.get(projectId);
    if (ctx) {
      if (sessionId) ctx.activeSessionId = sessionId;
      const reconcile = (): Promise<void> => {
        ctx.loaded = false;
        return loadSessions(ctx, true);
      };
      if (ctx.loading && ctx.loadPromise) void ctx.loadPromise.then(reconcile);
      else void reconcile();
    }
  }
  for (const fn of [...detachListeners]) fn();
}

/** 该项目的 AI 助手是否已分离到独立窗口（null/undefined 安全） */
export function isAiDetached(projectId: string | null | undefined): boolean {
  return !!projectId && detachedProjects.has(projectId);
}

/** 分离状态变化订阅（返回反注册函数）；React useSyncExternalStore 用 */
export function subscribeAiDetach(fn: () => void): () => void {
  detachListeners.add(fn);
  return () => { detachListeners.delete(fn); };
}
/** 以下是当前视图上下文的别名，保留命令式引擎原有函数结构。 */
let sessions = new Map<string, ChatSession>();
let pendingBy = new Map<string, Pending | null>();
let stagedBy = new Map<string, AiStagedItem[]>();
let expandedGroups = new Set<string>();
const snapshots = new Map<string, TermSnapshot>(); // 快照 id -> 全文（输入区 chip + 历史消息 chip 共用）
const fileRefs = new Map<string, FileRef>(); // 文件引用 id -> 全文（编辑器选区，@文件名_起_止 标签）
const serverRefs = new Map<string, ServerRef>(); // 服务器/本地引用 key -> 引用（key = serverId ?? 'local'，@remote:名称 / @local 标签）
const pathRefs = new Map<string, PathRef>(); // 文件/目录路径引用 path -> 引用（@file:文件名 / @path:目录名 标签）
const browserRefs = new Map<string, BrowserRef>(); // 浏览器元素引用 key -> 引用（key = `${name}:${ts}`，@browser:名称 标签）
const pageRefs = new Map<string, BrowserPageRef>(); // 浏览器页面引用 id -> 引用（@page:页面标题 标签，@ 补全插入）
const skillRefs = new Map<string, SkillRef>(); // 技能引用 key -> 引用（key = `${origin}:${name}`，@skill:名称 标签）
const noteRefs = new Map<string, NoteRef>(); // 笔记引用 id -> 引用（@note:名称 标签，notes 面板「添加到对话」入口）
const pcapRefs = new Map<string, PcapRef>(); // 抓包引用 key -> 引用（key = 服务器:路径:过滤器，@pcap:文件名 标签，pcap 查看器「添加到对话」入口）
/* 图片附件拆两个 Map：
   - historyImageRefs  历史消息缩略图/预览查找（renderMessage 灌入，跨会话累积）；
   - inputImageRefs    输入区待发图片（attachImages 写入、chip ✕ 删除、clearChips/挂面板清空）。
   此前共用一个 Map：renderHistory 把历史消息 imageRefs 灌回后，发送时 imageRefs.forEach 全量
   收集会把上一会话/历史消息的图片带进新消息（发 1 张实际带 3 张、再发变 4 张）。 */
const historyImageRefs = new Map<string, ImageRef>(); // 历史消息图片 id -> 引用
const inputImageRefs = new Map<string, ImageRef>(); // 输入区待发图片 id -> 引用
/** 落盘图片回读缓存（path -> base64；null = 读取失败）。有界 FIFO，避免多图会话内存膨胀。 */
const imageCache = new Map<string, { mime: string; data: string } | null>();
const IMAGE_CACHE_MAX = 16;
/** 单条消息图片上限（DeepSeek 官方 600 张/请求 48MiB，产品侧收敛到 9 张；单张 10MB 由后端 attach 校验） */
const MAX_ATTACH_IMAGES = 9;
/** 图片扩展名粗筛（能否作为附件以粘贴/拖入与右键入口为准；实际格式由后端魔数嗅探判定） */
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp)$/i;

/** 回读落盘图片（带缓存）；失败缓存 null（文件被移动/删除的场景重试也无益）。 */
async function loadImageData(path: string): Promise<{ mime: string; data: string } | null> {
  if (imageCache.has(path)) return imageCache.get(path) ?? null;
  let out: { mime: string; data: string } | null = null;
  try {
    out = await aiReadImage(path);
  } catch {
    out = null;
  }
  imageCache.set(path, out);
  if (imageCache.size > IMAGE_CACHE_MAX) {
    const oldest = imageCache.keys().next().value;
    if (oldest !== undefined && oldest !== path) imageCache.delete(oldest);
  }
  return out;
}

/** 模型是否支持图片输入：按设置-大模型配置「输入模式」是否勾选「图片」（与后端 LlmConfig.input_modes 同源，不再按模型 id 猜测）。 */
function supportsImageInput(llm: LlmConfig): boolean {
  return Array.isArray(llm.inputModes) && llm.inputModes.includes('image');
}
/** 自动切换 AI 工作区域（Settings.autoSwitchAiWorkdir）：开启时输入区固定显示工作区域标签 */
let autoSwitchAiWorkdir = false;
/** 当前 AI 工作区域（默认本地；随激活终端/浏览器标签自动切换） */
let workareaRef: ServerRef | null = null;
/** 当前浏览器工作区域不使用服务器引用，单独记录以便发送时注入明确上下文。 */
let browserWorkarea = false;
/** 工作区域固定标签 DOM（不可移除；clearChips 清空后由 renderWorkareaChip 重建） */
let workareaChipEl: HTMLElement | null = null;
let activeSessionId = '';
let unmounted = false;
let sessionMenuOpen = false;
let sessionManageOpen = false;
/** 正在内联重命名的会话 id；非空时列表局部刷新跳过重建以免输入框被替换 */
let renamingSessionId: string | null = null;
/** 会话管理面板搜索关键字 */
let sessionManageQuery = '';
let offSessionOutside: (() => void) | null = null;
/** AI 面板根容器（Ctrl+C 键盘策略监听用，卸载时移除） */
let panelRoot: HTMLElement | null = null;
let stagingNotice: HTMLButtonElement;
let offStagingChanged: (() => void) | null = null;
/** 全局标题事件只注册一次；发送前 await，避免首条命令先于 listener 发出。 */
let sessionTitleListenerPromise: Promise<void> | null = null;
/** 会话元数据（标题/置顶）跨窗口事件只注册一次，与标题事件同一生命周期。 */
let sessionMetaListenerPromise: Promise<void> | null = null;
/** listener 早于项目/会话加载完成时暂存事件，loadSessions 合并后回放。 */
const pendingSessionTitleEvents = new Map<string, AiSessionTitleEvent[]>();
/** store activeId 变化订阅（原 bus 'tab-activated'，清理时退订） */
let offTabActivated: (() => void) | null = null;
let stagingRefreshVersion = 0;
/** 分离窗口路由定位：mountAiPanel 记下目标会话，loadSessions 完成后消费（见其尾部） */
let pendingInitialSessionId: string | null = null;
/** 分离窗口的「添加到对话」转发订阅与当前句柄（cleanup 时回收） */
let offForwardRef: (() => void) | null = null;
let mountedForwardHandle: AiHandle | null = null;

/* ---------- 流式渲染增量缓存（见文件头「流式渲染性能」说明） ---------- */
/** 已渲染历史消息节点（按消息下标缓存复用；消息只追加不插入，下标即稳定 key） */
let msgEls: HTMLElement[] = [];
/** 当前流式气泡元素（帧渲染整体替换，内部节点经缓存复用） */
let pendingEl: HTMLElement | null = null;
/** delta 合帧调度句柄（null = 无挂起帧；低频同步渲染前取消，避免旧帧覆盖新状态） */
let rafId: number | null = null;
/** 思维链预览的合帧句柄与秒表句柄（结束时立即清空） */
let thinkRafId: number | null = null;
let thinkTimerId: number | null = null;
/** 锚点段渲染缓存：段起始偏移 -> 段原文与顶级节点（段内容不变直接 append 复用，不入 DOM 解析） */
const segCache = new Map<number, { text: string; nodes: HTMLElement[] }>();
/** 活跃段内已定型 parts（``` 围栏闭合/新块开启后不再变）的渲染缓存，跨帧复用 */
let fixedParts: Array<{ kind: string; lang: string; body: string; nodes: HTMLElement[] }> = [];
/** 动作卡 DOM 缓存（toolCallId -> 元素）：delta 帧渲染间卡状态不变；低频事件重建气泡时作废 */
const cardEls = new Map<string, HTMLElement>();
/** 工具行/动作卡创建序号：同 textLen 锚点的条目按到达先后排序（模块级单调递增即可，排序都在单个 pending 内） */
let toolSeq = 0;

let chat: HTMLElement;
let sessionSelect: HTMLButtonElement;
let sessionMenu: HTMLElement;
let sessionManageBtn: HTMLButtonElement;
let sessionManagePanel: HTMLElement;
let sessionManageList: HTMLElement;
let newSessionBtn: HTMLButtonElement;
/** contenteditable 输入区（引用 tag 以原子 chip 内嵌其中，可穿插文字） */
let input: HTMLDivElement;
/** 输入盒（边框/背景/滚动容器）：工作区域 chip 槽 + contenteditable */
let inputBox: HTMLDivElement;
/** 固定工作区域 chip 槽（输入盒最前，不可编辑不可移除） */
let workareaSlot: HTMLElement;
/** 中断按钮（生成中显示于输入盒右下角；空闲隐藏——发送走 Enter，按钮位置显示「Enter 发送」小字） */
let sendBtn: HTMLButtonElement;
/** 图片附件缩略图行（引用 tag 已内嵌输入框，此行只剩图片 chip） */
let chipRow: HTMLElement;
/** 当前会话已接受、待投递的插话卡片行。 */
let stagedRow: HTMLElement;
let effortSelect: HTMLSelectElement;
let modeSelect: HTMLSelectElement;
/** 思考强度切换防抖：快速连续切换只允许一个保存流程 */
let effortSaving = false;
/** AI 模式切换防抖（YOLO 确认弹窗期间防重复触发） */
let modeSaving = false;

/* ---------- @ 自动补全（输入框内输入 @ 唤起） ---------- */

/** 补全候选项：apply 负责删除 @query 并插入对应 chip（本地文件/目录走文件对话框，异步） */
interface MentionItem {
  key: string;
  group: string;
  icon: IconName;
  label: string;
  hint?: string;
  /** 过滤关键词（与 @ 后输入的 query 做子串匹配） */
  keywords: string;
  apply(): void | Promise<void>;
}

let mentionEl: HTMLElement | null = null;
let mentionItems: MentionItem[] = [];
let mentionIndex = 0;
/** '@' 所在文本节点与偏移（应用时删除「@query」再插入 chip） */
let mentionAnchor: { node: Text; at: number } | null = null;
/** 当前补全过滤词（服务器列表异步到达后按此重渲染） */
let mentionQuery = '';
/** 服务器列表缓存（弹层打开时拉取一次，会话期间复用） */
let serversCache: Server[] | null = null;
/** 输入区最近一次光标 Range（文件对话框等异步流程失焦后恢复插入位置用） */
let savedRange: Range | null = null;
/** document selectionchange 监听（记录 savedRange；卸载时移除） */
let offSelectionChange: (() => void) | null = null;

/* UI 显示文案：内部枚举值不变（AiMode / LlmConfig.effort），仅展示层用中文 */
const MODE_LABEL: Record<AiMode, string> = { suggest: '仅建议', agent: '工作', yolo: '全自动' };
const EFFORT_LABEL: Record<LlmConfig['effort'], string> = { low: '低', high: '高', max: '最高' };

/**
 * 切换 AI 模式：YOLO 先弹危险确认（取消回退原模式）；确认后调 setAiMode 落盘
 * （Rust 同时向该项目存活 pi 进程热推 /aishell-mode），成功才更新内存项目。
 */
async function switchMode(mode: AiMode): Promise<void> {
  const ctx = viewContext;
  const targetProject = ctx?.project;
  if (modeSaving || !ctx || !targetProject) return;
  if (mode === targetProject.aiMode) {
    if (viewContext === ctx && !unmounted) modeSelect.value = targetProject.aiMode;
    return;
  }
  if (mode === 'yolo') {
    const ok = await confirmDialog({
      title: '开启全自动模式',
      message: 'AI助手会获得所有权限并自动执行操作，请勿在生产环境中开启',
      danger: true,
      okText: '仍要开启',
    });
    if (!ok) {
      if (viewContext === ctx && !unmounted) modeSelect.value = targetProject.aiMode;
      return;
    }
  }
  modeSaving = true;
  try {
    await setAiMode(targetProject.id, mode);
    /* 跨「仅建议」边界（suggest ↔ agent/yolo）时，Rust 侧会重启该项目全部 pi 进程
       （--tools 与系统提示不同，热推无法变更模型可见工具集）；生成中的回合被打断，
       这里把所有会话的流式文本定稿并中止后端，UI 即时反映新模式。 */
    const crossedSuggest = (targetProject.aiMode === 'suggest') !== (mode === 'suggest');
    targetProject.aiMode = mode;
    if (viewContext === ctx && !unmounted) modeSelect.value = mode;
    if (crossedSuggest) leaveAllSessions(ctx);
    toast(`AI 模式已切换为 ${MODE_LABEL[mode]}`, 'success');
  } catch (err) {
    if (viewContext === ctx && !unmounted) modeSelect.value = targetProject.aiMode;
    toast(`切换 AI 模式失败：${String(err)}`, 'error');
  } finally {
    modeSaving = false;
  }
}

/* ---------- 面板挂载 / 卸载 ---------- */
function getProjectContext(p: Project): ProjectContext {
  const existing = projectContexts.get(p.id);
  if (existing) {
    existing.project = p;
    return existing;
  }
  const created: ProjectContext = {
    project: p,
    sessions: new Map(),
    pendingBy: new Map(),
    stagedBy: new Map(),
    stagedSubmitting: new Map(),
    stagedCancelRequested: new Map(),
    stagedSubmitQueues: new Map(),
    stagedVersions: new Map(),
    stoppedSessions: new Set(),
    expandedGroups: new Set(),
    activeSessionId: '',
    loaded: false,
    loading: false,
    loadPromise: null,
    loadGeneration: 0,
    subscriptions: new Map(),
    subscribing: new Set(),
    persistQueues: new Map(),
    lastEventSeq: new Map(),
  };
  projectContexts.set(p.id, created);
  return created;
}

function bindViewContext(ctx: ProjectContext): void {
  viewContext = ctx;
  project = ctx.project;
  sessions = ctx.sessions;
  pendingBy = ctx.pendingBy;
  stagedBy = ctx.stagedBy;
  expandedGroups = ctx.expandedGroups;
  activeSessionId = ctx.activeSessionId;
}

function saveViewContext(): void {
  if (viewContext) viewContext.activeSessionId = activeSessionId;
}

export function mountAiPanel(container: HTMLElement, options: AiPanelOptions = {}): AiPanelController {
  const nextProject = options.project ?? useWorkbench.getState().project;
  if (!nextProject) {
    toast('项目未加载', 'error');
    return {
      cleanup: () => { /* 项目尚未加载，不创建引擎状态 */ },
      startConversation: async () => { throw new Error('项目未加载'); },
    };
  }
  const ctx = getProjectContext(nextProject);
  bindViewContext(ctx);
  panelOptions = {
    workbenchIntegration: options.workbenchIntegration !== false,
    fixedWorkareaPath: options.fixedWorkareaPath,
    lockedMode: options.lockedMode,
    detach: options.detach,
  };
  unmounted = false;
  ensureDetachListener();

  /* 输入引用属于当前面板，跨项目不串入下一个输入框；会话/流式状态属于项目上下文，
     面板重挂或切项目时保留并继续接收事件。 */
  snapshots.clear();
  fileRefs.clear();
  serverRefs.clear();
  pathRefs.clear();
  pcapRefs.clear();
  browserRefs.clear();
  pageRefs.clear();
  skillRefs.clear();
  noteRefs.clear();
  inputImageRefs.clear(); // 输入区待发图片随面板重挂清空（历史消息图片在 historyImageRefs，不受影响）
  serversCache = null;
  savedRange = null;
  autoSwitchAiWorkdir = false;
  workareaRef = null;
  browserWorkarea = false;
  workareaChipEl = null;
  activeSessionId = ctx.activeSessionId;
  /* 分离窗口路由定位：显式 initialSessionId（hash 注入）优先；上下文已有活跃会话
     （普通重挂/聚合还原）不覆盖；未加载完时记入 pendingInitialSessionId，
     待 loadSessions 完成后消费（见其尾部） */
  {
    const wanted = options.initialSessionId ?? null;
    pendingInitialSessionId = null;
    if (wanted && wanted !== ctx.activeSessionId) {
      if (ctx.loaded && ctx.sessions.has(wanted)) {
        ctx.activeSessionId = wanted;
        activeSessionId = wanted;
      } else if (!ctx.loaded) {
        pendingInitialSessionId = wanted;
      }
    }
  }

  if (!document.getElementById('aishell-ai-panel-style')) {
    const style = document.createElement('style');
    style.id = 'aishell-ai-panel-style';
    style.textContent = STYLE;
    document.head.appendChild(style);
  }

  const detachRole = panelOptions.detach?.role;
  const detachBtnHtml = panelOptions.detach
    ? `<button id="ai-detach" class="icon-btn" type="button" title="${detachRole === 'detached' ? '聚合回主窗口' : '分离到独立窗口'}" aria-label="${detachRole === 'detached' ? '聚合回主窗口' : '分离到独立窗口'}">${icon(detachRole === 'detached' ? 'combine' : 'popout')}</button>`
    : '';

  container.innerHTML = `
    <div id="ai-session-bar">
      <button id="ai-session-manage" class="icon-btn" type="button" title="会话管理（置顶/重命名/归档）" aria-label="会话管理" aria-expanded="false">${icon('list')}</button>
      <div id="ai-session-picker">
        <button id="ai-session-select" class="select" type="button" aria-haspopup="listbox" aria-expanded="false" title="切换会话">
          <span class="ai-session-current">加载会话中…</span>${icon('chevronDown')}
        </button>
        <div id="ai-session-menu" role="listbox" aria-label="AI 会话列表" hidden></div>
      </div>
      <button id="ai-new-session" class="icon-btn" type="button" title="新建会话">${icon('plus')}</button>${detachBtnHtml}
      <div id="ai-session-manage-panel" role="dialog" aria-label="会话管理" hidden>
        <div class="ai-manage-head">
          <span class="ai-manage-title">会话管理</span>
          <button id="ai-session-manage-close" class="icon-btn" type="button" title="关闭会话管理" aria-label="关闭会话管理">${icon('x')}</button>
        </div>
        <div class="ai-manage-search-wrap">
          <input id="ai-session-manage-search" class="input" type="text" placeholder="搜索会话名称…" spellcheck="false" autocomplete="off" />
        </div>
        <div id="ai-session-manage-list" class="ai-manage-list"></div>
      </div>
    </div>
    <div id="ai-chat"></div>
    <button id="ai-staging-notice" type="button">
      ${icon('diff')} <span data-ai-staging-text>已暂存 0 个文件修改，点击查看</span><span class="ai-staging-link">${icon('chevronRight')}</span>
    </button>
    <div id="ai-input-area">
      <div id="ai-effort-bar">
        <span class="ai-mode-label">${icon('bot')} AI 模式</span>
        <select id="ai-mode-select" class="select" title="AI 执行模式（按项目持久化）">
          <option value="suggest">仅建议</option>
          <option value="agent">工作</option>
          <option value="yolo">全自动</option>
        </select>
        <span class="ai-effort-label">${icon('zap')} 思考强度</span>
        <select id="ai-effort-select" class="select" title="思考强度（立即生效）">
          <option value="low">低</option>
          <option value="high">高</option>
          <option value="max">最高</option>
        </select>
      </div>
      <div id="ai-chip-row"><span id="ai-workarea-slot"></span></div>
      <div id="ai-staged-row" aria-live="polite"></div>
      <div id="ai-input-row">
        <div id="ai-input-box">
          <div id="ai-input" contenteditable="true" role="textbox" aria-multiline="true" aria-label="AI 对话输入框"
            data-placeholder="向 AI 提问，Shift+Enter 换行；输入 @ 引用终端/文件/服务器/浏览器；可粘贴或拖入图片"></div>
          <span class="ai-input-corner">
            <span class="ai-input-hint">Enter 发送</span>
            <button class="ai-abort-btn" type="button" tabindex="-1" title="停止生成" hidden>${icon('square')}</button>
          </span>
        </div>
      </div>
    </div>`;

  const el = (id: string) => container.querySelector<HTMLElement>(`#ai-${id}`)!;
  chat = el('chat');
  sessionSelect = el('session-select') as HTMLButtonElement;
  sessionMenu = el('session-menu');
  sessionManageBtn = el('session-manage') as HTMLButtonElement;
  sessionManagePanel = el('session-manage-panel');
  sessionManageList = el('session-manage-list');
  sessionManageOpen = false;
  renamingSessionId = null;
  sessionManageQuery = '';
  newSessionBtn = el('new-session') as HTMLButtonElement;
  input = el('input') as HTMLDivElement;
  inputBox = el('input-box') as HTMLDivElement;
  workareaSlot = el('workarea-slot');
  sendBtn = container.querySelector<HTMLButtonElement>('.ai-abort-btn')!;
  chipRow = el('chip-row');
  stagedRow = el('staged-row');
  effortSelect = el('effort-select') as HTMLSelectElement;
  modeSelect = el('mode-select') as HTMLSelectElement;
  stagingNotice = el('staging-notice') as HTMLButtonElement;
  modeSelect.value = panelOptions.lockedMode ?? project?.aiMode ?? 'suggest';
  if (panelOptions.lockedMode) {
    modeSelect.disabled = true;
    modeSelect.title = '系统任务上下文固定为工作模式';
  }

  const mountedHandle = createAiHandle();
  if (panelOptions.workbenchIntegration) wbHandles.ai = mountedHandle;
  /* 分离窗口的「添加到对话」转发接收（host 不订阅；cleanup 退订） */
  mountedForwardHandle = mountedHandle;
  if (panelOptions.detach?.role === 'detached') void ensureForwardRefListener();
  /* 流式回合交接：宿主应答独立窗口的快照请求（模块级常驻，面板卸载后宿主 ctx 仍在收流） */
  ensureLiveRequestListener();

  /* 自动切换 AI 工作区域：激活终端标签（含新开终端）时跟随切换。
     legacy 由 bus 'tab-activated' 广播（activeId 变化时发激活 Tab），
     这里订阅 store 状态按 activeId 变化推导，语义一致；AI 面板页级常驻（每页只挂一次），
     unmounted 守卫 + container.isConnected 守卫兜底 */
  if (panelOptions.workbenchIntegration) {
    offTabActivated = useWorkbench.subscribe((s, prev) => {
      if (s.activeId === prev.activeId) return;
      if (unmounted || !container.isConnected) return;
      if (autoSwitchAiWorkdir) updateWorkareaFromTab(getActiveTab(s));
    });

    offStagingChanged = wbEvents.on('staging-changed', () => {
      if (!unmounted && container.isConnected) void refreshStagingNotice();
    });
  }
  /* 标题事件是全局单例订阅；先启动注册，send 首条消息时再 await 同一个 Promise。 */
  void ensureSessionTitleListener().catch(() => { /* 发送流程仍可继续，标题命令失败不阻塞 ai_chat */ });
  void ensureSessionMetaListener().catch(() => { /* 订阅失败不影响本窗口内修改 */ });

  // pi 运行时诊断输出到控制台（F12 可查），便于排查安装版「pi 运行时不存在」
  void aiDebugInfo().then((info) => console.log('[AI] pi 运行时诊断:\n' + info));

  bindEvents();
  renderStagedCards();
  /* 分离/聚合按钮（panelOptions.detach 为空 = 不渲染，见会话条模板） */
  container.querySelector<HTMLButtonElement>('#ai-detach')?.addEventListener('click', () => {
    void (panelOptions.detach?.role === 'detached' ? attachAiWindow() : detachAiWindow());
  });
  panelRoot = container;
  container.addEventListener('keydown', onPanelKeydown, true);
  container.addEventListener('mousedown', onMiddleMouseDown);
  /* 分离窗口：会话与订阅就绪后向宿主索取「正在生成的回合」快照（挂载即接管，见 hydrateLiveTurns） */
  void loadSessions().then(() => {
    if (panelOptions.detach?.role === 'detached') void hydrateLiveTurns(ctx);
  });
  void loadEffort();
  if (panelOptions.workbenchIntegration) void refreshStagingNotice();
  else stagingNotice.hidden = true;
  return {
    cleanup: () => cleanup(mountedHandle),
    startConversation: (prompt: string) => startConversation(ctx, prompt),
  };
}

function ensureSessionTitleListener(): Promise<void> {
  if (!sessionTitleListenerPromise) {
    sessionTitleListenerPromise = onAiSessionTitle((ev) => handleSessionTitleEvent(ev)).then(() => undefined).catch((err) => {
      sessionTitleListenerPromise = null;
      console.error('[AI] 标题事件订阅失败:', err);
      throw err;
    });
  }
  return sessionTitleListenerPromise;
}

function handleSessionTitleEvent(ev: AiSessionTitleEvent): void {
  const title = ev.title.trim();
  if (!title) return;
  const key = `${ev.projectId}:${ev.sessionId}`;
  const ctx = projectContexts.get(ev.projectId);
  const s = ctx?.sessions.get(ev.sessionId);
  if (!ctx || !s) {
    const queued = pendingSessionTitleEvents.get(key) ?? [];
    queued.push({ ...ev, title });
    pendingSessionTitleEvents.set(key, queued);
    return;
  }
  applySessionTitleEvent(ctx, ev);
}

function applySessionTitleEvent(ctx: ProjectContext, ev: AiSessionTitleEvent): void {
  const s = ctx.sessions.get(ev.sessionId);
  if (!s || !ev.title.trim()) return;
  s.title = ev.title.trim().slice(0, 40);
  void persistSession(s, ctx);
  if (viewContext === ctx && !unmounted) renderSessionBar();
}

function replayPendingSessionTitleEvents(ctx: ProjectContext): void {
  for (const sid of ctx.sessions.keys()) {
    const key = `${ctx.project.id}:${sid}`;
    const queued = pendingSessionTitleEvents.get(key);
    if (!queued) continue;
    pendingSessionTitleEvents.delete(key);
    for (const ev of queued) applySessionTitleEvent(ctx, ev);
  }
}

function ensureSessionMetaListener(): Promise<void> {
  if (!sessionMetaListenerPromise) {
    sessionMetaListenerPromise = onAiSessionMeta((ev) => handleSessionMetaEvent(ev)).then(() => undefined).catch((err) => {
      sessionMetaListenerPromise = null;
      console.error('[AI] 会话元数据事件订阅失败:', err);
      throw err;
    });
  }
  return sessionMetaListenerPromise;
}

/** 同步另一窗口的置顶/手动标题变更：只更新内存并刷新会话栏，不回写快照避免事件回声。 */
function handleSessionMetaEvent(ev: AiSessionMetaEvent): void {
  const ctx = projectContexts.get(ev.projectId);
  const s = ctx?.sessions.get(ev.sessionId);
  if (!ctx || !s) return;
  s.title = ev.title;
  s.pinned = ev.pinned === true;
  s.autoTitleTriggered = ev.autoTitleTriggered === true;
  if (viewContext === ctx && !unmounted) renderSessionBar();
}

function cleanup(handle: ReturnType<typeof createAiHandle>): void {
  if (unmounted) return;
  unmounted = true;
  cancelPendingRender();
  cancelThinkingRender();
  stopThinkTimer();
  pendingEl = null;
  msgEls = [];
  segCache.clear();
  fixedParts = [];
  cardEls.clear();
  closeMention();
  saveViewContext();
  if (panelRoot) {
    panelRoot.removeEventListener('keydown', onPanelKeydown, true);
    panelRoot.removeEventListener('mousedown', onMiddleMouseDown);
    panelRoot = null;
  }
  if (offSelectionChange) { offSelectionChange(); offSelectionChange = null; }
  closeSessionMenu();
  closeSessionManage();
  if (offSessionOutside) { offSessionOutside(); offSessionOutside = null; }
  if (offStagingChanged) { offStagingChanged(); offStagingChanged = null; }
  if (offTabActivated) { offTabActivated(); offTabActivated = null; }
  if (offForwardRef) { offForwardRef(); offForwardRef = null; }
  mountedForwardHandle = null;
  if (wbHandles.ai === handle) wbHandles.ai = null;
  /* 不退订项目/会话事件，也不 aiAbort/aiKillProject；上下文继续接收并保存后台流。 */
  viewContext = null;
  project = null;
}

/* ---------- 窗口分离（后端 ai_window.rs；见文件头「窗口分离」说明） ----------
   分离采用「双端保持订阅」而非交接释放：分离后宿主与独立窗口的项目上下文都在线接收
   同一事件流（各自独立 ctx，事件各自恰好收到一次，互不缺流），独立窗口是用户可见的
   拥有者并负责整份会话快照落盘；宿主只保留后台流式状态，不用缺 user 的快照覆盖 store。
   聚合 = 独立窗口 flush 正式消息后关闭，后端广播并带回当前会话 id，宿主重挂时重对账。
   宿主「添加到对话」经转发桩（createForwardingHandle）跨窗口送达独立窗口插 chip。 */

/** 系统通知出口（分离期间宿主侧抑制）：AI 已分离且本窗口不是独立窗口本体时不弹，
 *  否则宿主与独立窗口会对同一完成/审批事件各弹一条系统通知。 */
function notifyOwnerOnly(title: string, body: string): void {
  const pid = eventContext?.project.id ?? project?.id ?? null;
  if (pid && isAiDetached(pid) && panelOptions.detach?.role !== 'detached') return;
  notifyAi(title, body);
}

/** 分离/聚合前只 flush 正式消息，不把仍在生成的 pending 提前定稿，避免主窗口续流后重复历史。 */
async function flushProjectSessions(ctx: ProjectContext): Promise<void> {
  await Promise.all([...ctx.sessions.values()].map((s) => persistSession(s, ctx, true)));
}

/** 独立窗口 X 关闭与「聚合」共用的全量快照出口（main.tsx 关窗守卫 await）。 */
export function flushAiSessionSnapshots(): Promise<void> {
  return Promise.all([...projectContexts.values()].map((ctx) => flushProjectSessions(ctx))).then(() => undefined);
}

/** 独立窗口最后停留的会话，随 ai_window_close 交给后端聚合事件回传宿主。 */
export function currentDetachedAiSessionId(): string | null {
  return panelOptions.detach?.role === 'detached' ? activeSessionId || null : null;
}

/** 宿主「分离」：后端建窗成功 → 置位触发面板卸载 → 句柄换转发桩。
 *  项目上下文保持在线（后台收流落盘），独立窗口自行挂载订阅同一事件流。
 *  失败（如已有其他项目的分离窗口）只 toast，宿主面板保持原状。 */
async function detachAiWindow(): Promise<void> {
  const detach = panelOptions.detach;
  if (!detach || detach.role !== 'host' || !project) return;
  const pid = project.id;
  const ctx = projectContexts.get(pid);
  try {
    if (ctx) await flushProjectSessions(ctx);
    await aiWindowOpen(pid, activeSessionId || null, detach.host);
  } catch (err) {
    toast(`打开 AI 分离窗口失败: ${String(err)}`, 'error');
    return;
  }
  markDetached(pid, true);
  /* 面板卸载（React gating）会把 wbHandles.ai 置空——换转发桩保持「添加到对话」可用：
     cleanup 的 `wbHandles.ai === handle` 守卫不会覆盖桩 */
  if (panelOptions.workbenchIntegration) wbHandles.ai = createForwardingHandle(pid);
}

/** 独立窗口「聚合」：先落盘正式消息，再销毁窗口；Destroyed 事件带回当前会话 id，
 *  宿主重挂后从 store 重对账，正在生成的 pending 仍由宿主上下文无缝续上。 */
async function attachAiWindow(): Promise<void> {
  const detach = panelOptions.detach;
  if (!detach || detach.role !== 'detached' || !project) return;
  const ctx = projectContexts.get(project.id);
  try {
    if (ctx) await flushProjectSessions(ctx);
    await aiWindowClose(activeSessionId || null);
  } catch (err) {
    toast(`聚合 AI 助手失败: ${String(err)}`, 'error');
  }
}

/** 分离期间宿主窗口的 wbHandles.ai 转发桩：explorer/终端/服务器/笔记等「添加到对话」
 *  入口照常调用句柄，桩把引用载荷经 ai_forward_ref 命令转发给分离窗口插入 chip。
 *  currentSessionId 读宿主常驻 ctx（timeline 等入口拼 key 用）。 */
function createForwardingHandle(projectId: string): AiHandle {
  const forward = (kind: string, payload: Record<string, unknown>): void => {
    void aiForwardRef(projectId, { kind, ...payload }).catch(() => { /* 分离窗口可能正在关闭 */ });
  };
  return {
    addSnapshot: (snap) => { if (snap) forward('snapshot', { snapshot: snap }); },
    addFileRef: (ref) => { if (ref) forward('file', { ref }); },
    addServerRef: (ref) => { if (ref) forward('server', { ref }); },
    addPathRef: (ref) => { if (ref) forward('path', { ref }); },
    addPcapRef: (ref) => { if (ref) forward('pcap', { ref }); },
    addBrowserRef: (ref) => { if (ref) forward('browser', { ref }); },
    addSkillRef: (ref) => { if (ref) forward('skill', { ref }); },
    addNoteRef: (ref) => { if (ref) forward('note', { ref }); },
    addImageRef: (ref) => { if (ref) forward('image', { ref }); },
    convertNoteToSkill: (ref) => { if (ref) forward('convertNote', { ref }); },
    analyzeTimeline: (scope) => forward('analyzeTimeline', { scope: scope ?? null }),
    startConversation: (prompt) => { forward('startConversation', { prompt }); return Promise.resolve(); },
    currentSessionId: () => projectContexts.get(projectId)?.activeSessionId ?? null,
  };
}

/** 分离窗口接收转发（挂载期间订阅 ai:forward-ref:<projectId>，cleanup 退订） */
async function ensureForwardRefListener(): Promise<void> {
  if (offForwardRef || !project) return;
  const pid = project.id;
  try {
    offForwardRef = await onAiForwardRef(pid, (payload) => dispatchForwardRef(payload));
  } catch { /* 无 Tauri 环境静默 */ }
}

function dispatchForwardRef(payload: Record<string, unknown>): void {
  const h = mountedForwardHandle;
  if (unmounted || !h) return;
  const ref = payload.ref as never;
  switch (payload.kind) {
    case 'snapshot':
      if (payload.snapshot) h.addSnapshot(payload.snapshot as TermSnapshot);
      break;
    case 'file': h.addFileRef?.(ref); break;
    case 'server': h.addServerRef?.(ref); break;
    case 'path': h.addPathRef?.(ref); break;
    case 'pcap': h.addPcapRef?.(ref); break;
    case 'browser': h.addBrowserRef?.(ref); break;
    case 'skill': h.addSkillRef?.(ref); break;
    case 'note': h.addNoteRef?.(ref); break;
    case 'image': h.addImageRef?.(ref); break;
    case 'convertNote': h.convertNoteToSkill?.(ref); break;
    case 'analyzeTimeline': h.analyzeTimeline?.((payload.scope as TimelineAnalysisScopeItem[] | null) ?? undefined); break;
    case 'startConversation':
      if (typeof payload.prompt === 'string') void h.startConversation?.(payload.prompt);
      break;
    default: break;
  }
}

/* ---------- 分离窗口接管流式回合（宿主 → 独立窗口；线上形态与去重规则见 live-turn.ts） ----------
   pending 只活在各自 webview 内存里：独立窗口是全新 JS 堆，挂载时 pendingBy 为空，而
   delta/tool/action 事件在无 pending 时按「回合已结束」丢弃、done 也不定稿——正在生成的回合
   会在独立窗口里整个消失（聚合后还会把缺最后一条 assistant 消息的快照当权威落盘）。故独立
   窗口挂载完成后向宿主取一次快照；挂载到快照到达之间的事件先缓冲，按 seq 去重后回放。 */
/** 等待宿主快照的会话 → 挂载间隙收到的事件（快照落地后按 seq 过滤回放） */
const liveHydrating = new Map<string, AiEvent[]>();
/** 宿主没应答时的兜底上限：一直缓冲等于又丢一次流，超时按原样回放 */
const LIVE_HYDRATE_TIMEOUT_MS = 3000;
let liveHydrateTimer: ReturnType<typeof setTimeout> | null = null;
let liveReplyListenerStarted = false;
let liveRequestListenerStarted = false;

/** 独立窗口：订阅宿主答复（模块级一次；窗口销毁即随 webview 结束） */
function ensureLiveReplyListener(): void {
  if (liveReplyListenerStarted) return;
  liveReplyListenerStarted = true;
  onAiLiveReply((pid, turns) => applyLiveTurns(pid, turns)).catch(() => {
    liveReplyListenerStarted = false;
  });
}

/** 宿主：答复独立窗口的快照请求。独立窗口本体不答复——它不是这条流的来源，它的
 *  ctx 是从快照新建的，回出去只会把宿主正在累加的正文截断成后半段。 */
function ensureLiveRequestListener(): void {
  if (liveRequestListenerStarted) return;
  liveRequestListenerStarted = true;
  onAiLiveRequest((pid) => replyLiveTurns(pid)).catch(() => {
    liveRequestListenerStarted = false;
  });
}

function replyLiveTurns(projectId: string): void {
  if (panelOptions.detach?.role === 'detached') return;
  const ctx = projectContexts.get(projectId);
  const turns: Record<string, AiLiveTurnEntry> = {};
  if (ctx) {
    for (const [sid, pending] of ctx.pendingBy) {
      if (!pending) continue;
      turns[sid] = { pending: toWirePending(pending), lastSeq: ctx.lastEventSeq.get(sid) ?? 0 };
    }
  }
  void aiLiveReply(projectId, turns).catch(() => { /* 独立窗口可能已关闭 */ });
}

/** 独立窗口挂载完成后调用：先进入缓冲态再索取快照（顺序不能反，否则请求往返期间的
 *  增量会直接丢掉），快照到达后统一回放缓冲。 */
async function hydrateLiveTurns(ctx: ProjectContext): Promise<void> {
  if (panelOptions.detach?.role !== 'detached') return;
  if (liveHydrating.size > 0) return; // 本窗口只接管一次（挂载即触发）
  ensureLiveReplyListener();
  const sids = [...ctx.sessions.keys()];
  if (sids.length === 0) return;
  for (const sid of sids) liveHydrating.set(sid, []);
  try {
    await aiLiveRequest(ctx.project.id);
  } catch {
    /* 无 Tauri 环境：直接放行缓冲（没有宿主可问） */
    finishLiveHydration(ctx.project.id, null);
    return;
  }
  liveHydrateTimer = setTimeout(() => finishLiveHydration(ctx.project.id, null), LIVE_HYDRATE_TIMEOUT_MS);
}

/** 宿主答复到达：还原每个仍在生成中的会话的 pending，再回放缓冲里快照未覆盖的事件 */
function applyLiveTurns(pid: string, turns: Record<string, AiLiveTurnEntry>): void {
  if (liveHydrating.size === 0) return; // 不是本次索取（或已收尾）
  const ctx = projectContexts.get(pid);
  if (!ctx) return;
  for (const [sid, entry] of Object.entries(turns ?? {})) {
    if (!liveHydrating.has(sid)) continue;
    const pending = fromWirePending(entry.pending);
    if (!pending) continue;
    resetEnvRequests(`${pid}:${sid}`);
    ctx.pendingBy.set(sid, pending);
    // 接管快照后把到达序号推到快照之后，新工具行/动作卡才会排在宿主旧条目之后
    toolSeq = Math.max(toolSeq, maxPendingSeq(pending));
  }
  finishLiveHydration(pid, turns);
}

/** 结束缓冲：按快照的 lastSeq 回放缓冲事件（无快照/超时按 0，全部回放），并刷新可见会话 */
function finishLiveHydration(pid: string, turns: Record<string, AiLiveTurnEntry> | null): void {
  if (liveHydrateTimer) {
    clearTimeout(liveHydrateTimer);
    liveHydrateTimer = null;
  }
  const ctx = projectContexts.get(pid);
  const sids = [...liveHydrating.keys()];
  for (const sid of sids) {
    const buffered = liveHydrating.get(sid) ?? [];
    liveHydrating.delete(sid);
    if (!ctx) continue;
    const lastSeq = turns?.[sid]?.lastSeq ?? 0;
    for (const ev of filterReplayable(buffered, lastSeq)) handleEvent(ctx, sid, ev);
  }
  if (!ctx || ctx !== viewContext || unmounted) return;
  // 快照/回放改变了流式状态：重建可见会话（pending 气泡此前不存在，需全量挂上）
  renderSessionBar();
  refreshActive();
}

/* ---------- wbHandles.ai 句柄（终端模块添加快照 / 服务器引用 / 路径引用） ---------- */
function createAiHandle() {
  return {
  addSnapshot(snap: TermSnapshot): void {
    if (!snap || !snap.id) return;
    snapshots.set(snap.id, snap);
    insertTermChip(snap);
  },
  addFileRef(ref: FileRef): void {
    if (!ref || !ref.id) return;
    fileRefs.set(ref.id, ref);
    insertFileChip(ref);
  },
  /** 服务器/本地终端引用（@remote:服务器名称 / @local 标签）；与固定工作区域重复时不再插入 */
  addServerRef(ref: ServerRef): void {
    if (!ref || typeof ref.name !== 'string' || !ref.name.trim()) return;
    const key = serverRefKey(ref);
    if (autoSwitchAiWorkdir && workareaRef && serverRefKey(workareaRef) === key) {
      toast('该终端已是当前 AI 工作区域，无需重复添加');
      return;
    }
    if (serverRefs.has(key)) {
      toast('该引用已在输入框中');
      return;
    }
    serverRefs.set(key, ref);
    insertServerChip(ref);
  },
  /** 文件/目录路径引用（@file:文件名 / @path:目录名 标签，发送时只带路径不带内容；
   *   serverId 为远端 SFTP 引用，key 带服务器前缀与本地同路径引用区分）；重复添加时提示 */
  addPathRef(ref: PathRef): void {
    if (!ref || typeof ref.path !== 'string' || !ref.path.trim()) return;
    const key = pathRefKey(ref);
    if (pathRefs.has(key)) {
      toast('该引用已在输入框中');
      return;
    }
    pathRefs.set(key, ref);
    insertPathChip(ref);
  },
  /** 抓包引用（@pcap:文件名 标签，发送时展开文件信息 + 过滤后包摘要行）；
   *  pcap 查看器「添加到对话」入口；同文件同过滤表达式重复添加时提示 */
  addPcapRef(ref: PcapRef): void {
    if (!ref || typeof ref.path !== 'string' || !ref.path.trim()) return;
    const key = pcapRefKey(ref);
    if (pcapRefs.has(key)) {
      toast('该抓包引用已在输入框中');
      return;
    }
    pcapRefs.set(key, ref);
    insertPcapChip(ref);
  },
  /** 浏览器元素引用（@browser:#id 或标签名 标签，发送时展开页面信息 + 元素 HTML）；
   *  同名元素（如多个 button）允许重复添加——chip 各自携带完整快照数据 */
  addBrowserRef(ref: BrowserRef): void {
    if (!ref || (!ref.name && !ref.tagName)) return;
    const key = `${ref.name || ref.tagName}:${ref.ts}`;
    browserRefs.set(key, ref);
    insertBrowserChip(ref, key);
  },
  /** 技能引用（@skill:名称 标签，发送时展开名/来源/scope/描述，AI 可循此读取技能文件）；重复添加时提示 */
  addSkillRef(ref: SkillRef): void {
    if (!ref || typeof ref.name !== 'string' || !ref.name.trim()) return;
    const key = skillRefKey(ref);
    if (skillRefs.has(key)) {
      toast('该引用已在输入框中');
      return;
    }
    skillRefs.set(key, ref);
    insertSkillChip(ref);
  },
  /** 笔记引用（@note:名称 标签，发送时展开为笔记路径，AI 可循此读取笔记内容）；
   *  notes 面板「添加到对话」入口；同一笔记重复添加时提示 */
  addNoteRef(ref: NoteRef): void {
    if (!ref || typeof ref.path !== 'string' || !ref.path.trim() || !ref.id) return;
    const dup = [...noteRefs.values()].some((r) => r.path === ref.path);
    if (dup) {
      toast('该笔记引用已在输入框中');
      return;
    }
    noteRefs.set(ref.id, ref);
    insertNoteChip(ref);
  },
  /** 把一篇笔记转换为 Skill：新建 AI 会话，发送「笔记引用 + skill-management 技能引用 +
   *  根据这篇笔记创建skill」指令（智能审批模式下手动确认后由 AI 生成 Skill） */
  convertNoteToSkill(noteRef: NoteRef): void {
    if (!noteRef || typeof noteRef.path !== 'string' || !noteRef.path.trim()) return;
    void convertNoteToSkill(noteRef);
  },
  /** 项目时间线分析（时间线标签页「AI 分析」入口）：新建会话注入分析指令，走标准 send() */
  analyzeTimeline(scope?: TimelineAnalysisScopeItem[]): void {
    void analyzeTimeline(scope);
  },
  /** 图片附件（explorer/SFTP 右键「添加到对话」对图片文件的入口）：
   *  物化由 attachImages 统一完成（输入模式门槛 / 数量上限 / 后端嗅探都在那里） */
  addImageRef(ref: { source: 'local' | 'remote'; path: string; serverId?: string }): void {
    if (!ref || typeof ref.path !== 'string' || !ref.path.trim()) return;
    void attachImages([
      ref.source === 'remote'
        ? { source: 'remote', serverId: ref.serverId ?? '', path: ref.path }
        : { source: 'local', path: ref.path },
    ]);
  },
  currentSessionId(): string | null {
    return activeSessionId || null;
  },
  /** 程序化任务入口（仪表盘「定制」等）：新建会话并发送首条消息（复用 AiPanelController 同款流程） */
  startConversation(prompt: string): Promise<void> {
    const ctx = viewContext;
    if (!ctx || unmounted) return Promise.reject(new Error('AI 面板尚未就绪'));
    return startConversation(ctx, prompt);
  },
  };
}

/* ---------- 会话管理 ---------- */
function newSession(): ChatSession {
  const s: ChatSession = { id: uid('sess'), title: '新会话', messages: [], autoTitleTriggered: false };
  sessions.set(s.id, s);
  if (viewContext) void ensureSessionSubscription(viewContext, s.id);
  return s;
}

async function startConversation(ctx: ProjectContext, prompt: string): Promise<void> {
  const text = prompt.trim();
  if (!text) throw new Error('对话内容不能为空');
  if (viewContext !== ctx || unmounted) throw new Error('AI 面板尚未就绪');
  await loadSessions();
  if (viewContext !== ctx || unmounted) throw new Error('AI 面板已离开当前页面');
  const created = newSession();
  ctx.activeSessionId = created.id;
  activeSessionId = created.id;
  await ensureSessionSubscription(ctx, created.id);
  renderSessionBar();
  renderHistory();
  updateSendBtn();
  await send(text);
}

/** 把一篇笔记转换为 Skill（notes 面板右键「转换成skill」入口）：
 *  新建 AI 会话，向输入区注入「笔记引用 @note:名称 + skill-management 技能引用 @skill:skill-management
 *  + 指令文本 根据这篇笔记创建skill」，随后走标准 send() 路径（含首条标题、approval 裁决与 pi 调用）。
 *  依赖工作台 AI 面板常驻挂载（keep-alive），故其 input/引用 Map 均可用；完成后由用户/审批决定生成。 */
async function convertNoteToSkill(noteRef: NoteRef): Promise<void> {
  const ctx = viewContext;
  if (!ctx || unmounted) { toast('AI 面板尚未就绪'); return; }
  await loadSessions();
  if (viewContext !== ctx || unmounted) { toast('AI 面板已离开当前页面'); return; }
  useWorkbench.getState().setAiVisible(true); // 展示 AI 面板让用户看到生成进度
  const created = newSession();
  ctx.activeSessionId = created.id;
  activeSessionId = created.id;
  await ensureSessionSubscription(ctx, created.id);
  renderSessionBar();
  renderHistory();
  updateSendBtn();
  /* 清空输入区残留（清空引用 Map 与 DOM），再注入本次转换的引用与指令 */
  clearChips();
  const note: NoteRef = { ...noteRef };
  noteRefs.set(note.id, note);
  insertNoteChip(note);
  const skill: SkillRef = {
    name: 'skill-management',
    origin: 'global',
    scope: ['all'],
    description: '管理 AIShell 全局与项目 Skill。',
  };
  skillRefs.set(skillRefKey(skill), skill);
  insertSkillChip(skill);
  const promptText = document.createTextNode('根据这篇笔记创建skill');
  input.appendChild(promptText);
  input.focus();
  const range = document.createRange();
  range.selectNodeContents(input);
  range.collapse(false);
  const sel = window.getSelection();
  if (sel) { sel.removeAllRanges(); sel.addRange(range); }
  await send();
}

/** 时间线分析任务指令（analyzeTimeline 注入输入区；产物保存流程：ask 多选勾选 → write 落盘）。
 *  保存路径发现：笔记根经 notes_list 工具；技能根规则由 skill-management 技能承载（AI 已挂载时可查）。
 *  scope 非空时替换检索步骤：只检索用户勾选的标签范围（#标签名 + 时间段），不做全量分析。 */
function timelineAnalysisPrompt(scope?: TimelineAnalysisScopeItem[]): string {
  const tail = [
    '2. 产出两类产物：',
    '   a. 项目日志（笔记）：markdown，按主题归纳做了什么、结果如何、遗留问题与待办；',
    '   b. 可重用 Skill（仅当存在可沉淀的重复性操作流程时）：markdown，frontmatter 遵循 skill-management 技能规范（name 小写字母/数字/连字符、description、scope、enabled）。',
    '3. 产出完成后必须调用 ask 工具（该问题设 multi=true），把全部产物列为选项让用户勾选保存哪些，选项格式：「[笔记] 标题」或「[skill] 名称：简介」；不要在 ask 之前擅自保存。',
    '4. 只对用户勾选的产物逐个保存：笔记用 write 写入笔记根目录（先调 notes_list 拿到绝对根目录，保存为 <根>/<主题>.md）；Skill 用 write 写入技能根目录 <根>/<名称>/SKILL.md（全局/项目技能根的路径规则见 skill-management 技能）。未勾选的产物不要保存。保存完成后在回复中列出已保存的文件路径。',
  ];
  if (!scope || scope.length === 0) {
    return [
      '请分析本项目的项目时间线，生成项目日志与可重用 Skill。项目时间线记录了本项目近期的 SSH 连接、终端与远程命令及结果、文件上传下载、以及 AI 问答与工具调用历史（保留 30 天），用 timeline_search 工具检索。',
      '',
      '步骤：',
      '1. 用 timeline_search 分批检索：先按类别总览（kinds 分别为 ["ssh_connect","ssh_disconnect","ssh_connect_failed"]、["command"]、["file_upload","file_download"]、["ai_user","skill"]），再对关键主题用关键词/时间段细化；梳理出本项目近期的主要工作、关键命令与操作结果。',
      ...tail,
    ].join('\n');
  }
  const fmt = (ts: number): string => new Date(ts).toLocaleString();
  const lines = scope.map(
    (s) => `- 标签「${s.name}」：${fmt(s.fromTs)} ~ ${fmt(s.toTs)}（检索时 keyword 用 \`#${s.name}\`，fromTs=${s.fromTs}，toTs=${s.toTs}）`,
  );
  return [
    '请分析本项目的项目时间线中以下标签划定的范围（用户已勾选），生成项目日志与可重用 Skill。项目时间线记录了本项目近期的 SSH 连接、终端与远程命令及结果、文件上传下载、以及 AI 问答与工具调用历史（保留 30 天），用 timeline_search 工具检索。',
    '',
    '分析范围（只检索这些标签，不要做范围外的全量检索）：',
    ...lines,
    '',
    '步骤：',
    '1. 对每个标签分别用 timeline_search 检索：keyword 必须带对应的 `#标签名`（命中直接打标与标签对选区内的事件），并带上该标签的 fromTs/toTs；结果较多时在标签范围内换更精确的关键词分批细化。梳理出范围内完成的主要工作、关键命令与操作结果。',
    ...tail,
  ].join('\n');
}

/** 项目时间线分析（时间线标签页「AI 分析」按钮入口，仿 convertNoteToSkill 流程）：
 *  新建 AI 会话 → 输入区注入分析指令 → 标准 send()（含审批/标题等既有路径）。
 *  scope 为用户在时间线页勾选的标签范围；传入则只分析这些标签划定的时间段。 */
async function analyzeTimeline(scope?: TimelineAnalysisScopeItem[]): Promise<void> {
  const ctx = viewContext;
  if (!ctx || unmounted) { toast('AI 面板尚未就绪'); return; }
  await loadSessions();
  if (viewContext !== ctx || unmounted) { toast('AI 面板已离开当前页面'); return; }
  useWorkbench.getState().setAiVisible(true); // 展示 AI 面板让用户看到分析进度
  const created = newSession();
  ctx.activeSessionId = created.id;
  activeSessionId = created.id;
  await ensureSessionSubscription(ctx, created.id);
  renderSessionBar();
  renderHistory();
  updateSendBtn();
  clearChips();
  input.appendChild(document.createTextNode(timelineAnalysisPrompt(scope)));
  input.focus();
  await send();
}

function openCurrentStaging(): void {  const pid = project?.id;
  const sid = activeSessionId;
  if (!pid || !sid) return;
  useWorkbench.getState().openTab({
    id: `staging:${pid}:${sid}`,
    type: 'remote-staging',
    title: '文件暂存区',
    data: { projectId: pid, sessionId: sid },
  });
}

async function refreshStagingNotice(): Promise<void> {
  if (!panelOptions.workbenchIntegration) {
    stagingNotice.classList.remove('visible');
    return;
  }
  const pid = project?.id;
  const sid = activeSessionId;
  const version = ++stagingRefreshVersion;
  if (!pid || !sid) {
    stagingNotice.classList.remove('visible');
    return;
  }
  try {
    const entries = await stagingList(pid, sid);
    if (version !== stagingRefreshVersion || sid !== activeSessionId) return;
    const text = stagingNotice.querySelector('[data-ai-staging-text]') as HTMLElement;
    text.textContent = `已暂存 ${entries.length} 个文件修改，点击查看`;
    stagingNotice.classList.toggle('visible', entries.length > 0);
  } catch {
    if (version === stagingRefreshVersion) stagingNotice.classList.remove('visible');
  }
}

/** 拉取会话列表：缺省刷新当前视图上下文；传 ctx 时刷新指定项目。
 *  reconcileMessages 仅用于独立窗口聚合：采用已落盘的完整消息，修复宿主缺用户消息的旧快照。 */
async function loadSessions(target?: ProjectContext, reconcileMessages = false): Promise<void> {
  const ctx = target ?? viewContext;
  if (!ctx) {
    toast('项目未加载', 'error');
    return;
  }
  if (ctx.loaded) {
    ensureActiveSession(ctx);
    replayPendingSessionTitleEvents(ctx);
    renderSessionBar();
    renderHistory();
    updateSendBtn();
    return;
  }
  if (ctx.loading && ctx.loadPromise) {
    await ctx.loadPromise;
    if (viewContext !== ctx || unmounted) return;
    ensureActiveSession(ctx);
    replayPendingSessionTitleEvents(ctx);
    renderSessionBar();
    renderHistory();
    updateSendBtn();
    return;
  }
  ctx.loading = true;
  const generation = ++ctx.loadGeneration;
  const promise = sessionsGet(ctx.project.id).then((list) => {
    if (ctx.loadGeneration !== generation) return;
    /* 已归档会话不进列表(数据仍在 aishell.json,未来可做取消归档) */
    const visible = list.filter((s) => s.archived !== true);
    for (const serverSession of visible) {
      const current = ctx.sessions.get(serverSession.id);
      if (!current) {
        ctx.sessions.set(serverSession.id, serverSession);
        continue;
      }
      /* 普通加载保留内存消息，避免旧快照覆盖首条消息或流式回合；独立窗口聚合时
         持久化快照已先 flush，采用它补齐宿主收不到的用户消息（pending 独立保留）。 */
      reconcileSessionSnapshot(current, serverSession, reconcileMessages);
    }
    /* Rust 按插入序返回（旧→新），已有前端新会话不被异步加载覆盖。 */
    if (!ctx.activeSessionId && visible.length > 0) ctx.activeSessionId = visible[visible.length - 1].id;
    ctx.loaded = true;
    replayPendingSessionTitleEvents(ctx);
    for (const s of ctx.sessions.values()) void ensureSessionSubscription(ctx, s.id);
  }).catch((err) => {
    if (ctx.loadGeneration === generation) toast(`会话加载失败：${String(err)}`, 'error');
  }).finally(() => {
    if (ctx.loadGeneration === generation) {
      ctx.loading = false;
      ctx.loadPromise = null;
    }
  });
  ctx.loadPromise = promise;
  await promise;
  if (viewContext !== ctx || unmounted) return;
  /* 分离窗口路由定位：恢复 hash 指定的会话，找不到回退服务端最新（见 mountAiPanel） */
  const wanted = pendingInitialSessionId;
  pendingInitialSessionId = null;
  if (wanted && ctx.sessions.has(wanted)) {
    ctx.activeSessionId = wanted;
    activeSessionId = wanted;
  }
  ensureActiveSession(ctx);
  renderSessionBar();
  renderHistory();
  updateSendBtn();
  void refreshStagingNotice();
}

function ensureActiveSession(ctx: ProjectContext): void {
  if (!ctx.activeSessionId || !ctx.sessions.has(ctx.activeSessionId)) {
    const created: ChatSession = { id: uid('sess'), title: '新会话', messages: [], autoTitleTriggered: false };
    ctx.sessions.set(created.id, created);
    ctx.activeSessionId = created.id;
    void ensureSessionSubscription(ctx, created.id);
  }
  if (viewContext === ctx) activeSessionId = ctx.activeSessionId;
}

function ensureSessionSubscription(ctx: ProjectContext, sid: string): Promise<void> {
  if (ctx.subscriptions.has(sid) || ctx.subscribing.has(sid)) return Promise.resolve();
  if (!ctx.sessions.has(sid)) return Promise.resolve();
  ctx.subscribing.add(sid);
  const key = `${ctx.project.id}:${sid}`;
  return onAiEvent(key, (ev) => handleEvent(ctx, sid, ev)).then((off) => {
    ctx.subscribing.delete(sid);
    if (ctx.subscriptions.has(sid)) off();
    else ctx.subscriptions.set(sid, off);
    void refreshStagedList(ctx, sid);
  }).catch((err) => {
    ctx.subscribing.delete(sid);
    console.error('AI 事件订阅失败:', err);
  });
}

/** 读取思考强度/工作区域设置回显（后端 settings 为事实源） */
async function loadEffort(): Promise<void> {
  try {
    const st = await getState();
    effortSelect.value = st.settings.llm.effort || 'low';
    autoSwitchAiWorkdir = panelOptions.fixedWorkareaPath
      ? true
      : panelOptions.workbenchIntegration && !!st.settings.autoSwitchAiWorkdir;
  } catch {
    /* 读取失败保持默认 low / 开启（与 Settings 默认一致） */
  }
  if (panelOptions.fixedWorkareaPath) {
    workareaRef = { serverId: null, name: panelOptions.fixedWorkareaPath };
    renderWorkareaChip();
  } else if (autoSwitchAiWorkdir) {
    // 开启自动切换时：初始工作区域默认本地；已有激活标签则跟随终端或浏览器
    const active = getActiveTab(useWorkbench.getState());
    if (active) updateWorkareaFromTab(active);
    renderWorkareaChip();
  }
}

/** 快捷切换思考强度：先落盘配置，再动态下发到存活 pi 进程（set_thinking_level，不打断生成、不丢上下文） */
async function switchEffort(level: LlmConfig['effort']): Promise<void> {
  if (effortSaving || !project) return;
  effortSaving = true;
  let st: AppState | null = null;
  try {
    st = await getState();
    st.settings.llm.effort = level;
    await saveSettings(st.settings, null, null);
    await aiSetThinking(project.id, level);
    toast(`思考强度已切换为 ${EFFORT_LABEL[level]}`, 'success');
  } catch (err) {
    effortSelect.value = st?.settings.llm.effort ?? 'low';
    toast(`切换思考强度失败: ${String(err)}`, 'error');
  } finally {
    effortSaving = false;
  }
}

function handleEvent(ctx: ProjectContext, sid: string, ev: AiEvent): void {
  /* 接管前缓冲：独立窗口等待宿主快照期间，事件只入队不派发。这些增量属于快照之前的回合，
     此刻 pending 还是空的（delta/tool 会被当「回合已结束」丢弃），直接处理就只剩后半段；
     快照落地后按 seq 去重回放（见 finishLiveHydration）。 */
  if (liveHydrating.has(sid)) {
    liveHydrating.get(sid)?.push(ev);
    return;
  }
  /* 事件回调必须使用其订阅所属项目上下文；项目切换后仍可在后台定稿/落盘，
     只有当前可见上下文才触碰 DOM。同步执行期间暂借旧引擎别名，结束后恢复。 */
  const previous = { project, sessions, pendingBy, stagedBy, expandedGroups, activeSessionId, eventContext };
  eventContext = ctx;
  project = ctx.project;
  sessions = ctx.sessions;
  pendingBy = ctx.pendingBy;
  stagedBy = ctx.stagedBy;
  expandedGroups = ctx.expandedGroups;
  activeSessionId = viewContext === ctx ? ctx.activeSessionId : '';
  try {
    handleEventBody(sid, ev);
  } finally {
    project = previous.project;
    sessions = previous.sessions;
    pendingBy = previous.pendingBy;
    stagedBy = previous.stagedBy;
    expandedGroups = previous.expandedGroups;
    activeSessionId = previous.activeSessionId;
    eventContext = previous.eventContext;
  }
}

function handleEventBody(sid: string, ev: AiEvent): void {
  /* 记录已处理到的事件序号：分离窗口索取流式快照时回传，供它去重挂载间隙的事件。
     取最大值而不是「最后一条」——命令线程与 pi 读取线程并发发送，送达顺序可能交错，
     用最大值才不会把已处理的事件误判成未处理（快照里其实已经含了）。 */
  if (typeof ev.seq === 'number' && eventContext) {
    if (ev.seq > (eventContext.lastEventSeq.get(sid) ?? 0)) eventContext.lastEventSeq.set(sid, ev.seq);
  }
  /* 回合已结束/被用户中断（pending 为 null）时，迟到的回合事件一律丢弃，不复活新
     pending：复活会把 isGenerating 置回 true——发送键退化成停止键（「中断后再次
     发消息发不出去」的来源之一），且复活气泡与本地已定稿的正文重复。正常回合的
     首个事件（actionStart/delta）必然先于 send() 建立的 pending 到达，不存在
     合法的「null + 事件」流。done/settled 例外：finalize 自带 null 安全（仅落盘）。 */
  /* 思维链预览只属于「正在思考」阶段：任何非 thinking 事件（正文/工具/审批/结束/
     错误）都表示这段思考已结束，立即清掉，下一次渲染即移除组件。 */
  if (ev.type !== 'thinking') {
    const cur = pendingBy.get(sid);
    if (cur?.thinking) cur.thinking = undefined;
  }
  if (ev.type === 'runStarted') {
    if (!pendingBy.get(sid) && !eventContext?.stoppedSessions.has(sid)) {
      pendingBy.set(sid, emptyPending());
    }
  } else if (ev.type === 'thinking') {
    /* 思维链临时预览：只保留最近 THINK_PREVIEW_MAX 字符（空白压平成单行，避免换行
       把跑马灯撑成多行）；startedAt 只在首个增量时记录。瞬时错误后 pi 自动重试的
       思考同样复活气泡（与 delta 分支一致）。 */
    const p = pendingBy.get(sid) ?? null;
    if (!p) return;
    if (!p.thinking) p.thinking = { text: '', startedAt: Date.now() };
    p.thinking.text = Array.from(`${p.thinking.text}${ev.text}`.replace(/\s+/g, ' '))
      .slice(-THINK_PREVIEW_MAX)
      .join('');
    if (p.phase === 'error') p.phase = 'typing';
    pendingBy.set(sid, p);
    if (sid === activeSessionId) ensureThinkTimer();
  } else if (ev.type === 'thinkingEnd') {
    /* 顶部通用清除已摘掉 thinking；这里什么都不用做，末尾的 refreshActive 会重建气泡 */
  } else if (ev.type === 'delta') {
    /* 瞬时错误（限流/过载）后 pi 自动重试成功、增量恢复：复用当前 pending（可能是
       错误相）转回流式，错误气泡被内容取代；后端 delta 恢复时已重置终态抑制，
       回合结束仍会收到 done（见 ai.rs 读取线程 text_delta 分支） */
    const p = pendingBy.get(sid) ?? null;
    if (!p) return;
    p.phase = 'stream';
    p.text += ev.text;
    pendingBy.set(sid, p);
  } else if (ev.type === 'tool') {
    /* 工具活动行：生成中瞬时穿插展示，回合结束后随消息落入折叠工具摘要明细；
       锚定到发生时已生成文本位置（textLen），相邻重复行折叠为 ×N（锚点保留首次发生位置） */
    const p = pendingBy.get(sid) ?? null;
    if (!p) return;
    const label = ev.label ? `${ev.tool} ${ev.label}` : ev.tool;
    const last = p.tools[p.tools.length - 1];
    if (last && last.label === label) {
      last.count += 1;
    } else {
      p.tools.push({ tool: ev.tool, label, count: 1, textLen: p.text.length, seq: ++toolSeq });
    }
    pendingBy.set(sid, p);
  } else if (ev.type === 'actionStart') {
    /* 受控工具开始：Agent 模式进入等待批准（审批事件随后到达）；YOLO 直接执行中，
       极高风险转人工时由后续 approval 事件翻转为 approving */
    const cur = pendingBy.get(sid) ?? null;
    if (!cur) return;
    const p = cur;
    const existing = p.actions.get(ev.toolCallId);
    const timeoutArg = ev.args.timeoutSeconds;
    const isMcpLike = ev.tool.startsWith('mcp__') || ev.tool === 'codemode' || !!ev.parentToolCallId;
    p.actions.set(ev.toolCallId, {
      toolCallId: ev.toolCallId,
      tool: ev.tool,
      intent: isMcpLike ? (ev.tool === 'codemode' ? '执行 Codemode 脚本' : '') : (existing?.intent ?? argsIntent(ev.tool, ev.args)),
      summary: isMcpLike ? '' : (existing?.summary ?? argsIntent(ev.tool, ev.args)),
      mcpServer: ev.mcpServer || existing?.mcpServer,
      toolShort: ev.toolShort || existing?.toolShort,
      parentToolCallId: ev.parentToolCallId || existing?.parentToolCallId,
      argsText: isMcpLike && ev.tool !== 'codemode' ? formatMcpArgsText(ev.args) : existing?.argsText,
      codemodeJs: ev.tool === 'codemode' && typeof ev.args.code === 'string' ? ev.args.code : existing?.codemodeJs,
      codemodeCalls: existing?.codemodeCalls,
      mcpResult: existing?.mcpResult,
      command: typeof ev.args.command === 'string' ? ev.args.command : existing?.command,
      envRequest: existing?.envRequest,
      timeoutSeconds: typeof timeoutArg === 'number' && Number.isInteger(timeoutArg)
        ? timeoutArg
        : existing?.timeoutSeconds ?? 10,
      serverId: typeof ev.args.serverId === 'string' && ev.args.serverId ? ev.args.serverId : existing?.serverId,
      requestId: existing?.requestId,
      impact: existing?.impact,
      status: isMcpLike ? 'running' : (project?.aiMode === 'agent' ? 'approving' : 'running'),
      textLen: existing?.textLen ?? p.text.length,
      seq: existing?.seq ?? ++toolSeq,
    });
    pendingBy.set(sid, p);
  } else if (ev.type === 'approval') {
    /* AI 申请切换到工作模式（suggest 模式的 request_agent_mode 工具）：弹确认框，
       不进动作卡；其余仍为 Agent 逐调用审批卡 */
    if (ev.action === 'request_agent_mode') {
      notifyOwnerOnly('AI 请求切换到工作模式', clipBody(ev.intent || ev.summary));
      void handleModeRequest(eventContext!, sid, ev);
    } else if (ev.action === 'request_db_connection') {
      /* AI 申请数据库连接：插入审批卡片（带 AI 填写的连接信息，只读展示），
         点【审批】打开审批对话框（见 openDbApproval）；关闭对话框不回执、可重开 */
      notifyOwnerOnly('AI 申请数据库连接', clipBody(ev.summary || ev.intent));
      const cur = pendingBy.get(sid) ?? null;
      if (!cur) return;
      const p = cur;
      const existing = p.actions.get(ev.toolCallId);
      p.actions.set(ev.toolCallId, {
        toolCallId: ev.toolCallId,
        tool: 'request_db_connection',
        intent: ev.intent || existing?.intent || '',
        summary: ev.summary || existing?.summary || '',
        dbRequest: ev.connection,
        requestId: ev.requestId,
        status: 'approving',
        textLen: existing?.textLen ?? p.text.length,
        seq: existing?.seq ?? ++toolSeq,
      });
      pendingBy.set(sid, p);
    } else if (pendingBy.get(sid)?.actions.get(ev.toolCallId)?.envRequest) {
      // 环境变量申请走专用通道；旧审批事件不得将其改写或带出旧 requestId。
      return;
    } else if (ev.smart) {
      /* 智能审批自动放行：后端已判定非危险并直接回 confirmed，卡片进入「已智能放行」态 */
      const cur = pendingBy.get(sid) ?? null;
      if (!cur) return;
      const p = cur;
      const existing = p.actions.get(ev.toolCallId);
      p.actions.set(ev.toolCallId, {
        ...(existing ?? { textLen: p.text.length, seq: ++toolSeq }),
        toolCallId: ev.toolCallId,
        tool: existing?.tool ?? ev.action,
        intent: ev.intent || existing?.intent || '',
        summary: ev.summary || existing?.summary || '',
        command: existing?.command,
        timeoutSeconds: existing?.timeoutSeconds,
        impact: ev.impact,
        status: 'smart',
        smartReason: ev.smartReason,
        textLen: existing?.textLen ?? p.text.length,
        seq: existing?.seq ?? ++toolSeq,
      });
      pendingBy.set(sid, p);
    } else {
      /* 审批请求（Agent 逐调用 / YOLO 极高风险转人工）：卡片进入审批态（显示意图 + 批准/拒绝按钮）。
         无条件置 approving——actionStart 已先行把卡片置为 running（YOLO）或 approving（Agent），
         审批事件本身即「等待人工决策」，保留 running 态会丢按钮 */
      notifyOwnerOnly('AI 操作等待审批', clipBody(ev.summary || ev.intent));
      const cur = pendingBy.get(sid) ?? null;
      if (!cur) return;
      const p = cur;
      const existing = p.actions.get(ev.toolCallId);
      p.actions.set(ev.toolCallId, {
        ...(existing ?? { textLen: p.text.length, seq: ++toolSeq }),
        toolCallId: ev.toolCallId,
        tool: existing?.tool ?? ev.action,
        intent: ev.intent || existing?.intent || '',
        summary: ev.summary || existing?.summary || '',
        command: existing?.command,
        timeoutSeconds: existing?.timeoutSeconds,
        requestId: ev.requestId,
        impact: ev.impact,
        status: 'approving',
        smartReason: ev.smartReason,
        textLen: existing?.textLen ?? p.text.length,
        seq: existing?.seq ?? ++toolSeq,
      });
      pendingBy.set(sid, p);
    }
  } else if (ev.type === 'envRequest') {
    // 仅建申请卡；值为空，名称/理由来自事件。所有值和回执只能走密码弹窗与后端命令。
    const cur = pendingBy.get(sid) ?? null;
    const p = cur;
    if (!p) return;
    const existing = p.actions.get(ev.toolCallId);
    if (existing?.status === 'succeeded' || existing?.status === 'rejected') return;
    const requestKey = `${eventContext!.project.id}:${sid}`;
    const requestId = existing?.requestId !== undefined ? existing.requestId : ev.requestId;
    if (existing?.requestId !== undefined && (requestId !== ev.requestId || existing.status !== 'approving')) return;
  if (existing?.envRequest && pendingBy.get(sid)?.actions.get(ev.toolCallId) !== existing) return;
    if (envRequestGen.get(requestKey)?.requestId === ev.requestId) envRequestGen.delete(requestKey);
    if (existing?.envRequest && existing.envRequest.name === ev.name && existing.envRequest.reason === ev.reason && existing.requestId === requestId) return;
  if (existing?.envRequest && existing.requestId === undefined) envRequestFinish(requestKey, existing);
    p.actions.set(ev.toolCallId, {
      toolCallId: ev.toolCallId,
      tool: 'request_env_var',
      intent: ev.reason,
      summary: ev.reason,
      envRequest: { name: ev.name, reason: ev.reason },
      requestId,
      status: 'approving',
      textLen: existing?.textLen ?? p.text.length,
      seq: existing?.seq ?? ++toolSeq,
    });
    pendingBy.set(sid, p);
  } else if (ev.type === 'ask') {
    const env = pendingBy.get(sid)?.actions.get(ev.toolCallId);
    if (env?.envRequest) envRequestFinish(`${eventContext!.project.id}:${sid}`, env);
    /* ask 工具（通用问答）：插入问答卡片（每问候选选项 + 自由输入框），
       提交/取消经 aiRespondAsk 回执（submitAsk/cancelAsk）；卡片终态由前端本地标记 */
    notifyOwnerOnly('AI 助手有问题等待回答', clipBody(ev.questions[0]?.question ?? ''));
    const cur = pendingBy.get(sid) ?? null;
    if (!cur) return;
    const p = cur;
    const existing = p.actions.get(ev.toolCallId);
    p.actions.set(ev.toolCallId, {
      toolCallId: ev.toolCallId,
      tool: 'ask',
      intent: `AI 助手提出了 ${ev.questions.length} 个问题`,
      summary: existing?.summary ?? '',
      askRequest: { questions: ev.questions },
      requestId: ev.requestId,
      status: 'approving',
      textLen: existing?.textLen ?? p.text.length,
      seq: existing?.seq ?? ++toolSeq,
    });
    pendingBy.set(sid, p);
  } else if (ev.type === 'confirm') {
    /* confirm 工具（通用是非确认）：插入确认卡片（确认/取消），经 aiRespondConfirm 回执 */
    notifyOwnerOnly('AI 助手请求确认', clipBody(ev.question));
    const cur = pendingBy.get(sid) ?? null;
    if (!cur) return;
    const p = cur;
    const existing = p.actions.get(ev.toolCallId);
    p.actions.set(ev.toolCallId, {
      toolCallId: ev.toolCallId,
      tool: 'confirm',
      intent: ev.question || existing?.intent || '',
      summary: existing?.summary ?? '',
      confirmRequest: { question: ev.question },
      requestId: ev.requestId,
      status: 'approving',
      textLen: existing?.textLen ?? p.text.length,
      seq: existing?.seq ?? ++toolSeq,
    });
    pendingBy.set(sid, p);
  } else if (ev.type === 'actionEnd') {
    /* 受控工具结束：更新终态（拒绝场景由前端本地标记，不走此事件） */
    const cur = pendingBy.get(sid) ?? null;
    if (!cur) return;
    const p = cur;
    const existing = p.actions.get(ev.toolCallId);
    if (existing) {
      existing.status = ev.isError ? 'failed' : 'succeeded';
      const isMcpLikeEnd = existing.tool.startsWith('mcp__') || existing.tool === 'codemode' || !!ev.parentToolCallId || existing.parentToolCallId != null;
      if (isMcpLikeEnd) {
        existing.mcpResult = ev.result ? String(ev.result).slice(0, 4000) : undefined;
        if (ev.mcpServer) existing.mcpServer = ev.mcpServer;
        if (ev.toolShort) existing.toolShort = ev.toolShort;
        if (Array.isArray(ev.calls)) {
          existing.codemodeCalls = ev.calls;
          for (const c of p.actions.values()) {
            if (c.parentToolCallId !== ev.toolCallId) continue;
            const hit = ev.calls.find((item) => item && item.id === c.toolCallId);
            if (hit && typeof hit.durationMs === 'number') c.durationMs = hit.durationMs;
            if (hit && hit.status === 'error' && c.status !== 'rejected') {
              c.status = 'failed';
              if (!c.mcpResult && hit.error) c.mcpResult = String(hit.error).slice(0, 2000);
            }
          }
        }
      } else {
        existing.result = ev.isError ? (existing.envRequest ? '工具调用失败' : ev.result ? ev.result.slice(0, 2000) : undefined) : '已保存到系统凭据库';
      }
      if (existing.envRequest) envRequestFinish(`${project?.id ?? ''}:${sid}`, existing);
    }
    pendingBy.set(sid, p);
    /* 远程写入与暂存工具完成 → 广播刷新暂存面板、diff 标签和输入区计数。
       本地 write/edit 不改远程文件，不触发（后端对远程 write/edit 不发 fs:changed，
       本地文件刷新走 fs:changed 事件，见 editor.ts）。 */
    const isRemoteFileOp = ['write', 'edit', 'delete_path'].includes(ev.tool) && !!existing?.serverId;
    if (ev.tool === 'run_command' || ev.tool === 'sftp_upload'
      || ev.tool === 'staging_restore' || ev.tool === 'staging_list' || ev.tool === 'staging_diff'
      || ev.tool === 'staging_add' || ev.tool === 'staging_clear'
      || isRemoteFileOp) {
      wbEvents.emit('staging-changed');
    }
    /* AI 目录暂存 / 清理结束（成功/失败）→ 收起底边栏进度（staging:progress 事件驱动显示，done 事件也会自动移除） */
    if (ev.tool === 'staging_add' || ev.tool === 'staging_clear') hideProgress(`staging:${project?.id ?? ''}:${sid}`);
  } else if (ev.type === 'segment') {
    /* 新一轮 assistant 消息分段（工具来回时），仅流式中有文本才分段 */
    const cur = pendingBy.get(sid) ?? null;
    if (cur && cur.phase === 'stream' && cur.text) {
      cur.text += '\n\n';
      pendingBy.set(sid, cur);
    }
  } else if (ev.type === 'stagedQueue') {
    eventContext?.stagedVersions.set(sid, (eventContext.stagedVersions.get(sid) ?? 0) + 1);
    if (eventContext) mergeStagedSnapshot(eventContext, sid, ev.items);
  } else if (ev.type === 'stagedDelivered') {
    eventContext?.stagedVersions.set(sid, (eventContext.stagedVersions.get(sid) ?? 0) + 1);
    deliverStagedMessage(sid, ev.id, ev.message);
  } else if (ev.type === 'stagedError') {
    eventContext?.stagedVersions.set(sid, (eventContext.stagedVersions.get(sid) ?? 0) + 1);
    stagedBy.set(sid, (stagedBy.get(sid) ?? []).filter((item) => item.id !== ev.id));
    toast(ev.message, 'error');
  } else if (ev.type === 'done') {
    finalize(sid);
  } else if (ev.type === 'settled') {
    /* 回合以 error 收尾（不发 done）：把已流出的正文定稿落盘，否则只活在内存流式
       气泡里，下一条消息的 emptyPending / 切会话 / 退出进程都会把它丢掉 */
    finalizeInterrupted(sid);
  } else if (ev.type === 'notice') {
    /* 后端会话自愈提示（发送前自动修复 / 终态错误后检测到损坏）：纯信息提示，
       不进对话历史，也不依赖 pending（修复可能发生在回合开始前或结束后） */
    toast(ev.message, 'info', 6000);
  } else {
    console.error('[AI] 事件错误:', ev.message);
    /* 保留本回合已积累的文本/工具行/动作卡：瞬时错误后 pi 自动重试成功时，后续 delta
       会把错误气泡复活为流式（见 delta 分支），回合现场与动作卡审计（collectActions）
       不应随错误气泡清空。文本一律沿用 cur.text（不再要求 phase==='stream'）——
       同一回合连发多个错误事件时，后来的那个不能把先前已流出的正文重置成空串。
       pending 为 null（回合已结束/中断）时丢弃：不复活错误气泡。 */
    const cur = pendingBy.get(sid) ?? null;
    if (!cur) return;
    pendingBy.set(sid, {
      phase: 'error',
      text: cur.text,
      error: ev.message,
      tools: cur.tools,
      actions: cur.actions,
    });
  }
  if (eventContext === viewContext && sid === activeSessionId && !unmounted) {
    if (ev.type === 'stagedQueue' || ev.type === 'stagedError') {
      renderStagedCards();
      return;
    }
    /* delta 高频到达（每秒数十条）：rAF 合帧只增量更新流式气泡，历史节点不动；
       其余事件低频，同步渲染（含 finalize 后追加定稿消息） */
    if (ev.type === 'delta') schedulePendingRender();
    else if (ev.type === 'thinking') scheduleThinkingRender();
    else refreshActive();
    renderSessionBar();
  }
}

/** 把瞬时动作卡整理为持久化审计记录（最终状态；未收到终态的执行中按已批准） */
function collectActions(p: Pending): AiActionRecord[] {
  return [...p.actions.values()].map((a) => ({
    toolCallId: a.toolCallId,
    tool: a.tool,
    intent: a.intent,
    summary: a.summary,
    status: a.status === 'rejected'
      ? 'rejected'
      : a.status === 'failed'
        ? 'failed'
        : a.status === 'succeeded'
          ? 'succeeded'
          : 'approved',
    timeoutSeconds: a.timeoutSeconds,
    textLen: a.textLen,
    seq: a.seq,
    mcpServer: a.mcpServer,
    toolShort: a.toolShort,
    parentToolCallId: a.parentToolCallId,
    argsText: a.argsText,
    mcpResult: a.mcpResult,
    codemodeJs: a.codemodeJs,
    codemodeCalls: a.codemodeCalls,
    durationMs: a.durationMs,
  }));
}

/** 把非受控工具活动行整理为持久化记录（随折叠工具摘要明细展示） */
function collectToolLines(p: Pending): AiToolLineRecord[] {
  return p.tools.map((t) => ({ tool: t.tool, label: t.label, count: t.count, textLen: t.textLen, seq: t.seq }));
}

/** 追加一条助手历史消息（done 定稿与错误/中止定稿共用同一形态）；
 *  工具动作与非受控工具行一并持久化，历史渲染时统一折叠为小字摘要 */
function pushAssistantMessage(
  s: ChatSession,
  text: string,
  actions: AiActionRecord[],
  toolLines: AiToolLineRecord[] = [],
): void {
  s.messages.push({
    role: 'assistant',
    content: text,
    snapshots: [],
    fileRefs: [],
    serverRefs: [],
    pathRefs: [],
    browserRefs: [],
    skillRefs: [],
    noteRefs: [],
    actions,
    toolLines: toolLines.map((t) => ({ ...t })),
    ts: Date.now(),
  });
}

/** done：把流式文本定稿为 assistant 消息并落盘（错误气泡不进历史）；零增量 done 给占位文案 */
function finalize(sid: string): void {
  const s = sessions.get(sid);
  const p = pendingBy.get(sid) ?? null;
  pendingBy.set(sid, null);
  if (!s || !p || p.phase !== 'stream') {
    if (s) persistSession(s);
    return;
  }
  const hasText = !!p.text.trim();
  const text = hasText ? p.text : '（AI 未返回内容，请重试或检查模型配置）';
  pushAssistantMessage(s, text, collectActions(p), collectToolLines(p));
  persistSession(s);
  /* 任务完成系统通知（开关与窗口焦点过滤在 shared/notify.ts）；错误/中止与空回复占位不发 */
  if (hasText) notifyOwnerOnly('AI 任务完成', clipBody(`${s.title}：${text}`));
  if (sid === activeSessionId) renderSessionBar();
}

/** 错误/中止收尾定稿（settled 事件调用）：把 pending 里已流出的正文追加为历史消息并落盘。
 *  与 finalize 的关键差别：不把 pending 置空——错误气泡要继续展示报错原因，只把正文交出去
 *  （气泡内的 text 清空，避免与历史消息重复显示）。
 *  只在 pending 仍是错误相时定稿：用户已经发出下一轮（pending 换成新一轮）时迟到到达的
 *  settled 不得把新一轮的正文提前固化。 */
function finalizeInterrupted(sid: string): void {
  const s = sessions.get(sid);
  const p = pendingBy.get(sid) ?? null;
  if (!s || !p || p.phase !== 'error' || (!p.text.trim() && p.actions.size === 0 && p.tools.length === 0)) {
    if (s) persistSession(s);
    return;
  }
  pushAssistantMessage(s, p.text, collectActions(p), collectToolLines(p));
  pendingBy.set(sid, { phase: 'error', text: '', error: p.error, tools: [], actions: new Map() });
  persistSession(s);
  if (sid === activeSessionId) renderSessionBar();
}

/** 显式停止当前会话：中止后端并把手头文本定稿；切换会话不调用此函数。 */
function leaveSession(sid: string, ctx: ProjectContext | null = viewContext): void {
  if (!ctx) return;
  const p = ctx.pendingBy.get(sid) ?? null;
  resetEnvRequests(`${ctx.project.id}:${sid}`, ctx);
  ctx.pendingBy.set(sid, null);
  ctx.stoppedSessions.add(sid);
  const cancelled = ctx.stagedCancelRequested.get(sid) ?? new Set<string>();
  for (const id of ctx.stagedSubmitting.get(sid) ?? []) cancelled.add(id);
  ctx.stagedCancelRequested.set(sid, cancelled);
  ctx.stagedBy.set(sid, []);
  ctx.stagedVersions.set(sid, (ctx.stagedVersions.get(sid) ?? 0) + 1);
  if (viewContext === ctx && ctx.activeSessionId === sid) renderStagedCards();
  /* 不限定 stream 相：错误相里同样存在已流出的正文（停止键/模式切换打断时），
     丢掉它正是「最后一段输出被吞」的来源 */
  if (p && (p.text.trim() || p.actions.size > 0 || p.tools.length > 0)) {
    const s = ctx.sessions.get(sid);
    if (s) {
      pushAssistantMessage(s, p.text, collectActions(p), collectToolLines(p));
      void persistSession(s, ctx);
    }
  }
  void aiAbort(`${ctx.project.id}:${sid}`).catch(() => { /* 后端无进程时静默 */ });
}

/** 模式切换跨「仅建议」边界时后端会重启本项目全部 pi 进程：把所有会话的生成中文本
 *  定稿并中止后端（与 leaveSession 同语义，逐会话处理） */
function leaveAllSessions(ctx: ProjectContext | null = viewContext): void {
  if (!ctx) return;
  [...ctx.sessions.keys()].forEach((sid) => leaveSession(sid, ctx));
}

/* ---------- 会话归档(转录 → sessionArchive → 前端移除;数据仍在 aishell.json,archived 标记) ---------- */

/** 转录大小上限:超长截断保留尾部(归档语义上近期内容更重要),头部标注截断标记 */
const TRANSCRIPT_MAX_BYTES = 64 * 1024;

/** 拼会话转录:标题 + [用户]/[AI] 逐条 content(不含快照/引用展开;LLM 只看对话正文) */
function buildTranscript(session: ChatSession): string {
  let out = `会话标题: ${session.title}\n\n`;
  for (const m of session.messages) {
    out += `[${m.role === 'user' ? '用户' : 'AI'}]\n${m.content}\n\n`;
  }
  if (out.length > TRANSCRIPT_MAX_BYTES) {
    const tail = out.slice(out.length - TRANSCRIPT_MAX_BYTES);
    // 截断点回退到最近的消息边界,避免从一条消息中间切开
    const boundary = tail.indexOf('\n\n[');
    out = `（转录过长,已截断早期内容）\n\n${boundary > 0 ? tail.slice(boundary + 2) : tail}`;
  }
  return out;
}

/** 归档后自动接受暂存区剩余变更(归档入口已向用户警告);失败不阻塞收尾,条目保留由用户处理 */
async function acceptStagingOnArchive(pid: string, sid: string): Promise<void> {
  try {
    const entries = await stagingList(pid, sid);
    for (const e of entries) {
      await stagingAccept(pid, sid, e.entryId);
    }
    if (entries.length > 0) wbEvents.emit('staging-changed');
  } catch (err) {
    toast(`暂存区变更自动接受失败：${String(err)}`, 'error');
  }
}

/** 归档成功后的前端收尾:移除会话 + 退订 + 活跃会话补位 + 通知笔记面板/打开笔记 */
function afterArchived(ctx: ProjectContext, sid: string, notePath: string): void {
  void acceptStagingOnArchive(ctx.project.id, sid);
  ctx.sessions.delete(sid);
  ctx.pendingBy.delete(sid);
  ctx.subscriptions.get(sid)?.();
  ctx.subscriptions.delete(sid);
  wbEvents.emit('notes-changed');
  if (viewContext === ctx) {
    if (ctx.activeSessionId === sid) {
      ctx.activeSessionId = '';
      ensureActiveSession(ctx);
    }
    activeSessionId = ctx.activeSessionId;
    renderSessionBar();
    renderHistory();
    updateSendBtn();
    void refreshStagingNotice();
  }
  if (notePath) {
    openNote(notePath);
    toast('已归档并生成笔记', 'success');
  } else {
    toast('会话已归档', 'success');
  }
}

/** 归档入口(右键菜单「归档会话」):暂存区未审查变更警告 → 拼转录 → ArchiveModal → sessionArchive → 收尾 */
function archiveSession(pid: string, sid: string): void {
  const ctx = viewContext;
  if (!ctx || ctx.project.id !== pid) return;
  const session = ctx.sessions.get(sid);
  if (!session) return;
  const openModal = (): void => openArchiveModal({
    sessionTitle: session.title,
    onConfirm: ({ mode, title, dirRel, noteRel }) => sessionArchive({
      projectId: pid,
      sessionId: sid,
      mode,
      title,
      dirRel,
      noteRel,
      transcript: buildTranscript(session),
    }),
    onDone: (notePath) => afterArchived(ctx, sid, notePath),
  });
  /* 暂存区还有未接受变更时先警告:归档后这些变更将被自动接受(查询失败不阻塞归档) */
  void stagingList(pid, sid).then(async (entries) => {
    if (entries.length > 0) {
      const ok = await confirmDialog({
        title: '归档会话',
        message: `当前会话暂存区还有 ${entries.length} 个变更未审查，归档后自动接受所有变更。`,
        okText: '继续归档',
      });
      if (!ok) return;
    }
    openModal();
  }).catch(() => openModal());
}

/** 修复会话入口(右键菜单「修复会话」):确认 → ai_repair_session(后端杀会话进程 + 校验修复
 *  sessions jsonl 的孤儿/缺失工具结果配对)→ 报告反馈。修复的是模型上下文文件;显示历史在
 *  aishell.json、与该文件独立,界面无需刷新;下一条消息自动按修复后文件懒重启 pi。 */
function repairSession(pid: string, sid: string): void {
  void confirmDialog({
    title: '修复会话',
    message: '将重启该会话的 AI 进程，并检查修复会话历史文件（清理孤儿工具结果、补齐缺失结果；修复前自动备份 .jsonl.bak）。不影响已显示的对话内容，也不影响其他会话。',
    okText: '开始修复',
  }).then(async (ok) => {
    if (!ok) return;
    try {
      const r = await aiRepairSession(pid, sid);
      if (!r.changed) {
        toast('未发现结构问题，会话进程已重启', 'success');
        return;
      }
      const fixes: string[] = [];
      if (r.removedOrphanToolResults > 0) fixes.push(`清理孤儿工具结果 ${r.removedOrphanToolResults} 条`);
      if (r.filledMissingToolResults > 0) fixes.push(`补齐缺失工具结果 ${r.filledMissingToolResults} 条`);
      if (r.droppedMalformed > 0) fixes.push(`丢弃损坏行 ${r.droppedMalformed} 行`);
      void confirmDialog({
        title: '修复会话完成',
        message: `会话进程已重启；历史文件共 ${r.totalLines} 行，修复内容如下（原文件已备份为 .jsonl.bak）：`,
        list: fixes,
        okText: '知道了',
      });
    } catch (err) {
      toast(`修复会话失败：${String(err)}`, 'error');
    }
  });
}

/** 生成笔记入口(右键菜单「生成笔记」):与归档共用对话框/LLM 整理,但不归档、不动暂存区,会话保持活跃 */
function generateSessionNote(pid: string, sid: string): void {
  const ctx = viewContext;
  if (!ctx || ctx.project.id !== pid) return;
  const session = ctx.sessions.get(sid);
  if (!session) return;
  openArchiveModal({
    variant: 'note',
    sessionTitle: session.title,
    onConfirm: ({ mode, title, dirRel, noteRel }) => sessionNote({
      mode: mode === 'update' ? 'update' : 'new', // note 变体无仅归档模式,防御性收敛
      title,
      dirRel,
      noteRel,
      transcript: buildTranscript(session),
    }),
    onDone: (notePath) => {
      wbEvents.emit('notes-changed');
      openNote(notePath);
      toast('已生成笔记', 'success');
    },
  });
}

/** session_upsert 单次调用给 20s 上限，失败按 2s/4s/6s 退避重试 3 次；
 *  防止一次 IPC/写盘抖动让整轮对话只活在某个窗口的内存里。 */
const PERSIST_CALL_TIMEOUT_MS = 20_000;
const PERSIST_MAX_RETRIES = 3;

function sessionUpsertBounded(projectId: string, snapshot: ChatSession): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`session_upsert 超时（${PERSIST_CALL_TIMEOUT_MS}ms 未返回）`)),
      PERSIST_CALL_TIMEOUT_MS,
    );
    sessionUpsert(projectId, snapshot).then(
      () => { clearTimeout(timer); resolve(); },
      (err) => { clearTimeout(timer); reject(err instanceof Error ? err : new Error(String(err))); },
    );
  });
}

function enqueueSessionSnapshot(target: ProjectContext, snapshot: ChatSession): Promise<void> {
  const key = `${target.project.id}:${snapshot.id}`;
  const previous = target.persistQueues.get(key) ?? Promise.resolve();
  const run = async (): Promise<void> => {
    for (let attempt = 0; ; attempt++) {
      try {
        await sessionUpsertBounded(target.project.id, snapshot);
        return;
      } catch (err) {
        if (attempt >= PERSIST_MAX_RETRIES) {
          console.error('[AI] 会话保存失败（含重试）:', key, err);
          if (!unmounted && viewContext === target) toast(`会话保存失败：${String(err)}`, 'error');
          throw err;
        }
        await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
      }
    }
  };
  let current: Promise<void>;
  current = previous
    .catch(() => { /* 上一次失败不阻塞后续快照 */ })
    .then(run)
    .finally(() => {
      if (target.persistQueues.get(key) === current) target.persistQueues.delete(key);
    });
  target.persistQueues.set(key, current);
  /* 大量调用点是 fire-and-forget；注册拒绝处理器避免未处理异常，返回值仍可供 flush await。 */
  void current.catch(() => { /* 终态错误已在 run 中记录 */ });
  return current;
}

function persistSession(s: ChatSession, ctx: ProjectContext | null = eventContext ?? viewContext, force = false): Promise<void> {
  const target = ctx ?? eventContext ?? viewContext;
  if (!target) return Promise.resolve();
  /* 分离期间只有独立窗口拥有完整用户消息；宿主后台事件上下文缺少 user 快照，
     禁止它整份覆盖独立窗口的持久化历史。显式 flush/退出兜底可强制写。 */
  if (!force && isAiDetached(target.project.id) && panelOptions.detach?.role !== 'detached') {
    return Promise.resolve();
  }
  return enqueueSessionSnapshot(target, cloneChatSession(s));
}

function sessionLastActivity(s: ChatSession): number {
  for (let i = s.messages.length - 1; i >= 0; i--) {
    const ts = s.messages[i]?.ts;
    if (ts) return ts;
  }
  return 0;
}

/** 会话按最近活跃排序：最后一条带时间戳的消息倒序；无消息会话退回插入序（后建在前）。 */
function sortSessionsByRecency(list: ChatSession[]): ChatSession[] {
  const order = new Map<string, number>();
  let idx = 0;
  sessions.forEach((s) => { order.set(s.id, idx++); });
  return [...list].sort((a, b) => {
    const diff = sessionLastActivity(b) - sessionLastActivity(a);
    return diff !== 0 ? diff : (order.get(b.id) ?? 0) - (order.get(a.id) ?? 0);
  });
}

/** 快捷下拉只显示：当前会话 + 全部置顶会话 + 未置顶里最近 5 个会话（去重，当前会话在最前）。 */
function quickSessionList(): ChatSession[] {
  const out: ChatSession[] = [];
  const seen = new Set<string>();
  const push = (s: ChatSession | undefined): void => {
    if (s && !seen.has(s.id)) { seen.add(s.id); out.push(s); }
  };
  push(sessions.get(activeSessionId));
  sortSessionsByRecency([...sessions.values()].filter((s) => s.pinned === true)).forEach(push);
  sortSessionsByRecency([...sessions.values()].filter((s) => s.pinned !== true)).slice(0, 5).forEach(push);
  return out;
}

function renderSessionBar(): void {
  const current = sessions.get(activeSessionId);
  const label = sessionSelect.querySelector('.ai-session-current');
  if (label) label.textContent = current?.title ?? (sessions.size ? '选择会话' : '加载会话中…');
  sessionMenu.innerHTML = '';
  for (const s of quickSessionList()) {
    const option = document.createElement('button');
    option.type = 'button';
    option.className = 'ai-session-option';
    option.dataset.sessionId = s.id;
    option.setAttribute('role', 'option');
    option.setAttribute('aria-current', String(s.id === activeSessionId));
    const pinTag = s.pinned ? `<span class="ai-session-pin-tag" title="已置顶">${icon('pin')}</span>` : '';
    option.innerHTML = `${pinTag}<span class="ai-session-title">${escapeHtml(s.title)}</span>`;
    if (isGenerating(s.id)) {
      const loading = document.createElement('span');
      loading.className = 'ai-session-loading';
      loading.setAttribute('role', 'status');
      loading.setAttribute('aria-label', '生成中');
      loading.innerHTML = icon('loader');
      option.appendChild(loading);
    }
    sessionMenu.appendChild(option);
  }
  const moreBtn = document.createElement('button');
  moreBtn.type = 'button';
  moreBtn.className = 'ai-session-menu-more';
  moreBtn.dataset.openSessionManage = '1';
  moreBtn.innerHTML = `${icon('list')}<span>会话管理（全部会话、置顶、重命名）…</span>`;
  sessionMenu.appendChild(moreBtn);
  sessionSelect.setAttribute('aria-expanded', String(sessionMenuOpen));
  renderSessionManageList();
}

/** 渲染会话管理面板列表：支持关键字过滤、置顶分组、行内重命名、pin 与归档。 */
function renderSessionManageList(): void {
  if (!sessionManageOpen || !sessionManageList) return;
  /* 行内重命名期间不重建列表，避免后台消息定稿刷新会话栏时清掉正在输入的文本 */
  if (renamingSessionId !== null && sessionManageList.querySelector('.ai-session-rename-input')) return;
  sessionManageList.innerHTML = '';
  const q = sessionManageQuery.trim().toLowerCase();
  const all = sortSessionsByRecency([...sessions.values()].filter((s) => !q || s.title.toLowerCase().includes(q)));
  const pinned = all.filter((s) => s.pinned === true);
  const unpinned = all.filter((s) => s.pinned !== true);

  const appendGroup = (title: string): void => {
    const head = document.createElement('div');
    head.className = 'ai-manage-group';
    head.textContent = title;
    sessionManageList.appendChild(head);
  };
  const appendRow = (s: ChatSession): void => {
    const row = document.createElement('div');
    row.className = `ai-manage-row${s.id === activeSessionId ? ' is-active' : ''}`;
    row.dataset.manageSid = s.id;
    if (renamingSessionId === s.id) {
      const inputEl = document.createElement('input');
      inputEl.type = 'text';
      inputEl.className = 'input ai-session-rename-input';
      inputEl.value = s.title;
      inputEl.maxLength = 80;
      inputEl.spellcheck = false;
      inputEl.dataset.renameInput = s.id;
      row.appendChild(inputEl);
      sessionManageList.appendChild(row);
      inputEl.focus();
      inputEl.select();
      return;
    }
    const generating = isGenerating(s.id);
    row.innerHTML = `
      <button type="button" class="ai-manage-main" data-manage-open="${escapeHtml(s.id)}" title="切换到该会话">
        <span class="ai-manage-name">${escapeHtml(s.title)}</span>
        ${generating ? `<span class="ai-session-loading" role="status" aria-label="生成中">${icon('loader')}</span>` : ''}
      </button>
      <button type="button" class="ai-manage-act${s.pinned ? ' is-pinned' : ''}" data-manage-act="pin" title="${s.pinned ? '取消置顶' : '置顶会话'}" aria-label="${s.pinned ? '取消置顶' : '置顶会话'}">${icon('pin')}</button>
      <button type="button" class="ai-manage-act" data-manage-act="rename" title="重命名" aria-label="重命名">${icon('pencil')}</button>
      <button type="button" class="ai-manage-act" data-manage-act="archive" title="${generating ? '会话正在生成中，请先停止或等待完成' : '归档会话'}" aria-label="归档会话"${generating ? ' disabled' : ''}>${icon('archive')}</button>`;
    sessionManageList.appendChild(row);
  };

  if (!all.length) {
    sessionManageList.innerHTML = `<div class="ai-manage-empty">${q ? '没有匹配的会话' : '暂无会话'}</div>`;
    return;
  }
  if (pinned.length) {
    appendGroup(`置顶（${pinned.length}）`);
    pinned.forEach(appendRow);
  }
  if (unpinned.length) {
    if (pinned.length) appendGroup('全部会话');
    unpinned.forEach(appendRow);
  }
}

function finishRenameSession(sid: string, commit: boolean, inputEl: HTMLInputElement): void {
  if (renamingSessionId !== sid) return;
  renamingSessionId = null;
  const ctx = viewContext;
  const s = sessions.get(sid);
  const nextTitle = inputEl.value.replace(/\s+/g, ' ').trim();
  if (!commit || !ctx || !s) {
    renderSessionManageList();
    return;
  }
  if (!nextTitle) {
    toast('会话名称不能为空', 'error');
    renderSessionManageList();
    return;
  }
  if (nextTitle === s.title) {
    renderSessionManageList();
    return;
  }
  if ([...nextTitle].length > 80) {
    toast('会话名称最长 80 个字符', 'error');
    renderSessionManageList();
    return;
  }
  const prevTitle = s.title;
  const prevAuto = s.autoTitleTriggered;
  /* 手动命名置 autoTitleTriggered=true，避免后续首条消息自动标题覆盖；后端同样保护 */
  s.title = nextTitle;
  s.autoTitleTriggered = true;
  renderSessionBar();
  sessionSetMeta(ctx.project.id, sid, { title: nextTitle }).catch((err) => {
    if (sessions.get(sid) === s) {
      s.title = prevTitle;
      s.autoTitleTriggered = prevAuto;
      renderSessionBar();
    }
    toast(`重命名失败：${String(err)}`, 'error');
  });
}

function toggleSessionPin(sid: string): void {
  const ctx = viewContext;
  const s = sessions.get(sid);
  if (!ctx || !s) return;
  const prev = s.pinned === true;
  s.pinned = !prev;
  renderSessionBar();
  sessionSetMeta(ctx.project.id, sid, { pinned: !prev }).catch((err) => {
    if (sessions.get(sid) === s) {
      s.pinned = prev;
      renderSessionBar();
    }
    toast(`置顶设置失败：${String(err)}`, 'error');
  });
}

function closeSessionManage(): void {
  sessionManageOpen = false;
  renamingSessionId = null;
  if (sessionManagePanel) sessionManagePanel.hidden = true;
  if (sessionManageBtn) sessionManageBtn.setAttribute('aria-expanded', 'false');
}

function openSessionManage(): void {
  if (!sessionManagePanel || !sessionManageBtn) return;
  closeSessionMenu();
  sessionManageOpen = true;
  sessionManagePanel.hidden = false;
  sessionManageBtn.setAttribute('aria-expanded', 'true');
  renderSessionManageList();
}

function toggleSessionManage(): void {
  if (sessionManageOpen) closeSessionManage();
  else openSessionManage();
}

function closeSessionMenu(): void {
  sessionMenuOpen = false;
  if (sessionMenu) sessionMenu.hidden = true;
  if (sessionSelect) sessionSelect.setAttribute('aria-expanded', 'false');
}

function toggleSessionMenu(): void {
  sessionMenuOpen = !sessionMenuOpen;
  if (sessionMenuOpen) closeSessionManage();
  sessionMenu.hidden = !sessionMenuOpen;
  sessionSelect.setAttribute('aria-expanded', String(sessionMenuOpen));
  if (sessionMenuOpen) {
    const current = sessionMenu.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(activeSessionId)}"]`);
    current?.focus();
  }
}

function selectSession(sid: string): void {
  if (!sessions.has(sid)) return;
  activeSessionId = sid;
  saveViewContext();
  closeSessionMenu();
  renderSessionBar();
  renderHistory();
  updateSendBtn();
  void refreshStagingNotice();
}

/* ---------- 聊天渲染 ---------- */
function scrollBottom(): void {
  chat.scrollTop = chat.scrollHeight;
}

function renderHistory(): void {
  /* 全量重建（挂载/切会话/发送等低频路径）：重置全部增量缓存，
     msgEls/pendingEl 重新登记（高频流式路径见 schedulePendingRender/refreshActive） */
  cancelPendingRender();
  chat.innerHTML = '';
  msgEls = [];
  segCache.clear();
  fixedParts = [];
  cardEls.clear();
  const s = sessions.get(activeSessionId);
  if (s) {
    s.messages.forEach((m) => {
      const el = renderMessage(m, activeSessionId);
      msgEls.push(el);
      chat.appendChild(el);
    });
  }
  pendingEl = null;
  const pend = pendingBy.get(activeSessionId) ?? null;
  if (pend) replacePending(renderPending(pend));
  renderStagedCards();
  pinThinkLine();
  scrollBottom();
}

/** 取消挂起的流式帧渲染（低频同步渲染/全量重建前调用，避免旧帧覆盖新状态） */
function cancelPendingRender(): void {
  if (rafId != null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
}

/** 取消挂起的思考预览帧（卸载/重建时调用）。 */
function cancelThinkingRender(): void {
  if (thinkRafId != null) {
    cancelAnimationFrame(thinkRafId);
    thinkRafId = null;
  }
}

/** 秒表文案：从首个思维链增量起算，最少显示 1 秒（「深度思考 0 秒」观感不好）。 */
function thinkLabel(startedAt: number): string {
  return `深度思考 ${Math.max(1, Math.floor((Date.now() - startedAt) / 1000))} 秒`;
}

/** 思维链预览组件：第一行计时，第二行单行尾部跟随（文本走转义，不按 markdown 渲染）。 */
function renderThinkingHtml(t: NonNullable<Pending['thinking']>): string {
  return `<div class="ai-think"><div class="ai-think-label">${thinkLabel(t.startedAt)}</div>`
    + `<div class="ai-think-line"><span class="ai-think-text">${escapeHtml(t.text)}</span></div></div>`;
}

/** 把单行滚到最右端：新内容从右侧进入，滚动速度 = 模型输出速度。
 *  固定周期的 CSS 跑马灯在 100+ tps 下会严重滞后，这里改为每次增量直接跟到尾部。 */
function pinThinkLine(): void {
  const line = pendingEl?.querySelector<HTMLElement>('.ai-think-line');
  if (line) line.scrollLeft = line.scrollWidth;
}

/** thinking_delta 高频路径：只更新已有组件的文本/秒数，不重建气泡——重建会让
 *  第二行跑马灯动画从头开始，视觉上每来一个 delta 就跳一下。首次出现或气泡刚被
 *  其它事件重建时走一次完整 renderPending。 */
function scheduleThinkingRender(): void {
  if (thinkRafId != null) return;
  thinkRafId = requestAnimationFrame(() => {
    thinkRafId = null;
    if (unmounted || !chat.isConnected) return;
    renderThinkingFrame();
    scrollBottom();
  });
}

function renderThinkingFrame(): void {
  const p = pendingBy.get(activeSessionId) ?? null;
  if (!p?.thinking) return;
  const label = pendingEl?.querySelector<HTMLElement>('.ai-think-label');
  const text = pendingEl?.querySelector<HTMLElement>('.ai-think-text');
  if (!label || !text) {
    replacePending(renderPending(p));
  } else {
    text.textContent = p.thinking.text;
    label.textContent = thinkLabel(p.thinking.startedAt);
  }
  pinThinkLine();
}

/** 思考秒表：thinking_delta 之间可能静默数秒，靠 1s 心跳刷新第一行；
 *  当前上下文所有会话都不再思考时自动停止。 */
function ensureThinkTimer(): void {
  if (thinkTimerId != null) return;
  thinkTimerId = window.setInterval(() => {
    if (unmounted) {
      stopThinkTimer();
      return;
    }
    const anyThinking = [...pendingBy.values()].some((p) => p?.thinking);
    if (!anyThinking) {
      stopThinkTimer();
      return;
    }
    const p = pendingBy.get(activeSessionId) ?? null;
    if (!p?.thinking) return;
    const label = pendingEl?.querySelector<HTMLElement>('.ai-think-label');
    if (label) label.textContent = thinkLabel(p.thinking.startedAt);
  }, 1000);
}

function stopThinkTimer(): void {
  if (thinkTimerId != null) {
    window.clearInterval(thinkTimerId);
    thinkTimerId = null;
  }
}

/** delta 高频路径：rAF 合帧，一帧至多渲染一次流式气泡（历史节点不动；
 *  窗口最小化等 rAF 暂停场景由 done 事件的同步渲染兜底最终状态） */
function schedulePendingRender(): void {
  if (rafId != null) return;
  rafId = requestAnimationFrame(() => {
    rafId = null;
    if (unmounted || !chat.isConnected) return;
    renderPendingBubble();
    scrollBottom();
    updateSendBtn();
  });
}

/** 低频事件（工具/审批/分段/done/error）同步渲染：只追加新历史消息节点（finalize 定稿
 *  push 的消息）+ 重建流式气泡，不再全量重建整个聊天区；历史节点跨渲染复用。 */
function refreshActive(): void {
  cancelPendingRender();
  const s = sessions.get(activeSessionId);
  if (s) {
    while (msgEls.length < s.messages.length) {
      const m = s.messages[msgEls.length];
      const el = renderMessage(m, activeSessionId);
      msgEls.push(el);
      chat.insertBefore(el, pendingEl); // pendingEl 为 null 时等价 appendChild
    }
  }
  /* 卡片状态可能已变（批准/执行/终态）：卡 DOM 缓存作废；文本段缓存保留
     （低频事件不改文本内容，段校验失败也会自动全量重渲兜底） */
  cardEls.clear();
  const pend = pendingBy.get(activeSessionId) ?? null;
  if (pend) replacePending(renderPending(pend));
  else if (pendingEl) {
    pendingEl.remove();
    pendingEl = null;
  }
  renderStagedCards();
  if (pend?.thinking) ensureThinkTimer();
  pinThinkLine();
  scrollBottom();
  updateSendBtn();
}

/** 替换/追加当前流式气泡节点 */
function replacePending(el: HTMLElement): void {
  if (pendingEl) pendingEl.replaceWith(el);
  else chat.appendChild(el);
  pendingEl = el;
}

/** 流式气泡渲染（rAF 帧路径）：stream 有文本走增量组装（段/卡缓存），其余相位
 *  （typing/error/尚无文本）无高频变化，直接复用 innerHTML 全量版 renderPending。 */
function renderPendingBubble(): void {
  const p = pendingBy.get(activeSessionId) ?? null;
  if (!p) {
    if (pendingEl) {
      pendingEl.remove();
      pendingEl = null;
    }
    return;
  }
  /* 思考预览是高频增量：只原地更新两行内容，不重建气泡（重建会重置跑马灯动画） */
  if (p.thinking) {
    renderThinkingFrame();
    return;
  }
  if (p.phase !== 'stream' || !p.text) {
    replacePending(renderPending(p));
    return;
  }
  const wrap = document.createElement('div');
  wrap.className = 'ai-msg ai';
  const bubble = document.createElement('div');
  bubble.className = 'ai-bubble';
  const textEl = document.createElement('div');
  textEl.className = 'ai-text';
  appendStreamBody(textEl, p, activeSessionId);
  bubble.appendChild(textEl);
  wrap.appendChild(bubble);
  replacePending(wrap);
}

/** 工具行/动作卡统一为时序条目：按 textLen 锚点穿插进文本，同锚点按到达序号排序 */
interface StreamItem {
  el?: HTMLElement;
  html?: string;
  textLen?: number;
  seq?: number;
}

/** 流式体增量组装（语义与 interleaveActions 字符串版逐条对齐）：锚点条目（动作卡 +
 *  工具行）按 textLen 升序、同锚点按 seq 穿插文本段，无锚点条目排文本末尾；全部条目
 *  无锚点时整组前置（与原 renderPending 一致，typing 相位尚无文本时即此形态）。
 *  文本段经 appendSegNodes 复用缓存节点，卡片经 reuseCard 复用 DOM（append 移动）。 */
function appendStreamBody(container: HTMLElement, p: Pending, sid: string): void {
  const items: StreamItem[] = [
    ...p.tools.map((t) => ({ el: toolLineEl(t), textLen: t.textLen, seq: t.seq })),
    ...[...p.actions.values()].filter((c) => !c.parentToolCallId).map((c) => ({ el: reuseCard(c, sid, [...p.actions.values()]), textLen: c.textLen, seq: c.seq })),
  ];
  const anchored = items.some((i) => i.textLen != null);
  if (!anchored) {
    items.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
    items.forEach((i) => container.appendChild(i.el!));
    if (p.text) appendSegNodes(container, p.text, 0);
    return;
  }
  const sorted = items.slice().sort((a, b) =>
    (a.textLen ?? Infinity) - (b.textLen ?? Infinity) || (a.seq ?? 0) - (b.seq ?? 0));
  let last = 0;
  for (const i of sorted) {
    const at = Math.min(i.textLen ?? p.text.length, p.text.length);
    if (at > last) appendSegNodes(container, p.text.slice(last, at), last);
    container.appendChild(i.el!);
    last = at;
  }
  if (last < p.text.length) appendSegNodes(container, p.text.slice(last), last);
}

/** 工具行元素（每帧重建：数量少、无内部状态；相邻重复折叠为 ×N 后缀） */
function toolLineEl(t: ToolLine): HTMLElement {
  const line = document.createElement('div');
  line.className = 'ai-tool-line';
  line.innerHTML = `${icon('wrench')}${escapeHtml(t.label)}${t.count > 1 ? ` ×${t.count}` : ''}`;
  return line;
}

/** 动作卡 DOM 复用：delta 帧渲染间卡状态不变，直接移动已有节点（低频事件重建
 *  气泡时 cardEls 已清空，此处按需重建） */
function cardSignature(a: ActionCard, allActions?: readonly ActionCard[]): string {
  const kids = a.tool === 'codemode'
    ? (allActions ?? []).filter((x) => x.parentToolCallId === a.toolCallId).map((c) => [c.toolCallId, c.status, c.requestId, c.mcpResult, c.durationMs, c.argsText])
    : null;
  return JSON.stringify([a.status, a.requestId, a.summary, a.intent, a.result, a.mcpResult, a.argsText, a.codemodeJs, a.codemodeCalls, a.mcpServer, kids]);
}

function reuseCard(a: ActionCard, sid: string, allActions?: readonly ActionCard[]): HTMLElement {
  const sig = cardSignature(a, allActions);
  const old = cardEls.get(a.toolCallId);
  if (old && old.dataset.mcpSig === sig) return old;
  const t = document.createElement('template');
  t.innerHTML = renderActionCard(a, allActions);
  const el = t.content.firstElementChild as HTMLElement;
  el.dataset.mcpSig = sig;
  // 流式卡由真实 DOM 组成，创建时直绑按钮，避免 click 路径没有进入 chat 委托。
  el.querySelector<HTMLButtonElement>('[data-act-env-request]')?.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    openEnvRequest(sid, a.toolCallId);
  });
  // 卡片内嵌套子调用的批准/拒绝按钮也直接绑定（流式 body 的 click 委托可能覆盖不到动态替换节点）
  el.querySelectorAll<HTMLButtonElement>('[data-act-approve], [data-act-reject]').forEach((btn) => {
    btn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const id = btn.dataset.actApprove || btn.dataset.actReject;
      if (id) void respondApproval(sid, id, Boolean(btn.dataset.actApprove));
    });
  });
  if (old?.isConnected) old.replaceWith(el);
  cardEls.set(a.toolCallId, el);
  return el;
}

/** 锚点段渲染入容器：段内容未变直接复用缓存节点（append 移动，零解析）；
 *  变化（尾段增长/锚点截断）则重渲并更新缓存 */
function appendSegNodes(container: HTMLElement, segText: string, segStart: number): void {
  const cached = segCache.get(segStart);
  if (cached && cached.text === segText) {
    cached.nodes.forEach((n) => container.appendChild(n));
    return;
  }
  const nodes = renderSegNodes(segText);
  segCache.set(segStart, { text: segText, nodes });
  nodes.forEach((n) => container.appendChild(n));
}

/** 活跃段渲染（parts 前缀缓存）：``` 围栏闭合或新块开启后，之前的 parts 不再变化，
 *  渲染结果与原文一起缓存（fixedParts），每帧只重切分 + 重渲最后一个 part。
 *  前缀不匹配（段回退/锚点截断等罕见场景）时全量重渲并重建缓存，保证正确性。 */
function renderSegNodes(segText: string): HTMLElement[] {
  const parts = splitAI(segText);
  let fixed = fixedParts;
  if (fixed.length > Math.max(parts.length - 1, 0)) fixed = [];
  for (let i = 0; i < fixed.length; i++) {
    const f = fixed[i];
    const cur = parts[i];
    if (f.kind !== cur.kind || f.lang !== cur.lang || f.body !== cur.body) {
      fixed = fixed.slice(0, i);
      break;
    }
  }
  const nodes: HTMLElement[] = [];
  /* 校验通过的已定型 parts 节点直接复用（append 移动进本帧容器）——
     此前遗漏此步导致围栏闭合后其之前的定型段从下一帧起消失 */
  fixed.forEach((f) => nodes.push(...f.nodes));
  const newFixed = fixed.slice();
  for (let i = fixed.length; i < parts.length - 1; i++) {
    const part = parts[i];
    const partNodes = htmlToNodes(renderPart(part));
    newFixed.push({ ...part, nodes: partNodes });
    nodes.push(...partNodes);
  }
  fixedParts = newFixed;
  if (parts.length > 0) nodes.push(...htmlToNodes(renderPart(parts[parts.length - 1])));
  return nodes;
}

/** html 字符串 → 顶级元素数组（段/part 渲染结果转 DOM 节点，供跨帧复用） */
function htmlToNodes(html: string): HTMLElement[] {
  const t = document.createElement('template');
  t.innerHTML = html;
  const els: HTMLElement[] = [];
  t.content.childNodes.forEach((n) => {
    if (n.nodeType === Node.ELEMENT_NODE) els.push(n as HTMLElement);
  });
  return els;
}

/** 动作卡渲染：Agent 审批态带批准/拒绝按钮；执行中/终态/历史只读无按钮。
 *  历史动作与工具行的折叠由 renderToolGroup 整组负责，单卡不再单独折叠。 */
function isSensitiveMcpKey(key: string): boolean {
  const k = key.toLowerCase();
  return ['password', 'passwd', 'token', 'secret', 'apikey', 'api_key', 'api-key', 'authorization'].some((w) => k.includes(w))
    || k === 'key' || k.endsWith('_key') || k.endsWith('-key');
}

function redactMcpValue(v: unknown, depth = 0): unknown {
  if (depth > 8) return '[…]';
  if (typeof v === 'string') return v.length > 4000 ? v.slice(0, 4000) + '…' : v;
  if (Array.isArray(v)) return v.map((x) => redactMcpValue(x, depth + 1));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = isSensitiveMcpKey(k) ? '***' : redactMcpValue(val, depth + 1);
    }
    return out;
  }
  return v;
}

function formatMcpArgsText(args: Record<string, unknown>): string {
  try {
    const text = JSON.stringify(redactMcpValue(args), null, 2);
    return text.length > 6000 ? text.slice(0, 6000) + '\n…（已截断）' : text;
  } catch {
    return '';
  }
}

function mcpCardLabel(a: { tool: string; mcpServer?: string; toolShort?: string }): string {
  if (a.tool === 'codemode') return 'Codemode 脚本';
  if (a.tool.startsWith('mcp__')) {
    const rest = a.tool.slice(5);
    const sep = rest.indexOf('__');
    const rawKey = sep >= 0 ? rest.slice(0, sep) : '';
    const shortTool = a.toolShort || (sep >= 0 ? rest.slice(sep + 2) : rest);
    const srv = a.mcpServer && a.mcpServer.trim() ? a.mcpServer : (rawKey ? 'MCP 服务' : 'MCP');
    return shortTool ? srv + ' · ' + shortTool : srv;
  }
  return ACTION_NAMES[a.tool] ?? a.tool;
}

function renderMcpButtonsHtml(a: ActionCard): string {
  return a.status === 'approving' && a.requestId
    ? `<div class="ai-action-actions">
        <button class="btn small primary" type="button" data-act-approve="${escapeHtml(a.toolCallId)}">批准</button>
        <button class="btn small" type="button" data-act-reject="${escapeHtml(a.toolCallId)}">拒绝</button>
      </div>`
    : '';
}

function fallbackCallToCard(item: McpCallItem): ActionCard {
  const tool = item.name || '';
  const parsedKey = tool.startsWith('mcp__') ? tool.slice(5, tool.indexOf('__', 5)) : '';
  const shortTool = tool.startsWith('mcp__') && tool.indexOf('__', 5) > 0 ? tool.slice(tool.indexOf('__', 5) + 2) : tool;
  const isErr = item.status === 'error' || item.status === 'failed';
  return {
    toolCallId: item.id,
    tool,
    intent: '',
    summary: item.args || '',
    mcpServer: parsedKey || undefined,
    toolShort: shortTool || undefined,
    argsText: item.args || undefined,
    mcpResult: isErr ? (item.error || undefined) : undefined,
    durationMs: item.durationMs,
    status: isErr ? 'failed' : item.status === 'running' ? 'running' : 'succeeded',
  };
}

function mcpCallStatusText(a: ActionCard): string {
  const dur = typeof a.durationMs === 'number' && a.durationMs > 0 ? ' · ' + a.durationMs + 'ms' : '';
  const base = a.status === 'running' ? '执行中' : (ACTION_STATUS[a.status] ?? a.status);
  return base + dur;
}

function renderMcpChildHtml(c: ActionCard): string {
  const cls = c.status === 'succeeded' || c.status === 'failed' || c.status === 'rejected' ? ' ' + c.status : '';
  const lbl = mcpCardLabel(c);
  const argFold = c.argsText
    ? `<details class="ai-mcp-fold"${c.status === 'approving' ? ' open' : ''}><summary>参数</summary><pre class="ai-mcp-pre">${escapeHtml(c.argsText)}</pre></details>`
    : '';
  const out = c.mcpResult || (c.status === 'failed' ? c.summary : '');
  const resFold = out
    ? `<details class="ai-mcp-fold"${c.status === 'failed' ? ' open' : ''}><summary>${c.status === 'failed' ? '错误' : '结果'}</summary><pre class="ai-mcp-pre">${escapeHtml(out)}</pre></details>`
    : '';
  return `<div class="ai-mcp-call${cls}">
    <div class="ai-mcp-call-head">
      <span class="ai-mcp-call-title">${icon(c.tool.startsWith('mcp__') ? 'plug' : 'wrench')} ${escapeHtml(lbl)}</span>
      <span class="ai-mcp-call-status">${escapeHtml(mcpCallStatusText(c))}</span>
    </div>
    ${argFold}${resFold}${renderMcpButtonsHtml(c)}
  </div>`;
}

function renderCodemodeCard(a: ActionCard, allActions?: readonly ActionCard[]): string {
  const children = (allActions ?? [])
    .filter((x) => x.parentToolCallId === a.toolCallId)
    .sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0));
  const knownIds = new Set(children.map((c) => c.toolCallId));
  const extra = (a.codemodeCalls ?? [])
    .filter((item) => item && item.id && !knownIds.has(item.id))
    .map(fallbackCallToCard);
  const allKids = [...children, ...extra];
  const pendingKids = allKids.filter((c) => c.status === 'approving').length;
  const statusText = pendingKids > 0
    ? pendingKids + ' 个子调用待批准'
    : (a.status === 'running' ? '执行中…' : (ACTION_STATUS[a.status] ?? a.status));
  const runningSpin = a.status === 'running' || pendingKids > 0
    ? '<span class="ai-action-spinner" role="status" aria-label="Codemode 执行中"></span>' : '';
  const cls = a.status === 'succeeded' || a.status === 'failed' || a.status === 'rejected' ? a.status : '';
  const callsHtml = allKids.length
    ? `<div class="ai-mcp-calls">${allKids.map(renderMcpChildHtml).join('')}</div>`
    : `<div class="ai-mcp-muted">${a.status === 'running' ? '脚本执行中…' : '本次脚本未发起工具调用'}</div>`;
  const jsFold = a.codemodeJs
    ? `<details class="ai-mcp-fold"><summary>原始 JS 代码</summary><pre class="ai-mcp-pre">${escapeHtml(a.codemodeJs)}</pre></details>`
    : '';
  const outFold = a.mcpResult
    ? `<details class="ai-mcp-fold"${a.status === 'failed' ? ' open' : ''}><summary>脚本输出</summary><pre class="ai-mcp-pre">${escapeHtml(a.mcpResult)}</pre></details>`
    : '';
  return `<div class="ai-action-card ai-codemode-card ${cls}">
    <div class="ai-action-head">
      <span class="ai-action-name">${icon('terminal')} Codemode ${allKids.length ? `(${allKids.length} 次调用)` : ''}</span>
      <span class="ai-action-status">${runningSpin}${escapeHtml(statusText)}</span>
    </div>
    <div class="ai-action-detail">
      ${jsFold}${callsHtml}${outFold}${renderMcpButtonsHtml(a)}
    </div>
  </div>`;
}

function renderMcpToolCard(a: ActionCard): string {
  const cls = a.status === 'succeeded' || a.status === 'failed' || a.status === 'rejected' ? ' ' + a.status : '';
  const running = a.status === 'running';
  const statusText = ACTION_STATUS[a.status] ?? a.status;
  const loadingHtml = running ? '<span class="ai-action-spinner" role="status" aria-label="MCP 工具执行中"></span>' : '';
  const argFold = a.argsText
    ? `<details class="ai-mcp-fold"${a.status === 'approving' ? ' open' : ''}><summary>参数</summary><pre class="ai-mcp-pre">${escapeHtml(a.argsText)}</pre></details>`
    : (a.summary ? `<div class="ai-action-intent ai-action-summary">${escapeHtml(a.summary)}</div>` : '');
  const resFold = a.mcpResult
    ? `<details class="ai-mcp-fold"${a.status === 'failed' ? ' open' : ''}><summary>${a.status === 'failed' ? '错误详情' : '结果'}</summary><pre class="ai-mcp-pre">${escapeHtml(a.mcpResult)}</pre></details>`
    : '';
  const smartHtml = a.smartReason
    ? `<div class="ai-action-intent ai-action-smart">智能判定：${escapeHtml(a.smartReason)}</div>`
    : '';
  return `<div class="ai-action-card ai-mcp-card${cls}">
    <div class="ai-action-head">
      <span class="ai-action-name">${icon('plug')} ${escapeHtml(mcpCardLabel(a))}</span>
      <span class="ai-action-status">${loadingHtml}${escapeHtml(statusText)}</span>
    </div>
    <div class="ai-action-detail">
      ${argFold}${resFold}${smartHtml}${renderMcpButtonsHtml(a)}
    </div>
  </div>`;
}

function renderActionCard(a: ActionCard, allActions?: readonly ActionCard[]): string {
  if (a.envRequest) return renderEnvRequestCard(a);
  if (a.dbRequest) return renderDbRequestCard(a);
  if (a.askRequest) return renderAskCard(a);
  if (a.confirmRequest) return renderConfirmCard(a);
  if (a.tool === 'codemode') return renderCodemodeCard(a, allActions);
  if (a.tool.startsWith('mcp__')) return renderMcpToolCard(a);
  const isCmd = a.tool === 'run_command';
  // actionStart 后：YOLO/人工批准为 running；智能审批自动放行暂存 smart，二者都仍在执行中。
  const isCmdRunning = isCmd && (a.status === 'running' || a.status === 'smart');
  const statusText = a.status === 'smart' && isCmdRunning
    ? '已智能放行 · 执行中…'
    : ACTION_STATUS[a.status] ?? a.status;
  const cls = a.status === 'succeeded' || a.status === 'failed' || a.status === 'rejected' ? a.status : '';
  const loadingHtml = isCmdRunning
    ? '<span class="ai-action-spinner" role="status" aria-label="命令执行中"></span>'
    : '';
  const buttons = a.status === 'approving' && a.requestId
    ? `<div class="ai-action-actions">
        <button class="btn small primary" type="button" data-act-approve="${escapeHtml(a.toolCallId)}">批准</button>
        <button class="btn small" type="button" data-act-reject="${escapeHtml(a.toolCallId)}">拒绝</button>
      </div>`
    : '';
  const resultHtml = a.result && (a.status === 'succeeded' || a.status === 'failed')
    ? `<div class="ai-action-result">${escapeHtml(a.result)}</div>`
    : '';
  const smartHtml = a.smartReason
    ? `<div class="ai-action-intent ai-action-smart">${a.status === 'approving' ? '智能审批拦截（转人工确认）' : '智能判定'}：${escapeHtml(a.smartReason)}</div>`
    : '';
  const impactHtml = a.impact
    ? a.impact.effect === 'unbounded'
      ? `<div class="ai-action-intent ai-action-impact-warn">${icon('alert')} 影响范围无法完整确定，不保证完整备份：${escapeHtml(a.impact.reason)}</div>`
      : a.impact.effect === 'bounded'
        ? `<div class="ai-action-intent ai-action-impact-ok">将自动备份 ${a.impact.changes.length} 个文件</div>`
        : ''
    : '';
  const timeoutHtml = isCmd
    ? `<div class="ai-action-intent">超时：${a.timeoutSeconds ?? 10} 秒</div>`
    : '';
  return `<div class="ai-action-card ${cls}">
    <div class="ai-action-head">
      <span class="ai-action-name">${icon('wrench')} ${ACTION_NAMES[a.tool] ?? a.tool}</span>
      <span class="ai-action-status">${loadingHtml}${statusText}</span>
    </div>
    <div class="ai-action-detail">
      ${a.intent ? `<div class="ai-action-intent">意图：${escapeHtml(a.intent)}</div>` : ''}
      ${isCmd && a.command
        ? `<code class="ai-action-cmd">${escapeHtml(a.command)}</code>`
        : a.summary ? `<div class="ai-action-intent ai-action-summary">${escapeHtml(a.summary)}</div>` : ''}
      ${timeoutHtml}
      ${impactHtml}
      ${smartHtml}
      ${buttons}
      ${resultHtml}
    </div>
  </div>`;
}

/** 环境变量申请卡：只展示名称/理由与生命周期状态，不包含值与输入框。 */
function renderEnvRequestCard(a: ActionCard): string {
  const req = a.envRequest;
  if (!req) return '';
  const waiting = a.status === 'approving';
  const saved = a.status === 'succeeded' || (a.result === '已保存到系统凭据库' && a.status !== 'failed');
  const statusText = waiting ? '等待填写' : saved ? '已保存' : ACTION_STATUS[a.status] ?? a.status;
  const cls = saved || a.status === 'rejected' || a.status === 'failed' ? a.status : '';
  const controls = waiting && a.requestId
    ? `<button class="btn small primary" type="button" data-act-env-request="${escapeHtml(a.toolCallId)}">填写</button>`
    : '';
  return `<div class="ai-action-card env-request ${cls}">
    <div class="ai-action-head">
      <span class="ai-action-name">${icon('key')} 申请环境变量</span>
      <span class="ai-action-status">${escapeHtml(statusText)}</span>
    </div>
    <div class="ai-action-detail">
      <div class="ai-action-intent">变量名：<b class="mono">${escapeHtml(req.name)}</b></div>
      <div class="ai-action-intent">申请理由：${escapeHtml(req.reason || '未提供理由')}</div>
      ${controls ? `<div class="ai-action-actions">${controls}</div>` : ''}
      ${saved ? '<div class="ai-action-result">已保存到系统凭据库</div>' : ''}
    </div>
  </div>`;
}

/** 数据库连接申请卡（request_db_connection）：AI 提交连接信息，approving 时显示【审批】按钮
 *  打开审批对话框（openDbApproval）；关闭对话框不回执，卡片保持待批可重开。 */
function renderDbRequestCard(a: ActionCard): string {
  const d = a.dbRequest!;
  const dbName = d.database || d.name || '未知数据库';
  const port = d.port ?? DB_DEFAULT_PORTS[d.kind];
  const kindLabel = DB_KIND_LABEL[d.kind] ?? d.kind;
  const statusText = ACTION_STATUS[a.status] ?? a.status;
  const cls = a.status === 'succeeded' || a.status === 'failed' || a.status === 'rejected' ? a.status : '';
  const approveBtn = a.status === 'approving' && a.requestId
    ? `<div class="ai-action-actions">
        <button class="btn small primary" type="button" data-act-db-approve="${escapeHtml(a.toolCallId)}">审批</button>
      </div>`
    : '';
  const resultHtml = a.result && a.status === 'succeeded'
    ? `<div class="ai-action-result">${escapeHtml(a.result)}</div>`
    : '';
  return `<div class="ai-action-card ${cls}">
    <div class="ai-action-head">
      <span class="ai-action-name">${icon('database')} ${ACTION_NAMES[a.tool] ?? a.tool}</span>
      <span class="ai-action-status">${statusText}</span>
    </div>
    <div class="ai-action-detail">
      <div class="ai-action-intent">AI 助手想要申请访问数据库 <b>${escapeHtml(dbName)}</b> 的权限</div>
      <div class="ai-action-intent ai-action-summary">${kindLabel} · ${escapeHtml(d.host || '')}:${port}${d.user ? ' · 用户 ' + escapeHtml(d.user) : ''} · 服务器 ${escapeHtml(d.serverId || '')}</div>
      ${a.summary ? `<div class="ai-action-intent">申请理由：${escapeHtml(a.summary)}</div>` : ''}
      ${approveBtn}
      ${resultHtml}
    </div>
  </div>`;
}

/** ask 工具问答卡：每个问题 = 问题正文 + 候选选项（radio）+ 自由输入框（始终附带，
 *  输入内容优先于点选）；approving 时显示【提交回答】【取消】。提交后问答文本写入
 *  result/summary（历史卡片回退默认渲染时仍能展示问答内容）。 */
function renderAskCard(a: ActionCard): string {
  const questions = a.askRequest?.questions ?? [];
  const statusText = a.status === 'approving' ? '等待回答' : ACTION_STATUS[a.status] ?? a.status;
  const cls = a.status === 'succeeded' || a.status === 'failed' || a.status === 'rejected' ? a.status : '';
  const interactive = a.status === 'approving' && a.requestId;
  const body = questions.map((q, i) => {
    const ans = a.askAnswers?.[i];
    /* multi=true：选项渲染为 checkbox（可勾选多项，终态按 pickedList 还原）；默认单选 radio */
    const opts = (q.options ?? []).map((opt) => q.multi ? `
      <label class="ai-ask-option">
        <input type="checkbox" name="ask-${escapeHtml(a.toolCallId)}-${i}" value="${escapeHtml(opt)}"${interactive ? '' : ' disabled'}${ans?.pickedList?.includes(opt) ? ' checked' : ''} />
        <span>${escapeHtml(opt)}</span>
      </label>` : `
      <label class="ai-ask-option">
        <input type="radio" name="ask-${escapeHtml(a.toolCallId)}-${i}" value="${escapeHtml(opt)}"${interactive ? '' : ' disabled'}${ans && ans.picked === opt ? ' checked' : ''} />
        <span>${escapeHtml(opt)}</span>
      </label>`).join('');
    /* 终态还原：自由输入有内容时以只读输入框回显；自定义回答（不匹配任何选项）额外标注 */
    const answeredInput = !interactive && ans?.free
      ? `<input class="ai-ask-input" type="text" value="${escapeHtml(ans.free)}" disabled />`
      : '';
    return `<div class="ai-ask-question" data-ask-idx="${i}">
      <div class="ai-ask-qtext">${questions.length > 1 ? `${i + 1}. ` : ''}${escapeHtml(q.question)}</div>
      ${opts ? `<div class="ai-ask-options">${opts}</div>` : ''}
      ${interactive ? `<input class="ai-ask-input" type="text" placeholder="${q.options?.length ? (q.multi ? '勾选上方选项（可多选），或在此输入补充说明' : '点选上方选项，或在此输入自定义回答') : '输入你的回答'}" />` : answeredInput}
    </div>`;
  }).join('');
  const buttons = interactive
    ? `<div class="ai-action-actions">
        <button class="btn small primary" type="button" data-act-ask-submit="${escapeHtml(a.toolCallId)}">提交回答</button>
        <button class="btn small" type="button" data-act-ask-cancel="${escapeHtml(a.toolCallId)}">取消</button>
      </div>`
    : '';
  const resultHtml = a.result && (a.status === 'succeeded' || a.status === 'failed')
    ? `<div class="ai-action-result">${escapeHtml(a.result)}</div>`
    : '';
  return `<div class="ai-action-card ${cls}" data-ask-card="${escapeHtml(a.toolCallId)}">
    <div class="ai-action-head">
      <span class="ai-action-name">${icon('message')} ${ACTION_NAMES[a.tool] ?? a.tool}</span>
      <span class="ai-action-status">${statusText}</span>
    </div>
    <div class="ai-action-detail">
      ${body}
      ${buttons}
      ${resultHtml}
    </div>
  </div>`;
}

/** confirm 工具确认卡：单一问题 + 【确认】【取消】；用户选择写入 result 供历史展示。 */
function renderConfirmCard(a: ActionCard): string {
  const question = a.confirmRequest?.question ?? a.intent;
  const statusText = a.status === 'approving' ? '等待确认' : ACTION_STATUS[a.status] ?? a.status;
  const cls = a.status === 'succeeded' || a.status === 'failed' || a.status === 'rejected' ? a.status : '';
  const buttons = a.status === 'approving' && a.requestId
    ? `<div class="ai-action-actions">
        <button class="btn small primary" type="button" data-act-confirm-yes="${escapeHtml(a.toolCallId)}">确认</button>
        <button class="btn small" type="button" data-act-confirm-no="${escapeHtml(a.toolCallId)}">取消</button>
      </div>`
    : '';
  const resultHtml = a.result && (a.status === 'succeeded' || a.status === 'rejected')
    ? `<div class="ai-action-result">${escapeHtml(a.result)}</div>`
    : '';
  return `<div class="ai-action-card ${cls}">
    <div class="ai-action-head">
      <span class="ai-action-name">${icon('message')} ${ACTION_NAMES[a.tool] ?? a.tool}</span>
      <span class="ai-action-status">${statusText}</span>
    </div>
    <div class="ai-action-detail">
      <div class="ai-action-intent">${escapeHtml(question)}</div>
      ${buttons}
      ${resultHtml}
    </div>
  </div>`;
}

/** 回合结束后的历史动作卡映射为只读渲染模型 */
function renderEnvHistoryAction(a: AiActionRecord): ActionCard {
  return {
    toolCallId: a.toolCallId,
    tool: a.tool,
    intent: a.intent,
    summary: a.summary,
    status: a.status,
    envRequest: a.envRequest,
    timeoutSeconds: a.timeoutSeconds,
    mcpServer: a.mcpServer,
    toolShort: a.toolShort,
    parentToolCallId: a.parentToolCallId,
    argsText: a.argsText,
    mcpResult: a.mcpResult,
    codemodeJs: a.codemodeJs,
    codemodeCalls: a.codemodeCalls,
    durationMs: a.durationMs,
  };
}

/** 非受控工具行的紧凑 HTML（生成中工具行与历史折叠明细共用） */
function toolLineHtml(t: { label: string; count: number }): string {
  return `<div class="ai-tool-line">${icon('wrench')}${escapeHtml(t.label)}${t.count > 1 ? ` ×${t.count}` : ''}</div>`;
}

/** 回合结束后的历史工具调用整组折叠：默认收起为小字摘要
 *  （调用了 N 个工具，询问了 N 个问题，写入了 N 个文件），点击摘要展开全部工具行与动作卡明细。
 *  失败/拒绝计数在摘要右侧聚合提示；展开状态以 `<sid>:<消息ts>` 为 key 跨重渲染保持。 */
function renderToolGroup(actions: AiActionRecord[], toolLines: AiToolLineRecord[], groupKey: string): string {
  if (!actions.length && !toolLines.length) return '';
  const topActions = actions.filter((a) => !a.parentToolCallId);
  const counts = collectToolSummary(topActions, toolLines);
  const expanded = expandedGroups.has(groupKey);
  const summaryText = formatToolSummaryText(counts);
  const badHtml = counts.failed ? `<span class="ai-action-group-bad">${counts.failed} 失败</span>` : '';
  const warnHtml = !counts.failed && counts.rejected ? `<span class="ai-action-group-warn">${counts.rejected} 已拒绝</span>` : '';
  const items = buildToolDetailItems(topActions, toolLines)
    .map((item) => item.kind === 'action'
      ? renderActionCard(renderEnvHistoryAction(item.action), actions)
      : toolLineHtml(item.line))
    .join('');
  return `<div class="ai-action-group${expanded ? '' : ' collapsed'}" data-group-key="${escapeHtml(groupKey)}">
    <div class="ai-action-group-head" role="button" aria-expanded="${expanded}" title="${escapeHtml(summaryText)}（点击${expanded ? '收起' : '展开'}明细）">
      <span class="ai-action-group-title">${icon('wrench')}<span>${escapeHtml(summaryText)}</span></span>
      <span class="ai-action-group-meta">${badHtml}${warnHtml}<span class="ai-action-group-toggle" title="${expanded ? '收起' : '展开'}">${icon(expanded ? 'chevronDown' : 'chevronRight')}</span></span>
    </div>
    <div class="ai-action-group-body">${items}</div>
  </div>`;
}

/* ---------- 历史消息内嵌 token 还原（content 中 chip 文本形态 → 原位 chip） ---------- */

/** 历史消息引用的 chip 描述：token = 文本形态（与 chipToken 同规则），html = 展示 chip */
interface MessageToken {
  token: string;
  html: string;
}

/** 由消息的各引用数组构建 token 清单（顺序 = 各数组顺序；点击委托与输入区 chip 同一套 data 属性） */
function buildMessageTokens(m: ChatMsg): MessageToken[] {
  const out: MessageToken[] = [];
  const push = (token: string, id: string, kind: string, title: string): void => {
    out.push({
      token,
      html: `<span class="tag blue ai-msg-chip ai-msg-chip-inline" data-snap-id="${escapeHtml(id)}" data-kind="${kind}" title="${escapeHtml(title)}">${escapeHtml(token)}</span>`,
    });
  };
  m.snapshots.forEach((snap) => push(`@term:${snap.id}`, snap.id, 'term', '点击查看快照全文'));
  m.fileRefs.forEach((ref) => {
    const n = ref.path.split(/[\\/]/).pop() || ref.path;
    push(`@${n}_${ref.startLine}_${ref.endLine}`, ref.id, 'file', `点击查看文件引用 · ${ref.path} 第${ref.startLine}-${ref.endLine}行`);
  });
  (m.serverRefs ?? []).forEach((r) => {
    const label = r.serverId ? `@remote:${r.name}` : '@local';
    push(label, serverRefKey(r), 'server', r.serverId ? `引用服务器「${r.name}」` : '引用本地终端');
  });
  (m.pathRefs ?? []).forEach((r) => {
    const name = r.path.split('/').filter(Boolean).pop() || r.path;
    push(r.isDir ? `@path:${name}` : `@file:${name}`, pathRefKey(r), 'path', `引用路径${r.serverId ? `（服务器 ${r.serverId}）` : ''} ${r.path}`);
  });
  (m.pcapRefs ?? []).forEach((r) =>
    push(`@pcap:${r.name}`, pcapRefKey(r), 'pcap',
      `抓包引用 ${r.path}${r.filter ? ` · 过滤器 ${r.filter}` : ''} · ${r.filtered}/${r.total} 包`));
  (m.browserRefs ?? []).forEach((r) =>
    push(`@browser:${r.name}`, `${r.name}:${r.ts}`, 'browser', `点击查看元素引用（${r.url}）`));
  (m.browserPageRefs ?? []).forEach((r) =>
    push(`@page:${pageRefLabel(r)}`, '', 'page', `浏览器页面引用 ${pageRefLabel(r)}（${r.url}）`));
  (m.skillRefs ?? []).forEach((r) =>
    push(`@skill:${r.name}`, skillRefKey(r), 'skill', `技能引用「${r.name}」（${r.origin === 'global' ? '全局' : '项目'}）`));
  (m.noteRefs ?? []).forEach((r) =>
    push(`@note:${r.name}`, r.id, 'note', `笔记引用「${r.name}」· ${r.path}`));
  return out;
}

/** content 内嵌 token 原位还原为 chip：同名 token 按出现顺序消费第 i 个引用；
 *  返回 HTML 与命中数（0 = 旧会话 content 无 token，回退消息上方 chip 行布局） */
function renderContentWithTokens(content: string, tokens: MessageToken[]): { html: string; matched: number } {
  if (!tokens.length || !content) return { html: '', matched: 0 };
  const byToken = new Map<string, MessageToken[]>();
  for (const t of tokens) {
    const arr = byToken.get(t.token) ?? [];
    arr.push(t);
    byToken.set(t.token, arr);
  }
  const cursor = new Map<string, number>();
  let html = '';
  let i = 0;
  let matched = 0;
  while (i < content.length) {
    let best: { token: string; at: number } | null = null;
    for (const token of byToken.keys()) {
      const at = content.indexOf(token, i);
      if (at < 0) continue;
      // 同位置优先更长的 token（如 @term:x1 是 @term:x12 的前缀）
      if (!best || at < best.at || (at === best.at && token.length > best.token.length)) best = { token, at };
    }
    if (!best) break;
    if (best.at > i) html += escapeHtml(content.slice(i, best.at));
    const idx = cursor.get(best.token) ?? 0;
    const list = byToken.get(best.token) ?? [];
    if (idx < list.length) {
      html += list[idx].html;
      cursor.set(best.token, idx + 1);
      matched += 1;
    } else {
      html += escapeHtml(best.token); // 引用数据缺失（理论上不会）：按原文展示
    }
    i = best.at + best.token.length;
  }
  if (i < content.length) html += escapeHtml(content.slice(i));
  return { html, matched };
}

function renderMessage(m: ChatMsg, sid: string): HTMLElement {
  const wrap = document.createElement('div');
  if (m.role === 'user') {
    wrap.className = 'ai-msg user';
    // 历史消息的快照/文件引用全文也进 map，chip 点击可查看
    m.snapshots.forEach((snap) => snapshots.set(snap.id, snap));
    m.fileRefs.forEach((ref) => fileRefs.set(ref.id, ref));
    (m.browserRefs ?? []).forEach((r) => browserRefs.set(`${r.name}:${r.ts}`, r));
    (m.imageRefs ?? []).forEach((r) => historyImageRefs.set(r.id, r));
    (m.noteRefs ?? []).forEach((r) => noteRefs.set(r.id, r));
    /* 新版消息 content 内嵌 token：按 token 原位还原内嵌 chip（保留引用与文字的顺序）；
       旧会话 content 无 token（matched=0）→ 回退为消息上方 chip 行（历史布局） */
    const tokens = buildMessageTokens(m);
    const { html, matched } = renderContentWithTokens(m.content, tokens);
    const legacyChips = matched > 0 ? '' : tokens.map((t) => t.html).join('');
    /* 图片附件：文字下方缩略图行（点击弹大图；加载失败红边显示文件名） */
    const imgsHtml = (m.imageRefs ?? [])
      .map((r) =>
        `<button type="button" class="ai-img-thumb" data-snap-id="${escapeHtml(r.id)}" data-kind="image" data-img-path="${escapeHtml(r.path)}" data-img-name="${escapeHtml(r.name)}" title="${escapeHtml(r.name)} · 点击查看大图">${escapeHtml(r.name)}</button>`,
      )
      .join('');
    wrap.innerHTML =
      `<div class="ai-bubble">${legacyChips ? `<div class="ai-msg-chips">${legacyChips}</div>` : ''}` +
      `<div class="ai-text">${matched > 0 ? html : escapeHtml(m.content)}</div>${imgsHtml ? `<div class="ai-msg-images">${imgsHtml}</div>` : ''}</div>`;
    wrap.querySelectorAll('.ai-img-thumb').forEach((el) => hydrateImageThumb(el as HTMLElement));
  } else {
    wrap.className = 'ai-msg ai';
    /* 回合结束后的历史整理：工具调用不再穿插打断正文，统一在正文上方折叠为小字摘要，
       点击摘要再展开工具行与动作卡明细 */
    const groupHtml = renderToolGroup(m.actions ?? [], m.toolLines ?? [], `${sid}:${m.ts}`);
    const textHtml = m.content ? `<div class="ai-text">${renderAI(m.content)}</div>` : '';
    wrap.innerHTML = `<div class="ai-bubble">${groupHtml}${textHtml}</div>`;
  }
  return wrap;
}

function renderPending(p: Pending): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'ai-msg ai';
  /* 工具行与动作卡合并为时序条目（同锚点/无文本时按到达序号排序） */
  const items: StreamItem[] = [
    ...p.tools.map((t) => ({ html: toolLineHtml(t), textLen: t.textLen, seq: t.seq })),
    ...[...p.actions.values()].filter((a) => !a.parentToolCallId).map((a) => ({ html: renderActionCard(a, [...p.actions.values()]), textLen: a.textLen, seq: a.seq })),
  ];
  if (p.phase === 'typing' || (p.phase === 'stream' && !p.text)) {
    const headItems = items.slice().sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
      .map((i) => i.html).join('');
    /* 思考阶段用两行预览替代「正在输入」小点：第一行秒表、第二行横向跑马灯 */
    const status = p.thinking
      ? renderThinkingHtml(p.thinking)
      : '<span class="ai-typing"><span class="ai-typing-label">正在输入</span><span class="ai-typing-dot"></span><span class="ai-typing-dot"></span><span class="ai-typing-dot"></span></span>';
    wrap.innerHTML = `<div class="ai-bubble">${headItems}${status}</div>`;
  } else if (p.phase === 'error') {
    /* 错误只作为补充说明，已流出的正文照常渲染——此前 error 相只渲染报错文本，
       已经显示在屏上的内容会当场被替换掉（用户视角即「输出被吞」） */
    const partial = p.text.trim() ? `<div class="ai-text">${renderAI(p.text)}</div>` : '';
    wrap.innerHTML = `<div class="ai-bubble error">${partial}<div class="ai-text ai-error-note">${escapeHtml(p.error ?? '')}</div></div>`;
  } else {
    /* 流式:工具行/动作卡按 textLen 锚点穿插进已生成文本(与历史时序排版同规则);
       全部无锚点时整组前置(尚无文本即发生工具调用的形态)。思考预览固定落在气泡末尾。 */
    const anchored = items.some((i) => i.textLen != null);
    const body = anchored
      ? interleaveActions(p.text, items)
      : `${items.map((i) => i.html).join('')}${renderAI(p.text)}`;
    const think = p.thinking ? renderThinkingHtml(p.thinking) : '';
    wrap.innerHTML = `<div class="ai-bubble"><div class="ai-text">${body}</div>${think}</div>`;
  }
  return wrap;
}

/** 把工具行/动作卡按 textLen 锚点穿插进文本:时间顺序排版(文本段 → 条目 → 文本段),
 *  同锚点条目按 seq(到达序号)排序;无锚点的条目按序排在文本末尾(兼容旧记录)。锚点是
 *  content 的字符偏移,text 只增不减故偏移稳定;锚点恰好落在 ``` 围栏中间的概率极低
 *  (工具边界即文本分段点)。 */
function interleaveActions(text: string, cards: StreamItem[]): string {
  const sorted = [...cards].sort((a, b) =>
    (a.textLen ?? Infinity) - (b.textLen ?? Infinity) || (a.seq ?? 0) - (b.seq ?? 0));
  let out = '';
  let last = 0;
  for (const c of sorted) {
    const at = Math.min(c.textLen ?? text.length, text.length);
    if (at > last) out += renderAI(text.slice(last, at));
    out += c.html ?? '';
    last = at;
  }
  if (last < text.length) out += renderAI(text.slice(last));
  return out || renderAI(text);
}

/* ---------- 极简 markdown：先转义 HTML，再解析 ---------- */
function escapeHtml(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/* fenced 块切分（renderAI 的解析步骤，流式增量渲染复用同一份逻辑保证产出一致）：
   ```command → 命令卡；```text → 文本卡；其余 → 代码块；围栏外 → 段落 */
function splitAI(text: string): Array<{ kind: string; lang: string; body: string }> {
  const parts: Array<{ kind: string; lang: string; body: string }> = [];
  const re = /```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)(?:```|$)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push({ kind: 'para', lang: '', body: text.slice(last, m.index) });
    const lang = (m[1] || '').trim();
    const body = m[2].replace(/\r?\n$/, '');
    parts.push({ kind: lang === 'command' ? 'command' : lang === 'text' ? 'text' : 'code', lang, body });
    last = re.lastIndex;
  }
  if (last < text.length) parts.push({ kind: 'para', lang: '', body: text.slice(last) });
  return parts;
}

function renderAI(text: string): string {
  return splitAI(text).map(renderPart).join('');
}

/** 文本建议是否可视为单条 URL（http/https/file 开头且无空白 → 可一键内置浏览器打开） */
function isSingleUrl(s: string): boolean {
  const t = s.trim();
  if (!t || /\s/.test(t)) return false;
  return /^(https?|file):\/\//i.test(t);
}

/** 在内置浏览器标签页打开地址（浏览器引擎活跃页面导航；标签页固定 id 去重激活） */
async function openUrlInBrowser(url: string): Promise<void> {
  try {
    await openInActivePage(url);
    useWorkbench.getState().openTab({ id: 'browser', type: 'browser', title: '浏览器' });
  } catch (err) {
    toast(`无法打开链接: ${String(err)}`, 'error');
  }
}

function renderPart(p: { kind: string; lang: string; body: string }): string {
  switch (p.kind) {
    case 'command':
      return `<div class="ai-suggest cmd" data-action="paste" data-cmd="${escapeHtml(p.body)}" title="点击卡片粘贴到终端">
        <div class="ai-suggest-head"><span class="ai-suggest-icon">${icon('terminal')}</span>
        <span class="ai-suggest-actions">
          <button class="btn small" type="button">粘贴到终端</button>
          <button class="icon-btn ai-suggest-copy" type="button" title="复制命令到剪贴板">${icon('copy')}</button>
        </span></div>
        <code class="ai-suggest-main">${escapeHtml(p.body)}</code>
        <button class="icon-btn ai-qc-fav" type="button" title="收藏为命令收藏">${icon('star')}</button>
      </div>`;
    case 'text': {
      const isUrl = isSingleUrl(p.body);
      return `<div class="ai-suggest text" data-action="copy" data-text="${escapeHtml(p.body)}" title="点击卡片复制到剪贴板">
        <div class="ai-suggest-head"><span class="ai-suggest-icon">${icon('message')}</span>
        <span class="ai-suggest-actions">
          ${isUrl ? `<button class="icon-btn ai-suggest-open" type="button" title="在内置浏览器中打开">${icon('globe')}</button>` : ''}
          <button class="icon-btn" type="button" title="复制到剪贴板">${icon('copy')}</button>
        </span></div>
        <span class="ai-suggest-main">${escapeHtml(p.body)}</span>
      </div>`;
    }
    case 'code':
      return `<pre class="ai-code-block">${p.lang ? `<span class="ai-code-lang">${escapeHtml(p.lang)}</span>` : ''}<code>${escapeHtml(p.body)}</code></pre>`;
    default:
      // markdown-it 渲染段落（标题/列表/粗体/行内代码/链接等），breaks:true 保留单换行
      return md.render(p.body);
  }
}

/** AI 申请切换到工作模式（request_agent_mode 工具，仅建议模式可用）：
 *  弹确认框展示申请理由；同意 → 先回复 pi（guard 拿到结果后本回合可继续），
 *  再走 switchMode 实时切换路径切到工作模式（跨边界会重启进程、定稿当前生成）；
 *  拒绝 → 仅回复 pi，保持仅建议模式。 */
async function handleModeRequest(ctx: ProjectContext, sid: string, ev: Extract<AiEvent, { type: 'approval' }>): Promise<void> {
  const previous = { project, sessions, pendingBy, stagedBy, expandedGroups, activeSessionId, eventContext };
  eventContext = ctx;
  project = ctx.project;
  sessions = ctx.sessions;
  pendingBy = ctx.pendingBy;
  stagedBy = ctx.stagedBy;
  expandedGroups = ctx.expandedGroups;
  activeSessionId = viewContext === ctx ? ctx.activeSessionId : '';
  if (!project) return;
  const ok = await confirmDialog({
    title: 'AI 申请切换到工作模式',
    message: `AI 申请理由：${ev.summary || ev.intent || '未说明'}\n\n同意后当前会话立即切换为工作模式（Agent），AI 将获得执行命令、修改文件等权限。`,
    okText: '同意切换',
  });
  try {
    await aiRespondApproval(`${project.id}:${sid}`, ev.requestId, ok);
  } catch (err) {
    toast(`回复 AI 申请失败：${String(err)}`, 'error');
    return;
  }
  if (ok) {
    await switchMode('agent');
    /* 跨边界切换后端重启 pi 进程,当前回合已被打断定稿(switchMode → leaveAllSessions);
       会话历史在 --session 文件中,自动补发继续指令,AI 在工作模式下恢复历史接续执行 */
    if (project && project.aiMode === 'agent') autoResumeAfterModeSwitch(sid);
  } else {
    toast('已拒绝 AI 的工作模式申请', 'info');
  }
  project = previous.project;
  sessions = previous.sessions;
  pendingBy = previous.pendingBy;
  expandedGroups = previous.expandedGroups;
  activeSessionId = previous.activeSessionId;
  eventContext = previous.eventContext;
}

/** 模式切换后的自动续跑:以一条用户消息把「已同意,请继续」送进会话并提交 aiChat;
 *  pi 经 --session 恢复完整历史(含 AI 的申请与用户同意),据此接续被打断的操作。
 *  有 pending(切换未生效/会话仍生成中)时不补发,避免与在途回合冲突。 */
function autoResumeAfterModeSwitch(sid: string): void {
  if (!project) return;
  const s = sessions.get(sid);
  if (!s || pendingBy.get(sid)) return;
  const text = '已同意切换到工作模式，请继续执行刚才的操作。';
  s.messages.push({
    role: 'user',
    content: text,
    snapshots: [],
    fileRefs: [],
    serverRefs: [],
    pathRefs: [],
    browserRefs: [],
    skillRefs: [],
    noteRefs: [],
    actions: [],
    ts: Date.now(),
  });
  pendingBy.set(sid, emptyPending());
  if (sid === activeSessionId) {
    renderHistory();
    updateSendBtn();
  }
  persistSession(s);
  aiChat(`${project.id}:${sid}`, text).catch((err: unknown) => {
    console.error('[AI] 模式切换后续跑失败:', err);
    pendingBy.set(sid, { phase: 'error', text: '', error: String(err), tools: [], actions: new Map() });
    if (sid === activeSessionId) {
      renderHistory();
      updateSendBtn();
    }
  });
}

/** 会话结束、退订或上下文重建：取消本地未决交互（不写 pi 回执，值不在此处）。 */
function resetEnvRequests(key: string, ctx: ProjectContext | null = viewContext): void {
  const state = envRequestGen.get(key);
  if (state && ctx) {
    const action = ctx.pendingBy.get(key.slice(key.indexOf(':') + 1))?.actions.get(state.toolCallId);
    if (action && envRequestGens.get(action) === state.gen) envRequestGens.delete(action);
  }
  envRequestGen.delete(key);
}

/** 填写环境变量：值只存在于此请求期间，Rust 保存 keyring 成功后自行回应 pi。 */
function openEnvRequest(sid: string, toolCallId: string): void {
  /* 申请卡属于当前视图上下文。不要读取可被后台事件暂借、面板清理置空的全局别名，
     否则项目已经打开时仍会误报「尚未就绪」，保存/拒绝也可能查到另一项目的 pending。 */
  const ctx = viewContext;
  if (!ctx || unmounted) { toast('当前项目尚未就绪，请稍后重试', 'error'); return; }
  const key = `${ctx.project.id}:${sid}`;
  const active = envRequestGen.get(key);
  if (active?.busy) { toast('环境变量申请正在处理中', 'info'); return; }
  const card = ctx.pendingBy.get(sid)?.actions.get(toolCallId);
  if (!card?.requestId || !card.envRequest || card.status !== 'approving') {
    toast('环境变量申请已过期', 'error');
    return;
  }
  if (active?.toolCallId === toolCallId) { toast('该环境变量申请已处理', 'info'); return; }
  const { requestId } = card;
  const requestName = card.envRequest.name;
  const gen = Symbol(requestId);
  envRequestGens.set(card, gen);
  const current = (): boolean => {
    const state = envRequestGen.get(key);
    return !unmounted && viewContext === ctx && ctx.pendingBy.get(sid)?.actions.get(toolCallId) === card
      && card.requestId === requestId && card.status === 'approving' && envRequestGens.get(card) === gen
      && (!state || (state.gen === gen && state.busy === undefined));
  };
  const release = (): boolean => {
    const state = envRequestGen.get(key);
    return envRequestGens.get(card) === gen && state?.gen === gen;
  };
  const refresh = (): void => {
    if (sid === activeSessionId && viewContext === ctx && !unmounted) {
      renderHistory();
      updateSendBtn();
    }
  };
  openAiEnvRequestModal({
    name: card.envRequest.name,
    reason: card.envRequest.reason,
    onSave: async (value) => {
      if (!current()) return { ok: false };
      envRequestGen.set(key, { toolCallId, requestId, gen, busy: 'save' });
      try {
        // 唯一含值请求；成功即由 Rust 回执 pi，前端不追加工具结果。
        await aiSaveEnvRequest(key, requestId, value);
      } catch {
        // 不回显后端错误，避免不可信错误串泄入值。
        if (release()) envRequestGen.delete(key);
        return { ok: false, message: '保存环境变量失败，请检查系统凭据库后重试' };
      }
      if (!(release() && ctx.pendingBy.get(sid)?.actions.get(toolCallId) === card && card.requestId === requestId)) return { ok: false };
      if (release()) {
        envRequestGens.delete(card);
        envRequestGen.delete(key);
        if (ctx.pendingBy.get(sid)?.actions.get(toolCallId) === card) {
          card.status = 'succeeded';
          card.requestId = undefined;
          card.result = '已保存到系统凭据库';
          refresh();
          toast(`已保存环境变量「${requestName}」`, 'success');
        }
      }
      return { ok: true };
    },
    onReject: async () => {
      if (!current()) return false;
      envRequestGen.set(key, { toolCallId, requestId, gen, busy: 'reject' });
      try {
        await aiRejectEnvRequest(key, requestId);
        if (!(release() && ctx.pendingBy.get(sid)?.actions.get(toolCallId) === card && card.requestId === requestId)) return false;
        if (release()) {
          envRequestGens.delete(card);
          envRequestGen.delete(key);
          if (ctx.pendingBy.get(sid)?.actions.get(toolCallId) === card) {
            card.status = 'rejected';
            card.requestId = undefined;
            refresh();
            toast('已拒绝环境变量申请', 'info');
          }
        }
        return true;
      } catch {
        if (release()) envRequestGen.delete(key);
        toast('拒绝环境变量申请失败，请重试', 'error');
        return false;
      }
    },
  });
}

/** 数据库连接申请审批（request_db_connection）：从最新 state 解析目标服务器名称/锁定态，
 *  打开审批对话框。通过 → 保存连接（密码进 keyring，永不回显）后回执 connectionId，
 *  工具结果直接携带 connectionId，AI 立即可 db_query；拒绝 → 回执 approved:false。
 *  关闭对话框（X/遮罩/Esc）不产生任何回执——卡片保持「等待批准」，可再次点【审批】重开。 */
async function openDbApproval(sid: string, toolCallId: string): Promise<void> {
  if (!project) return;
  const p = pendingBy.get(sid) ?? null;
  const card = p?.actions.get(toolCallId);
  if (!p || !card || !card.requestId || !card.dbRequest) {
    toast('审批请求已过期', 'error');
    return;
  }
  const d = card.dbRequest;
  let serverName = d.serverId;
  let serverLocked = false;
  try {
    const st = await getState();
    const sv = st.servers.find((s) => s.id === d.serverId);
    if (sv) {
      serverName = sv.name;
      serverLocked = !!sv.locked;
    }
  } catch { /* 服务器信息读取失败时回退显示 serverId */ }
  const requestId = card.requestId;
  const key = `${project.id}:${sid}`;
  openAiDbApprovalModal({
    serverName,
    serverLocked,
    detail: d,
    onApprove: async (connection, password) => {
      // 先落库（配置 + keyring 密码），成功再回执 pi；失败弹窗保留可重试
      try {
        await saveDbConnection(d.serverId, connection, password);
      } catch (err) {
        toast(`保存数据库连接失败：${String(err)}`, 'error');
        return false;
      }
      try {
        await aiRespondDbRequest(key, requestId, { approved: true, connectionId: connection.id });
      } catch (err) {
        toast(`回复 AI 审批失败：${String(err)}`, 'error');
        return false;
      }
      card.status = 'succeeded';
      card.requestId = undefined;
      card.result = `已批准并保存数据库连接「${connection.name}」（connectionId=${connection.id}）`;
      if (sid === activeSessionId) {
        renderHistory();
        updateSendBtn();
      }
      toast(`已批准数据库连接「${connection.name}」，AI 可立即查询`, 'success');
      return true;
    },
    onReject: () => {
      aiRespondDbRequest(key, requestId, { approved: false })
        .then(() => {
          card.status = 'rejected';
          card.requestId = undefined;
          if (sid === activeSessionId) {
            renderHistory();
            updateSendBtn();
          }
          toast('已拒绝数据库连接申请', 'info');
        })
        .catch((err: unknown) => toast(`回复 AI 审批失败：${String(err)}`, 'error'));
    },
  });
}

/** 回复 Agent 审批：批准 → 执行中；拒绝 → 已拒绝（后端只接受当前待处理 requestId） */
async function respondApproval(sid: string, toolCallId: string, confirmed: boolean): Promise<void> {
  if (!project) return;
  const p = pendingBy.get(sid) ?? null;
  const card = p?.actions.get(toolCallId);
  if (!p || !card || !card.requestId) {
    toast('审批请求已过期', 'error');
    return;
  }
  const requestId = card.requestId;
  try {
    await aiRespondApproval(`${project.id}:${sid}`, requestId, confirmed);
  } catch (err) {
    toast(String(err), 'error');
    return;
  }
  card.status = confirmed ? 'running' : 'rejected';
  card.requestId = undefined;
  if (sid === activeSessionId) {
    renderHistory();
    updateSendBtn();
  }
}

/** 提交 ask 问答卡：逐问收集答案（自由输入优先于点选，均未作答记「（未作答）」），
 *  拼装「问/答」文本回执；问答内容同步进 summary（历史卡片回退默认渲染仍可展示）。 */
async function submitAsk(sid: string, toolCallId: string): Promise<void> {
  if (!project) return;
  const p = pendingBy.get(sid) ?? null;
  const card = p?.actions.get(toolCallId);
  if (!p || !card || !card.requestId || !card.askRequest) {
    toast('提问已过期', 'error');
    return;
  }
  const cardEl = chat.querySelector(`[data-ask-card="${CSS.escape(toolCallId)}"]`);
  /* 自由输入优先于点选：free 非空时清空 picked/pickedList，避免终态卡片同时回显两个答案；
     multi 问题收集全部勾选项（pickedList），answer 文本以顿号拼接 */
  const answers = card.askRequest.questions.map((q, i) => {
    const scope = cardEl?.querySelector(`[data-ask-idx="${i}"]`);
    const free = (scope?.querySelector('.ai-ask-input') as HTMLInputElement | null)?.value.trim() ?? '';
    if (q.multi) {
      const pickedList = free ? [] : Array.from(scope?.querySelectorAll('input[type="checkbox"]:checked') ?? [])
        .map((el) => (el as HTMLInputElement).value);
      return { q, picked: '', free, pickedList };
    }
    const picked = free ? '' : ((scope?.querySelector('input[type="radio"]:checked') as HTMLInputElement | null)?.value ?? '');
    return { q, picked, free, pickedList: undefined as string[] | undefined };
  });
  const response = answers
    .map(({ q, picked, free, pickedList }) => {
      const answer = free || (pickedList?.length ? pickedList.join('、') : picked) || (q.multi ? '（均未勾选）' : '（未作答）');
      return `问：${q.question}\n答：${answer}`;
    })
    .join('\n');
  const requestId = card.requestId;
  try {
    await aiRespondAsk(`${project.id}:${sid}`, requestId, response);
  } catch (err) {
    toast(String(err), 'error');
    return;
  }
  card.status = 'succeeded';
  card.requestId = undefined;
  card.askAnswers = answers.map(({ picked, free, pickedList }) => ({ picked, free, pickedList }));
  card.result = response;
  card.summary = response;
  if (sid === activeSessionId) {
    renderHistory();
    updateSendBtn();
  }
}

/** 取消 ask 问答卡：回执空串（guard 转为「用户取消了回答」文案），卡片标记已拒绝。 */
async function cancelAsk(sid: string, toolCallId: string): Promise<void> {
  if (!project) return;
  const p = pendingBy.get(sid) ?? null;
  const card = p?.actions.get(toolCallId);
  if (!p || !card || !card.requestId || !card.askRequest) {
    toast('提问已过期', 'error');
    return;
  }
  const requestId = card.requestId;
  try {
    await aiRespondAsk(`${project.id}:${sid}`, requestId, '');
  } catch (err) {
    toast(String(err), 'error');
    return;
  }
  card.status = 'rejected';
  card.requestId = undefined;
  card.result = '已取消回答';
  if (sid === activeSessionId) {
    renderHistory();
    updateSendBtn();
  }
}

/** 回复 confirm 确认卡：确认 → 成功（result「用户已确认」）；取消 → 已拒绝。 */
async function respondConfirm(sid: string, toolCallId: string, confirmed: boolean): Promise<void> {
  if (!project) return;
  const p = pendingBy.get(sid) ?? null;
  const card = p?.actions.get(toolCallId);
  if (!p || !card || !card.requestId || !card.confirmRequest) {
    toast('确认请求已过期', 'error');
    return;
  }
  const requestId = card.requestId;
  try {
    await aiRespondConfirm(`${project.id}:${sid}`, requestId, confirmed);
  } catch (err) {
    toast(String(err), 'error');
    return;
  }
  card.status = confirmed ? 'succeeded' : 'rejected';
  card.requestId = undefined;
  card.result = confirmed ? '用户已确认' : '用户已取消';
  if (sid === activeSessionId) {
    renderHistory();
    updateSendBtn();
  }
}

/* ---------- 建议卡片 / 动作审批 / 快照 chip 点击（事件委托） ---------- */
function onChatClick(e: MouseEvent): void {
  const target = e.target as HTMLElement;
  /* ask 问答卡【提交回答】/【取消】按钮 */
  const askSubmitBtn = target.closest('[data-act-ask-submit]') as HTMLElement | null;
  if (askSubmitBtn) {
    void submitAsk(activeSessionId, askSubmitBtn.dataset.actAskSubmit ?? '');
    return;
  }
  const askCancelBtn = target.closest('[data-act-ask-cancel]') as HTMLElement | null;
  if (askCancelBtn) {
    void cancelAsk(activeSessionId, askCancelBtn.dataset.actAskCancel ?? '');
    return;
  }
  const envBtn = target.closest('[data-act-env-request]') as HTMLElement | null;
  if (envBtn) {
    openEnvRequest(activeSessionId, envBtn.dataset.actEnvRequest ?? '');
    return;
  }
  /* confirm 确认卡【确认】/【取消】按钮 */
  const confirmYesBtn = target.closest('[data-act-confirm-yes]') as HTMLElement | null;
  if (confirmYesBtn) {
    void respondConfirm(activeSessionId, confirmYesBtn.dataset.actConfirmYes ?? '', true);
    return;
  }
  const confirmNoBtn = target.closest('[data-act-confirm-no]') as HTMLElement | null;
  if (confirmNoBtn) {
    void respondConfirm(activeSessionId, confirmNoBtn.dataset.actConfirmNo ?? '', false);
    return;
  }
  /* 数据库连接申请卡【审批】按钮：打开审批对话框（关闭不回执，卡片保持待批） */
  const dbApproveBtn = target.closest('[data-act-db-approve]') as HTMLElement | null;
  if (dbApproveBtn) {
    void openDbApproval(activeSessionId, dbApproveBtn.dataset.actDbApprove ?? '');
    return;
  }
  /* 动作卡审批按钮：优先于卡片其他动作 */
  const approveBtn = target.closest('[data-act-approve]') as HTMLElement | null;
  if (approveBtn) {
    void respondApproval(activeSessionId, approveBtn.dataset.actApprove ?? '', true);
    return;
  }
  const rejectBtn = target.closest('[data-act-reject]') as HTMLElement | null;
  if (rejectBtn) {
    void respondApproval(activeSessionId, rejectBtn.dataset.actReject ?? '', false);
    return;
  }
  /* 工具调用组：点击组头切换折叠/展开（保持 expandedGroups 状态，重渲染不丢） */
  const groupHead = target.closest('.ai-action-group-head') as HTMLElement | null;
  if (groupHead && !target.closest('button, a')) {
    const group = groupHead.closest('.ai-action-group') as HTMLElement | null;
    const key = group?.dataset.groupKey ?? '';
    if (group && key) {
      const willExpand = group.classList.contains('collapsed');
      if (willExpand) expandedGroups.add(key);
      else expandedGroups.delete(key);
      group.classList.toggle('collapsed');
      const toggle = groupHead.querySelector('.ai-action-group-toggle') as HTMLElement | null;
      groupHead.setAttribute('aria-expanded', String(willExpand));
      if (toggle) {
        toggle.title = willExpand ? '收起' : '展开';
        toggle.innerHTML = icon(willExpand ? 'chevronDown' : 'chevronRight');
      }
    }
    return;
  }
  /* Markdown 链接：普通点击在内置浏览器标签页打开（openUrlInBrowser）；Ctrl/Shift+点击走系统浏览器 */
  const link = target.closest('a[href]') as HTMLAnchorElement | null;
  if (link) {
    e.preventDefault();
    if (e.ctrlKey || e.shiftKey || e.metaKey) {
      void openUrl(link.href).catch((err) => toast(`无法打开链接: ${String(err)}`, 'error'));
      return;
    }
    void openUrlInBrowser(link.href);
    return;
  }
  /* 收藏按钮在命令卡片内部，优先于卡片的 paste 动作 */
  const fav = target.closest('.ai-qc-fav') as HTMLElement | null;
  if (fav) {
    const card = fav.closest('[data-action]') as HTMLElement | null;
    if (card) addQuickCommandModal(card.dataset.cmd ?? '');
    return;
  }
  /* 文本建议的「在内置浏览器中打开」按钮：只开浏览器，不触发卡片的复制动作 */
  const openBtn = target.closest('.ai-suggest-open') as HTMLElement | null;
  if (openBtn) {
    const card = openBtn.closest('[data-action]') as HTMLElement | null;
    if (card && card.dataset.text) {
      e.preventDefault();
      void openUrlInBrowser(card.dataset.text.trim());
    }
    return;
  }
  /* 命令卡片的「复制到剪贴板」按钮：只复制命令原文，不触发卡片的粘贴动作 */
  const copyBtn = target.closest('.ai-suggest-copy') as HTMLElement | null;
  if (copyBtn) {
    const card = copyBtn.closest('[data-action]') as HTMLElement | null;
    if (card) {
      e.preventDefault();
      void navigator.clipboard.writeText(card.dataset.cmd ?? '').then(
        () => toast('已复制到剪贴板', 'success'),
        () => toast('复制到剪贴板失败', 'error'),
      );
    }
    return;
  }
  const card = target.closest('[data-action]') as HTMLElement | null;
  if (card) {
    if (card.dataset.action === 'paste') {
      const api = getActiveTerminalApi();
      if (api) {
        api.paste(card.dataset.cmd ?? '');
        // 目标终端标签未激活时先切换过去，再聚焦，保证「直接回车即可执行」
        const termTab = useWorkbench.getState().tabs.find((t) => t.type === 'terminal' && tabApis.get(t.id) === api);
        const active = getActiveTab(useWorkbench.getState());
        if (termTab && (!active || active.id !== termTab.id)) useWorkbench.getState().activateTab(termTab.id);
        api.focus();
        toast('已粘贴到终端', 'success');
      } else {
        toast('没有可用的终端标签页', 'error');
      }
    } else if (card.dataset.action === 'copy') {
      void navigator.clipboard.writeText(card.dataset.text ?? '').then(
        () => toast('已复制到剪贴板', 'success'),
        () => toast('复制到剪贴板失败', 'error'),
      );
    }
    return;
  }
  const chip = target.closest('[data-snap-id]') as HTMLElement | null;
  if (chip) {
    const id = chip.dataset.snapId ?? '';
    const kind = chip.dataset.kind ?? '';
    // 服务器/路径/技能/笔记/页面引用无详情弹窗（title 已带说明）
    if (kind === 'server' || kind === 'path' || kind === 'skill' || kind === 'page' || kind === 'note') return;
    if (kind === 'file') openFileRefModal(fileRefs.get(id));
    else if (kind === 'browser') openBrowserRefModal(browserRefs.get(id));
    else if (kind === 'image') openImageModal(historyImageRefs.get(id) ?? inputImageRefs.get(id));
    else openSnapModal(snapshots.get(id)); // term 与旧消息无 kind 的快照 chip
  }
}

/* ---------- 输入区内嵌引用 chip（contenteditable 原子元素，可穿插在文字中） ---------- */

/** 服务器/本地引用 key：serverId 为空 = 本地终端 */
function serverRefKey(r: ServerRef): string {
  return r.serverId ?? 'local';
}

/** 文件/目录路径引用 key：远端引用带服务器前缀，本地引用仅路径（与本地 explorer 旧数据一致） */
function pathRefKey(r: PathRef): string {
  return r.serverId ? `${r.serverId}:${r.path}` : r.path;
}

/** 抓包引用 key：服务器 + 路径 + 过滤表达式（同文件换过滤器允许重复添加，各自携带当时的包摘要快照） */
function pcapRefKey(r: PcapRef): string {
  return `${r.serverId ?? ''}:${r.path}:${r.filter}`;
}

/** 技能引用 key：来源 + 名称（全局/项目同名技能并存） */
function skillRefKey(r: SkillRef): string {
  return `${r.origin}:${r.name}`;
}

/** 浏览器页面引用显示标签：页面标题 → URL host */
function pageRefLabel(r: BrowserPageRef): string {
  if (r.title) return r.title;
  try {
    return new URL(r.url).hostname || r.url;
  } catch {
    return r.url;
  }
}

/** chip 的文本形态（= 落盘 content 中的内嵌 token；历史渲染按 token 原位还原 chip） */
function chipToken(kind: string, id: string): string {
  switch (kind) {
    case 'term': {
      const sn = snapshots.get(id);
      return sn ? `@term:${sn.id}` : '';
    }
    case 'file': {
      const r = fileRefs.get(id);
      if (!r) return '';
      const n = r.path.split(/[\\/]/).pop() || r.path;
      return `@${n}_${r.startLine}_${r.endLine}`;
    }
    case 'server': {
      const r = serverRefs.get(id);
      return r ? (r.serverId ? `@remote:${r.name}` : '@local') : '';
    }
    case 'path': {
      const r = pathRefs.get(id);
      if (!r) return '';
      const n = r.path.split('/').filter(Boolean).pop() || r.path;
      return r.isDir ? `@path:${n}` : `@file:${n}`;
    }
    case 'pcap': {
      const r = pcapRefs.get(id);
      return r ? `@pcap:${r.name}` : '';
    }
    case 'browser': {
      const r = browserRefs.get(id);
      return r ? `@browser:${r.name || r.tagName}` : '';
    }
    case 'skill': {
      const r = skillRefs.get(id);
      return r ? `@skill:${r.name}` : '';
    }
    case 'note': {
      const r = noteRefs.get(id);
      return r ? `@note:${r.name}` : '';
    }
    case 'page': {
      const r = pageRefs.get(id);
      return r ? `@page:${pageRefLabel(r)}` : '';
    }
    default:
      return '';
  }
}

/** 内嵌 chip 元素：原子元素（contenteditable=false），✕ 移除，点击主体查看详情 */
function makeInlineChip(kind: string, id: string, label: string, title: string): HTMLElement {
  const c = document.createElement('span');
  c.className = 'ai-inline-chip';
  c.contentEditable = 'false';
  c.dataset.kind = kind;
  c.dataset.id = id;
  c.title = title;
  c.innerHTML = `<span class="ai-chip-label">${escapeHtml(label)}</span><span class="ai-chip-x" title="移除">${icon('x')}</span>`;
  return c;
}

/** 在光标处插入 chip（无可用光标时追加末尾）；chip 后补空格并把光标移到空格后 */
function insertChipEl(chip: HTMLElement): void {
  input.focus();
  const sel = window.getSelection();
  let range: Range | null = null;
  if (sel && sel.rangeCount && input.contains(sel.anchorNode)) {
    range = sel.getRangeAt(0);
  } else if (savedRange && input.contains(savedRange.commonAncestorContainer)) {
    range = savedRange.cloneRange();
  }
  if (range) {
    if (sel) {
      sel.removeAllRanges();
      sel.addRange(range);
    }
    range.deleteContents();
    range.insertNode(chip);
  } else {
    input.appendChild(chip);
  }
  const space = document.createTextNode(' ');
  chip.after(space);
  const caret = document.createRange();
  caret.setStart(space, 1);
  caret.collapse(true);
  if (sel) {
    sel.removeAllRanges();
    sel.addRange(caret);
  }
  savedRange = caret.cloneRange();
}

/** 终端快照 chip：@term:<id>（与其他 @kind:名称 形态标签命名对齐） */
function insertTermChip(snap: TermSnapshot): void {
  insertChipEl(makeInlineChip('term', snap.id, `@term:${snap.id}`, '终端命令快照，点击查看全文，✕ 移除'));
}

/** 文件引用 chip：@文件名_起始行_结束行号 */
function insertFileChip(ref: FileRef): void {
  const name = ref.path.split(/[\\/]/).pop() || ref.path;
  insertChipEl(makeInlineChip('file', ref.id, `@${name}_${ref.startLine}_${ref.endLine}`,
    `点击查看文件引用，✕ 移除 · ${ref.path} 第${ref.startLine}-${ref.endLine}行`));
}

/** 服务器/本地终端引用 chip：@remote:服务器名称 / @local */
function insertServerChip(ref: ServerRef): void {
  const key = serverRefKey(ref);
  const label = ref.serverId ? `@remote:${ref.name}` : '@local';
  insertChipEl(makeInlineChip('server', key, label,
    ref.serverId ? `引用服务器「${ref.name}」，✕ 移除` : '引用本地终端，✕ 移除'));
}

/** 文件/目录路径引用 chip：标签只用路径最后一段（@file:文件名 / @path:目录名），title 带完整路径与服务器 */
function insertPathChip(ref: PathRef): void {
  const key = pathRefKey(ref);
  const name = ref.path.split('/').filter(Boolean).pop() || ref.path;
  const label = ref.isDir ? `@path:${name}` : `@file:${name}`;
  insertChipEl(makeInlineChip('path', key, label,
    `${ref.serverId ? `[服务器 ${ref.serverId}] ` : ''}${ref.path}，✕ 移除`));
}

/** 抓包引用 chip：@pcap:文件名，title 带路径/过滤器/包数 */
function insertPcapChip(ref: PcapRef): void {
  insertChipEl(makeInlineChip('pcap', pcapRefKey(ref), `@pcap:${ref.name}`,
    `抓包引用 ${ref.path}${ref.serverId ? `（服务器 ${ref.serverId}）` : ''}`
    + `${ref.filter ? `\n过滤器: ${ref.filter}` : ''}\n过滤后 ${ref.filtered} / 共 ${ref.total} 包，✕ 移除`));
}

/** 浏览器元素引用 chip：@browser:#id 或标签名，title 带页面地址，点击查看元素详情 */
function insertBrowserChip(ref: BrowserRef, key: string): void {
  insertChipEl(makeInlineChip('browser', key, `@browser:${ref.name || ref.tagName}`,
    `页面元素引用 ${ref.name}（${ref.url}），点击查看元素 HTML，✕ 移除`));
}

/** 技能引用 chip：@skill:名称，title 带来源 */
function insertSkillChip(ref: SkillRef): void {
  insertChipEl(makeInlineChip('skill', skillRefKey(ref), `@skill:${ref.name}`,
    `技能引用「${ref.name}」（${ref.origin === 'global' ? '全局' : '项目'}），✕ 移除`));
}

/** 笔记引用 chip：@note:名称，title 带完整路径，点击查看笔记 */
function insertNoteChip(ref: NoteRef): void {
  insertChipEl(makeInlineChip('note', ref.id, `@note:${ref.name}`,
    `笔记引用「${ref.name}」，✕ 移除 · ${ref.path}`));
}

/** 浏览器页面引用 chip：@page:页面标题（@ 补全插入；发送时展开页面地址与标题） */
function insertPageChip(ref: BrowserPageRef): void {
  const id = uid('page');
  pageRefs.set(id, ref);
  insertChipEl(makeInlineChip('page', id, `@page:${pageRefLabel(ref)}`,
    `浏览器页面引用 ${pageRefLabel(ref)}（${ref.url}），✕ 移除`));
}

/** 输入区 chip 点击（委托）：✕ 移除；主体打开详情弹窗（与历史 chip 同一套） */
function onInlineChipClick(e: MouseEvent): void {
  const target = e.target as HTMLElement;
  const chip = target.closest('.ai-inline-chip') as HTMLElement | null;
  if (!chip) return;
  const id = chip.dataset.id ?? '';
  if (target.closest('.ai-chip-x')) {
    /* 状态 Map 必须与 chip DOM 同步删除:残留会导致再次添加同一引用被误判
       「该引用已在输入框中」(与旧版 chip-row ✕ 路径同语义) */
    const kind = chip.dataset.kind ?? '';
    if (kind === 'term') snapshots.delete(id);
    else if (kind === 'file') fileRefs.delete(id);
    else if (kind === 'server') serverRefs.delete(id);
    else if (kind === 'path') pathRefs.delete(id);
    else if (kind === 'pcap') pcapRefs.delete(id);
    else if (kind === 'browser') browserRefs.delete(id);
    else if (kind === 'page') pageRefs.delete(id);
    else if (kind === 'skill') skillRefs.delete(id);
    else if (kind === 'note') noteRefs.delete(id);
    chip.remove();
    input.focus();
    return;
  }
  const kind = chip.dataset.kind ?? '';
  if (kind === 'file') openFileRefModal(fileRefs.get(id));
  else if (kind === 'browser') openBrowserRefModal(browserRefs.get(id));
  else if (kind === 'term') openSnapModal(snapshots.get(id));
}

/** 缩略图容器填充：加载中占位（固定尺寸），成功替换为 <img>，失败红边显示文件名 */
function hydrateImageThumb(el: HTMLElement): void {
  const path = el.dataset.imgPath ?? '';
  const name = el.dataset.imgName ?? '图片';
  void loadImageData(path).then((out) => {
    if (!el.isConnected) return;
    if (!out) {
      el.classList.add('ai-img-error');
      el.textContent = name;
      return;
    }
    const img = document.createElement('img');
    img.src = `data:${out.mime};base64,${out.data}`;
    img.alt = name;
    el.replaceChildren(img);
  });
}

/** 图片附件 chip：缩略图 + 名称，点击预览大图，✕ 移除 */
function addImageRefChip(ref: ImageRef): void {
  const c = document.createElement('span');
  c.className = 'tag blue ai-snap-chip ai-img-chip';
  c.dataset.id = ref.id;
  c.dataset.kind = 'image';
  c.title = `图片附件「${ref.name}」，点击预览，✕ 移除`;
  c.innerHTML =
    `<span class="ai-img-chip-thumb" data-img-path="${escapeHtml(ref.path)}" data-img-name="${escapeHtml(ref.name)}"></span>` +
    `<span class="ai-img-name">${escapeHtml(ref.name)}</span><span class="ai-chip-x" title="移除">${icon('x')}</span>`;
  chipRow.appendChild(c);
  hydrateImageThumb(c.querySelector('.ai-img-chip-thumb') as HTMLElement);
}

/** 图片附件详情：来源/大小说明 + 大图（等比缩放，超大图不撑破 modal） */
function openImageModal(ref: ImageRef | undefined): void {
  if (!ref) return;
  const originText =
    ref.source === 'remote'
      ? `远程 · ${ref.originPath ?? ''}`
      : ref.source === 'local'
        ? `本地 · ${ref.originPath ?? ''}`
        : '剪贴板粘贴';
  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.innerHTML = `
    <div class="modal" style="width:720px">
      <div class="modal-head"><h3>图片 · ${escapeHtml(ref.name)}</h3><button class="icon-btn ai-modal-x" title="关闭">${icon('x')}</button></div>
      <div class="modal-body">
        <div class="ai-snap-command mono">${escapeHtml(originText)} · ${(ref.size / 1024).toFixed(0)} KB · ${escapeHtml(ref.mime)}</div>
        <div class="ai-img-view">加载中…</div>
      </div>
    </div>`;
  document.body.appendChild(mask);
  requestAnimationFrame(() => mask.classList.add('open'));
  const close = (): void => {
    mask.classList.remove('open');
    setTimeout(() => mask.remove(), 160);
  };
  (mask.querySelector('.ai-modal-x') as HTMLButtonElement).onclick = close;
  mask.addEventListener('mousedown', (e) => {
    if (e.target === mask) close();
  });
  const box = mask.querySelector('.ai-img-view') as HTMLElement;
  void loadImageData(ref.path).then((out) => {
    if (!box.isConnected) return;
    if (!out) {
      box.textContent = '图片加载失败（文件可能已被移动或删除）';
      return;
    }
    const img = document.createElement('img');
    img.src = `data:${out.mime};base64,${out.data}`;
    img.alt = ref.name;
    box.replaceChildren(img);
  });
}

const clearChips = (): void => {
  chipRow.innerHTML = '';
  input.innerHTML = '';
  /* 状态 Map 必须与 chip DOM 同步清空:此前只清 DOM,serverRefs 等残留导致
     发送后重新添加同一引用被误判「该引用已在输入框中」(与 chip ✕ 移除路径同语义) */
  snapshots.clear();
  fileRefs.clear();
  serverRefs.clear();
  pathRefs.clear();
  pcapRefs.clear();
  browserRefs.clear();
  pageRefs.clear();
  skillRefs.clear();
  noteRefs.clear();
  inputImageRefs.clear();
  savedRange = null;
  renderWorkareaChip(); // 固定工作区域标签不随发送清空，重新挂载
};

/** 固定工作区域标签（不可移除）：输入框上方 chip 行首位（#ai-workarea-slot），
 *  显示 @local / @remote:服务器名称 / @browser，随激活终端自动切换；独立槽位保证始终在行首 */
function renderWorkareaChip(): void {
  if (!autoSwitchAiWorkdir) {
    workareaChipEl = null;
    workareaSlot.replaceChildren();
    return;
  }
  if (browserWorkarea) {
    const label = '@browser';
    const title = '当前 AI 工作区域：浏览器（随活跃标签页自动切换）';
    if (workareaChipEl && workareaChipEl.isConnected) {
      workareaChipEl.innerHTML = `${icon('globe')} ${label}`;
      workareaChipEl.title = title;
      return;
    }
    const c = document.createElement('span');
    c.className = 'tag blue ai-snap-chip ai-workarea-chip';
    c.dataset.kind = 'workarea';
    c.title = title;
    c.innerHTML = `${icon('globe')} ${label}`;
    workareaSlot.replaceChildren(c);
    workareaChipEl = c;
    return;
  }
  if (!workareaRef) workareaRef = { serverId: null, name: '本地终端' };
  const fixedPath = panelOptions.fixedWorkareaPath;
  const label = fixedPath ? '@tasks' : workareaRef.serverId ? `@remote:${workareaRef.name}` : '@local';
  const title = fixedPath
    ? `当前 AI 工作区域：${fixedPath}`
    : workareaRef.serverId
      ? `当前 AI 工作区域：服务器「${workareaRef.name}」（随激活终端自动切换）`
      : '当前 AI 工作区域：本地（随激活终端自动切换）';
  if (workareaChipEl && workareaChipEl.isConnected) {
    workareaChipEl.innerHTML = `${icon('globe')} ${escapeHtml(label)}`;
    workareaChipEl.title = title;
    return;
  }
  const c = document.createElement('span');
  c.className = 'tag blue ai-snap-chip ai-workarea-chip';
  c.dataset.kind = 'workarea';
  c.title = title;
  c.innerHTML = `${icon('globe')} ${escapeHtml(label)}`;
  workareaSlot.replaceChildren(c);
  workareaChipEl = c;
}

/** 工作区域切换：更新固定标签；同名手动引用被覆盖（固定引用不重复插入） */
function setWorkarea(ref: ServerRef): void {
  browserWorkarea = false;
  const key = serverRefKey(ref);
  if (workareaRef && serverRefKey(workareaRef) === key) {
    // 名称可能变化（如服务器改名），仍刷新标签
    workareaRef = ref;
    renderWorkareaChip();
    return;
  }
  workareaRef = ref;
  if (serverRefs.has(key)) {
    serverRefs.delete(key);
    input.querySelectorAll(`.ai-inline-chip[data-kind="server"][data-id="${CSS.escape(key)}"]`).forEach((el) => el.remove());
  }
  renderWorkareaChip();
}

/** 激活终端或浏览器 → 工作区域；其他标签保持当前工作区域不变 */
function updateWorkareaFromTab(t: Tab | null): void {
  if (!t) return;
  if (t.type === 'browser') {
    browserWorkarea = true;
    renderWorkareaChip();
    return;
  }
  if (t.type !== 'terminal') return;
  setWorkarea({
    serverId: t.data.kind === 'ssh' && t.data.serverId ? String(t.data.serverId) : null,
    name: t.data.kind === 'ssh' && t.data.serverId ? String(t.title || '服务器') : '本地终端',
  });
}

/** 图片附件行点击（引用 tag 已内嵌输入框，此行只剩图片 chip）：✕ 移除 / 点击预览 */
function onChipRowClick(e: MouseEvent): void {
  const target = e.target as HTMLElement;
  const chip = target.closest('.ai-snap-chip') as HTMLElement | null;
  if (!chip || chip.dataset.kind !== 'image') return;
  const id = chip.dataset.id ?? '';
  if (target.closest('.ai-chip-x')) {
    inputImageRefs.delete(id);
    chip.remove();
    return;
  }
  openImageModal(inputImageRefs.get(id));
}

function openSnapModal(snap: TermSnapshot | undefined): void {
  if (!snap) return;
  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.innerHTML = `
    <div class="modal" style="width:560px">
      <div class="modal-head"><h3>终端快照 · @term:${escapeHtml(snap.id)}</h3><button class="icon-btn ai-modal-x" title="关闭">${icon('x')}</button></div>
      <div class="modal-body">
        <div class="ai-snap-command mono">$ ${escapeHtml(snap.command)}</div>
        <pre class="ai-snap-pre">${escapeHtml(snap.content || '')}</pre>
      </div>
    </div>`;
  document.body.appendChild(mask);
  requestAnimationFrame(() => mask.classList.add('open'));
  const close = (): void => {
    mask.classList.remove('open');
    setTimeout(() => mask.remove(), 160);
  };
  (mask.querySelector('.ai-modal-x') as HTMLButtonElement).onclick = close;
  mask.addEventListener('mousedown', (e) => {
    if (e.target === mask) close();
  });
}

function openFileRefModal(ref: FileRef | undefined): void {
  if (!ref) return;
  const name = ref.path.split(/[\\/]/).pop() || ref.path;
  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.innerHTML = `
    <div class="modal" style="width:560px">
      <div class="modal-head"><h3>文件引用 · @${escapeHtml(name)}_${ref.startLine}_${ref.endLine}</h3><button class="icon-btn ai-modal-x" title="关闭">${icon('x')}</button></div>
      <div class="modal-body">
        <div class="ai-snap-command mono">${escapeHtml(ref.path)} · 第${ref.startLine}-${ref.endLine}行</div>
        <pre class="ai-snap-pre">${escapeHtml(ref.content || '')}</pre>
      </div>
    </div>`;
  document.body.appendChild(mask);
  requestAnimationFrame(() => mask.classList.add('open'));
  const close = (): void => {
    mask.classList.remove('open');
    setTimeout(() => mask.remove(), 160);
  };
  (mask.querySelector('.ai-modal-x') as HTMLButtonElement).onclick = close;
  mask.addEventListener('mousedown', (e) => {
    if (e.target === mask) close();
  });
}

/** 浏览器元素引用详情：页面标题/地址 + 元素完整 HTML */
function openBrowserRefModal(ref: BrowserRef | undefined): void {
  if (!ref) return;
  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.innerHTML = `
    <div class="modal" style="width:560px">
      <div class="modal-head"><h3>页面元素引用 · @browser:${escapeHtml(ref.name)}</h3><button class="icon-btn ai-modal-x" title="关闭">${icon('x')}</button></div>
      <div class="modal-body">
        <div class="ai-snap-command mono">${escapeHtml(ref.title || '（无标题）')} · ${escapeHtml(ref.url)}</div>
        <pre class="ai-snap-pre">${escapeHtml(ref.outerHTML || '')}</pre>
      </div>
    </div>`;
  document.body.appendChild(mask);
  requestAnimationFrame(() => mask.classList.add('open'));
  const close = (): void => {
    mask.classList.remove('open');
    setTimeout(() => mask.remove(), 160);
  };
  (mask.querySelector('.ai-modal-x') as HTMLButtonElement).onclick = close;
  mask.addEventListener('mousedown', (e) => {
    if (e.target === mask) close();
  });
}

/* ---------- 输入区 ---------- */

/** 图片附件统一入口：数量上限 → 输入模式门槛 → 后端物化（嗅探+落盘）→ 输入区出 chip。
 *  粘贴剪贴板 / explorer、SFTP 拖拽与右键添加共用；失败整批 toast（后端任一项失败即报错）。 */
async function attachImages(items: AttachImageItem[]): Promise<void> {
  if (!items.length) return;
  const ctx = viewContext;
  const proj = project;
  if (!ctx || !proj) {
    toast('项目未加载', 'error');
    return;
  }
  if (inputImageRefs.size + items.length > MAX_ATTACH_IMAGES) {
    toast(`单条消息最多附加 ${MAX_ATTACH_IMAGES} 张图片`, 'error');
    return;
  }
  try {
    const st = await getState();
    if (!supportsImageInput(st.settings.llm)) {
      toast('当前模型未启用图片输入，请在设置-大模型配置的「输入模式」中勾选图片', 'error');
      return;
    }
  } catch {
    /* 后端未就绪时放行，由 ai_attach_images / 发送侧兜底报错 */
  }
  let attached;
  try {
    attached = await aiAttachImages(proj.id, items);
  } catch (err) {
    toast(String(err), 'error');
    return;
  }
  items.forEach((item, i) => {
    const a = attached[i];
    if (!a) return;
    const ref: ImageRef = {
      id: uid('img'),
      source: item.source,
      name: a.name,
      mime: a.mime,
      path: a.path,
      originPath: item.source === 'clipboard' ? undefined : item.path,
      serverId: item.source === 'remote' ? item.serverId : null,
      size: a.size,
      ts: Date.now(),
    };
    inputImageRefs.set(ref.id, ref);
    addImageRefChip(ref);
  });
}

/** File -> 不带 dataURL 前缀的 base64（FileReader，与 explorer OS 导入同模式） */
function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result ?? '');
      resolve(s.slice(s.indexOf(',') + 1));
    };
    reader.onerror = () => reject(new Error(`读取 ${file.name} 失败`));
    reader.readAsDataURL(file);
  });
}

/** 从剪贴板/拖拽 DataTransfer 提取图片文件（粘贴多张与资源管理器多选复制都走这里；按名称去重） */
function extractImageFiles(dt: DataTransfer | null): File[] {
  if (!dt) return [];
  const seen = new Set<string>();
  const out: File[] = [];
  const push = (f: File | null): void => {
    if (!f) return;
    const isImage = f.type.startsWith('image/') || IMAGE_EXT_RE.test(f.name);
    if (!isImage || seen.has(f.name + f.size)) return;
    seen.add(f.name + f.size);
    out.push(f);
  };
  if (dt.items) {
    for (const item of Array.from(dt.items)) {
      if (item.kind === 'file') push(item.getAsFile());
    }
  } else {
    Array.from(dt.files).forEach(push);
  }
  return out;
}

/** 输入框粘贴：含图片文件时拦截默认行为并转为附件（一次可多张）；
 *  文本粘贴统一以纯文本插入（contenteditable 默认会带富文本格式） */
/** 向输入框光标处插入纯文本（粘贴/中键共用）。
 *  多行文本不能走 execCommand('insertText')：Chromium 对含换行的 insertText 逐行拆分插入，
 *  每行各自触发 DOM 变更/事件分发/布局计算（嵌套 flex + 滚动区布局很贵），几十行即卡顿数秒。
 *  也不能逐行转 <br> 插入：几十个 text+<br> 兄弟节点的全选删除会触发 Chromium 删除命令的
 *  逐段段落归并（每步强制布局），Ctrl+A 删除同样卡顿。
 *  因此多行一次性 insertHTML 成「单个含字面 \n 的文本节点」——输入框是 white-space:pre-wrap，
 *  渲染效果与 <br> 完全相同，删除只动一个节点；readInputSegments 对文本节点原样读取，
 *  发送/落盘内容不变，insertHTML 仍保留原生撤销。单行仍走 insertText（零行为变化）。 */
function insertPlainText(text: string): void {
  if (!text) return;
  if (!text.includes('\n')) {
    document.execCommand('insertText', false, text);
    return;
  }
  document.execCommand('insertHTML', false, escapeHtml(text.replace(/\r\n?/g, '\n')));
}

function onInputPaste(e: ClipboardEvent): void {
  const files = extractImageFiles(e.clipboardData);
  if (files.length) {
    e.preventDefault();
    void Promise.all(files.map(async (f) => ({ source: 'clipboard' as const, name: f.name, data: await readFileAsBase64(f) })))
      .then(attachImages)
      .catch((err) => toast(String(err), 'error'));
    return;
  }
  const text = e.clipboardData?.getData('text/plain');
  if (typeof text === 'string' && text) {
    e.preventDefault();
    insertPlainText(text);
  }
}

/** AI 消息区/输入区中键：有文字选区则复制，否则把纯文本粘贴到输入框。 */
function onMiddleMouseDown(e: MouseEvent): void {
  if (e.button !== 1) return;
  const target = e.target as HTMLElement;
  if (!input.contains(target) && !target.closest('.ai-text')) return;
  e.preventDefault();
  const sel = window.getSelection();
  const selectionInside = !!sel && !!sel.anchorNode && !!sel.focusNode
    && (chat.contains(sel.anchorNode) || input.contains(sel.anchorNode))
    && (chat.contains(sel.focusNode) || input.contains(sel.focusNode));
  const selectedText = selectionInside ? sel.toString() : '';
  if (selectedText) {
    void copyText(selectedText).catch(() => toast('复制到剪贴板失败', 'error'));
    return;
  }

  const clickInInput = input.contains(e.target as Node);
  const pointRange = clickInInput ? document.caretRangeFromPoint(e.clientX, e.clientY) : null;
  void navigator.clipboard.readText().then((text) => {
    if (!text || unmounted) return;
    input.focus();
    const next = pointRange && input.contains(pointRange.startContainer)
      ? pointRange
      : savedRange && input.contains(savedRange.startContainer) && input.contains(savedRange.endContainer)
        ? savedRange.cloneRange()
        : (() => {
            const range = document.createRange();
            range.selectNodeContents(input);
            range.collapse(false);
            return range;
          })();
    next.collapse(true);
    const current = window.getSelection();
    current?.removeAllRanges();
    current?.addRange(next);
    insertPlainText(text);
    if (current?.rangeCount) savedRange = current.getRangeAt(0).cloneRange();
    onInputInput();
  }).catch(() => toast('读取剪贴板失败', 'error'));
}

/** 输入区拖放：①应用内 explorer/SFTP 拖拽载荷（DND_MIME，图片扩展名）②OS 文件拖入。
 *  两者都不是时不拦截（保留文本拖放等默认行为）。 */
function onInputAreaDrop(e: DragEvent): void {
  const area = e.currentTarget as HTMLElement;
  area.classList.remove('ai-drag-over');
  const dt = e.dataTransfer;
  if (!dt) return;
  const raw = dt.getData(DND_MIME);
  if (raw) {
    try {
      const p = JSON.parse(raw) as { source: 'local' | 'remote'; path: string; name: string; isDir: boolean; serverId?: string };
      e.preventDefault();
      if (p.isDir) {
        toast('目录不能作为图片附件');
        return;
      }
      if (!IMAGE_EXT_RE.test(p.name)) {
        toast('仅支持 PNG / JPEG / GIF / WebP 图片');
        return;
      }
      void attachImages([
        p.source === 'remote'
          ? { source: 'remote', serverId: p.serverId ?? '', path: p.path }
          : { source: 'local', path: p.path },
      ]);
      return;
    } catch {
      /* 载荷损坏按 OS 文件分支处理 */
    }
  }
  const files = extractImageFiles(dt);
  if (!files.length) return;
  e.preventDefault();
  void Promise.all(files.map(async (f) => ({ source: 'clipboard' as const, name: f.name, data: await readFileAsBase64(f) })))
    .then(attachImages)
    .catch((err) => toast(String(err), 'error'));
}

/* ---------- @ 自动补全（输入框内输入 @ 唤起；Enter/Tab 选中，Esc 关闭） ---------- */

function isMentionOpen(): boolean {
  return !!mentionEl && mentionEl.isConnected;
}

/** 弹层挂 #ai-input-row（position:relative），覆盖在输入行上方 */
function ensureMentionEl(): void {
  if (mentionEl && mentionEl.isConnected) return;
  const el = document.createElement('div');
  el.className = 'ai-mention-pop';
  el.style.display = 'none';
  el.addEventListener('mousedown', (e) => e.preventDefault()); // 不抢输入焦点
  el.addEventListener('click', (e) => {
    const item = (e.target as HTMLElement).closest<HTMLElement>('[data-mention-key]');
    if (!item) return;
    const idx = mentionItems.findIndex((it) => it.key === item.dataset.mentionKey);
    if (idx >= 0) {
      mentionIndex = idx;
      void applyMentionActive();
    }
  });
  inputBox.parentElement?.appendChild(el);
  mentionEl = el;
}

/** 组装补全候选：浏览器页面 / 远程服务器 / 本地文件 / 本地目录 / 终端最后一条命令 */
function buildMentionItems(): MentionItem[] {
  const items: MentionItem[] = [];
  if (panelOptions.workbenchIntegration) getBrowserPagesForMention().forEach((p) => {
    items.push({
      key: `page-${p.id}`,
      group: '浏览器页面',
      icon: 'globe',
      label: `@page:${p.title}`,
      hint: p.url,
      keywords: `page 浏览器 browser ${p.title} ${p.url}`,
      apply: () => insertPageChip({ url: p.url, title: p.title, ts: Date.now() }),
    });
  });
  if (panelOptions.workbenchIntegration) (serversCache ?? []).forEach((sv) => {
    items.push({
      key: `server-${sv.id}`,
      group: '远程服务器',
      icon: 'monitor',
      label: `@remote:${sv.name}`,
      hint: `${sv.username}@${sv.host}:${sv.port}`,
      keywords: `remote server 服务器 ${sv.name} ${sv.host}`,
      apply: () => {
        const ref: ServerRef = { serverId: sv.id, name: sv.name };
        const key = serverRefKey(ref);
        if (autoSwitchAiWorkdir && workareaRef && serverRefKey(workareaRef) === key) {
          toast('该终端已是当前 AI 工作区域，无需重复添加');
          return;
        }
        if (serverRefs.has(key)) {
          toast('该引用已在输入框中');
          return;
        }
        serverRefs.set(key, ref);
        insertServerChip(ref);
      },
    });
  });
  const termApi = panelOptions.workbenchIntegration ? getActiveTerminalApi() : null;
  if (termApi) {
    items.push({
      key: 'term-last',
      group: '终端',
      icon: 'terminal',
      label: '终端最后一条命令（输出快照）',
      hint: '@term:',
      keywords: 'term terminal 终端 命令 快照 snapshot',
      apply: () => {
        const snap = termApi.takeSnapshot();
        if (!snap.command && !snap.content) {
          toast('终端还没有可引用的命令输出');
          return;
        }
        snapshots.set(snap.id, snap);
        insertTermChip(snap);
      },
    });
  }
  return items;
}

/** 输入事件驱动：光标前文本以「@query」结尾（@ 前是起点或非单词字符，避免邮箱中段误触发）时打开弹层 */
function updateMention(): void {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount || !sel.isCollapsed || !input.contains(sel.anchorNode)) {
    closeMention();
    return;
  }
  const range = sel.getRangeAt(0);
  if (range.startContainer.nodeType !== Node.TEXT_NODE) {
    closeMention();
    return;
  }
  const node = range.startContainer as Text;
  const before = (node.nodeValue ?? '').slice(0, range.startOffset);
  const m = /(?:^|[^\w@])@([^\s@]*)$/.exec(before);
  if (!m) {
    closeMention();
    return;
  }
  const query = m[1];
  const at = before.length - query.length - 1; // '@' 在文本节点中的偏移
  ensureMentionEl();
  mentionAnchor = { node, at };
  mentionIndex = 0;
  if (panelOptions.workbenchIntegration && !serversCache) {
    void getState().then((st) => {
      serversCache = st.servers;
      if (isMentionOpen()) renderMention(mentionQuery);
    }).catch(() => { /* 拉取失败仅缺服务器分组 */ });
  }
  renderMention(query);
}

function renderMention(query: string): void {
  mentionQuery = query;
  if (!mentionEl) return;
  const q = query.toLowerCase();
  const items = buildMentionItems()
    .filter((it) => !q || it.keywords.toLowerCase().includes(q) || it.label.toLowerCase().includes(q));
  mentionItems = items;
  if (!items.length) {
    closeMention();
    return;
  }
  if (mentionIndex >= items.length) mentionIndex = 0;
  const seenGroups: string[] = [];
  let html = '';
  items.forEach((it, i) => {
    if (!seenGroups.includes(it.group)) {
      seenGroups.push(it.group);
      html += `<div class="ai-mention-group">${escapeHtml(it.group)}</div>`;
    }
    html += `<button type="button" class="ai-mention-item${i === mentionIndex ? ' active' : ''}" data-mention-key="${escapeHtml(it.key)}">${icon(it.icon)}<span class="ai-mention-label">${escapeHtml(it.label)}</span>${it.hint ? `<span class="ai-mention-hint">${escapeHtml(it.hint)}</span>` : ''}</button>`;
  });
  mentionEl.innerHTML = html;
  mentionEl.style.display = 'block';
  mentionEl.querySelector('.ai-mention-item.active')?.scrollIntoView({ block: 'nearest' });
}

function moveMention(delta: number): void {
  if (!mentionItems.length) return;
  mentionIndex = (mentionIndex + delta + mentionItems.length) % mentionItems.length;
  const rows = mentionEl?.querySelectorAll<HTMLElement>('.ai-mention-item') ?? [];
  rows.forEach((el) => el.classList.remove('active'));
  const active = rows[mentionIndex];
  active?.classList.add('active');
  active?.scrollIntoView({ block: 'nearest' });
}

/** 应用当前选中项：删除「@query」文本 → 执行 apply（插入 chip / 打开文件对话框） */
async function applyMentionActive(): Promise<void> {
  const item = mentionItems[mentionIndex];
  const anchor = mentionAnchor;
  closeMention();
  if (!item) return;
  if (!anchor || !anchor.node.isConnected || !input.contains(anchor.node)) {
    await item.apply();
    return;
  }
  const sel = window.getSelection();
  const end = sel && sel.anchorNode === anchor.node ? sel.anchorOffset : anchor.node.nodeValue?.length ?? 0;
  const range = document.createRange();
  range.setStart(anchor.node, Math.min(anchor.at, end));
  range.setEnd(anchor.node, Math.max(Math.min(anchor.at, end), end));
  if (sel) {
    sel.removeAllRanges();
    sel.addRange(range);
  }
  range.deleteContents();
  savedRange = range.cloneRange();
  await item.apply();
}

function closeMention(): void {
  mentionAnchor = null;
  mentionItems = [];
  mentionIndex = 0;
  mentionQuery = '';
  if (mentionEl) {
    mentionEl.remove();
    mentionEl = null;
  }
}

/** 生成状态切换：生成中 Enter 暂存插话，右下角停止按钮始终只负责中断。 */
function updateSendBtn(): void {
  const generating = isGenerating(activeSessionId);
  sendBtn.hidden = !generating;
  const hint = sendBtn.parentElement?.querySelector<HTMLElement>('.ai-input-hint');
  if (hint) hint.textContent = generating ? 'Enter 插话' : 'Enter 发送';
}

/** 输入框上方的暂存卡片；消息此时尚未进入 ChatSession.messages，取消不会留下历史。 */
function renderStagedCards(): void {
  if (!stagedRow) return;
  const items = stagedBy.get(activeSessionId) ?? [];
  stagedRow.replaceChildren();
  for (const item of items) {
    const card = document.createElement('div');
    card.className = 'ai-staged-message';
    card.dataset.stagedId = item.id;
    card.title = '将在当前工具调用批次结束后发送；没有后续工具调用时，将在本回合结束后发送';
    const label = document.createElement('span');
    label.className = 'ai-staged-label';
    label.textContent = '插话暂存';
    const text = document.createElement('span');
    text.className = 'ai-staged-text';
    const summary = item.message.content.replace(/\s+/g, ' ').trim();
    text.textContent = summary || (item.message.imageRefs?.length ? '[图片消息]' : '[引用消息]');
    text.title = item.message.content;
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'ai-staged-cancel';
    cancel.title = '取消发送';
    cancel.setAttribute('aria-label', '取消发送插话');
    cancel.innerHTML = icon('x');
    cancel.onclick = () => {
      card.classList.add('cancelling');
      void cancelStagedMessage(item.id);
    };
    card.append(label, text, cancel);
    stagedRow.appendChild(card);
  }
}

/** 合并后端快照与本地乐观卡片：仍在提交链里的项不能被较早的后端快照抹掉。 */
function mergeStagedSnapshot(ctx: ProjectContext, sid: string, items: AiStagedItem[]): void {
  const submitting = ctx.stagedSubmitting.get(sid);
  const cancelled = ctx.stagedCancelRequested.get(sid);
  const optimistic = (ctx.stagedBy.get(sid) ?? []).filter((item) =>
    submitting?.has(item.id) && !cancelled?.has(item.id));
  const merged = [...items];
  for (const item of optimistic) {
    if (!merged.some((existing) => existing.id === item.id)) merged.push(item);
  }
  ctx.stagedBy.set(sid, merged);
}

function captureInputDraft() {
  return {
    html: input.innerHTML,
    snapshots: new Map(snapshots),
    fileRefs: new Map(fileRefs),
    serverRefs: new Map(serverRefs),
    pathRefs: new Map(pathRefs),
    pcapRefs: new Map(pcapRefs),
    browserRefs: new Map(browserRefs),
    pageRefs: new Map(pageRefs),
    skillRefs: new Map(skillRefs),
    noteRefs: new Map(noteRefs),
    images: [...inputImageRefs.values()],
  };
}
type InputDraft = ReturnType<typeof captureInputDraft>;

/** 后台提交失败时恢复原草稿；若用户已继续输入，则把原草稿前置，不覆盖新内容。 */
function restoreInputDraft(draft: InputDraft): void {
  input.innerHTML = draft.html + input.innerHTML;
  for (const [id, value] of draft.snapshots) snapshots.set(id, value);
  for (const [id, value] of draft.fileRefs) fileRefs.set(id, value);
  for (const [id, value] of draft.serverRefs) serverRefs.set(id, value);
  for (const [id, value] of draft.pathRefs) pathRefs.set(id, value);
  for (const [id, value] of draft.pcapRefs) pcapRefs.set(id, value);
  for (const [id, value] of draft.browserRefs) browserRefs.set(id, value);
  for (const [id, value] of draft.pageRefs) pageRefs.set(id, value);
  for (const [id, value] of draft.skillRefs) skillRefs.set(id, value);
  for (const [id, value] of draft.noteRefs) noteRefs.set(id, value);
  for (const ref of draft.images) {
    if (inputImageRefs.has(ref.id)) continue;
    inputImageRefs.set(ref.id, ref);
    addImageRefChip(ref);
  }
  input.focus();
}

async function refreshStagedList(ctx: ProjectContext, sid: string): Promise<void> {
  const version = ctx.stagedVersions.get(sid) ?? 0;
  try {
    const items = await aiStagedList(`${ctx.project.id}:${sid}`);
    // list 往返期间到达的事件一定更新；旧快照不得把已投递/已取消卡片复活。
    if ((ctx.stagedVersions.get(sid) ?? 0) !== version) return;
    mergeStagedSnapshot(ctx, sid, items);
    if (viewContext === ctx && activeSessionId === sid && !unmounted) renderStagedCards();
  } catch (err) {
    console.error('[AI] 读取插话队列失败:', err);
  }
}

function removeStagedLocal(ctx: ProjectContext, sid: string, id: string): void {
  ctx.stagedBy.set(sid, (ctx.stagedBy.get(sid) ?? []).filter((item) => item.id !== id));
  ctx.stagedVersions.set(sid, (ctx.stagedVersions.get(sid) ?? 0) + 1);
  if (viewContext === ctx && activeSessionId === sid && !unmounted) renderStagedCards();
}

/** 立即上卡并清空当前草稿；实际准备与 RPC 在后台按会话串行执行。 */
function queueStagedMessage(
  ctx: ProjectContext,
  sid: string,
  message: ChatMsg,
  segments: InputSegment[],
  chipData: Map<string, ChipDatum>,
): void {
  const id = uid('steer');
  const draft = captureInputDraft();
  const submitting = ctx.stagedSubmitting.get(sid) ?? new Set<string>();
  submitting.add(id);
  ctx.stagedSubmitting.set(sid, submitting);
  ctx.stagedBy.set(sid, [...(ctx.stagedBy.get(sid) ?? []), { id, message }]);
  ctx.stagedVersions.set(sid, (ctx.stagedVersions.get(sid) ?? 0) + 1);
  clearChips();
  renderStagedCards();
  input.focus();
  const previous = ctx.stagedSubmitQueues.get(sid) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(() => submitStagedMessage(ctx, sid, id, message, segments, chipData, draft));
  ctx.stagedSubmitQueues.set(sid, next);
  void next.finally(() => {
    if (ctx.stagedSubmitQueues.get(sid) === next) ctx.stagedSubmitQueues.delete(sid);
  });
}

async function submitStagedMessage(
  ctx: ProjectContext,
  sid: string,
  id: string,
  message: ChatMsg,
  segments: InputSegment[],
  chipData: Map<string, ChipDatum>,
  draft: InputDraft,
): Promise<void> {
  const key = `${ctx.project.id}:${sid}`;
  const cancelled = (): boolean => ctx.stagedCancelRequested.get(sid)?.has(id) ?? false;
  try {
    const { prompt, images } = await preparePrompt(segments, message.imageRefs ?? [], chipData);
    if (cancelled()) return;
    const disposition = await aiSteer(key, id, prompt, images.length ? images : undefined, message);
    if (cancelled()) {
      if (disposition !== 'idle') await aiCancelSteer(key, id).catch(() => false);
      return;
    }
    if (disposition === 'idle') {
      await startIdleStagedMessage(ctx, sid, id, message, prompt, images);
    }
  } catch (err) {
    if (!cancelled()) {
      removeStagedLocal(ctx, sid, id);
      if (viewContext === ctx && activeSessionId === sid && !unmounted) restoreInputDraft(draft);
      console.error('[AI] ai_steer 失败:', err);
      toast(`插话暂存失败：${String(err)}`, 'error');
    }
  } finally {
    ctx.stagedSubmitting.get(sid)?.delete(id);
    ctx.stagedCancelRequested.get(sid)?.delete(id);
    if (viewContext === ctx && activeSessionId === sid && !unmounted) renderStagedCards();
  }
}

/** 进程恰好已退出时的普通发送回退：复用已准备的 prompt，不中断也不重复排队。 */
async function startIdleStagedMessage(
  ctx: ProjectContext,
  sid: string,
  id: string,
  message: ChatMsg,
  prompt: string,
  images: Array<{ mimeType: string; data: string }>,
): Promise<void> {
  const s = ctx.sessions.get(sid);
  if (!s) throw new Error('会话未加载');
  removeStagedLocal(ctx, sid, id);
  const leftover = ctx.pendingBy.get(sid) ?? null;
  if (leftover && (leftover.text.trim() || leftover.actions.size > 0 || leftover.tools.length > 0)) {
    pushAssistantMessage(s, leftover.text, collectActions(leftover), collectToolLines(leftover));
  }
  s.messages.push(message);
  ctx.pendingBy.set(sid, emptyPending());
  ctx.stoppedSessions.delete(sid);
  void persistSession(s, ctx);
  if (viewContext === ctx && activeSessionId === sid && !unmounted) {
    renderHistory();
    updateSendBtn();
  }
  await aiChat(`${ctx.project.id}:${sid}`, prompt, images.length ? images : undefined).catch((err: unknown) => {
    ctx.pendingBy.set(sid, { phase: 'error', text: '', error: String(err), tools: [], actions: new Map() });
    if (viewContext === ctx && activeSessionId === sid && !unmounted) {
      renderHistory();
      updateSendBtn();
    }
  });
}

async function cancelStagedMessage(id: string): Promise<void> {
  const ctx = viewContext;
  const sid = activeSessionId;
  if (!ctx || !sid) return;
  if (ctx.stagedSubmitting.get(sid)?.has(id)) {
    const cancelled = ctx.stagedCancelRequested.get(sid) ?? new Set<string>();
    cancelled.add(id);
    ctx.stagedCancelRequested.set(sid, cancelled);
    removeStagedLocal(ctx, sid, id);
    return;
  }
  let cancelled = false;
  let failed = false;
  try {
    cancelled = await aiCancelSteer(`${ctx.project.id}:${sid}`, id);
  } catch (err) {
    failed = true;
    toast(`取消插话失败：${String(err)}`, 'error');
  } finally {
    await refreshStagedList(ctx, sid);
  }
  // 进程已消失时列表会清空，属于失效移除而非「无法取消」；仅目标仍在发送中才提示。
  if (!failed && !cancelled && (ctx.stagedBy.get(sid) ?? []).some((item) => item.id === id)) {
    toast('该插话已开始发送，无法取消', 'info');
  }
}

/** 插话成为真正 user 消息：先定稿当前 AI 片段，再以新 pending 接收后续回复。 */
function deliverStagedMessage(sid: string, id: string, message: ChatMsg): void {
  const s = sessions.get(sid);
  if (!s) return;
  const p = pendingBy.get(sid) ?? null;
  if (p && (p.text.trim() || p.actions.size > 0 || p.tools.length > 0)) {
    pushAssistantMessage(s, p.text, collectActions(p), collectToolLines(p));
  }
  s.messages.push(message);
  const stopped = eventContext?.stoppedSessions.has(sid) ?? false;
  // 新挂载窗口虽然尚无 pending，也必须接收插话后续流；只有本窗口显式停止才不复活。
  if (p || !stopped) {
    pendingBy.set(sid, emptyPending());
    eventContext?.stoppedSessions.delete(sid);
  }
  eventContext?.stagedSubmitting.get(sid)?.delete(id);
  stagedBy.set(sid, (stagedBy.get(sid) ?? []).filter((item) => item.id !== id));
  persistSession(s);
  if (sid === activeSessionId) renderSessionBar();
}

/** 是否正在生成（错误气泡不算生成中，允许继续发新消息） */
function isGenerating(sid: string): boolean {
  const p = pendingBy.get(sid) ?? null;
  return !!p && p.phase !== 'error';
}

/**
 * 是否有任一项目上下文的 AI 任务未结束，或有尚未定稿落盘的助手正文。程序关闭二次确认用
 * （main.tsx 窗口关闭守卫）：跨项目聚合全部常驻上下文 projectContexts——后台保活会话
 * （切走项目/会话不中断）也在覆盖范围内。
 * 除生成中（typing/stream）外，错误相里残留的正文同样算「未结束」：它还没进会话历史，
 * 直接退出就永久丢失（这正是「最后一段输出被吞」里退出应用的那一半）。
 */
export function anyAiBusy(): boolean {
  for (const ctx of projectContexts.values()) {
    for (const items of ctx.stagedBy.values()) {
      if (items.length > 0) return true;
    }
    for (const p of ctx.pendingBy.values()) {
      if (!p) continue;
      if (p.phase !== 'error' || p.text.trim()) return true;
    }
  }
  return false;
}

/**
 * 把全部常驻上下文里「已流出但尚未定稿」的助手正文立即追加为历史消息并落盘（返回落盘
 * 完成的 Promise）。程序关闭确认后的最后一道兜底（main.tsx 在 win.destroy() 前 await）：
 * 正常路径由 settled/done 事件定稿，这里覆盖进程被直接销毁、收尾事件来不及处理的场景。
 * 不 abort 后端（窗口正在关闭，后端 Destroyed 钩子会回收 pi 进程）。
 */
export function flushAiPendingOutput(): Promise<void> {
  const jobs: Promise<void>[] = [];
  for (const ctx of projectContexts.values()) {
    /* 退出时也补写全部正式消息，覆盖此前偶发落盘失败的会话；强制写不受分离属主限制。 */
    for (const s of ctx.sessions.values()) {
      if (s.messages.length > 0) jobs.push(persistSession(s, ctx, true));
    }
    for (const [sid, p] of ctx.pendingBy.entries()) {
      if (!p || (!p.text.trim() && p.actions.size === 0 && p.tools.length === 0)) continue;
      const s = ctx.sessions.get(sid);
      if (!s) continue;
      pushAssistantMessage(s, p.text, collectActions(p), collectToolLines(p));
      ctx.pendingBy.set(sid, { phase: 'error', text: '', error: p.error, tools: [], actions: new Map() });
      jobs.push(persistSession(s, ctx, true));
    }
  }
  return Promise.allSettled(jobs).then(() => undefined);
}

/* ---------- 输入区内容读取（contenteditable → 有序段） ---------- */

/** 输入区内容段：文本段与内嵌 chip 段（顺序即输入框视觉顺序；发送展开与落盘都按此顺序） */
type InputSegment = { kind: 'text'; text: string } | { kind: 'chip'; chipKind: string; id: string };

/** chip 引用数据（发送时捕获的快照；buildPrompt 展开用，不依赖输入区全局 Map） */
type ChipDatum =
  | { kind: 'term'; snap: TermSnapshot }
  | { kind: 'file'; ref: FileRef }
  | { kind: 'server'; ref: ServerRef }
  | { kind: 'path'; ref: PathRef }
  | { kind: 'pcap'; ref: PcapRef }
  | { kind: 'browser'; ref: BrowserRef }
  | { kind: 'page'; ref: BrowserPageRef }
  | { kind: 'skill'; ref: SkillRef }
  | { kind: 'note'; ref: NoteRef };

function readInputSegments(): InputSegment[] {
  const segs: InputSegment[] = [];
  const pushText = (t: string): void => {
    if (!t) return;
    const last = segs[segs.length - 1];
    if (last && last.kind === 'text') last.text += t;
    else segs.push({ kind: 'text', text: t });
  };
  const walkInline = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      pushText(node.nodeValue ?? '');
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    if (el.classList.contains('ai-inline-chip')) {
      segs.push({ kind: 'chip', chipKind: el.dataset.kind ?? '', id: el.dataset.id ?? '' });
      return;
    }
    if (el.tagName === 'BR') {
      pushText('\n');
      return;
    }
    if (el.tagName === 'DIV' || el.tagName === 'P') {
      // 嵌套块级（粘贴残留）：按行处理，行前补换行
      if (segs.length > 0) pushText('\n');
      el.childNodes.forEach(walkInline);
      return;
    }
    el.childNodes.forEach(walkInline);
  };
  input.childNodes.forEach((node, i) => {
    const isLast = i === input.childNodes.length - 1;
    if (node.nodeType === Node.ELEMENT_NODE
      && ((node as HTMLElement).tagName === 'DIV' || (node as HTMLElement).tagName === 'P')) {
      if (segs.length > 0) pushText('\n');
      node.childNodes.forEach(walkInline);
      if (!isLast) pushText('\n');
    } else {
      walkInline(node);
    }
  });
  return segs;
}

/** 输入区纯文本形态（chip → token）——落盘 content（历史按 token 原位还原 chip） */
function segmentsToText(segments: InputSegment[]): string {
  let out = '';
  for (const seg of segments) {
    if (seg.kind === 'text') out += seg.text;
    else out += chipToken(seg.chipKind, seg.id);
  }
  return out;
}

/** 输入区是否为空（无文本且无内嵌 chip；图片附件不算——与旧 textarea 空判语义一致） */
function isInputEmpty(): boolean {
  if (input.querySelector('.ai-inline-chip')) return false;
  return !input.textContent?.trim();
}

/* ---------- 发送与流式接收 ---------- */
async function send(textOverride?: string): Promise<void> {
  const ctx = viewContext;
  const targetProject = project;
  if (!ctx || !targetProject) {
    toast('项目未加载', 'error');
    return;
  }
  const pid = targetProject.id;
  const sid = activeSessionId;
  const s = sessions.get(sid);
  if (!s) return;
  closeMention(); // 发送按钮路径可能带着打开的 @ 补全弹层
  // 读取输入区：文本段与内嵌 chip 按输入框内顺序；程序化首条消息直接使用纯文本段。
  const segments: InputSegment[] = textOverride === undefined
    ? readInputSegments()
    : [{ kind: 'text', text: textOverride }];
  const seenIds = new Set<string>();
  /** chip 引用数据快照（clearChips 会清空全局 Map，prompt 展开用这份捕获） */
  const chipData = new Map<string, ChipDatum>();
  const snaps: TermSnapshot[] = [];
  const refs: FileRef[] = [];
  const srefs: ServerRef[] = [];
  const prefs: PathRef[] = [];
  const pcrefs: PcapRef[] = [];
  const brefs: BrowserRef[] = [];
  const pgrefs: BrowserPageRef[] = [];
  const skrefs: SkillRef[] = [];
  const nrefs: NoteRef[] = [];
  const imgs: ImageRef[] = [];
  for (const seg of segments) {
    if (seg.kind !== 'chip' || seenIds.has(seg.id)) continue;
    if (seg.chipKind === 'file') {
      const r = fileRefs.get(seg.id);
      if (!r) continue;
      seenIds.add(seg.id);
      chipData.set(seg.id, { kind: 'file', ref: r });
      refs.push(r);
    } else if (seg.chipKind === 'term') {
      const sn = snapshots.get(seg.id);
      if (!sn) continue;
      seenIds.add(seg.id);
      chipData.set(seg.id, { kind: 'term', snap: sn });
      snaps.push(sn);
    } else if (seg.chipKind === 'server') {
      const r = serverRefs.get(seg.id);
      if (!r) continue;
      seenIds.add(seg.id);
      chipData.set(seg.id, { kind: 'server', ref: r });
      srefs.push(r);
    } else if (seg.chipKind === 'path') {
      const p = pathRefs.get(seg.id);
      if (!p) continue;
      seenIds.add(seg.id);
      chipData.set(seg.id, { kind: 'path', ref: p });
      prefs.push(p);
    } else if (seg.chipKind === 'pcap') {
      const p = pcapRefs.get(seg.id);
      if (!p) continue;
      seenIds.add(seg.id);
      chipData.set(seg.id, { kind: 'pcap', ref: p });
      pcrefs.push(p);
    } else if (seg.chipKind === 'browser') {
      const b = browserRefs.get(seg.id);
      if (!b) continue;
      seenIds.add(seg.id);
      chipData.set(seg.id, { kind: 'browser', ref: b });
      brefs.push(b);
    } else if (seg.chipKind === 'page') {
      const p = pageRefs.get(seg.id);
      if (!p) continue;
      seenIds.add(seg.id);
      chipData.set(seg.id, { kind: 'page', ref: p });
      pgrefs.push(p);
    } else if (seg.chipKind === 'skill') {
      const r = skillRefs.get(seg.id);
      if (!r) continue;
      seenIds.add(seg.id);
      chipData.set(seg.id, { kind: 'skill', ref: r });
      skrefs.push(r);
    } else if (seg.chipKind === 'note') {
      const r = noteRefs.get(seg.id);
      if (!r) continue;
      seenIds.add(seg.id);
      chipData.set(seg.id, { kind: 'note', ref: r });
      nrefs.push(r);
    }
  }
  inputImageRefs.forEach((r) => imgs.push(r));
  const text = segmentsToText(segments).trim();
  if (!text && snaps.length === 0 && refs.length === 0 && srefs.length === 0 && prefs.length === 0 && pcrefs.length === 0 && brefs.length === 0 && pgrefs.length === 0 && skrefs.length === 0 && nrefs.length === 0 && imgs.length === 0) return;

  const userMessage: ChatMsg = { role: 'user', content: text, snapshots: snaps, fileRefs: refs, serverRefs: srefs, pathRefs: prefs, pcapRefs: pcrefs, browserRefs: brefs, browserPageRefs: pgrefs, skillRefs: skrefs, noteRefs: nrefs, imageRefs: imgs, actions: [], ts: Date.now() };
  const key = `${pid}:${sid}`;
  if (isGenerating(sid)) {
    queueStagedMessage(ctx, sid, userMessage, segments, chipData);
    return;
  }

  // 只有新会话的第一条用户消息触发一次标题任务；后续消息永不自动改名。
  const shouldGenerateTitle = s.messages.length === 0 && !s.autoTitleTriggered;
  if (shouldGenerateTitle) {
    s.title = temporarySessionTitle(
      text,
      !text && imgs.length
        ? '图片消息'
        : brefs.length || pgrefs.length
          ? '页面元素引用'
          : skrefs.length
            ? '技能引用'
            : srefs.length || prefs.length
              ? '引用'
              : '文件引用',
    );
  }

  /* 上一回合以错误/中止收尾、正文还留在 pending 里（isGenerating 对错误相返回 false，
     所以能走到这里发起新一轮）：先定稿落盘再 push 新用户消息，否则下面的 emptyPending
     会把它直接抹掉——这正是「最后一段输出被吞」的最后一环。 */
  const leftover = pendingBy.get(sid) ?? null;
  if (leftover && (leftover.text.trim() || leftover.actions.size > 0 || leftover.tools.length > 0)) {
    pushAssistantMessage(s, leftover.text, collectActions(leftover), collectToolLines(leftover));
    void persistSession(s, ctx);
  }

  s.messages.push(userMessage);
  if (shouldGenerateTitle) s.autoTitleTriggered = true;
  clearChips();
  ctx.stoppedSessions.delete(sid);
  pendingBy.set(sid, emptyPending());
  renderSessionBar();
  renderHistory();
  updateSendBtn();
  /* 首条严格按「保存首条 user（auto=false）→领取标题任务→ai_chat」顺序执行。
     标题命令只领取并异步启动后端模型请求，不等待模型 HTTP；命令失败也继续 ai_chat，
     内存 autoTitleTriggered 已置 true，后续消息永不重试。 */
  if (shouldGenerateTitle) {
    const firstSnapshot = cloneChatSession(s);
    firstSnapshot.autoTitleTriggered = false;
    try {
      await ensureSessionTitleListener();
    } catch (err) {
      console.error('[AI] 标题事件监听注册失败，继续发送:', err);
    }
    await enqueueSessionSnapshot(ctx, firstSnapshot);
    try {
      await aiGenerateSessionTitle(pid, sid, text, firstSnapshot.title);
    } catch (err) {
      console.error('[AI] 会话标题命令失败，继续发送:', err);
    }
  } else {
    void persistSession(s, ctx);
  }

  const { prompt, images } = await preparePrompt(segments, imgs, chipData);
  aiChat(key, prompt, images.length ? images : undefined).catch((err: unknown) => {
    // 提交失败（pi 运行时缺失 / 未配置 API Key 等）：错误气泡红边；完整信息打到控制台便于排查
    console.error('[AI] ai_chat 失败:', err);
    ctx.pendingBy.set(sid, { phase: 'error', text: '', error: String(err), tools: [], actions: new Map() });
    if (viewContext === ctx && !unmounted && sid === activeSessionId) {
      renderHistory();
      updateSendBtn();
      renderSessionBar();
    }
  });
}

/** 普通发送与插话共用的 prompt/图片准备；图片本体只走 RPC images，不拼进文本。 */
async function preparePrompt(
  segments: InputSegment[],
  imgs: ImageRef[],
  chipData: Map<string, ChipDatum>,
): Promise<{ prompt: string; images: Array<{ mimeType: string; data: string }> }> {
  const prompt = await buildPrompt(segments, imgs, chipData);
  const loaded = await Promise.all(
    imgs.map(async (r) => {
      const out = await loadImageData(r.path);
      return out ? { mimeType: out.mime, data: out.data } : null;
    }),
  );
  const images = loaded.filter((x): x is { mimeType: string; data: string } => x !== null);
  if (images.length < imgs.length) {
    toast(`${imgs.length - images.length} 张图片读取失败，已跳过`, 'error');
  }
  return { prompt, images };
}

/**
 * 组装发给 pi 的 prompt：固定工作区域上下文最先（与输入框工作区域标签始终最前一致），
 * 之后按输入框内的视觉顺序逐段展开——文本段原样、chip 段展开为引用说明（快照/文件引用全文、
 * 服务器/路径/浏览器元素与页面/技能引用说明），保留用户书写的引用与文字的相对顺序。
 * 远程引用附 user@host:port 便于 AI 选择命令目标（后端 run_command 的 target 由 AI 工具参数决定）；
 * 路径引用只带完整路径不带文件内容；浏览器元素引用展开为页面信息 + 元素完整 HTML；
 * 浏览器页面引用展开为页面标题与地址（正文由 AI 自行用 browser_read 读取）；
 * 技能引用展开为名称/来源/scope/描述（AI 可循技能目录读取 SKILL.md 后按技能工作）；
 * 图片附件只附一行文件名清单（图片本体经 ai_chat 的 images 参数传给多模态模型，不进 prompt）。
 */
async function buildPrompt(segments: InputSegment[], imgs: ImageRef[], chipData: Map<string, ChipDatum>): Promise<string> {
  let servers: Server[] = [];
  try {
    servers = (await getState()).servers;
  } catch {
    /* 后端未就绪时仅用名称 */
  }
  /** 远程引用说明：名称 (user@host:port)；服务器已删除时回退为名称 */
  const remoteText = (r: ServerRef): string => {
    const sv = servers.find((s) => s.id === r.serverId);
    if (!sv) return `[引用服务器: ${r.name}]`;
    return `[引用服务器: ${sv.name} (${sv.username}@${sv.host}:${sv.port})]`;
  };
  /** 引用段展开（各分类展开文本与历史版本一致，只是位置改为跟随输入框内顺序） */
  const expand = (d: ChipDatum): string => {
    switch (d.kind) {
      case 'term':
        return `\n\n[终端快照 命令: ${d.snap.command}]\n${d.snap.content.slice(0, 4000)}`;
      case 'file':
        return `\n\n[文件引用 ${d.ref.path} 第${d.ref.startLine}-${d.ref.endLine}行]\n${d.ref.content.slice(0, 4000)}`;
      case 'server':
        return d.ref.serverId === null ? '\n\n[引用: 本地终端]' : `\n\n${remoteText(d.ref)}`;
      case 'path': {
        const r = d.ref;
        if (!r.serverId) return `\n\n[${r.isDir ? '目录路径' : '文件路径'}: ${r.path}]`;
        const sv = servers.find((s) => s.id === r.serverId);
        const where = sv ? `${sv.name} (${sv.username}@${sv.host}:${sv.port})` : r.serverId;
        return `\n\n[${r.isDir ? '远程目录路径' : '远程文件路径'}（服务器 ${where}）: ${r.path}]`;
      }
      case 'pcap': {
        const r = d.ref;
        const sv = r.serverId ? servers.find((s) => s.id === r.serverId) : undefined;
        const where = r.serverId
          ? `远程服务器 ${sv ? `${sv.name} (${sv.username}@${sv.host}:${sv.port})` : r.serverId}`
          : '本地';
        const head = `\n\n[抓包引用 @pcap:${r.name}]\n文件: ${r.path}（${where}）`
          + `\n显示过滤器: ${r.filter || '（无）'} · 过滤后 ${r.filtered} / 共 ${r.total} 包`
          + (r.truncated > 0 ? `（摘要已截断，以下仅前 ${r.lines.length} 条，另有 ${r.truncated} 条未列出）` : '');
        return `${head}\nNo  时间  源 → 目的  协议  长度  Info\n${r.lines.join('\n')}`;
      }
      case 'browser':
        return `\n\n[浏览器元素引用 @browser:${d.ref.name}]\n页面: ${d.ref.title || '（无标题）'} (${d.ref.url})\n元素 HTML:\n${d.ref.outerHTML.slice(0, 8000)}`;
      case 'page':
        return `\n\n[浏览器页面引用 @page:${pageRefLabel(d.ref)}]\n页面: ${d.ref.title || '（无标题）'} (${d.ref.url})\n可用 browser_read / browser_screenshot 读取该页面内容`;
      case 'skill':
        return `\n\n[技能引用 @skill:${d.ref.name}]\n名称: ${d.ref.name}（${d.ref.origin === 'global' ? '全局' : '项目'}）\nscope: ${d.ref.scope.join(', ') || '-'}\n描述: ${d.ref.description}`;
      case 'note':
        return `\n\n[笔记引用 @note:${d.ref.name}]\n路径: ${d.ref.path}\n请先读取该笔记文件内容再基于它作答。`;
    }
  };
  const parts: string[] = [];
  if (panelOptions.fixedWorkareaPath) {
    parts.push(`[当前工作区域: 本地系统任务目录 ${panelOptions.fixedWorkareaPath}；未绑定任何远程服务器]\n`);
  } else if (autoSwitchAiWorkdir && browserWorkarea) {
    parts.push('[当前工作区域: 浏览器]\n');
  } else if (autoSwitchAiWorkdir && workareaRef) {
    // 固定工作区域：作为当前目标上下文说明（输入框最前标签）
    const wr: ServerRef = workareaRef; // 具名 const：IIFE 闭包内保持收窄
    parts.push(
      (wr.serverId === null
        ? '[当前工作区域: 本地]'
        : (() => {
            const sv = servers.find((s) => s.id === wr.serverId);
            return sv
              ? `[当前工作区域: 服务器 ${sv.name} (${sv.username}@${sv.host}:${sv.port})]`
              : `[当前工作区域: ${wr.name}]`;
          })()) + '\n',
    );
  }
  for (const seg of segments) {
    if (seg.kind === 'text') parts.push(seg.text);
    else {
      const d = chipData.get(seg.id);
      if (d) parts.push(expand(d));
    }
  }
  if (imgs.length) parts.push(`\n\n[已附加 ${imgs.length} 张图片: ${imgs.map((r) => r.name).join(', ')}]`);
  return parts.join('').trim();
}

/* ---------- 事件绑定 ---------- */
/** AI 面板 Ctrl+C 策略（capture 阶段）：
 *  1) 输入框有选区 → 不拦截，交给浏览器默认复制；
 *  2) 消息区有选中文本 → 显式复制；
 *  3) 输入框为空（无文本且无内嵌 chip）且当前标签为终端 → 转发 ^C 给终端。 */
function onPanelKeydown(e: KeyboardEvent): void {
  if (e.key !== 'c' && e.key !== 'C') return;
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  // 消息区(或任意位置)有选中文本 → 显式复制该选区(优先于输入框选区与终端 ^C)
  const sel = window.getSelection();
  const selText = sel ? sel.toString().trim() : '';
  if (selText) {
    e.preventDefault();
    e.stopPropagation();
    void copyText(selText).then(
      () => toast('已复制到剪贴板', 'success'),
      () => toast('复制到剪贴板失败', 'error'),
    );
    return;
  }
  // 输入框有选区 → 不拦截,交给浏览器默认复制
  if (sel && !sel.isCollapsed && input.contains(sel.anchorNode)) return;
  // 输入框为空且当前标签为终端 → 转发 ^C 给终端(旧 Tab.api 字段 → tabApis 注册表)
  if (isInputEmpty()) {
    const active = getActiveTab(useWorkbench.getState());
    if (active && active.type === 'terminal') {
      const api = tabApis.get(active.id) as TerminalApi | undefined;
      if (api) {
        e.preventDefault();
        e.stopPropagation();
        api.ctrlC();
      }
    }
  }
}

function onSessionOutside(e: MouseEvent): void {
  const target = e.target as Node;
  if (sessionMenuOpen && !sessionSelect.contains(target) && !sessionMenu.contains(target)) closeSessionMenu();
  if (sessionManageOpen && !(e.target instanceof Element && e.target.closest('.modal-mask'))
      && !sessionManagePanel.contains(target) && !sessionManageBtn.contains(target)) {
    closeSessionManage();
  }
}

function onSessionDocumentKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Escape' || document.querySelector('.modal-mask')) return;
  if (renamingSessionId !== null) return;
  if (sessionManageOpen) {
    closeSessionManage();
    sessionManageBtn?.focus();
  } else if (sessionMenuOpen) {
    closeSessionMenu();
    sessionSelect.focus();
  }
}

/** 输入事件：空内容归位（清掉残留 <br>，placeholder 依赖 :empty）+ @ 补全探测 */
function onInputInput(): void {
  if (!input.textContent && !input.querySelector('.ai-inline-chip') && input.childNodes.length > 0) {
    const sel = window.getSelection();
    const inside = !!sel && input.contains(sel.anchorNode);
    input.innerHTML = '';
    if (inside && sel) {
      const r = document.createRange();
      r.setStart(input, 0);
      r.collapse(true);
      sel.removeAllRanges();
      sel.addRange(r);
    }
  }
  updateMention();
}

/** 输入框按键：补全弹层导航（↑↓/Enter/Tab/Esc）优先；Enter 发送、Shift+Enter 换行 */
function onInputKeydown(e: KeyboardEvent): void {
  if (e.isComposing) return; // IME 组合中的按键不触发发送/补全
  if (isMentionOpen()) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      moveMention(e.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      void applyMentionActive();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      closeMention();
      return;
    }
  }
  if (e.key === 'Enter') {
    if (e.shiftKey) {
      // Shift+Enter 换行：显式插入 <br>（发送提取时按换行还原）
      e.preventDefault();
      document.execCommand('insertLineBreak');
    } else {
      e.preventDefault();
      void send();
    }
  }
}

function bindEvents(): void {
  sessionSelect.onclick = () => toggleSessionMenu();
  sessionSelect.onkeydown = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (!sessionMenuOpen) toggleSessionMenu();
    } else if (e.key === 'Escape') {
      closeSessionMenu();
    }
  };
  sessionMenu.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    if (target.closest('[data-open-session-manage]')) { openSessionManage(); return; }
    const option = target.closest('[data-session-id]') as HTMLElement | null;
    if (option?.dataset.sessionId) selectSession(option.dataset.sessionId);
  });
  sessionMenu.addEventListener('keydown', (e: KeyboardEvent) => {
    const option = (e.target as HTMLElement).closest('[data-session-id]') as HTMLElement | null;
    if (!option) return;
    const options = [...sessionMenu.querySelectorAll<HTMLElement>('[data-session-id]')];
    const index = options.indexOf(option);
    if (e.key === 'ArrowDown' && options.length) { e.preventDefault(); options[(index + 1) % options.length].focus(); }
    else if (e.key === 'ArrowUp' && options.length) { e.preventDefault(); options[(index - 1 + options.length) % options.length].focus(); }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectSession(option.dataset.sessionId ?? ''); }
    else if (e.key === 'Escape') { e.preventDefault(); closeSessionMenu(); sessionSelect.focus(); }
  });
  sessionManageBtn.onclick = () => { toggleSessionManage(); };
  const manageCloseBtn = sessionManagePanel.querySelector<HTMLButtonElement>('#ai-session-manage-close');
  if (manageCloseBtn) {
    manageCloseBtn.onclick = () => { closeSessionManage(); sessionManageBtn.focus(); };
  }
  const manageSearchInput = sessionManagePanel.querySelector<HTMLInputElement>('#ai-session-manage-search');
  if (manageSearchInput) {
    manageSearchInput.addEventListener('input', () => {
      sessionManageQuery = manageSearchInput.value;
      renamingSessionId = null;
      renderSessionManageList();
    });
  }
  sessionManageList.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    const sidEl = target.closest('[data-manage-sid]') as HTMLElement | null;
    const sid = sidEl?.dataset.manageSid ?? '';
    if (!sid) return;
    const actBtn = target.closest('[data-manage-act]') as HTMLButtonElement | null;
    if (actBtn) {
      if (actBtn.disabled) return;
      if (actBtn.dataset.manageAct === 'pin') toggleSessionPin(sid);
      else if (actBtn.dataset.manageAct === 'rename') {
        renamingSessionId = sid;
        renderSessionManageList();
      } else if (actBtn.dataset.manageAct === 'archive') {
        const pid = viewContext?.project.id;
        if (pid) archiveSession(pid, sid);
      }
      return;
    }
    const openBtn = target.closest('[data-manage-open]') as HTMLElement | null;
    if (openBtn) {
      closeSessionManage();
      selectSession(sid);
    }
  });
  sessionManageList.addEventListener('keydown', (e: KeyboardEvent) => {
    const inputEl = (e.target as HTMLElement).closest<HTMLInputElement>('.ai-session-rename-input');
    if (!inputEl) return;
    const sid = inputEl.dataset.renameInput ?? '';
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); e.stopPropagation(); finishRenameSession(sid, true, inputEl); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finishRenameSession(sid, false, inputEl); }
  });
  sessionManageList.addEventListener('focusout', (e) => {
    const inputEl = (e.target as HTMLElement).closest<HTMLInputElement>('.ai-session-rename-input');
    if (!inputEl) return;
    const sid = inputEl.dataset.renameInput ?? '';
    /* 延后到 click 之后提交：避免失焦立即重建 DOM 吞掉用户紧接着点击的 pin/归档按钮 */
    setTimeout(() => finishRenameSession(sid, true, inputEl), 0);
  });
  offSessionOutside = (): void => {
    document.removeEventListener('mousedown', onSessionOutside, true);
    document.removeEventListener('keydown', onSessionDocumentKeydown, true);
  };
  document.addEventListener('mousedown', onSessionOutside, true);
  document.addEventListener('keydown', onSessionDocumentKeydown, true);
  newSessionBtn.onclick = () => {
    const s = newSession();
    activeSessionId = s.id;
    saveViewContext();
    closeSessionMenu();
    renderSessionBar();
    renderHistory();
    updateSendBtn();
    void refreshStagingNotice();
  };
  chat.addEventListener('click', onChatClick);
  /* AI 对话容器右键菜单：复制选中内容/消息体 + 打开当前会话文件暂存区（数量实时查询；只作用于当前 project+session） */
  chat.addEventListener('contextmenu', (e) => {
    const pid = project?.id;
    const sid = activeSessionId;
    if (!pid || !sid) return;
    e.preventDefault();
    e.stopPropagation();
    /* 复制目标：优先当前选区，否则右键命中的那条消息正文（.ai-text，卡片类消息回退整块文本） */
    const selText = (window.getSelection()?.toString() ?? '').trim();
    const msgEl = (e.target as HTMLElement).closest('.ai-msg') as HTMLElement | null;
    const bodyText = (msgEl?.querySelector('.ai-text') as HTMLElement | null)?.textContent?.trim()
      ?? msgEl?.textContent?.trim() ?? '';
    const copyTarget = selText || bodyText;
    const doCopy = (): void => {
      if (!copyTarget) return;
      void copyText(copyTarget).then(
        () => toast('已复制到剪贴板', 'success'),
        () => toast('复制到剪贴板失败', 'error'),
      );
    };
    const openStaging = openCurrentStaging;
    /* 追溯：trace 开启时打开当前会话的 trace 标签页（中央标签，同 id 去重复用） */
    const openTrace = (): void => {
      const title = sessions.get(sid)?.title ?? sid;
      useWorkbench.getState().openTab({
        id: `trace:${sid}`,
        type: 'trace',
        title: `追溯 · ${title}`,
        data: { projectId: pid, sessionId: sid, sessionTitle: title },
      });
    };
    /* 暂存区数量与 trace 开关实时查询（各自失败互不影响） */
    void Promise.all([
      stagingList(pid, sid).catch(() => null),
      traceStatus().catch(() => false),
    ])
      .then(([entries, traceOn]) => {
        /* 生成中的会话禁生成笔记/归档(转录不完整;归档后端还会杀进程打断在途回合) */
        const generating = isGenerating(sid);
        const busyTip = generating ? '会话正在生成中，请先停止或等待完成' : undefined;
        showContextMenu(e.clientX, e.clientY, [
          { label: '复制', iconName: 'copy', action: doCopy, disabled: !copyTarget, disabledTip: copyTarget ? undefined : '没有可复制的内容' },
          'sep',
          entries
            ? { label: `打开文件暂存区（${entries.length}）`, iconName: 'history', action: openStaging }
            : { label: '打开文件暂存区', iconName: 'history', action: openStaging },
          ...(traceOn ? ['sep' as const, { label: '追溯', iconName: 'search' as const, action: openTrace }] : []),
          'sep',
          {
            label: '生成笔记', iconName: 'note' as const,
            disabled: generating, disabledTip: busyTip,
            action: () => generateSessionNote(pid, sid),
          },
          {
            label: '修复会话', iconName: 'wrench' as const,
            disabled: generating, disabledTip: busyTip,
            action: () => repairSession(pid, sid),
          },
          {
            label: '归档会话', iconName: 'archive' as const,
            disabled: generating, disabledTip: busyTip,
            action: () => archiveSession(pid, sid),
          },
        ]);
      });
  });
  stagingNotice.addEventListener('click', openCurrentStaging);
  chipRow.addEventListener('click', onChipRowClick);
  /* 内嵌引用 chip：✕ 移除 / 点击主体查看详情 */
  input.addEventListener('click', onInlineChipClick);
  /* 输入：空内容归位（placeholder 依赖 :empty）+ @ 补全探测 */
  input.addEventListener('input', onInputInput);
  /* 失焦关闭 @ 补全弹层（弹层自身 mousedown 已 preventDefault，不会触发） */
  input.addEventListener('blur', closeMention);
  /* 粘贴：图片文件转附件（一次可多张）；文本以纯文本插入 */
  input.addEventListener('paste', onInputPaste);
  /* 拖入图片：应用内 explorer/SFTP 拖拽载荷 + OS 文件（dragDropEnabled:false 下 HTML5 DnD 可用）。
     dragover 必须 preventDefault 才能接收 drop；dragleave 在离开整个输入区时才撤高亮（越过子元素会连发） */
  const inputArea = input.closest<HTMLElement>('#ai-input-area');
  if (inputArea) {
    inputArea.addEventListener('dragover', (e) => {
      e.preventDefault();
      inputArea.classList.add('ai-drag-over');
    });
    inputArea.addEventListener('dragleave', (e) => {
      if (!e.relatedTarget || !inputArea.contains(e.relatedTarget as Node)) {
        inputArea.classList.remove('ai-drag-over');
      }
    });
    inputArea.addEventListener('drop', onInputAreaDrop);
  }
  input.addEventListener('keydown', onInputKeydown);
  /* 记录输入区最近光标（补全选中/文件对话框失焦后恢复插入位置用） */
  const onSelChange = (): void => {
    const sel = window.getSelection();
    if (sel && sel.rangeCount && input.contains(sel.anchorNode)) {
      savedRange = sel.getRangeAt(0).cloneRange();
    }
  };
  document.addEventListener('selectionchange', onSelChange);
  offSelectionChange = (): void => {
    document.removeEventListener('selectionchange', onSelChange);
  };
  // 中断只响应明确的鼠标点击。原生 button 即使已聚焦，Enter/键盘合成 click 也转回插话发送，
  // 不能由浏览器的默认按钮激活行为抢先执行 leaveSession。
  sendBtn.onmousedown = (e) => e.preventDefault();
  sendBtn.onkeydown = (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    e.stopPropagation();
    input.focus();
    if (e.shiftKey) document.execCommand('insertLineBreak');
    else void send();
  };
  sendBtn.onclick = (e) => {
    if (e.detail === 0) {
      // 键盘/辅助技术合成的 click：onkeydown 已拦截，这里作为第二道防线。
      input.focus();
      void send();
      return;
    }
    const sid = activeSessionId;
    if (!sid || !isGenerating(sid)) return;
    leaveSession(sid);
    renderHistory();
    updateSendBtn();
  };
  effortSelect.onchange = () => {
    void switchEffort(effortSelect.value as LlmConfig['effort']);
  };
  modeSelect.onchange = () => {
    void switchMode(modeSelect.value as AiMode);
  };
}
