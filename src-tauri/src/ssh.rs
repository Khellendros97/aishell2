//! SSH 连接管理 —— 连接复用（同一 server 的终端与 SFTP 共享一条 TCP 连接，russh 多路复用）、
//! 密码认证走 keyring `server:<id>`、密钥走 russh-keys load_secret_key；
//! Xshell 专用 NSSSH 私钥在加载前给出可执行的 OpenSSH 导出提示，带密码短语密钥亦明确报错；
//! check_server_key MVP 直接信任（A5 已知限制）、连接与认证超时见 `link_timeout`（普通 10s，堡垒机链路 60s）。
//!
//! 认证失败识别（待优化 4）：错误密码/密钥的常规表现是 `AuthResult::Failure`，
//! 认证期间被服务器断开（如 MaxAuthTries 超限）表现为 `Error::Disconnect`；
//! 两类均以 `AUTH_FAILED_PREFIX` 前缀返回中文错误，前端 terminal.ts 据此弹出重设凭据对话框。
//!
//! `ssh_exec`（待优化 5）：SFTP 直执命令入口，复用本管理器既有连接，新建 channel
//! 执行并带整体超时（`SSH_EXEC_TIMEOUT`），不依赖前端迷你终端的登录时序。
//!
//! façade 签名即跨模块契约（term.rs / sftp.rs 依赖），实现时不得更改。
//! 断线重连：连接放入 map 后 spawn 后台 watcher，`Handle::is_closed()` 变真时从 map 摘除，
//! 下次 `get_or_connect` 自动重连。

use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::sync::Arc;
use std::time::Duration;

use russh::client;
use russh::ChannelMsg;
use serde::Serialize;
use tauri::State;
use tokio::sync::Mutex;

use crate::store;

const NSSSH_PRIVATE_KEY_HEADER: &[u8] = b"---- BEGIN NSSSH PRIVATE KEY ----";

/// 认证失败错误的稳定前缀（机器可识别标记）：前端 terminal.ts 据此弹出
/// 「重新设置登录凭据」对话框，展示时剥掉此前缀。与 src/api.ts SSH_AUTH_FAILED_PREFIX 保持一致。
pub const AUTH_FAILED_PREFIX: &str = "[SSH认证失败]";

/// 公钥(密钥对)认证被拒的稳定前缀：密钥对目录内的私钥已尝试，服务器尚未保存对应公钥，
/// 前端 terminal.ts 据此弹出「输入密码自动部署公钥」对话框。与 src/api.ts SSH_NEED_DEPLOY_KEY_PREFIX 保持一致。
pub const NEED_DEPLOY_PREFIX: &str = "[SSH需部署公钥]";

/// 认证失败的中文错误（带原始错误摘要）：用户名、密码或密钥不正确，或认证方法不被服务器支持。
fn auth_failed_msg(server: &store::Server, detail: &str) -> String {
    format!(
        "{AUTH_FAILED_PREFIX}服务器「{}」（{}:{}）认证失败：用户名、密码或密钥不正确，\
         请重新设置后重试（原始错误：{detail}）",
        server.name, server.host, server.port
    )
}

/// 公钥(密钥对)认证被拒的错误：服务器尚未保存该公钥，给出「输密码自动部署」引导。
fn need_deploy_msg(server: &store::Server) -> String {
    format!(
        "{NEED_DEPLOY_PREFIX}服务器「{}」（{}:{}）尚未保存您的公钥；\
         输入一次密码即可自动部署到 authorized_keys（之后改用公钥免密登录）",
        server.name, server.host, server.port
    )
}

/// 判定 russh 认证阶段的 Error 是否由凭据问题引起。错误密码/密钥的常规表现是
/// `AuthResult::Failure`（success()==false，在 connect_handle 中单独处理），
/// 此处兜底 Error 分支：认证期间被服务器断开（如连续失败触发 MaxAuthTries 上限）、
/// 认证方法不被服务器支持（引导用户在对话框中切换认证方式）。
fn is_auth_failure(e: &russh::Error) -> bool {
    matches!(
        e,
        russh::Error::Disconnect | russh::Error::UnsupportedAuthMethod
    )
}

fn has_nsssh_header(bytes: &[u8]) -> bool {
    let bytes = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes);
    let Some(rest) = bytes.strip_prefix(NSSSH_PRIVATE_KEY_HEADER) else {
        return false;
    };
    rest.is_empty() || matches!(rest.first(), Some(b'\r' | b'\n'))
}

/// 固定长度读取文件头，不加载或输出私钥正文。
fn is_nsssh_private_key(path: &str) -> bool {
    let Ok(mut file) = File::open(path) else {
        return false;
    };
    let mut prefix = [0_u8; NSSSH_PRIVATE_KEY_HEADER.len() + 4];
    let Ok(read) = file.read(&mut prefix) else {
        return false;
    };
    has_nsssh_header(&prefix[..read])
}

fn reject_unsupported_key_format(server: &store::Server) -> Result<(), String> {
    if !is_nsssh_private_key(&server.key_path) {
        return Ok(());
    }
    Err(format!(
        "服务器「{}」使用的是 Xshell 专用 NSSSH 私钥（{}），AIShell 无法直接读取。请在 Xshell 中打开「工具 → 用户密钥管理器」，选中对应密钥并导出为无密码短语的 OpenSSH 私钥，然后在 AIShell 的服务器配置中替换密钥路径",
        server.name, server.key_path
    ))
}

/// 客户端事件处理器。MVP 接受任意 host key（计划 A5：不做 known_hosts 校验，后续版本补）。
pub struct CliHandler;

impl client::Handler for CliHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        _server_public_key: &russh::keys::ssh_key::PublicKey,
    ) -> Result<bool, Self::Error> {
        Ok(true)
    }
}

/// 连接门面：线程安全（内部 Mutex<HashMap>），同一 server 所有会话共享一条 TCP 连接。
pub struct SshManager {
    store: Arc<store::Store>,
    sessions: Mutex<HashMap<String, Arc<client::Handle<CliHandler>>>>,
    /// serverId → 项目归属（时间线埋点用）：连接池按 serverId 复用、跨项目共享，
    /// 归属取「最近触发方」（终端/SFTP 打开或 AI 动作发起时 bind_project 登记）。
    projects: Mutex<HashMap<String, String>>,
}

/// 建连/认证超时：普通服务器 10s（无响应时快速失败）；
/// 堡垒机本身（is_bastion）与经堡垒机跳转的目标主机（bastion_id 非空）放宽到 60s，
/// 兼容握手慢的网关（慢速 DH-GEX 单次可超过 20s，见 `client_config`）。
fn link_timeout(server: &store::Server) -> Duration {
    if server.is_bastion || server.bastion_id.is_some() {
        Duration::from_secs(60)
    } else {
        Duration::from_secs(10)
    }
}

/// 客户端 SSH 标识（Banner）。部分网关/堡垒机按客户端指纹过滤非 OpenSSH 客户端：
/// 现场实测目标（202.207.235.71:2222，Banner 为 SSH-2.0-OpenSSH）对 russh 默认的
/// `SSH-2.0-russh_0.62.5` 在收到 Banner 后、回 KEXINIT 前直接 FIN/RST 断开（表现为
/// `early eof`），而客户端标识改为 `SSH-2.0-OpenSSH_9.5` 后（无论是否带 MLKEM 的 KEXINIT）
/// 均 1ms 左右正常返回 KEXINIT。OpenSSH 服务端本身不校验客户端版本号，统一用此标识无副作用。
const CLIENT_BANNER: &str = "SSH-2.0-OpenSSH_9.5";

/// russh 默认候选不含 ECDH，部分堡垒机因此退到慢速 DH-GEX（实测单次超过 20s）。
/// 保留默认顺序，仅在首个 DH-GEX 前插入 NIST ECDH：Curve25519 仍优先，DH 回退不变。
/// 老式网络设备（交换机/防火墙旧固件）的 SHA-1/CBC 兼容由 `append_legacy_algorithms` 兜底。
fn client_config() -> client::Config {
    let mut config = client::Config {
        client_id: russh::SshId::Standard(CLIENT_BANNER.into()),
        ..Default::default()
    };
    let mut kex = config.preferred.kex.to_vec();
    let insert_at = kex
        .iter()
        .position(|name| *name == russh::kex::DH_GEX_SHA256 || *name == russh::kex::DH_GEX_SHA1)
        .unwrap_or(kex.len());
    kex.splice(
        insert_at..insert_at,
        [
            russh::kex::ECDH_SHA2_NISTP256,
            russh::kex::ECDH_SHA2_NISTP384,
            russh::kex::ECDH_SHA2_NISTP521,
        ],
    );
    config.preferred.kex = kex.into();
    append_legacy_algorithms(&mut config.preferred);
    config
}

/// 老式网络设备（万兆交换机一类旧固件）的算法兜底：
/// 这类设备只提供 SHA-1 系算法 —— KEX 仅 `diffie-hellman-group14-sha1` /
/// `diffie-hellman-group-exchange-sha1`，对称加密只有 CBC 系，MAC 只有 `hmac-sha1`；
/// 而 russh 默认清单已把这些不安全算法全部剔除，双方没有交集，握手第一步就报
/// `No common Kex algorithm`（根本走不到认证，表现为「连接失败」）。
///
/// 处理方式：一律**追加到清单末尾**，现代算法仍优先协商，只有对方确实不支持时才回落；
/// 主机密钥无需处理 —— 默认 key 列表末尾已是 `ssh-rsa`（`Algorithm::Rsa { hash: None }`）。
/// 安全权衡：group14 本身是 2048-bit MODP，CBC/hmac-sha1 的弱点只在哈希与填充，
/// 对管理网内的老旧设备是可接受的折中（等价于 OpenSSH 的 `-oKexAlgorithms=+...`）。
fn append_legacy_algorithms(preferred: &mut russh::Preferred) {
    preferred.kex.to_mut().extend([
        // group14-sha1 排在 gex-sha1 前：直接定组、无需 group exchange 往返（GEX 慢且旧设备实现常有问题）。
        russh::kex::DH_G14_SHA1,
        russh::kex::DH_GEX_SHA1,
    ]);
    preferred.cipher.to_mut().extend([
        russh::cipher::AES_256_CBC,
        russh::cipher::AES_192_CBC,
        russh::cipher::AES_128_CBC,
        russh::cipher::TRIPLE_DES_CBC,
    ]);
    // 非 ETM 在前：hmac-sha1-etm@openssh.com 比 hmac-sha1 新，老固件通常只认后者。
    preferred
        .mac
        .to_mut()
        .extend([russh::mac::HMAC_SHA1, russh::mac::HMAC_SHA1_ETM]);
}

/// 转发通道失败的可能原因提示（错误信息追加用；纯函数便于单测）。
/// AdministrativelyProhibited = 堡垒机 sshd 拒绝打开转发通道（典型：AllowTcpForwarding no），
/// 与「在堡垒机上手动 ssh 目标主机」不矛盾——后者是出站客户端连接，不经转发许可。
fn tcp_forward_hint(err: &str) -> &'static str {
    if err.to_lowercase().contains("administrativelyprohibited") {
        "\n可能原因：堡垒机 sshd 禁用了 TCP 转发（AllowTcpForwarding no 或 PermitOpen 限制）。请在堡垒机 /etc/ssh/sshd_config 设置 AllowTcpForwarding yes 并重启 sshd（systemctl restart sshd）后重试。"
    } else {
        ""
    }
}

impl SshManager {
    pub fn new(store: Arc<store::Store>) -> Self {
        SshManager {
            store,
            sessions: Mutex::new(HashMap::new()),
            projects: Mutex::new(HashMap::new()),
        }
    }

    /// 登记 serverId 的项目归属（时间线 connect/disconnect/exec 事件按项目落盘）。
    /// 前端打开 SSH 终端/SFTP 标签（timeline_bind_server 命令）与 AI 远程动作入口调用。
    pub async fn bind_project(&self, server_id: &str, project_id: &str) {
        self.projects
            .lock()
            .await
            .insert(server_id.to_string(), project_id.to_string());
    }

    /// 服务器显示名（时间线/日志标签用）：未找到返回 None。
    pub(crate) fn server_label(&self, server_id: &str) -> Option<String> {
        self.store.server(server_id).map(|s| s.name)
    }

    /// 时间线事件写入：仅当该 server 已登记项目归属时记录（未登记说明与工作台项目无关，
    /// 如公钥部署等旁路连接）。失败静默，绝不影响主路径。
    pub(crate) async fn timeline_event(
        &self,
        server_id: &str,
        kind: &str,
        summary: impl Into<String>,
        detail: Option<String>,
    ) {
        let project_id = self.projects.lock().await.get(server_id).cloned();
        if let Some(pid) = project_id {
            crate::timeline::append(&self.store, &pid, kind, summary, detail);
        }
    }

    /// 取（或建立）到 server 的连接：map 命中且未断开则复用，否则连接 + 认证后入池。
    /// 目标主机（Server.bastion_id 非空）走跳板：先建连/复用堡垒机连接，再在堡垒机上开
    /// direct-tcpip 通道指向目标主机 host:port，把通道作为传输层完成目标主机的 SSH 握手
    /// 与认证（两端凭据各自独立存 keyring `server:<id>`）。
    pub async fn get_or_connect(
        self: &Arc<Self>,
        server_id: &str,
    ) -> Result<Arc<client::Handle<CliHandler>>, String> {
        let result = self.get_or_connect_inner(server_id, None).await;
        // 服务器列表「最近访问」排序：成功连接/复用连接即记一次（store 内部 60s 节流落盘）
        if result.is_ok() {
            self.store.record_server_visit(server_id);
        }
        // 连接失败也入时间线（排查「连不上」类问题正好需要）；成功事件在 insert_and_watch
        if let Err(e) = &result {
            self.timeline_event(
                server_id,
                "ssh_connect_failed",
                format!("连接服务器失败：{e}"),
                None,
            )
            .await;
        }
        result
    }

    /// 测试专用（doc hidden）：与 `get_or_connect` 相同，但直连与跳板两段认证都用给定密码
    /// 覆盖（None 走 keyring）——回环集成测试用它避免触碰真实 keyring。
    #[doc(hidden)]
    pub async fn get_or_connect_with_password(
        self: &Arc<Self>,
        server_id: &str,
        password: &str,
    ) -> Result<Arc<client::Handle<CliHandler>>, String> {
        self.get_or_connect_inner(server_id, Some(password)).await
    }

    async fn get_or_connect_inner(
        self: &Arc<Self>,
        server_id: &str,
        password_override: Option<&str>,
    ) -> Result<Arc<client::Handle<CliHandler>>, String> {
        if let Some(handle) = self.live_handle(server_id).await {
            return Ok(handle);
        }
        let server = self
            .store
            .server(server_id)
            .ok_or_else(|| format!("服务器不存在：{server_id}"))?;
        let handle = match &server.bastion_id {
            // 普通服务器 / 堡垒机：直连
            None => self.connect_handle(&server, password_override).await?,
            // 目标主机：先连堡垒机，再经其转发（堡垒机本身不允许再挂堡垒机，杜绝链式跳板）
            Some(bastion_id) => {
                let bastion = self.store.server(bastion_id).ok_or_else(|| {
                    format!("目标主机「{}」的堡垒机不存在：{bastion_id}", server.name)
                })?;
                if !bastion.is_bastion {
                    return Err(format!(
                        "目标主机「{}」的堡垒机「{}」未开启堡垒机功能",
                        server.name, bastion.name
                    ));
                }
                if bastion.bastion_id.is_some() {
                    return Err(format!(
                        "堡垒机「{}」不能作为另一台堡垒机的目标主机",
                        bastion.name
                    ));
                }
                let bastion_handle =
                    Box::pin(self.get_or_connect_inner(bastion_id, password_override)).await?;
                self.connect_via_jump(&server, &bastion, bastion_handle, password_override)
                    .await?
            }
        };
        self.insert_and_watch(server_id, handle).await
    }

    /// 测试专用（doc hidden）：绕过 Store 与 keyring，直接以给定凭据建连并入池。
    /// `password` 仅在 authType=Password 时生效（Key 分支忽略）。
    #[doc(hidden)]
    pub async fn connect_direct(
        self: &Arc<Self>,
        server: store::Server,
        password: Option<&str>,
    ) -> Result<Arc<client::Handle<CliHandler>>, String> {
        let handle = self.connect_handle(&server, password).await?;
        self.insert_and_watch(&server.id, handle).await
    }

    /// 打开（或复用）连接并申请 PTY + shell channel，交给 term.rs 接入事件流。
    pub async fn open_shell(
        self: &Arc<Self>,
        server_id: &str,
        cols: u16,
        rows: u16,
    ) -> Result<russh::Channel<russh::client::Msg>, String> {
        let handle = self.get_or_connect(server_id).await?;
        let channel = handle
            .channel_open_session()
            .await
            .map_err(|e| format!("打开服务器会话通道失败：{e}"))?;
        channel
            .request_pty(true, "xterm-256color", cols as u32, rows as u32, 0, 0, &[])
            .await
            .map_err(|e| format!("申请远程 PTY 失败：{e}"))?;
        channel
            .request_shell(true)
            .await
            .map_err(|e| format!("启动远程 shell 失败：{e}"))?;
        Ok(channel)
    }

    /// 打开（或复用）连接并在其上建立 SFTP 会话。
    pub async fn open_sftp(
        self: &Arc<Self>,
        server_id: &str,
    ) -> Result<russh_sftp::client::SftpSession, String> {
        let handle = self.get_or_connect(server_id).await?;
        let channel = handle
            .channel_open_session()
            .await
            .map_err(|e| format!("打开服务器会话通道失败：{e}"))?;
        channel
            .request_subsystem(true, "sftp")
            .await
            .map_err(|e| format!("申请 SFTP 子系统失败：{e}"))?;
        russh_sftp::client::SftpSession::new(channel.into_stream())
            .await
            .map_err(|e| format!("初始化 SFTP 会话失败：{e}"))
    }

    /// 执行单条远程命令并收集 stdout/stderr/退出码（复用底层连接；channel 用完即弃）。
    /// 空命令在建连前拒绝。AI 远程动作的锁检查在 ai_actions 入口，不在本方法内。
    /// 无超时：仅保留给确需无界执行的内部调用；AI run_command 必须走 exec_with_timeout。
    pub async fn exec(
        self: &Arc<Self>,
        server_id: &str,
        command: &str,
    ) -> Result<crate::ai_actions::CommandResult, String> {
        self.exec_impl(server_id, command, None).await
    }

    /// 带整体超时的单命令执行：超时后尝试中断远端命令，返回已收集输出并标记
    /// `timed_out=true`（ssh_exec 映射为 code=null；AI run_command 转成明确失败）。
    /// 超时覆盖**全程**（建连/认证/开通道/执行）：此前只包住读输出，连接阶段
    /// （TCP+握手+认证，最多可耗 30s+）不计入——用户设 30s 命令超时、连接不通时
    /// 实际要等「连接超时+30s」才失败，体验为「不受超时约束一直卡住」。
    pub async fn exec_with_timeout(
        self: &Arc<Self>,
        server_id: &str,
        command: &str,
        timeout: Duration,
    ) -> Result<crate::ai_actions::CommandResult, String> {
        match tokio::time::timeout(timeout, self.exec_impl(server_id, command, None)).await {
            Ok(r) => r,
            // 全程超时：连接阶段失败按连接错误语义（run_command 会区分连接失败与命令超时）
            Err(_) => Err(format!(
                "命令执行超时（{} 秒，含连接建立）：请检查服务器是否可达或增大超时时间",
                timeout.as_secs()
            )),
        }
    }

    /// exec 公共实现；timeout=None 时不设限。
    async fn exec_impl(
        self: &Arc<Self>,
        server_id: &str,
        command: &str,
        timeout: Option<Duration>,
    ) -> Result<crate::ai_actions::CommandResult, String> {
        if command.trim().is_empty() {
            return Err("命令不能为空".to_string());
        }
        let handle = self.get_or_connect(server_id).await?;
        let mut channel = handle
            .channel_open_session()
            .await
            .map_err(|e| format!("打开服务器会话通道失败：{e}"))?;
        channel
            .exec(true, command.as_bytes())
            .await
            .map_err(|e| format!("启动远端命令失败：{e}"))?;
        let mut stdout: Vec<u8> = Vec::new();
        let mut stderr: Vec<u8> = Vec::new();
        let mut exit_code: Option<i32> = None;
        let mut timed_out = false;
        let read = async {
            while let Some(msg) = channel.wait().await {
                match msg {
                    ChannelMsg::Data { data } => stdout.extend_from_slice(&data),
                    ChannelMsg::ExtendedData { data, .. } => stderr.extend_from_slice(&data),
                    ChannelMsg::ExitStatus { exit_status } => exit_code = Some(exit_status as i32),
                    // EOF 仅表示服务端不再发数据,不能跳出:OpenSSH 的消息序是
                    // Eof → ExitStatus → Close(已在真实 sshd 上实测),退出码在 EOF 之后才到。
                    ChannelMsg::Eof => {}
                    ChannelMsg::Close => break,
                    _ => {}
                }
            }
        };
        if let Some(d) = timeout {
            if tokio::time::timeout(d, read).await.is_err() {
                timed_out = true;
                // 超时：尽力中断远端命令（失败无碍，channel drop 也会关闭），保留已收集输出
                let _ = channel.eof().await;
            }
        } else {
            read.await;
        }
        Ok(crate::ai_actions::CommandResult {
            stdout: String::from_utf8_lossy(&stdout).into_owned(),
            stderr: String::from_utf8_lossy(&stderr).into_owned(),
            exit_code,
            timed_out,
        })
    }

    /// 断开并清理该 server 的连接（下次操作自动重连）。
    pub async fn disconnect(&self, server_id: &str) {
        let handle = self.sessions.lock().await.remove(server_id);
        if let Some(handle) = handle {
            if let Some(s) = self.store.server(server_id) {
                self.timeline_event(
                    server_id,
                    "ssh_disconnect",
                    format!("与服务器「{}」的连接已断开（手动）", s.name),
                    None,
                )
                .await;
            }
            let _ = handle
                .disconnect(russh::Disconnect::ByApplication, "client disconnect", "en")
                .await;
        }
    }

    /// 把密钥对公钥部署到服务器 authorized_keys（ssh-copy-id 等价实现）：
    /// 用用户本次输入的密码认证登录（不进连接池），执行幂等追加命令后即断开。
    /// 仅公钥(密钥对)认证的服务器支持；密码一次性使用、不进 keyring。
    pub async fn deploy_public_key(&self, server_id: &str, password: &str) -> Result<(), String> {
        let server = self
            .store
            .server(server_id)
            .ok_or_else(|| format!("服务器不存在：{server_id}"))?;
        if server.auth_type != store::AuthType::PublicKey {
            return Err("仅「SSH 公钥(密钥对)」认证的服务器支持自动部署公钥".to_string());
        }
        if password.is_empty() {
            return Err("密码不能为空".to_string());
        }
        let pubkey = crate::ssh_keys::read_public_key_line(&server.key_path)?;
        let command = deploy_command(&pubkey)?;
        // 密码认证建连（password_override：走给定密码而非 keyring），不进连接池。
        let handle = self.connect_handle(&server, Some(password)).await?;
        let mut channel = handle
            .channel_open_session()
            .await
            .map_err(|e| format!("打开服务器会话通道失败：{e}"))?;
        channel
            .exec(true, command.as_bytes())
            .await
            .map_err(|e| format!("启动远端命令失败：{e}"))?;
        let mut stdout: Vec<u8> = Vec::new();
        let mut stderr: Vec<u8> = Vec::new();
        let mut exit_code: Option<i32> = None;
        let read = async {
            while let Some(msg) = channel.wait().await {
                match msg {
                    ChannelMsg::Data { data } => stdout.extend_from_slice(&data),
                    ChannelMsg::ExtendedData { data, .. } => stderr.extend_from_slice(&data),
                    ChannelMsg::ExitStatus { exit_status } => exit_code = Some(exit_status as i32),
                    ChannelMsg::Eof => {}
                    ChannelMsg::Close => break,
                    _ => {}
                }
            }
        };
        if tokio::time::timeout(Duration::from_secs(60), read).await.is_err() {
            let _ = channel.eof().await;
            let _ = handle
                .disconnect(russh::Disconnect::ByApplication, "deploy timeout", "en")
                .await;
            return Err("部署公钥超时（60s），请检查网络后重试".to_string());
        }
        let _ = handle
            .disconnect(russh::Disconnect::ByApplication, "deploy done", "en")
            .await;
        if exit_code != Some(0) {
            let out_text = String::from_utf8_lossy(&stdout);
            let err_text = String::from_utf8_lossy(&stderr);
            return Err(format!(
                "部署公钥失败（退出码 {}）：{}{}",
                exit_code
                    .map(|code| code.to_string())
                    .unwrap_or_else(|| "未知".into()),
                out_text.trim(),
                err_text.trim()
            ));
        }
        Ok(())
    }

    /* ---------- 内部 ---------- */

    async fn live_handle(&self, server_id: &str) -> Option<Arc<client::Handle<CliHandler>>> {
        let map = self.sessions.lock().await;
        map.get(server_id).filter(|h| !h.is_closed()).cloned()
    }

    /// 直连建连 + 认证（超时见 `link_timeout`：堡垒机 60s、普通 10s）。password_override 仅供测试注入，None 时走 Store/keyring。
    async fn connect_handle(
        &self,
        server: &store::Server,
        password_override: Option<&str>,
    ) -> Result<Arc<client::Handle<CliHandler>>, String> {
        if server.username.trim().is_empty() {
            return Err(format!(
                "服务器「{}」未配置登录用户名，请在设置中补充",
                server.name
            ));
        }
        if server.auth_type == store::AuthType::Key {
            reject_unsupported_key_format(server)?;
        }
        let config = Arc::new(client_config());
        let addr = (server.host.as_str(), server.port);
        let timeout = link_timeout(server);
        let handle = tokio::time::timeout(timeout, client::connect(config, addr, CliHandler))
            .await
            .map_err(|_| {
                format!(
                    "连接服务器「{}」超时（{}s）：{}:{}",
                    server.name,
                    timeout.as_secs(),
                    server.host,
                    server.port
                )
            })?
        .map_err(|e| {
            format!(
                "连接服务器「{}」失败（{}:{}）：{e}",
                server.name, server.host, server.port
            )
        })?;
        self.authenticate_handle(handle, server, password_override).await
    }

    /// 经堡垒机连接目标主机：堡垒机连接复用连接池，在堡垒机上开 direct-tcpip 通道指向
    /// 目标主机 host:port，再把通道当作传输层跑目标主机的 SSH 握手（russh connect_stream），
    /// 随后按目标主机自身凭据认证。超时统一 `link_timeout`（跳转目标 60s），错误信息带堡垒机名便于排查。
    /// password_override 仅供测试注入（透传给认证）。
    async fn connect_via_jump(
        self: &Arc<Self>,
        server: &store::Server,
        bastion: &store::Server,
        bastion_handle: Arc<client::Handle<CliHandler>>,
        password_override: Option<&str>,
    ) -> Result<Arc<client::Handle<CliHandler>>, String> {
        if server.username.trim().is_empty() {
            return Err(format!(
                "目标主机「{}」未配置登录用户名，请在设置中补充",
                server.name
            ));
        }
        if server.auth_type == store::AuthType::Key {
            reject_unsupported_key_format(server)?;
        }
        let via = format!("经堡垒机「{}」", bastion.name);
        let timeout = link_timeout(server);
        let channel = tokio::time::timeout(
            timeout,
            bastion_handle.channel_open_direct_tcpip(
                &server.host,
                server.port as u32,
                "127.0.0.1",
                0,
            ),
        )
        .await
        .map_err(|_| {
            format!(
                "{via}连接目标主机「{}」超时（{}s）：{}:{}",
                server.name,
                timeout.as_secs(),
                server.host,
                server.port
            )
        })?
        .map_err(|e| {
            let e_str = e.to_string();
            format!(
                "{via}打开到目标主机「{}」（{}:{}）的转发通道失败：{e_str}{}",
                server.name,
                server.host,
                server.port,
                tcp_forward_hint(&e_str)
            )
        })?;
        let config = Arc::new(client_config());
        let handle = tokio::time::timeout(
            timeout,
            client::connect_stream(config, channel.into_stream(), CliHandler),
        )
        .await
        .map_err(|_| {
            format!(
                "{via}连接目标主机「{}」超时（{}s）",
                server.name,
                timeout.as_secs()
            )
        })?
        .map_err(|e| format!("{via}连接目标主机「{}」失败：{e}", server.name))?;
        self.authenticate_handle(handle, server, password_override).await
    }

    /// 在已建立 SSH 会话的 handle 上完成用户认证（超时见 `link_timeout`）。
    /// 直连（connect_handle）与跳板（connect_via_jump）共用。
    /// password_override 有值时强制走密码认证（与服务器 authType 无关）：
    /// 测试注入与「公钥部署」都靠它——部署的目标服务器本身是 PublicKey，
    /// 但需要的是用用户本次输入的密码登录一次（见 deploy_public_key）。
    async fn authenticate_handle(
        &self,
        handle: client::Handle<CliHandler>,
        server: &store::Server,
        password_override: Option<&str>,
    ) -> Result<Arc<client::Handle<CliHandler>>, String> {
        let mut handle = handle;
        let timeout = link_timeout(server);
        let accepted = match (server.auth_type, password_override) {
            // 显式密码：无论服务器认证类型一律密码认证
            (_, Some(password)) => {
                let res = tokio::time::timeout(
                    timeout,
                    handle.authenticate_password(&server.username, password.to_string()),
                )
                .await
                .map_err(|_| {
                    format!(
                        "认证服务器「{}」超时（{}s）",
                        server.name,
                        timeout.as_secs()
                    )
                })?
                .map_err(|e| {
                    if is_auth_failure(&e) {
                        auth_failed_msg(server, &e.to_string())
                    } else {
                        format!("认证服务器「{}」失败：{e}", server.name)
                    }
                })?;
                res.success()
            }
            (store::AuthType::Password, None) => {
                let password = self
                    .store
                    .read_server_secret(server)
                    .map_err(|e| format!("读取服务器「{}」的密码失败：{e}", server.name))?;
                let res = tokio::time::timeout(
                    timeout,
                    handle.authenticate_password(&server.username, password),
                )
                .await
                .map_err(|_| {
                    format!(
                        "认证服务器「{}」超时（{}s）",
                        server.name,
                        timeout.as_secs()
                    )
                })?
                .map_err(|e| {
                    if is_auth_failure(&e) {
                        auth_failed_msg(server, &e.to_string())
                    } else {
                        format!("认证服务器「{}」失败：{e}", server.name)
                    }
                })?;
                res.success()
            }
            (store::AuthType::Key, None) => {
                let key = russh::keys::load_secret_key(&server.key_path, None).map_err(|e| match e {
                    russh::keys::Error::KeyIsEncrypted => format!(
                        "MVP 暂不支持带密码短语的密钥，请改用无短语密钥（{}:{}）",
                        server.host, server.port
                    ),
                    other => format!(
                        "读取服务器「{}」的密钥失败（{}）：{other}",
                        server.name, server.key_path
                    ),
                })?;
                let key = russh::keys::PrivateKeyWithHashAlg::new(
                    Arc::new(key),
                    handle
                        .best_supported_rsa_hash()
                        .await
                        .map_err(|e| format!("获取服务器「{}」的签名算法支持失败：{e}", server.name))?
                        .flatten(),
                );
                let res = tokio::time::timeout(
                    timeout,
                    handle.authenticate_publickey(&server.username, key),
                )
                .await
                .map_err(|_| {
                    format!(
                        "认证服务器「{}」超时（{}s）",
                        server.name,
                        timeout.as_secs()
                    )
                })?
                .map_err(|e| {
                    if is_auth_failure(&e) {
                        auth_failed_msg(server, &e.to_string())
                    } else {
                        format!("认证服务器「{}」失败：{e}", server.name)
                    }
                })?;
                res.success()
            }
            (store::AuthType::PublicKey, None) => {
                // 密钥对目录内推导私钥（探测规则见 ssh_keys::detect_keypair）。
                let private_path = crate::ssh_keys::derive_private_key_path(&server.key_path)?;
                let key = russh::keys::load_secret_key(&private_path, None).map_err(|e| match e {
                    russh::keys::Error::KeyIsEncrypted => format!(
                        "MVP 暂不支持带密码短语的密钥，请改用无短语密钥（{}:{}）",
                        server.host, server.port
                    ),
                    other => format!(
                        "读取服务器「{}」的私钥失败（{private_path}）：{other}",
                        server.name
                    ),
                })?;
                let key = russh::keys::PrivateKeyWithHashAlg::new(
                    Arc::new(key),
                    handle
                        .best_supported_rsa_hash()
                        .await
                        .map_err(|e| format!("获取服务器「{}」的签名算法支持失败：{e}", server.name))?
                        .flatten(),
                );
                let res = tokio::time::timeout(
                    timeout,
                    handle.authenticate_publickey(&server.username, key),
                )
                .await
                .map_err(|_| {
                    format!(
                        "认证服务器「{}」超时（{}s）",
                        server.name,
                        timeout.as_secs()
                    )
                })?
                .map_err(|e| {
                    if is_auth_failure(&e) {
                        auth_failed_msg(server, &e.to_string())
                    } else {
                        format!("认证服务器「{}」失败：{e}", server.name)
                    }
                })?;
                // 认证被拒（服务器还没存公钥）→ 引导输密码部署。
                if !res.success() {
                    return Err(need_deploy_msg(server));
                }
                true
            }
        };
        if !accepted {
            return Err(auth_failed_msg(
                server,
                "服务器拒绝了当前凭据（USERAUTH_FAILURE）",
            ));
        }
        Ok(Arc::new(handle))
    }

    /// 放入连接池并 spawn 后台 watcher：连接结束（is_closed）时从 map 摘除。
    async fn insert_and_watch(
        self: &Arc<Self>,
        server_id: &str,
        handle: Arc<client::Handle<CliHandler>>,
    ) -> Result<Arc<client::Handle<CliHandler>>, String> {
        {
            let mut map = self.sessions.lock().await;
            // 并发建连竞争：若已有可用连接则复用之，丢弃本次新建
            if let Some(existing) = map.get(server_id) {
                if !existing.is_closed() {
                    return Ok(Arc::clone(existing));
                }
            }
            map.insert(server_id.to_string(), Arc::clone(&handle));
        }
        if let Some(s) = self.store.server(server_id) {
            let via = if s.bastion_id.is_some() {
                "（经堡垒机）"
            } else {
                ""
            };
            self.timeline_event(
                server_id,
                "ssh_connect",
                format!("连接服务器「{}」（{}:{}）{via}", s.name, s.host, s.port),
                None,
            )
            .await;
        }
        self.spawn_watcher(server_id.to_string(), Arc::clone(&handle));
        Ok(handle)
    }

    fn spawn_watcher(self: &Arc<Self>, server_id: String, handle: Arc<client::Handle<CliHandler>>) {
        let manager = Arc::clone(self);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(1));
            loop {
                interval.tick().await;
                if handle.is_closed() {
                    let mut map = manager.sessions.lock().await;
                    // 仅摘除仍指向同一连接的表项（避免误删并发重建的新连接）；
                    // 断开时间线事件也只在真正摘除时记录（与 disconnect() 的手动事件不重复）
                    if matches!(map.get(&server_id), Some(h) if Arc::ptr_eq(h, &handle)) {
                        map.remove(&server_id);
                        drop(map);
                        if let Some(s) = manager.store.server(&server_id) {
                            manager
                                .timeline_event(
                                    &server_id,
                                    "ssh_disconnect",
                                    format!("与服务器「{}」的连接已断开", s.name),
                                    None,
                                )
                                .await;
                        }
                    }
                    break;
                }
            }
        });
    }
}

/// `ssh_exec` 单条命令的通道级超时：压缩/解压大目录可能耗时，5 分钟兜底；
/// 超时后中断远端命令并返回已收集的输出（退出码为 null，前端按失败提示）。
const SSH_EXEC_TIMEOUT: Duration = Duration::from_secs(300);

/// 部署公钥的远端命令（ssh-copy-id 等价，幂等：grep 命中则跳过追加）。
/// 公钥行以单引号注入 shell，因此须拒绝单引号/换行（防注入与多行污染），
/// 且须为单行（read_public_key_line 已校验 OpenSSH 格式）。
fn deploy_command(pubkey_line: &str) -> Result<String, String> {
    let line = pubkey_line.trim();
    if line.is_empty() {
        return Err("公钥内容为空，无法部署".to_string());
    }
    if line.contains('\'') || line.contains('\n') || line.contains('\r') {
        return Err(
            "公钥内容包含非法字符（单引号/换行），无法部署：请检查密钥对目录内的 .pub 文件".to_string(),
        );
    }
    Ok(format!(
        "mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && \
         chmod 600 ~/.ssh/authorized_keys && (grep -qxF '{line}' ~/.ssh/authorized_keys || \
         echo '{line}' >> ~/.ssh/authorized_keys)"
    ))
}

/// `ssh_exec` 直执结果（serde camelCase，与 src/types.ts SshExecResult 对齐）；
/// `code` 为 null 表示命令超时被中断或通道未返回退出码。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshExecResult {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

/// SFTP 直执命令（待优化 5）：复用 SshManager 既有连接（每 serverId 一条），
/// 新建 channel 执行单条命令并收集 stdout/stderr/退出码；不依赖前端迷你终端的
/// 登录时序。命令与结果由前端写入 debug 日志（见 sftp.ts runRemoteCommand），
/// 同时记入项目时间线（command 事件，detail 为裁剪输出，需前端已 bind_project）。
#[tauri::command]
pub async fn ssh_exec(
    ssh: State<'_, Arc<SshManager>>,
    server_id: String,
    command: String,
) -> Result<SshExecResult, String> {
    let res = ssh
        .exec_with_timeout(&server_id, &command, SSH_EXEC_TIMEOUT)
        .await;
    let label = ssh
        .server_label(&server_id)
        .map(|n| format!("「{n}」"))
        .unwrap_or_default();
    match &res {
        Ok(r) => {
            let mut detail = format!(
                "退出码: {}",
                r.exit_code
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "超时/未知".into())
            );
            if !r.stdout.trim().is_empty() {
                detail.push_str(&format!("\n{}", clip_output(&r.stdout)));
            }
            if !r.stderr.trim().is_empty() {
                detail.push_str(&format!("\n[stderr] {}", clip_output(&r.stderr)));
            }
            ssh.timeline_event(&server_id, "command", format!("{label}$ {command}"), Some(detail))
                .await;
        }
        Err(e) => {
            ssh.timeline_event(
                &server_id,
                "command",
                format!("{label}$ {command}（执行失败）"),
                Some(e.clone()),
            )
            .await;
        }
    }
    let res = res?;
    Ok(SshExecResult {
        code: res.exit_code,
        stdout: res.stdout,
        stderr: res.stderr,
    })
}

/// 命令输出裁剪（时间线 detail 用）：按字符数截断，防海量输出撑爆时间线文件。
pub(crate) fn clip_output(s: &str) -> String {
    const MAX: usize = 4096;
    let trimmed = s.trim();
    if trimmed.chars().count() <= MAX {
        return trimmed.to_string();
    }
    let kept: String = trimmed.chars().take(MAX).collect();
    format!("{kept}…(输出过长已裁剪)")
}

/// 部署公钥(密钥对)凭据的公钥到服务器 authorized_keys（ssh-copy-id 等价）。
/// 前端「输入密码自动部署」弹框调用：密码一次性使用，不进 keyring。
#[tauri::command]
pub async fn ssh_deploy_public_key(
    ssh: State<'_, Arc<SshManager>>,
    server_id: String,
    password: String,
) -> Result<(), String> {
    ssh.deploy_public_key(&server_id, &password).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key_server(path: &str) -> store::Server {
        store::Server {
            id: "srv-nsssh".to_string(),
            name: "Xshell 导入会话".to_string(),
            host: "127.0.0.1".to_string(),
            port: 22,
            auth_type: store::AuthType::Key,
            username: "tester".to_string(),
            key_path: path.to_string(),
            credential_id: None,
            locked: false,
            pinned: false,
            is_bastion: false,
            bastion_id: None,
            tags: Vec::new(),
        }
    }

    #[test]
    fn detects_only_complete_nsssh_header() {
        assert!(has_nsssh_header(
            b"---- BEGIN NSSSH PRIVATE KEY ----\r\npayload"
        ));
        assert!(has_nsssh_header(
            b"\xEF\xBB\xBF---- BEGIN NSSSH PRIVATE KEY ----\n"
        ));
        assert!(!has_nsssh_header(
            b"-----BEGIN OPENSSH PRIVATE KEY-----\npayload"
        ));
        assert!(!has_nsssh_header(b"---- BEGIN NSSSH PRIVATE KEY ----x"));
    }

    #[test]
    fn detects_auth_failure_error_variants() {
        // 认证期间被服务器断开（如 MaxAuthTries 超限）/ 认证方法不受支持 → 判为认证失败
        assert!(is_auth_failure(&russh::Error::Disconnect));
        assert!(is_auth_failure(&russh::Error::UnsupportedAuthMethod));
        // 网络/连接层错误不是凭据问题，不应触发重设凭据对话框
        assert!(!is_auth_failure(&russh::Error::HUP));
        assert!(!is_auth_failure(&russh::Error::ConnectionTimeout));
        assert!(!is_auth_failure(&russh::Error::Kex));
    }

    #[test]
    fn deploy_command_appends_idempotently_and_rejects_unsafe_lines() {
        // 合法公钥行 → 幂等追加（grep 命中即跳过）。
        let line = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIabcd user@host";
        let cmd = deploy_command(line).unwrap();
        assert!(cmd.contains("mkdir -p ~/.ssh"));
        assert!(cmd.contains("chmod 700 ~/.ssh"));
        assert!(cmd.contains("grep -qxF"));
        assert!(cmd.contains(line));
        assert!(cmd.contains(&format!("echo '{}' >>", line)));
        // 单引号/换行/空行 → 拒绝。
        assert!(deploy_command("key' evil").is_err());
        assert!(deploy_command("key\nmulti").is_err());
        assert!(deploy_command("   ").is_err());
    }

    #[test]
    fn need_deploy_msg_carries_stable_prefix() {
        let mut server = key_server("/tmp/home/.ssh");
        server.host = "10.0.0.1".to_string();
        let msg = need_deploy_msg(&server);
        assert!(msg.starts_with(NEED_DEPLOY_PREFIX));
        assert!(msg.contains("尚未保存您的公钥"));
    }

    #[test]
    fn auth_failed_msg_carries_prefix_and_raw_detail() {
        let server = store::Server {
            id: "srv-x".to_string(),
            name: "测试机".to_string(),
            host: "10.0.0.1".to_string(),
            port: 22,
            auth_type: store::AuthType::Password,
            username: "root".to_string(),
            key_path: String::new(),
            credential_id: None,
            locked: false,
            pinned: false,
            is_bastion: false,
            bastion_id: None,
            tags: Vec::new(),
        };
        let msg = auth_failed_msg(&server, "Disconnected");
        assert!(msg.starts_with(AUTH_FAILED_PREFIX));
        assert!(msg.contains("测试机"));
        assert!(msg.contains("10.0.0.1"));
        assert!(msg.contains("Disconnected"));
    }

    /// ssh_exec 的错误路径（不连真实服务器、不碰真实 keyring，走 test_store/MemorySecrets）。
    #[tokio::test]
    async fn ssh_exec_rejects_empty_command_and_unknown_server_without_network() {
        let store_dir = std::env::temp_dir()
            .join(format!("aishell-sshexec-store-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&store_dir);
        let manager = Arc::new(SshManager::new(Arc::new(store::test_store(store_dir.clone()))));
        let timeout = Duration::from_secs(5);

        // 空命令在建连前拒绝
        let err = manager
            .exec_with_timeout("srv-missing", "   ", timeout)
            .await
            .err()
            .unwrap();
        assert!(err.contains("命令不能为空"), "unexpected: {err}");

        // 未知服务器在建连前拒绝
        let err = manager
            .exec_with_timeout("srv-missing", "echo hi", timeout)
            .await
            .err()
            .unwrap();
        assert!(err.contains("服务器不存在"), "unexpected: {err}");

        let _ = std::fs::remove_dir_all(store_dir);
    }

    #[tokio::test]
    async fn connect_rejects_nsssh_before_network_with_actionable_error() {
        let suffix = std::process::id();
        let path = std::env::temp_dir().join(format!("aishell-nsssh-key-test-{suffix}.pri"));
        let store_dir = std::env::temp_dir().join(format!("aishell-nsssh-store-test-{suffix}"));
        let _ = std::fs::remove_dir_all(&store_dir);
        std::fs::write(&path, b"---- BEGIN NSSSH PRIVATE KEY ----\r\npayload").unwrap();
        let server = key_server(&path.to_string_lossy());
        let manager = SshManager::new(Arc::new(store::test_store(store_dir.clone())));

        let err = manager.connect_handle(&server, None).await.err().unwrap();
        assert!(err.contains("Xshell 专用 NSSSH 私钥"));
        assert!(err.contains("工具 → 用户密钥管理器"));
        assert!(err.contains("无密码短语的 OpenSSH 私钥"));

        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_dir_all(store_dir);
    }

    /// 跳板错误路径（不连真实服务器、不碰真实 keyring）：
    /// 目标主机的堡垒机不存在 / 未开启堡垒机 / 堡垒机本身又是目标主机 → 建网前拒绝并给出中文错误。
    #[test]
    fn tcp_forward_hint_adds_actionable_guide_for_admin_prohibited() {
        // AdministrativelyProhibited（大小写不敏感）：给出 AllowTcpForwarding 排查指引
        let hint = tcp_forward_hint("Failed to open channel (AdministrativelyProhibited)");
        assert!(hint.contains("AllowTcpForwarding"), "应提示转发开关: {hint}");
        assert!(hint.contains("sshd_config"));
        // 其他错误：无附加提示
        assert_eq!(tcp_forward_hint("Connection reset by peer"), "");
        assert_eq!(tcp_forward_hint("Network is unreachable"), "");
    }

    #[tokio::test]
    async fn get_or_connect_rejects_invalid_jump_setups_before_network() {
        let store_dir = std::env::temp_dir().join(format!(
            "aishell-jump-store-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&store_dir);
        let store = Arc::new(store::test_store(store_dir.clone()));

        let bastion = |id: &str| store::Server {
            id: id.to_string(),
            name: format!("堡垒机{id}"),
            host: "127.0.0.1".to_string(),
            port: 22,
            auth_type: store::AuthType::Password,
            username: "u".to_string(),
            key_path: String::new(),
            credential_id: None,
            locked: false,
            pinned: false,
            is_bastion: true,
            bastion_id: None,
            tags: Vec::new(),
        };
        let target = |id: &str, bid: &str| store::Server {
            id: id.to_string(),
            name: format!("目标机{id}"),
            host: "10.0.0.9".to_string(),
            port: 22,
            auth_type: store::AuthType::Password,
            username: "u".to_string(),
            key_path: String::new(),
            credential_id: None,
            locked: false,
            pinned: false,
            is_bastion: false,
            bastion_id: Some(bid.to_string()),
            tags: Vec::new(),
        };
        // 合法堡垒机 + 合法目标
        store::force_upsert_server(&store, bastion("b"));
        store::force_upsert_server(&store, target("t-ok", "b"));
        // 幽灵堡垒机引用
        store::force_upsert_server(&store, target("t-ghost", "srv-missing"));
        // 未开启堡垒机的普通服务器被引用
        store::force_upsert_server(&store, {
            let mut plain = bastion("p");
            plain.is_bastion = false;
            plain
        });
        store::force_upsert_server(&store, target("t-plain", "p"));
        // 链式：堡垒机 b2 本身又是 b 的目标主机（同时 is_bastion=true，绕过校验构造非法态）
        let mut b2 = target("b2", "b");
        b2.is_bastion = true;
        store::force_upsert_server(&store, b2);
        store::force_upsert_server(&store, target("t-chain", "b2"));

        let manager = Arc::new(SshManager::new(Arc::clone(&store)));

        let err = manager
            .get_or_connect("t-ghost")
            .await
            .err()
            .expect("幽灵堡垒机应拒绝");
        assert!(err.contains("堡垒机不存在"), "错误串不符: {err}");

        let err = manager
            .get_or_connect("t-plain")
            .await
            .err()
            .expect("未开启堡垒机功能应拒绝");
        assert!(err.contains("未开启堡垒机功能"), "错误串不符: {err}");

        let err = manager
            .get_or_connect("t-chain")
            .await
            .err()
            .expect("链式跳板应拒绝");
        assert!(err.contains("不能作为另一台堡垒机的目标主机"), "错误串不符: {err}");

        // 合法目标：错误发生在真实的堡垒机连接阶段（127.0.0.1:22 无 sshd），
        // 错误应指向堡垒机自身，证明先连堡垒机（而非直连目标机 10.0.0.9）
        let err = manager
            .get_or_connect("t-ok")
            .await
            .err()
            .expect("无 sshd 的堡垒机连接应失败");
        assert!(err.contains("堡垒机b"), "错误串不符: {err}");
        assert!(!err.contains("10.0.0.9"), "不应直连目标主机: {err}");

        let _ = std::fs::remove_dir_all(store_dir);
    }

    /// 老交换机（旧固件）的 ECDSA 签名会把 r/s 写成带多余前导 0x00 的 mpint
    /// （RFC 4251 不允许），上游 ssh-encoding 直接拒绝，握手时报
    /// 「SshKey: mpint encoding invalid」。vendor/ssh-encoding 放宽了解码，
    /// 这里锁住行为：多余前导零被剥掉，必需的符号位 0x00 保留。
    #[test]
    fn padded_mpint_from_legacy_device_decodes() {
        use russh::keys::ssh_encoding::{Decode, Mpint};

        // 长度 3，内容 0x00 0x47 0xb4：0x00 后跟 0x47 < 0x80，是多余前导零
        let mut input: &[u8] = &[0x00, 0x00, 0x00, 0x03, 0x00, 0x47, 0xb4];
        let v = Mpint::decode(&mut input).expect("老设备的非规范 mpint 应可解码");
        assert_eq!(v.as_bytes(), &[0x47, 0xb4]);

        // 规范编码：0x00 只是符号位（后跟 0x80），必须原样保留
        let mut input: &[u8] = &[0x00, 0x00, 0x00, 0x02, 0x00, 0x80];
        let v = Mpint::decode(&mut input).expect("规范 mpint 应可解码");
        assert_eq!(v.as_bytes(), &[0x00, 0x80]);
    }

    /// 老式网络设备（只支持 SHA-1 的交换机固件）兼容：老算法必须进入清单，
    /// 且现代算法仍排在前面（默认优先、仅在对方确实不支持时才回落）。
    #[test]
    fn client_config_appends_legacy_algorithms_after_modern_ones() {
        let config = client_config();
        let kex = &config.preferred.kex;

        let modern = kex
            .iter()
            .position(|n| *n == russh::kex::CURVE25519)
            .expect("默认清单应含 curve25519");
        let legacy = kex
            .iter()
            .position(|n| *n == russh::kex::DH_G14_SHA1)
            .expect("应追加 group14-sha1");
        assert!(modern < legacy, "老算法不应排到现代算法之前");

        // 老交换机只提供这两个 KEX / CBC 加密 / hmac-sha1，缺一项握手仍会失败
        assert!(kex.contains(&russh::kex::DH_GEX_SHA1));
        for name in [
            russh::cipher::AES_256_CBC,
            russh::cipher::AES_192_CBC,
            russh::cipher::AES_128_CBC,
            russh::cipher::TRIPLE_DES_CBC,
        ] {
            assert!(config.preferred.cipher.contains(&name), "缺少老式 cipher");
        }
        assert!(config.preferred.mac.contains(&russh::mac::HMAC_SHA1));

        // 主机密钥无需追加：默认清单末尾已是 ssh-rsa（老固件常用）
        assert!(config
            .preferred
            .key
            .iter()
            .any(|algo| matches!(algo, russh::keys::ssh_key::Algorithm::Rsa { hash: None })));
    }

    /// 网关按客户端 Banner 过滤 russh 时的兼容：client_config 必须发 OpenSSH 风格标识，
    /// 避免对端在 KEXINIT 前直接 FIN/RST（early eof）。
    #[test]
    fn client_config_uses_openssh_banner_for_fingerprint_gateways() {
        let config = client_config();
        assert!(
            matches!(&config.client_id, russh::SshId::Standard(id) if id.as_ref() == "SSH-2.0-OpenSSH_9.5"),
            "客户端 Banner 应为已实测放行的 OpenSSH 标识"
        );
    }
}
