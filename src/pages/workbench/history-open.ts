/**
 * 全局历史标签打开器（无 .proto 对照）。
 * Ctrl+P 命令面板在任何路由都可调用；工作台未装载时先登记待打开标签，
 * 由 Workbench 项目装载完成后消费，避免异步初始化把历史标签挤到后台。
 */
import { getState } from '../../api';
import { navigate } from '../../router';
import { useWorkbench } from '../../stores/workbench';
import { toast } from '../../ui';

let pendingHistoryTab = false;

export async function openHistoryTab(): Promise<void> {
  try {
    const state = await getState();
    const workbench = useWorkbench.getState();
    const currentProject = workbench.project
      ? state.projects.find((item) => item.id === workbench.project?.id) ?? null
      : null;
    const project = currentProject ?? state.projects[0] ?? null;
    if (!project) {
      toast('请先创建项目，再打开全局历史', 'error');
      return;
    }
    if (currentProject) {
      workbench.openTab({ id: 'global-history', type: 'history', title: '全局历史' });
    } else {
      pendingHistoryTab = true;
    }
    navigate(`#/workbench?project=${encodeURIComponent(project.id)}`);
  } catch (err) {
    toast(`打开全局历史失败: ${String(err)}`, 'error');
  }
}

/** Workbench 初始化消费一次；返回 true 时默认本地终端不抢激活态。 */
export function consumePendingHistoryTab(): boolean {
  const pending = pendingHistoryTab;
  pendingHistoryTab = false;
  return pending;
}
