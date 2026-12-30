//! 第三方 MCP 服务接入（AIShell 作为 MCP 客户端连接外部服务；区别于 mcp.rs 对外开放本机服务）。
//! 元数据存 AppState.mcpServers / mcpProbe（aishell.json 原子写）；env 与 HTTP Header 的值一律只存
//! keyring（account: mcp-client:<id>:env:<NAME> / mcp-client:<id>:header:<NAME>），绝不进 JSON、绝不返回前端。
//! 运行时把启用的服务器写入 `<PI_CODING_AGENT_DIR>/mcp.json`（值写 `${MCP_SEC_...}` 占位，真实值经 pi 进程环境变量注入）
//! 与 `mcp-policy.json`（guard 每次 tool_call 同步读取，实现启用/禁用与 autoApprove 对存活 sidecar 即时生效）。

use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use tauri::State;

use crate::ai::{AiManager, PI_BIN_NAME};
use crate::store::{AppState, Store};

pub const KIND_STDIO: &str = "stdio";
pub const KIND_HTTP: &str = "http";
pub const DEFAULT_TIMEOUT_SECS: u32 = 60;
const PROBE_TIMEOUT_SECS: u32 = 15;
const PROBE_HARD_TIMEOUT_SECS: u64 = 25;
const MAX_ERROR_LEN: usize = 400;

static NEXT_ID: AtomicU64 = AtomicU64::new(0);

/// Windows Job Object 包装（KILL_ON_JOB_CLOSE）：pi 退出、崩溃、被强杀或 job 句柄关闭时，
/// 由 Windows 内核一并终止其拉起的全部 stdio MCP 孙进程，杜绝孤儿驻留后台。
/// 非 Windows 平台为空实现（kill_child_tree 走直接 kill）。
#[derive(Debug)]
pub struct ChildJobTree {
    #[cfg(windows)]
    handle: isize, // HANDLE 指针值存为 isize 以保证 Send，Drop 时 CloseHandle
}

impl ChildJobTree {
    /// 给已 spawn 的子进程 pid 建独立 Job 并挂入；失败返回空壳（由 taskkill 兜底）。
    pub fn attach(pid: u32) -> Self {
        #[cfg(windows)]
        {
            Self::attach_windows(pid)
        }
        #[cfg(not(windows))]
        {
            let _ = pid;
            Self {}
        }
    }

    /// 立即终止 Job 内全部进程树（幂等；未挂载时为 no-op）。
    pub fn kill_tree(&self) {
        #[cfg(windows)]
        unsafe {
            if self.handle != 0 {
                use windows::Win32::Foundation::HANDLE;
                use windows::Win32::System::JobObjects::TerminateJobObject;
                let _ = TerminateJobObject(HANDLE(self.handle as *mut std::ffi::c_void), 1);
            }
        }
    }

    #[cfg(windows)]
    fn attach_windows(pid: u32) -> Self {
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        use windows::Win32::System::Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE};
        if pid == 0 {
            return Self { handle: 0 };
        }
        unsafe {
            let Ok(job) = CreateJobObjectW(None, windows::core::PCWSTR::null()) else {
                return Self { handle: 0 };
            };
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&raw const info) as *const std::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
            .is_err()
            {
                let _ = CloseHandle(job);
                return Self { handle: 0 };
            }
            match OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid) {
                Ok(ph) => {
                    let ok = AssignProcessToJobObject(job, ph).is_ok();
                    let _ = CloseHandle(ph);
                    if !ok {
                        let _ = CloseHandle(job);
                        return Self { handle: 0 };
                    }
                }
                Err(_) => {
                    let _ = CloseHandle(job);
                    return Self { handle: 0 };
                }
            }
            Self { handle: job.0 as isize }
        }
    }
}

impl Drop for ChildJobTree {
    fn drop(&mut self) {
        #[cfg(windows)]
        unsafe {
            if self.handle != 0 {
                use windows::Win32::Foundation::{CloseHandle, HANDLE};
                // KILL_ON_JOB_CLOSE：最后一个 job 句柄关闭时，内核终止 job 内所有残留进程
                let _ = CloseHandle(HANDLE(self.handle as *mut std::ffi::c_void));
                self.handle = 0;
            }
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

fn random_hex8() -> String {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    let serial = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let seed = format!("{}:{nanos}:{serial}", std::process::id());
    hex::encode(&Sha256::digest(seed.as_bytes())[..6])
}

/// 仅含名称与是否已存值的元数据；值永不进入该结构。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSecretMeta {
    pub name: String,
    pub has_value: bool,
}

/// 持久化的第三方 MCP 服务器配置（不含任何密钥明文）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerConfig {
    pub id: String,
    /// 写入 pi mcp.json 与工具前缀的稳定 key：纯字母数字 srv<12hex>（无下划线/连字符，防解析歧义）。
    pub key: String,
    pub name: String,
    pub kind: String,
    pub enabled: bool,
    pub auto_approve: bool,
    pub exposure: String,
    pub command: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub url: String,
    pub timeout: u32,
    pub env: Vec<McpSecretMeta>,
    pub headers: Vec<McpSecretMeta>,
}

/// 前端表单提交的单行 env / Header（value 为 None 或空串表示保持原值；新行留空则忽略）。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSecretInput {
    pub name: String,
    #[serde(default)]
    pub value: Option<String>,
}

/// 新增/编辑表单入参。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerInput {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    pub kind: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub auto_approve: bool,
    #[serde(default = "default_exposure")]
    pub exposure: String,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub timeout: u32,
    #[serde(default)]
    pub env: Vec<McpSecretInput>,
    #[serde(default)]
    pub headers: Vec<McpSecretInput>,
}

fn default_true() -> bool { true }
fn default_exposure() -> String { "codemode".to_string() }

/// 最近一次探测缓存（存 AppState.mcpProbe，键为 server.id；无记录即「未检测」）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpProbeCache {
    pub status: String, // "connected" | "failed"
    pub tools: Vec<String>,
    pub error: Option<String>,
    pub tested_at_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerItem {
    pub config: McpServerConfig,
    pub probe: Option<McpProbeCache>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpImportOutcome {
    pub imported: Vec<String>,
    pub errors: Vec<String>,
}

fn secret_account(id: &str, kind_prefix: &str, name: &str) -> String {
    format!("mcp-client:{id}:{kind_prefix}:{name}")
}

/// 注入 pi 进程的环境变量名（值在 mcp.json 中以 `${该名}` 被 pi 解析）。
fn secret_env_name(id: &str, kind_prefix: &str, name: &str) -> String {
    let digest = Sha256::digest(format!("{id}\0{kind_prefix}\0{name}").as_bytes());
    format!("MCP_SEC_{}", hex::encode(&digest[..8]).to_uppercase())
}

fn normalize_kind(kind: &str) -> Result<String, String> {
    match kind.trim().to_ascii_lowercase().as_str() {
        KIND_STDIO => Ok(KIND_STDIO.to_string()),
        KIND_HTTP | "streamable-http" => Ok(KIND_HTTP.to_string()),
        other => Err(format!("不支持的 MCP 类型「{other}」，仅支持 stdio 或 http")),
    }
}

fn normalize_exposure(exposure: &str) -> Result<String, String> {
    match exposure.trim().to_ascii_lowercase().as_str() {
        "" | "codemode" | "codemode-deferred" => Ok("codemode".to_string()),
        "deferred" => Ok("deferred".to_string()),
        "direct" => Ok("direct".to_string()),
        other => Err(format!("不支持的工具暴露方式 exposure「{other}」")),
    }
}

fn validate_secret_name(name: &str, is_env: bool) -> Result<String, String> {
    let n = name.trim();
    if n.is_empty() || n.len() > 200 {
        return Err("环境变量名/Header 名不能为空且不超过 200 字符".into());
    }
    if n.contains('\0') || n.contains('=') || n.contains('$') || n.contains('{') || n.contains('}') {
        return Err(format!("名称 {n} 含非法字符（不可包含 NUL、=、$、{{、}}）"));
    }
    if is_env && n.chars().any(char::is_whitespace) {
        return Err(format!("环境变量名 {n} 不能包含空白字符"));
    }
    if !is_env && (n.contains(':') || n.chars().any(|c| c.is_whitespace() || c.is_control())) {
        return Err(format!("Header 名 {n} 含非法字符"));
    }
    Ok(n.to_string())
}

fn validate_secret_value(value: &str, label: &str) -> Result<(), String> {
    if value.starts_with('!') || value.trim_start().starts_with('!') {
        return Err(format!("{label} 的值不能以 ! 开头（避免被 pi 当作 shell 命令执行）"));
    }
    if value.contains('\0') {
        return Err(format!("{label} 的值不能包含 NUL 字符"));
    }
    Ok(())
}

fn redact_secrets_in_text(text: &str, secrets: &[String]) -> String {
    let mut out = text.to_string();
    for s in secrets {
        if !s.is_empty() {
            out = out.replace(s.as_str(), "***");
        }
    }
    if out.chars().count() > MAX_ERROR_LEN {
        out = out.chars().take(MAX_ERROR_LEN).collect::<String>() + "…";
    }
    out
}

fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    ["password", "passwd", "token", "secret", "apikey", "api_key", "api-key", "authorization", "auth"]
        .iter()
        .any(|w| lower.contains(w)) || lower == "key" || lower.ends_with("_key") || lower.ends_with("-key")
}

/// 参数脱敏：键名含 password/token/secret/key/authorization 等时把值替换为 ***（用于 AI 面板与 trace）。
pub fn redact_value(v: &Value) -> Value {
    match v {
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, val)| {
                    if is_sensitive_key(k) {
                        (k.clone(), Value::String("***".into()))
                    } else {
                        (k.clone(), redact_value(val))
                    }
                })
                .collect(),
        ),
        Value::Array(arr) => Value::Array(arr.iter().map(redact_value).collect()),
        other => other.clone(),
    }
}

/// 序列化单个服务器为 pi mcp.json 条目（只写 `${MCP_SEC_...}` 占位，不写明文）。
fn pi_server_entry(
    server: &McpServerConfig,
    secret_exists: &dyn Fn(&str, &str, &str) -> bool,
    timeout_override: Option<u32>,
) -> Value {
    let mut obj = Map::new();
    if server.kind == KIND_STDIO {
        obj.insert("type".into(), json!("stdio"));
        obj.insert("command".into(), json!(server.command));
        if !server.args.is_empty() {
            obj.insert("args".into(), json!(server.args));
        }
        if !server.cwd.trim().is_empty() {
            // 未填 cwd 时省略，pi 默认使用 pi 进程 cwd（= 当前项目根目录）
            obj.insert("cwd".into(), json!(server.cwd.trim()));
        }
        let mut env_map = Map::new();
        for meta in &server.env {
            if meta.has_value && secret_exists(&server.id, "env", &meta.name) {
                env_map.insert(meta.name.clone(), json!(format!("${{{}}}", secret_env_name(&server.id, "env", &meta.name))));
            }
        }
        if !env_map.is_empty() {
            obj.insert("env".into(), Value::Object(env_map));
        }
    } else {
        obj.insert("type".into(), json!("http"));
        obj.insert("url".into(), json!(server.url));
        let mut hdr_map = Map::new();
        for meta in &server.headers {
            if meta.has_value && secret_exists(&server.id, "header", &meta.name) {
                hdr_map.insert(meta.name.clone(), json!(format!("${{{}}}", secret_env_name(&server.id, "header", &meta.name))));
            }
        }
        if !hdr_map.is_empty() {
            obj.insert("headers".into(), Value::Object(hdr_map));
        }
    }
    obj.insert("enabled".into(), json!(server.enabled));
    obj.insert("timeout".into(), json!(timeout_override.unwrap_or(server.timeout.max(1))));
    obj.insert("exposure".into(), json!(server.exposure));
    obj.insert("description".into(), json!(server.name));
    Value::Object(obj)
}

fn write_atomic(path: &Path, content: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    let tmp = path.with_extension(format!("json.tmp-{}", std::process::id()));
    std::fs::write(&tmp, content).map_err(|e| format!("写入临时文件失败: {e}"))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("原子替换 {} 失败: {e}", path.display()))
}

fn build_runtime_json(
    servers: &[McpServerConfig],
    secret_exists: &dyn Fn(&str, &str, &str) -> bool,
) -> (Value, Value) {
    let mut mcp_servers = Map::new();
    let mut policy_servers = Map::new();
    for s in servers {
        policy_servers.insert(
            s.key.clone(),
            json!({ "name": s.name, "enabled": s.enabled, "autoApprove": s.auto_approve }),
        );
        if s.enabled {
            // 仅启用的服务器写入 mcp.json，避免 pi 拉起已禁用服务的 stdio 子进程
            mcp_servers.insert(s.key.clone(), pi_server_entry(s, secret_exists, None));
        }
    }
    (json!({ "mcpServers": Value::Object(mcp_servers) }), json!({ "servers": Value::Object(policy_servers) }))
}

pub fn policy_path(agent_dir: &Path) -> PathBuf {
    agent_dir.join("mcp-policy.json")
}

/// 把当前配置原子写入 `<agent_dir>/mcp.json` 与 `mcp-policy.json`（spawn 前与配置变更后调用）。
pub fn sync_runtime_files(store: &Store, agent_dir: &Path) -> Result<(), String> {
    let servers = store.state.lock().map_err(|_| "store 状态锁损坏".to_string())?.mcp_servers.clone();
    let exists = |id: &str, kind_prefix: &str, name: &str| -> bool {
        store.secrets.get(&secret_account(id, kind_prefix, name)).map(|v| !v.is_empty()).unwrap_or(false)
    };
    let (mcp_json, policy_json) = build_runtime_json(&servers, &exists);
    let mcp_bytes = serde_json::to_vec_pretty(&mcp_json).map_err(|e| format!("序列化 mcp.json 失败: {e}"))?;
    let policy_bytes = serde_json::to_vec_pretty(&policy_json).map_err(|e| format!("序列化策略文件失败: {e}"))?;
    write_atomic(&agent_dir.join("mcp.json"), &mcp_bytes)?;
    write_atomic(&policy_path(agent_dir), &policy_bytes)?;
    Ok(())
}

fn server_secret_env(store: &Store, s: &McpServerConfig) -> (Vec<(String, String)>, Vec<String>) {
    let mut env = Vec::new();
    let mut raw_values = Vec::new();
    let mut push = |kind_prefix: &str, meta: &McpSecretMeta| {
        if !meta.has_value { return; }
        if let Ok(v) = store.secrets.get(&secret_account(&s.id, kind_prefix, &meta.name)) {
            if !v.is_empty() {
                env.push((secret_env_name(&s.id, kind_prefix, &meta.name), v.clone()));
                raw_values.push(v);
            }
        }
    };
    for meta in &s.env { push("env", meta); }
    for meta in &s.headers { push("header", meta); }
    (env, raw_values)
}

/// 供 pi 子进程注入的密钥环境变量（仅启用服务器的 `${MCP_SEC_...}` 对应值）。
pub fn mcp_env_for_process(store: &Store) -> Vec<(String, String)> {
    let servers = match store.state.lock() {
        Ok(g) => g.mcp_servers.clone(),
        Err(_) => return Vec::new(),
    };
    let mut out = Vec::new();
    for s in servers.iter().filter(|s| s.enabled) {
        let (env, _) = server_secret_env(store, s);
        out.extend(env);
    }
    out
}

/// 配置指纹：包含启用服务器连接参数与密钥值哈希（不含明文），ai_chat 据此判断 sidecar 是否需要重生。
pub fn mcp_fingerprint(store: &Store) -> String {
    let env = mcp_env_for_process(store);
    let servers = match store.state.lock() {
        Ok(g) => g.mcp_servers.clone(),
        Err(_) => Vec::new(),
    };
    let mut hasher = Sha256::new();
    for s in &servers {
        if !s.enabled { continue; }
        let repr = json!({
            "key": s.key, "name": s.name, "kind": s.kind, "exposure": s.exposure,
            "command": s.command, "args": s.args, "cwd": s.cwd, "url": s.url, "timeout": s.timeout,
        });
        hasher.update(repr.to_string().as_bytes());
    }
    for (k, v) in env {
        hasher.update(k.as_bytes());
        hasher.update(Sha256::digest(v.as_bytes()));
    }
    hex::encode(hasher.finalize())
}

/// 是否有任一启用中的第三方 MCP 服务器（决定是否给 pi --tools 追加 mcp__* / codemode / tool_search）。
pub fn mcp_has_enabled(store: &Store) -> bool {
    store.state.lock().map(|g| g.mcp_servers.iter().any(|s| s.enabled)).unwrap_or(false)
}

/// 根据工具名 `mcp__<key>__...` 找服务器显示名（用于动作卡与审批摘要）。
pub fn server_name_for_tool(store: &Store, tool: &str) -> Option<String> {
    let rest = tool.strip_prefix("mcp__")?;
    let idx = rest.find("__")?;
    let key = &rest[..idx];
    store.state.lock().ok()?.mcp_servers.iter().find(|s| s.key == key).map(|s| s.name.clone())
}

struct PreparedServer {
    config: McpServerConfig,
    /// 本次待写入的 keyring 值：(account, value)
    secret_writes: Vec<(String, String)>,
    /// 原有且不再出现在表单里的 keyring 账号（落盘成功后清理）
    stale_accounts: Vec<String>,
}

fn new_server_id(list: &[McpServerConfig]) -> String {
    loop {
        let id = format!("mcp-{}", random_hex8());
        if !list.iter().any(|s| s.id == id) { return id; }
    }
}

fn new_server_key(list: &[McpServerConfig]) -> String {
    loop {
        let key = format!("srv{}", random_hex8());
        if !list.iter().any(|s| s.key == key) { return key; }
    }
}

impl Store {
    pub fn mcp_list_items(&self) -> Result<Vec<McpServerItem>, String> {
        let g = self.state.lock().map_err(|_| "store 状态锁损坏".to_string())?;
        Ok(g.mcp_servers.iter().map(|c| McpServerItem {
            config: c.clone(),
            probe: g.mcp_probe.get(&c.id).cloned(),
        }).collect())
    }

    fn prepare_mcp_server(&self, input: &McpServerInput) -> Result<PreparedServer, String> {
        let name = input.name.trim().to_string();
        if name.is_empty() || name.chars().count() > 80 {
            return Err("MCP 服务器名称须为 1–80 个字符".into());
        }
        let kind = normalize_kind(&input.kind)?;
        let exposure = normalize_exposure(&input.exposure)?;
        let timeout = if input.timeout == 0 { DEFAULT_TIMEOUT_SECS } else { input.timeout.clamp(1, 3600) };
        let (command, args, cwd, url) = if kind == KIND_STDIO {
            let cmd = input.command.trim().to_string();
            if cmd.is_empty() {
                return Err(format!("stdio 服务「{name}」必须填写启动命令"));
            }
            if cmd.contains('\0') || input.cwd.contains('\0') {
                return Err("启动命令或工作目录不能包含 NUL 字符".into());
            }
            let args: Vec<String> = input.args.iter()
                .map(|a| a.trim_end_matches('\r').to_string())
                .filter(|a| !a.trim().is_empty())
                .collect();
            (cmd, args, input.cwd.trim().to_string(), String::new())
        } else {
            let u = input.url.trim().to_string();
            let lower = u.to_ascii_lowercase();
            if !lower.starts_with("http://") && !lower.starts_with("https://") {
                return Err(format!("HTTP 服务「{name}」的 URL 须以 http:// 或 https:// 开头"));
            }
            if u.contains('\0') || u.chars().any(char::is_whitespace) {
                return Err(format!("HTTP 服务「{name}」的 URL 含非法字符"));
            }
            (String::new(), Vec::new(), String::new(), u)
        };

        let is_env = kind == KIND_STDIO;
        let raw_rows: Vec<&McpSecretInput> = if is_env { input.env.iter().collect() } else { input.headers.iter().collect() };
        let prefix = if is_env { "env" } else { "header" };
        let mut seen: BTreeSet<String> = BTreeSet::new();
        let mut validated_rows: Vec<(String, Option<String>)> = Vec::new();
        for row in raw_rows {
            let valid_name = validate_secret_name(&row.name, is_env)?;
            if !seen.insert(valid_name.to_ascii_lowercase()) {
                return Err(format!("存在重复的名称 {valid_name}"));
            }
            let supplied = row.value.as_ref().filter(|v| !v.is_empty()).cloned();
            if let Some(v) = &supplied {
                let label = format!("{}{}", if is_env { "环境变量 " } else { "Header " }, valid_name);
                validate_secret_value(v, &label)?;
            }
            validated_rows.push((valid_name, supplied));
        }

        let guard = self.state.lock().map_err(|_| "store 状态锁损坏".to_string())?;
        let existing = match &input.id {
            Some(id) => Some(
                guard.mcp_servers.iter().find(|s| &s.id == id).cloned()
                    .ok_or_else(|| "该 MCP 服务器不存在，可能已被删除，请刷新后重试".to_string())?,
            ),
            None => None,
        };
        if guard.mcp_servers.iter().any(|s| s.name.eq_ignore_ascii_case(&name) && input.id.as_ref() != Some(&s.id)) {
            return Err(format!("已存在同名 MCP 服务器「{name}」，请换一个名称"));
        }
        let (id, key) = match &existing {
            Some(ex) => (ex.id.clone(), ex.key.clone()),
            None => (new_server_id(&guard.mcp_servers), new_server_key(&guard.mcp_servers)),
        };

        let mut meta_list: Vec<McpSecretMeta> = Vec::new();
        let mut secret_writes: Vec<(String, String)> = Vec::new();
        for (valid_name, supplied) in validated_rows {
            let account = secret_account(&id, prefix, &valid_name);
            if let Some(v) = supplied {
                secret_writes.push((account, v));
                meta_list.push(McpSecretMeta { name: valid_name, has_value: true });
            } else {
                let prev_meta = existing.as_ref().and_then(|ex| {
                    let list = if is_env { &ex.env } else { &ex.headers };
                    list.iter().find(|m| m.name == valid_name && m.has_value)
                });
                if prev_meta.is_some() && self.secrets.get(&account).is_ok() {
                    meta_list.push(McpSecretMeta { name: valid_name, has_value: true });
                }
            }
        }

        let (meta_env, meta_headers) = if is_env { (meta_list, Vec::new()) } else { (Vec::new(), meta_list) };
        let mut stale_accounts: Vec<String> = Vec::new();
        if let Some(ex) = &existing {
            for old in &ex.env {
                if !meta_env.iter().any(|m| m.name == old.name) {
                    stale_accounts.push(secret_account(&ex.id, "env", &old.name));
                }
            }
            for old in &ex.headers {
                if !meta_headers.iter().any(|m| m.name == old.name) {
                    stale_accounts.push(secret_account(&ex.id, "header", &old.name));
                }
            }
        }

        Ok(PreparedServer {
            config: McpServerConfig {
                id, key, name, kind,
                enabled: input.enabled,
                auto_approve: input.auto_approve,
                exposure,
                command, args, cwd, url, timeout,
                env: meta_env,
                headers: meta_headers,
            },
            secret_writes,
            stale_accounts,
        })
    }

    fn commit_prepared_mcp(&self, prepared: &PreparedServer) -> Result<McpServerConfig, String> {
        let _op = self.env_ops.lock().map_err(|_| "环境变量事务锁损坏".to_string())?;
        let cfg = prepared.config.clone();

        // 1. 先快照旧值再写 keyring；任一写失败立即回滚已写项
        let mut old_values: HashMap<String, Option<String>> = HashMap::new();
        let mut written_accounts: Vec<String> = Vec::new();
        for (acc, val) in &prepared.secret_writes {
            old_values.insert(acc.clone(), self.secrets.get(acc).ok());
            if self.secrets.set(acc, val).is_err() {
                for w_acc in &written_accounts {
                    match old_values.get(w_acc).and_then(|v| v.as_deref()) {
                        Some(old) => { let _ = self.secrets.set(w_acc, old); }
                        None => { let _ = self.secrets.delete(w_acc); }
                    }
                }
                return Err("写入系统凭据库失败，请检查系统凭据存储是否可用".into());
            }
            written_accounts.push(acc.clone());
        }

        let rollback = |old_values: &HashMap<String, Option<String>>| {
            for (acc, _) in &prepared.secret_writes {
                match old_values.get(acc).and_then(|v| v.as_deref()) {
                    Some(old) => { let _ = self.secrets.set(acc, old); }
                    None => { let _ = self.secrets.delete(acc); }
                }
            }
        };

        let connection_changed = {
            let guard = self.state.lock().map_err(|_| "store 状态锁损坏".to_string())?;
            match guard.mcp_servers.iter().find(|s| s.id == cfg.id) {
                None => true,
                Some(old) => {
                    !prepared.secret_writes.is_empty()
                        || old.command != cfg.command || old.args != cfg.args || old.cwd != cfg.cwd
                        || old.url != cfg.url || old.timeout != cfg.timeout || old.kind != cfg.kind
                        || old.exposure != cfg.exposure || old.env != cfg.env || old.headers != cfg.headers
                }
            }
        };

        let res = self.with_candidate_state(|st: &mut AppState| {
            if let Some(slot) = st.mcp_servers.iter_mut().find(|s| s.id == cfg.id) {
                *slot = cfg.clone();
            } else {
                st.mcp_servers.push(cfg.clone());
            }
            if connection_changed {
                st.mcp_probe.remove(&cfg.id);
            }
            Ok(())
        });
        match res {
            Ok(()) => {
                for acc in &prepared.stale_accounts {
                    let _ = self.secrets.delete(acc);
                }
                Ok(cfg)
            }
            Err(e) => {
                rollback(&old_values);
                Err(e)
            }
        }
    }

    pub fn mcp_save_config(&self, input: &McpServerInput) -> Result<McpServerConfig, String> {
        let prepared = self.prepare_mcp_server(input)?;
        self.commit_prepared_mcp(&prepared)
    }

    pub fn mcp_delete_config(&self, id: &str) -> Result<(), String> {
        let _op = self.env_ops.lock().map_err(|_| "环境变量事务锁损坏".to_string())?;
        let removed = self.with_candidate_state(|st: &mut AppState| {
            let target = st.mcp_servers.iter().find(|s| s.id == id).cloned();
            st.mcp_servers.retain(|s| s.id != id);
            st.mcp_probe.remove(id);
            Ok(target)
        })?;
        if let Some(cfg) = removed {
            for m in &cfg.env {
                let _ = self.secrets.delete(&secret_account(&cfg.id, "env", &m.name));
            }
            for m in &cfg.headers {
                let _ = self.secrets.delete(&secret_account(&cfg.id, "header", &m.name));
            }
        }
        Ok(())
    }

    pub fn mcp_set_flags(&self, id: &str, enabled: Option<bool>, auto_approve: Option<bool>) -> Result<McpServerConfig, String> {
        self.with_candidate_state(|st: &mut AppState| {
            let s = st.mcp_servers.iter_mut().find(|s| s.id == id)
                .ok_or_else(|| "该 MCP 服务器不存在，可能已被删除，请刷新后重试".to_string())?;
            if let Some(v) = enabled { s.enabled = v; }
            if let Some(v) = auto_approve { s.auto_approve = v; }
            Ok(s.clone())
        })
    }

    fn mcp_store_probe(&self, id: &str, probe: &McpProbeCache) {
        let _ = self.with_candidate_state(|st: &mut AppState| {
            st.mcp_probe.insert(id.to_string(), probe.clone());
            Ok(())
        });
    }

    pub fn mcp_item(&self, id: &str) -> Result<McpServerItem, String> {
        let g = self.state.lock().map_err(|_| "store 状态锁损坏".to_string())?;
        let config = g.mcp_servers.iter().find(|s| s.id == id).cloned()
            .ok_or_else(|| "该 MCP 服务器不存在，可能已被删除".to_string())?;
        let probe = g.mcp_probe.get(id).cloned();
        Ok(McpServerItem { config, probe })
    }
}

fn parse_probe_json(stdout: &str) -> Option<Value> {
    if let Ok(v) = serde_json::from_str::<Value>(stdout) {
        return Some(v);
    }
    let start = stdout.find('{')?;
    let end = stdout.rfind('}')?;
    serde_json::from_str::<Value>(&stdout[start..=end]).ok()
}

async fn run_probe(store: &Store, pi_dir: &Path, agent_dir: &Path, cfg: &McpServerConfig) -> McpProbeCache {
    // 每次探测用独立子目录写单服务器 mcp.json，绝不覆盖主 mcp.json（不影响并发运行的 pi sidecar）
    let probe_dir = agent_dir.join("mcp-probe").join(format!("{}-{}", cfg.id, random_hex8()));
    let mut probe_cfg = cfg.clone();
    probe_cfg.enabled = true; // 允许对停用的服务器手动测试连接
    let exists = |id: &str, kind_prefix: &str, name: &str| -> bool {
        store.secrets.get(&secret_account(id, kind_prefix, name)).map(|v| !v.is_empty()).unwrap_or(false)
    };
    let entry = pi_server_entry(&probe_cfg, &exists, Some(PROBE_TIMEOUT_SECS));
    let doc = json!({ "mcpServers": { cfg.key.clone(): entry } });
    if let Ok(bytes) = serde_json::to_vec_pretty(&doc) {
        if let Err(e) = write_atomic(&probe_dir.join("mcp.json"), &bytes) {
            return McpProbeCache {
                status: "failed".into(), tools: Vec::new(),
                error: Some(format!("写入探测配置失败: {e}")), tested_at_ms: now_ms(),
            };
        }
    }
    let (env_pairs, raw_secrets) = server_secret_env(store, cfg);
    let pi_bin = pi_dir.join(PI_BIN_NAME);
    let mut cmd = tokio::process::Command::new(&pi_bin);
    // 注意：pi mcp 子命令不支持 --no-approve，用中性 cwd（agent_dir）+ 隔离 PI_CODING_AGENT_DIR 防项目配置干扰
    cmd.arg("mcp").arg("list").arg("--json")
        .current_dir(agent_dir)
        .env("PI_CODING_AGENT_DIR", &probe_dir)
        .envs(env_pairs.iter().map(|(k, v)| (k, v)))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);

    let run_res = async {
        let child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let msg = if e.kind() == std::io::ErrorKind::NotFound {
                    format!("找不到 pi 可执行文件（{}），请检查安装是否完整", pi_bin.display())
                } else {
                    format!("无法启动探测进程: {e}")
                };
                return McpProbeCache { status: "failed".into(), tools: Vec::new(), error: Some(msg), tested_at_ms: now_ms() };
            }
        };
        let job = ChildJobTree::attach(child.id().unwrap_or(0));
        match tokio::time::timeout(Duration::from_secs(PROBE_HARD_TIMEOUT_SECS), child.wait_with_output()).await {
            Ok(Ok(out)) => {
                let stdout = String::from_utf8_lossy(&out.stdout);
                let stderr = String::from_utf8_lossy(&out.stderr);
                if let Some(val) = parse_probe_json(&stdout) {
                    let empty_list = Vec::new();
                    let servers = val.get("servers").and_then(Value::as_array).unwrap_or(&empty_list);
                    let entry = servers.iter().find(|s| s.get("name").and_then(Value::as_str) == Some(cfg.key.as_str()));
                    if let Some(entry) = entry {
                        let state = entry.get("state").and_then(Value::as_str).unwrap_or("");
                        if state == "connected" {
                            let tools = entry.get("tools").and_then(Value::as_array)
                                .map(|arr| arr.iter().filter_map(|t| t.as_str().map(str::to_string)).collect())
                                .unwrap_or_default();
                            return McpProbeCache { status: "connected".into(), tools, error: None, tested_at_ms: now_ms() };
                        }
                        let err_msg = entry.get("error").and_then(Value::as_str)
                            .map(str::to_string)
                            .or_else(|| val.get("errors").and_then(Value::as_array)
                                .and_then(|arr| arr.first()).and_then(Value::as_str).map(str::to_string))
                            .filter(|s| !s.trim().is_empty())
                            .unwrap_or_else(|| if stderr.trim().is_empty() { format!("连接未就绪（state={state}）") } else { stderr.trim().to_string() });
                        return McpProbeCache {
                            status: "failed".into(), tools: Vec::new(),
                            error: Some(redact_secrets_in_text(&err_msg, &raw_secrets)), tested_at_ms: now_ms(),
                        };
                    }
                    let err_text = if stderr.trim().is_empty() { "未找到该服务器的探测结果".to_string() } else { stderr.trim().to_string() };
                    return McpProbeCache {
                        status: "failed".into(), tools: Vec::new(),
                        error: Some(redact_secrets_in_text(&err_text, &raw_secrets)), tested_at_ms: now_ms(),
                    };
                }
                let snippet = if stderr.trim().is_empty() { stdout.trim() } else { stderr.trim() };
                let msg = if snippet.is_empty() {
                    format!("探测进程异常退出（code={:?}），未返回有效结果", out.status.code())
                } else {
                    snippet.to_string()
                };
                McpProbeCache {
                    status: "failed".into(), tools: Vec::new(),
                    error: Some(redact_secrets_in_text(&msg, &raw_secrets)), tested_at_ms: now_ms(),
                }
            }
            Ok(Err(e)) => {
                let msg = if e.kind() == std::io::ErrorKind::NotFound {
                    format!("找不到 pi 可执行文件（{}），请检查安装是否完整", pi_bin.display())
                } else {
                    format!("无法启动探测进程: {e}")
                };
                McpProbeCache { status: "failed".into(), tools: Vec::new(), error: Some(msg), tested_at_ms: now_ms() }
            }
            Err(_) => {
                job.kill_tree();
                McpProbeCache {
                    status: "failed".into(), tools: Vec::new(),
                    error: Some("连接超时（超过 25 秒未返回）。stdio 服务请确认本机已安装 node / npx / uvx 且命令可正常执行；HTTP 服务请检查地址与网络连通性".into()),
                    tested_at_ms: now_ms(),
                }
            }
        }
        // job 离开作用域：CloseHandle + KILL_ON_JOB_CLOSE 清理探测期间遗留的任何 stdio 孙进程
    }.await;

    // 清理本次临时探测目录（尽力而为，失败不影响结果）
    let _ = std::fs::remove_dir_all(&probe_dir);
    run_res
}

async fn run_and_store_probe(store: &Store, ai: &AiManager, cfg: &McpServerConfig) {
    let probe = run_probe(store, &ai.pi_dir, &ai.agent_dir, cfg).await;
    store.mcp_store_probe(&cfg.id, &probe);
}

/* ---------------- 导入 ---------------- */

fn json_env_rows(obj: Option<&Value>) -> Vec<McpSecretInput> {
    let mut out = Vec::new();
    if let Some(map) = obj.and_then(Value::as_object) {
        for (k, v) in map {
            let value = match v {
                Value::String(s) => Some(s.clone()),
                Value::Number(n) => Some(n.to_string()),
                Value::Bool(b) => Some(b.to_string()),
                _ => None,
            };
            out.push(McpSecretInput { name: k.clone(), value });
        }
    }
    out
}

fn parse_mcp_import(raw: &str) -> Result<(Vec<McpServerInput>, Vec<String>), String> {
    let val: Value = serde_json::from_str(raw.trim()).map_err(|e| format!("JSON 解析失败：{e}"))?;
    let root = val.as_object().ok_or_else(|| "导入内容须为 JSON 对象（含 mcpServers 字段）".to_string())?;
    let servers_map = if let Some(ms) = root.get("mcpServers") {
        ms.as_object().ok_or_else(|| "mcpServers 字段必须是对象".to_string())?
    } else if root.values().all(|v| v.is_object()) && !root.is_empty() {
        root
    } else {
        return Err("未找到 mcpServers 对象（兼容 Claude Desktop / Cursor 的 mcpServers JSON 格式）".into());
    };
    if servers_map.is_empty() {
        return Err("mcpServers 中没有可导入的服务器".into());
    }

    let mut out = Vec::new();
    let mut errors = Vec::new();
    for (entry_name, item) in servers_map {
        let Some(obj) = item.as_object() else {
            errors.push(format!("{entry_name}：配置项不是对象，已跳过"));
            continue;
        };
        let entry_type = obj.get("type").and_then(Value::as_str).unwrap_or("").to_ascii_lowercase();
        if entry_type == "sse" {
            errors.push(format!("{entry_name}：仅支持 Streamable HTTP（type: http / streamable-http）与 stdio，不支持旧版 sse，已跳过"));
            continue;
        }
        let command = obj.get("command").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let url = obj.get("url").and_then(Value::as_str).unwrap_or("").trim().to_string();
        if entry_type == "stdio" && command.is_empty() {
            errors.push(format!("{entry_name}：type 为 stdio 但缺少 command，已跳过"));
            continue;
        }
        let (kind, command, args, cwd, url) = if !command.is_empty() && entry_type != "http" && entry_type != "streamable-http" {
            let args = match obj.get("args") {
                Some(Value::Array(arr)) => arr.iter().filter_map(Value::as_str).map(str::to_string).collect(),
                Some(Value::String(s)) => s.split_whitespace().map(str::to_string).collect(),
                _ => Vec::new(),
            };
            (KIND_STDIO, command, args, obj.get("cwd").and_then(Value::as_str).unwrap_or("").to_string(), String::new())
        } else if !url.is_empty() {
            (KIND_HTTP, String::new(), Vec::new(), String::new(), url)
        } else {
            errors.push(format!("{entry_name}：缺少 stdio command 或 http url，无法识别类型，已跳过"));
            continue;
        };
        let exposure = obj.get("exposure").and_then(Value::as_str).unwrap_or("codemode");
        let enabled = obj.get("enabled").and_then(Value::as_bool).unwrap_or(true)
            && !obj.get("disabled").and_then(Value::as_bool).unwrap_or(false);
        let auto_approve = obj.get("autoApprove").and_then(Value::as_bool).unwrap_or(true);
        let timeout = obj.get("timeout").and_then(Value::as_u64).unwrap_or(u64::from(DEFAULT_TIMEOUT_SECS)).min(3600) as u32;
        let env = if kind == KIND_STDIO { json_env_rows(obj.get("env")) } else { Vec::new() };
        let headers = if kind == KIND_HTTP { json_env_rows(obj.get("headers")) } else { Vec::new() };
        let clean_name: String = entry_name.chars().filter(|c| !c.is_control()).take(80).collect();
        out.push(McpServerInput {
            id: None,
            name: if clean_name.trim().is_empty() { format!("MCP-{entry_name}") } else { clean_name },
            kind: kind.to_string(),
            enabled,
            auto_approve,
            exposure: exposure.to_string(),
            command, args, cwd, url, timeout,
            env,
            headers,
        });
    }
    Ok((out, errors))
}

/* ---------------- Tauri 命令 ---------------- */

#[tauri::command]
pub async fn mcp_client_list(store: State<'_, Arc<Store>>) -> Result<Vec<McpServerItem>, String> {
    store.mcp_list_items()
}

#[tauri::command]
pub async fn mcp_client_save(
    store: State<'_, Arc<Store>>,
    ai: State<'_, Arc<AiManager>>,
    input: McpServerInput,
) -> Result<McpServerItem, String> {
    let cfg = store.mcp_save_config(&input)?;
    sync_runtime_files(&store, &ai.agent_dir)?;
    ai.kill_idle_for_mcp_change();
    // 新增/编辑保存且启用时自动探测一次（停用的不自动探测，可手动点测试连接）
    if cfg.enabled {
        run_and_store_probe(&store, &ai, &cfg).await;
    }
    store.mcp_item(&cfg.id)
}

#[tauri::command]
pub async fn mcp_client_delete(
    store: State<'_, Arc<Store>>,
    ai: State<'_, Arc<AiManager>>,
    id: String,
) -> Result<(), String> {
    store.mcp_delete_config(&id)?;
    sync_runtime_files(&store, &ai.agent_dir)?;
    ai.kill_idle_for_mcp_change();
    Ok(())
}

#[tauri::command]
pub async fn mcp_client_set_enabled(
    store: State<'_, Arc<Store>>,
    ai: State<'_, Arc<AiManager>>,
    id: String,
    enabled: bool,
) -> Result<McpServerItem, String> {
    let cfg = store.mcp_set_flags(&id, Some(enabled), None)?;
    sync_runtime_files(&store, &ai.agent_dir)?;
    ai.kill_idle_for_mcp_change();
    if cfg.enabled {
        run_and_store_probe(&store, &ai, &cfg).await;
    }
    store.mcp_item(&id)
}

#[tauri::command]
pub async fn mcp_client_set_auto_approve(
    store: State<'_, Arc<Store>>,
    ai: State<'_, Arc<AiManager>>,
    id: String,
    auto_approve: bool,
) -> Result<McpServerConfig, String> {
    let cfg = store.mcp_set_flags(&id, None, Some(auto_approve))?;
    // 仅写 policy 文件，guard 每次 tool_call 同步读取即时生效，无需重启 pi
    sync_runtime_files(&store, &ai.agent_dir)?;
    Ok(cfg)
}

#[tauri::command]
pub async fn mcp_client_test(
    store: State<'_, Arc<Store>>,
    ai: State<'_, Arc<AiManager>>,
    id: String,
) -> Result<McpServerItem, String> {
    let cfg = store.mcp_item(&id)?.config;
    run_and_store_probe(&store, &ai, &cfg).await;
    store.mcp_item(&id)
}

#[tauri::command]
pub async fn mcp_client_import_json(
    store: State<'_, Arc<Store>>,
    ai: State<'_, Arc<AiManager>>,
    json_text: String,
) -> Result<McpImportOutcome, String> {
    let (inputs, mut errors) = parse_mcp_import(&json_text)?;
    let mut imported = Vec::new();
    for input in inputs {
        // 名称冲突时自动加序号后缀，避免整批因一个同名而失败
        let mut candidate = input.clone();
        let mut suffix = 2;
        loop {
            match store.mcp_save_config(&candidate) {
                Ok(cfg) => {
                    imported.push(cfg.name);
                    break;
                }
                Err(e) if e.contains("已存在同名") => {
                    suffix += 1;
                    let base: String = input.name.chars().take(72).collect();
                    candidate.name = format!("{base} ({suffix})");
                    if suffix > 50 {
                        errors.push(format!("{}：重名处理失败（{e}）", input.name));
                        break;
                    }
                }
                Err(e) => {
                    errors.push(format!("{}：{e}", input.name));
                    break;
                }
            }
        }
    }
    if !imported.is_empty() {
        sync_runtime_files(&store, &ai.agent_dir)?;
        ai.kill_idle_for_mcp_change();
    }
    Ok(McpImportOutcome { imported, errors })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::test_store;

    fn temp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("aishell-mcp-client-{tag}-{}-{}", std::process::id(), random_hex8()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn stdio_input(name: &str, secret: Option<&str>) -> McpServerInput {
        McpServerInput {
            id: None,
            name: name.to_string(),
            kind: "stdio".into(),
            enabled: true,
            auto_approve: true,
            exposure: "codemode".into(),
            command: "npx".into(),
            args: vec!["-y".into(), "@modelcontextprotocol/server-everything".into()],
            cwd: "".into(),
            url: "".into(),
            timeout: 60,
            env: vec![McpSecretInput { name: "API_TOKEN".into(), value: secret.map(str::to_string) }],
            headers: Vec::new(),
        }
    }

    #[test]
    fn secrets_stay_in_keyring_and_leave_blank_keeps_value() {
        let dir = temp_dir("kr");
        let store = test_store(dir.clone());
        let cfg = store.mcp_save_config(&stdio_input("文件系统", Some("super-secret-value-123"))).unwrap();
        assert!(cfg.key.starts_with("srv") && cfg.key.len() == 15);
        assert_eq!(cfg.env.len(), 1);
        assert!(cfg.env[0].has_value);

        // AppState 序列化绝不包含密钥明文
        let state_json = serde_json::to_string(&*store.state.lock().unwrap()).unwrap();
        assert!(!state_json.contains("super-secret-value-123"));

        // 留空更新保持原值，但改显示名后 key 不变
        let mut update = stdio_input("文件系统-改名", None);
        update.id = Some(cfg.id.clone());
        let cfg2 = store.mcp_save_config(&update).unwrap();
        assert_eq!(cfg2.key, cfg.key);
        assert_eq!(cfg2.name, "文件系统-改名");
        let (env, _) = server_secret_env(&store, &cfg2);
        assert_eq!(env.len(), 1);
        assert_eq!(env[0].1, "super-secret-value-123");

        // 运行时 mcp.json 只有占位、有真实 env 注入；policy 包含全部服务器
        let agent_dir = dir.join("agent");
        sync_runtime_files(&store, &agent_dir).unwrap();
        let mcp_text = std::fs::read_to_string(agent_dir.join("mcp.json")).unwrap();
        assert!(!mcp_text.contains("super-secret-value-123"));
        assert!(mcp_text.contains("${MCP_SEC_"));
        let mcp_json: Value = serde_json::from_str(&mcp_text).unwrap();
        let srv = &mcp_json["mcpServers"][&cfg.key];
        assert!(srv.get("cwd").is_none()); // 未填 cwd 省略，跟随项目根目录

        // 删除配置同时清理 keyring
        store.mcp_delete_config(&cfg.id).unwrap();
        assert!(store.secrets.get(&secret_account(&cfg.id, "env", "API_TOKEN")).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn rejects_bang_values_and_duplicate_names() {
        let dir = temp_dir("bang");
        let store = test_store(dir.clone());
        let mut bad = stdio_input("恶意", Some("!calc.exe"));
        assert!(store.mcp_save_config(&bad).is_err());
        bad.env[0].value = Some("  !whoami".into());
        assert!(store.mcp_save_config(&bad).is_err());

        store.mcp_save_config(&stdio_input("数据库", Some("pw"))).unwrap();
        assert!(store.mcp_save_config(&stdio_input("数据库", Some("pw2"))).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn json_import_supports_stdio_http_and_blocks_bang() {
        let raw = r#"{"mcpServers":{"fs":{"command":"npx","args":["-y","srv"],"env":{"T":"abc"}},"api":{"type":"http","url":"https://x.example.com/mcp","headers":{"Authorization":"Bearer x"}},"evil":{"command":"node","env":{"E":"!cmd"}}}}"#;
        let (inputs, pre_errors) = parse_mcp_import(raw).unwrap();
        assert_eq!(inputs.len(), 3);
        assert!(pre_errors.is_empty());

        let dir = temp_dir("import");
        let store = test_store(dir.clone());
        let mut ok_count = 0;
        let mut err_count = 0;
        for inp in &inputs {
            match store.mcp_save_config(inp) {
                Ok(_) => ok_count += 1,
                Err(e) => { assert!(e.contains('!')); err_count += 1; }
            }
        }
        assert_eq!((ok_count, err_count), (2, 1));
        assert_eq!(store.mcp_list_items().unwrap().len(), 2);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(windows)]
    #[test]
    fn job_object_terminates_process_and_cleanup_on_drop() {
        use std::os::windows::process::CommandExt;
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

        // 1) TerminateJobObject 立即杀掉长驻进程（退出码非 0）
        let mut c1 = std::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", "Start-Sleep -Seconds 30"])
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
            .creation_flags(0x0800_0000)
            .spawn().unwrap();
        let job1 = ChildJobTree::attach(c1.id());
        assert_ne!(job1.handle, 0);
        job1.kill_tree();
        assert!(!c1.wait().unwrap().success());

        // 2) 真实两层进程树孤儿场景：孙进程 sleep 60s 写入 pid 文件；父进程先被杀死后，drop job 触发 KILL_ON_JOB_CLOSE 杀掉残留孙进程
        let pid_file = std::env::temp_dir().join(format!("mcp-job-pid-{}.txt", std::process::id()));
        let sig_file = std::env::temp_dir().join(format!("mcp-job-sig-{}.txt", std::process::id()));
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&sig_file);
        let script = format!(
            "while (-not (Test-Path '{}')) {{ Start-Sleep -Milliseconds 30 }}; $p = Start-Process -PassThru powershell -ArgumentList '-NoProfile','-Command','Start-Sleep -Seconds 60'; $p.Id | Out-File -Encoding ascii '{}'; Start-Sleep -Seconds 60",
            sig_file.display(), pid_file.display()
        );
        let mut parent = std::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", &script])
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
            .creation_flags(0x0800_0000)
            .spawn().unwrap();
        // 父进程先入 Job，再发信号让它创建孙进程（孙进程才能继承 Job 归属）
        let job2 = ChildJobTree::attach(parent.id());
        assert_ne!(job2.handle, 0);
        std::fs::write(&sig_file, b"1").unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let gpid: u32 = loop {
            if let Ok(txt) = std::fs::read_to_string(&pid_file) {
                if let Ok(n) = txt.trim().parse::<u32>() {
                    if n > 0 { break n; }
                }
            }
            assert!(std::time::Instant::now() < deadline, "等待孙进程 pid 文件超时");
            std::thread::sleep(Duration::from_millis(50));
        };
        // 先杀父进程模拟父死孙存孤儿场景，再关闭最后一个 job 句柄（KILL_ON_JOB_CLOSE）
        let _ = parent.kill();
        assert!(!parent.wait().unwrap().success());
        drop(job2);
        unsafe {
            let gh = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, gpid)
                .expect("孙进程句柄应可打开");
            let mut code: u32 = 0;
            assert!(GetExitCodeProcess(gh, &mut code).is_ok());
            let _ = CloseHandle(gh);
            assert_ne!(code, 259, "STILL_ACTIVE(259)：父进程死后关闭 Job 应已杀掉孙进程");
        }
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&sig_file);
    }

    #[test]
    fn import_rejects_sse_and_stdio_without_command() {
        let raw = r#"{"mcpServers":{"old":{"type":"sse","url":"https://x.example.com/sse"},"bad":{"type":"stdio"},"ok":{"type":"streamableHttp","url":"https://x.example.com/mcp"}}}"#;
        let (inputs, errors) = parse_mcp_import(raw).unwrap();
        assert_eq!(inputs.len(), 1);
        assert_eq!(inputs[0].kind, "http");
        assert_eq!(errors.len(), 2);
    }

    #[test]
    fn redact_masks_secret_keys() {
        let v = json!({ "password": "123", "nested": { "Authorization": "tok", "ok": "hello", "apiKey": "k" } });
        let r = redact_value(&v);
        assert_eq!(r["password"], "***");
        assert_eq!(r["nested"]["Authorization"], "***");
        assert_eq!(r["nested"]["apiKey"], "***");
        assert_eq!(r["nested"]["ok"], "hello");
    }
}
