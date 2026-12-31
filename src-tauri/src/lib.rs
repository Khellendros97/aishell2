pub mod ai;
pub mod ai_actions;
pub mod ai_images;
pub mod ai_impact;
pub mod ai_repair;
pub mod ai_window;
pub mod browser;
pub mod command_history;
pub mod dashboard;
pub mod mcp;
pub mod mcp_client;
pub mod managed_import;
pub mod notes;
pub mod notify;
pub mod pcap;
pub mod redact;
pub mod session_title;
pub mod smart_approval;
pub mod staging;
pub mod pythoninstall;
pub mod pysdk;
pub mod env_vars;
pub mod fsops;
pub mod sftp;
pub mod skills;
pub mod ssh;
pub mod ssh_keys;
pub mod store;
pub mod tunnel;
pub mod term;
pub mod timeline;
pub mod trace;
pub mod tray;
pub mod xshell;

use std::path::PathBuf;
use std::sync::Arc;
use tauri::Emitter;
use tauri::Manager;
use tauri_plugin_deep_link::DeepLinkExt;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// 打开 DevTools：浏览器快捷键（含 F12）已被禁用，前端监听 F12 调此命令。
#[tauri::command]
fn open_devtools(win: tauri::WebviewWindow) {
    win.open_devtools();
}

/// 托盘图标当前是否可用（设置开启且创建成功）。
/// 前端关闭守卫据此决定是否 preventDefault：Tauri 的 JS onCloseRequested 在未拦截时
/// 会主动 destroy() 窗口，托盘模式必须拦下；托盘创建失败时则不能拦（否则窗口关不掉）。
#[tauri::command]
fn tray_available(app: tauri::AppHandle) -> bool {
    tray::is_active(&app)
}

/// 删除项目前先回收该项目全部 pi，避免项目记录清除后遗留后台进程。
#[tauri::command(rename = "delete_project")]
async fn delete_project_with_ai(
    ai: tauri::State<'_, Arc<ai::AiManager>>,
    store: tauri::State<'_, Arc<store::Store>>,
    id: String,
) -> Result<(), String> {
    ai.kill_project(&id);
    store::delete_project(store, id).await
}

/// 禁用 WebView2 浏览器快捷键（Ctrl+Shift+C 开 DevTools、Ctrl+滚轮缩放、F5 刷新等）：
/// 它们在页面 keydown 之前的 accelerator 阶段被宿主拦截，JS 无法阻止，
/// 会劫持终端的 Ctrl+Shift+C/V。F12 DevTools 改由前端监听 + open_devtools 命令。
/// 主窗口与 AI 分离窗口（ai_window.rs）共用；非 Windows 无 WebView2，为空实现。
#[cfg(windows)]
pub(crate) fn disable_webview2_browser_keys(win: &tauri::WebviewWindow) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
    use windows::core::Interface;
    let _ = win.with_webview(|wv| unsafe {
        if let Ok(core) = wv.controller().CoreWebView2() {
            if let Ok(settings) = core.Settings() {
                if let Ok(s3) = settings.cast::<ICoreWebView2Settings3>() {
                    let _ = s3.SetAreBrowserAcceleratorKeysEnabled(false);
                }
            }
        }
    });
}

/// 非 Windows 平台的空实现（签名对齐）。
#[cfg(not(windows))]
pub(crate) fn disable_webview2_browser_keys(_win: &tauri::WebviewWindow) {}

/// 退出收尾（最后一个窗口销毁时执行一次）：向所有仍在运行的终端发送「终端关闭前执行
/// 命令」（设置-功能特性-终端，空串不执行）并等待命令执行；杀 AI 会话；仍在录制的终端
/// 补写「程序退出」结束行（前端 JS 随 webview 消亡，term_record_stop 不会到来，BufWriter
/// 缓冲也会因此丢失）；「AIShell 启动时自动启动隧道」关闭时把所有隧道置为禁用，下次启动
/// 不再自动恢复（设置-功能特性 tunnel_auto_start，见 tunnel.rs recover）。
/// 主窗口与 AI 分离窗口（ai_window.rs）共用：AI 分离后双窗口都可能最后关闭——
/// 主窗口先关而分离窗口还在时跳过清理（分离窗口的 AI 会话继续存活），由最后销毁的
/// 窗口兜底执行。
/// 「最后一个窗口」必须按 label 排除正在销毁的窗口后判定，不能按窗口数：tauri 分发
/// Destroyed 事件前就把销毁窗口移出窗口表（manager.on_window_close 先于事件回调），
/// 数窗口会把「聚合分离窗口（main 还开着）」误判成最后窗口，kill_all 会打断仍在
/// 流式输出的会话。
pub(crate) fn exit_cleanup_if_last_window(app: &tauri::AppHandle, dying_label: &str) {
    use tauri::Manager as _;
    if app
        .webview_windows()
        .into_iter()
        .any(|(label, _)| label != dying_label)
    {
        return;
    }
    let store = app.state::<Arc<store::Store>>();
    // 终端关闭前执行命令：前端标签级 cleanup（term_close）随 webview 消亡不会到来，
    // 程序退出必须由后端钩子兜底；命令发送后短暂等待，让 exit 等命令先执行完。
    app.state::<Arc<term::TermManager>>()
        .run_close_commands_on_exit(&store.settings().terminal_close_command);
    app.state::<Arc<ai::AiManager>>().kill_all();
    app.state::<Arc<term::TermManager>>().finalize_all_recordings();
    if !store.settings().tunnel_auto_start {
        store.disable_all_tunnels();
    }
}

pub fn run() {
    tauri::Builder::default()
        // 单实例必须最先注册：二次启动（如网页点击 aishell:// 深链）时由首个实例接管票据并聚焦窗口。
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            let links: Vec<String> = args
                .into_iter()
                .filter(|arg| managed_import::is_deep_link_url(arg))
                .collect();
            if links.is_empty() {
                managed_import::focus_main_window(app);
            } else {
                for url in links {
                    managed_import::handle_deep_link(app, &url);
                }
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        // 内置浏览器自行接管 target=_blank / window.open；全局注入会让远程子 webview
        // 误调 opener IPC 并被 ACL 拒绝。显式 openUrl 命令仍由插件提供。
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        // 内置浏览器本地 HTML 协议（browser.rs serve_local_html）：
        // 本地文件统一走 localhtml://，规避 file:// 空 host 触发的 wry ipc 处理器崩溃
        .register_uri_scheme_protocol("localhtml", |_ctx, request| browser::serve_local_html(request))
        .setup(|app| {
            let config_dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
            let store = Arc::new(
                store::Store::new(config_dir.clone())
                    .map_err(std::io::Error::other)?,
            );
            let ssh = Arc::new(ssh::SshManager::new(store.clone()));
            // 会话级远程文件暂存（自动备份）：config_dir/remote-staging
            let staging = Arc::new(staging::RemoteStaging::new(
                config_dir.join("remote-staging"),
                Arc::clone(&ssh),
                Arc::clone(&store),
            ));
            // 递归暂存目录的进度事件（staging.rs add_path 逐文件 emit，前端右下角进度弹窗消费）
            {
                let app2 = app.handle().clone();
                staging.set_progress_emitter(Arc::new(move |p| {
                    let _ = app2.emit("staging:progress", p);
                }));
            }
            let terms = Arc::new(term::TermManager::new(ssh.clone()));
            // pi 运行时目录：Windows 安装版把 bundle.resources 装到 exe 旁 resources/ 子目录，
            // macOS 装到 AIShell.app/Contents/Resources/resources/ 子目录；resource_dir() 在各
            // 平台都返回其根。依次探测：安装布局 → 扁平布局（兼容）→ dev 源目录
            let resource_dir = app.path().resource_dir().unwrap_or_default();
            let dev_pi = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("resources")
                .join("pi");
            let candidates = [
                resource_dir.join("resources").join("pi"),
                resource_dir.join("pi"),
                dev_pi.clone(),
            ];
            let pi_dir = candidates
                .iter()
                .find(|p| p.join(ai::PI_BIN_NAME).is_file())
                .cloned()
                .unwrap_or(dev_pi);
            // pi 诊断：候选命中情况 + resource_dir 实际内容（排查安装版「pi 运行时不存在」）
            let pi_debug = {
                let mut s = format!("resource_dir: {}\n", resource_dir.display());
                for c in &candidates {
                    s.push_str(&format!(
                        "候选: {} ({} 存在: {})\n",
                        c.display(),
                        ai::PI_BIN_NAME,
                        c.join(ai::PI_BIN_NAME).is_file()
                    ));
                }
                s.push_str(&format!("选中: {}\n", pi_dir.display()));
                match std::fs::read_dir(&resource_dir) {
                    Ok(rd) => {
                        let names: Vec<String> = rd
                            .flatten()
                            .take(30)
                            .map(|e| e.file_name().to_string_lossy().into_owned())
                            .collect();
                        s.push_str(&format!("resource_dir 内容: {}\n", names.join(", ")));
                    }
                    Err(e) => s.push_str(&format!("resource_dir 读取失败: {e}\n")),
                }
                s
            };
            // 内置浏览器（主窗口内嵌多子 webview，按页面懒创建）：先注入 AppHandle（事件发射/建视图用），
            // AiActions 的 browser_* 动作桥与前端 browser_* 命令共用同一管理器（多页面共享）
            browser::set_app(app.handle().clone());
            // 仪表盘：脚本渲染（AI reload）后向面板广播 dashboard:changed（面板监听即时刷新；
            // 备忘录/表格保存只写文件不重跑脚本，故不广播）
            dashboard::set_app(app.handle().clone());
            let browser = Arc::new(browser::BrowserManager::new());
            let ai = Arc::new(ai::AiManager::new(
                store.clone(),
                pi_dir,
                config_dir.join("pi-agent"),
                ssh.clone(),
                staging.clone(),
                browser.clone(),
                pi_debug,
            ));
            {
                let app2 = app.handle().clone();
                ai.set_config_changed_emitter(Arc::new(move |event| {
                    let _ = app2.emit("config:changed", event);
                }));
            }
            {
                // AI 通道 SFTP 上传/下载的传输进度 → 前端底栏进度区（与 sftp 命令同一事件流）
                let app2 = app.handle().clone();
                ai.set_sftp_progress_emitter(Arc::new(move |p| {
                    let _ = app2.emit("sftp:progress", p);
                }));
            }
            // AI 空闲回收：周期清理长时间无交互的 pi 进程（会话历史在 session 文件，
            // 下次对话自动重生），避免多会话常驻累积内存
            ai.spawn_idle_reaper();
            // MCP 服务端：按已启用设备自动监听 127.0.0.1:<port>/mcp（见 mcp.rs）
            let mcp = Arc::new(mcp::McpService::new(
                store.clone(),
                ssh.clone(),
                staging.clone(),
            ));
            // SSH 隧道：配置存 aishell.json，运行态内存；启动时自动重建上次 enabled 的隧道
            let tunnels = Arc::new(tunnel::TunnelManager::new());
            tunnels.set_app(app.handle().clone());
            // AI 会话 trace：注入日志目录与持久化开关初值（需在 manage(store) 移动前读取）
            trace::init(config_dir.join("ai-trace"), store.trace_enabled());
            // 命令历史：独立于 aishell.json 的 JSON 文件（损坏/读取失败按空历史起步，不阻断启动）
            let command_history = Arc::new(command_history::CommandHistory::load(&config_dir));
            app.manage(store.clone());
            app.manage(ssh.clone());
            app.manage(terms);
            let _ = mcp_client::sync_runtime_files(&store, &ai.agent_dir);
            app.manage(ai.clone());
            app.manage(staging);
            app.manage(mcp.clone());
            app.manage(browser);
            app.manage(tunnels.clone());
            app.manage(command_history);
            // 启动时按持久化配置同步监听（有已启用设备则自动拉起）
            tauri::async_runtime::spawn(async move {
                mcp.sync().await;
            });
            // 启动时自动重建上次 enabled 的 SSH 隧道（失败经 errors 表在 UI 行内展示，不影响启动）
            tauri::async_runtime::spawn(tunnel::recover(
                app.handle().clone(),
                ssh,
                store.clone(),
                tunnels,
            ));
            term::set_debug_app(app.handle().clone());
            // AI 会话 trace：启动 7 天过期清理任务（启动即清一次 + 每 24h）
            trace::spawn_cleanup_task();
            if let Some(win) = app.get_webview_window("main") {
                // 禁用 WebView2 浏览器快捷键（Ctrl+Shift+C 开 DevTools、Ctrl+滚轮缩放、F5 刷新等），
                // 见 disable_webview2_browser_keys 注释（AI 分离窗口在 ai_window_open 里同样处理）
                #[cfg(windows)]
                disable_webview2_browser_keys(&win);
                // 关窗策略：设置「关闭窗口时最小化到托盘」开启时拦下 CloseRequested 并 hide，
                // 窗口不销毁（终端/AI 会话全部继续运行），托盘图标负责恢复/退出（见 tray.rs）；
                // 关闭该开关后按原行为关窗。
                // 退出收尾：主窗口与 AI 分离窗口都可能最后关闭，收尾统一走
                // exit_cleanup_if_last_window（杀 AI 会话 / 录制收尾 / 隧道禁用）
                let app2 = app.handle().clone();
                let store2 = store.clone();
                win.on_window_event(move |ev| match ev {
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        // 托盘图标不可用（创建失败）时不隐藏，避免窗口无法再恢复
                        if store2.settings().close_to_tray && tray::is_active(&app2) {
                            api.prevent_close();
                            if let Some(w) = app2.get_webview_window("main") {
                                let _ = w.hide();
                            }
                        }
                    }
                    tauri::WindowEvent::Destroyed => exit_cleanup_if_last_window(&app2, "main"),
                    _ => {}
                });
            }
            // AI 分离窗口运行态（当前分离的项目 id + 窗口几何缓存），见 ai_window.rs
            app.manage(ai_window::AiWindowState::default());
            // 系统托盘（关闭窗口最小化到托盘）：按持久化设置决定启动时是否创建图标；
            // 创建失败（无系统托盘环境）只记日志，不影响启动。
            app.manage(tray::TrayState::default());
            if let Err(e) = tray::sync(app.handle(), store.settings().close_to_tray) {
                eprintln!("创建系统托盘失败（关闭窗口最小化到托盘不可用）: {e}");
            }
            // 第三方网站托管导入：托管深链状态与协议回调。
            app.manage(managed_import::ManagedImportManager::default());
            let deep_link_handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    managed_import::handle_deep_link(&deep_link_handle, url.as_str());
                }
            });
            #[cfg(any(target_os = "linux", all(debug_assertions, windows)))]
            if let Err(e) = app.deep_link().register_all() {
                eprintln!("注册 aishell:// 深链协议失败（不影响正常使用）: {e}");
            }
            // 冷启动通过 aishell:// 协议拉起时，argv 中的深链参数在此入队（ticket 不打印日志），
            // 前端挂载后通过 managed_import_take_incoming 主动拉取，不依赖 setup 阶段事件送达。
            for arg in std::env::args() {
                if managed_import::is_deep_link_url(&arg) {
                    managed_import::handle_deep_link(app.handle(), &arg);
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            open_devtools,
            tray_available,
            store::is_config_complete,
            store::get_state,
            env_vars::env_var_list,
            env_vars::env_var_save,
            env_vars::env_var_delete,
            store::get_task_project,
            command_history::command_history_record,
            command_history::command_history_complete,
            command_history::command_history_list,
            command_history::command_history_delete,
            command_history::command_history_clear,
            store::save_settings,
            store::set_theme,
            store::upsert_server,
            store::upsert_credential,
            store::delete_credential,
            store::clear_unreferenced_credentials,
            store::delete_server,
            store::delete_server_with_credentials,
            store::upsert_project,
            store::project_set_pinned,
            store::touch_project_opened,
            delete_project_with_ai,
            store::ensure_project_dirs,
            store::sessions_get,
            store::session_upsert,
                store::session_set_meta,
            store::set_server_locked,
            store::set_server_pinned,
            store::save_db_connection,
            store::delete_db_connection,
            mcp_client::mcp_client_list,
            mcp_client::mcp_client_save,
            mcp_client::mcp_client_delete,
            mcp_client::mcp_client_set_enabled,
            mcp_client::mcp_client_set_auto_approve,
            mcp_client::mcp_client_test,
            mcp_client::mcp_client_import_json,
            mcp::mcp_set_device,
            mcp::mcp_set_port,
            mcp::mcp_status,
            mcp::mcp_ensure_token,
            mcp::mcp_reset_token,
            store::create_project_folder,
            store::rename_project_folder,
            store::delete_project_folder,
            store::delete_folder_with_projects,
            store::create_command_folder,
            store::rename_command_folder,
            store::delete_command_folder,
            store::set_ui_expanded,
            store::set_sftp_history,
            store::set_sftp_favorites,
            store::clear_unreferenced_servers,
            xshell::import_xshell_sessions,
            xshell::import_xshell_from_dir,
            term::term_create,
            term::term_input,
            term::term_resize,
            term::term_close,
            term::term_record_start,
            term::term_record_stop,
            term::term_export,
            term::debug_export,
            notify::system_notify,
            fsops::fs_list,
            fsops::fs_is_text,
            fsops::fs_read,
            fsops::fs_write,
            fsops::fs_create,
            fsops::fs_delete,
            fsops::fs_import,
            fsops::fs_ensure_dir,
            fsops::fs_move,
            fsops::fs_copy,
            fsops::fs_reveal,
            fsops::fs_open_default,
            fsops::fs_stat,
            pcap::pcap_read,
            sftp::sftp_home,
            sftp::sftp_list,
            sftp::sftp_stat,
            sftp::sftp_read,
            sftp::sftp_write,
            sftp::sftp_upload,
            sftp::sftp_download,
            sftp::sftp_cancel_transfer,
            sftp::sftp_open,
            sftp::sftp_rename,
            sftp::sftp_copy,
            sftp::sftp_delete,
            sftp::sftp_unique_name,
            sftp::sftp_create,
            ssh::ssh_exec,
            ssh::ssh_deploy_public_key,
            ssh_keys::ssh_default_keypair_dir,
            ssh_keys::ssh_detect_keypair,
            ssh_keys::ssh_generate_keypair,
            tunnel::tunnel_list,
            tunnel::tunnel_save,
            tunnel::tunnel_start,
            tunnel::tunnel_stop,
            tunnel::tunnel_delete,
            skills::skills_list,
            skills::skill_read,
            skills::skill_save,
            skills::skill_delete,
            skills::skill_set_enabled,
            ai::ai_chat,
            ai::ai_steer,
            ai::ai_staged_list,
            ai::ai_cancel_steer,
            ai::ai_abort,
            ai::ai_debug_info,
            ai::ai_kill_project,
            ai::ai_set_thinking,
            ai_images::ai_attach_images,
            ai_images::ai_read_image,
            ai::set_ai_mode,
            ai::ai_respond_approval,
            ai::ai_save_env_request,
            ai::ai_reject_env_request,
            ai::ai_respond_db_request,
            ai::ai_respond_ask,
            ai::ai_respond_confirm,
            session_title::ai_generate_session_title,
            ai_repair::ai_repair_session,
            ai_window::ai_window_open,
            ai_window::ai_window_close,
            ai_window::ai_any_busy,
            ai_window::ai_forward_ref,
            notes::notes_root_cmd,
            dashboard::dashboard_render,
            dashboard::dashboard_save_memo,
            dashboard::dashboard_save_table,
            notes::notes_list_cmd,
            notes::session_archive,
            notes::session_note,
            trace::trace_status,
            trace::trace_set_enabled,
            trace::trace_read,
            trace::trace_export,
            trace::trace_clear,
            timeline::timeline_report,
            timeline::timeline_search,
            timeline::timeline_bind_server,
            timeline::timeline_tag_add,
            timeline::timeline_tag_remove,
            timeline::timeline_tag_reclose,
            timeline::timeline_tags,
            staging::staging_add,
            staging::staging_list,
            staging::staging_snapshot_read,
            staging::staging_current_read,
            staging::staging_accept,
            staging::staging_restore,
            staging::staging_diff,
            staging::staging_clear,
            staging::staging_export,
            browser::browser_ensure,
            browser::browser_set_rect,
            browser::browser_set_visible,
            browser::browser_navigate,
            browser::browser_back,
            browser::browser_forward,
            browser::browser_reload,
            browser::browser_set_inspect,
            browser::browser_open_devtools,
            browser::browser_close_view,
            browser::browser_set_proxy,
            browser::browser_history_add,
            browser::browser_history_list,
            browser::browser_set_favorites,
            managed_import::managed_import_take_incoming,
            managed_import::managed_import_first_run_status,
            managed_import::managed_import_confirm_source,
            managed_import::managed_import_apply,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
