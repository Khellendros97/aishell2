//! 第三方网站托管导入后端（aishell:// 深链 → 票据兑换 → 确认预览 → 幂等落盘 + Skill 安装）。
//! 对照冻结契约 .task-prompts/backend-import.md（v1.4），接口命令与事件名/字段名均不得擅改。
//! 安全约束：
//! - ticket 仅保存在内存 `ManagedImportManager.links`（≤15 分钟，上限 32），永不写盘、永不进前端 payload、永不打印日志；
//! - 密码只经 `Store::upsert_server` 写入 keyring（MemorySecrets 仅限测试），永不进 aishell.json 或返回前端；
//! - redeem 与 Skill 下载均 15s 超时 + 禁止重定向，Skill downloadUrl 强制与来源站点同源防 SSRF。

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

use crate::store::{AuthType, Project, Server, Store};

const LINK_TTL: Duration = Duration::from_secs(15 * 60);
const MAX_LINKS: usize = 32;
const PREPARED_TTL: Duration = Duration::from_secs(30 * 60);
const MAX_PREPARED: usize = 8;
const HTTP_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_MANIFEST_BYTES: usize = 10 * 1024 * 1024;
const MAX_MD_BYTES: u64 = 10 * 1024 * 1024;
const MAX_ZIP_BYTES: usize = 50 * 1024 * 1024;
const MAX_ZIP_BYTES_U64: u64 = 50 * 1024 * 1024;
const MAX_UNPACK_BYTES: u64 = 100 * 1024 * 1024;
const MAX_ZIP_ENTRIES: usize = 2000;
const MAX_TICKET_CHARS: usize = 512;
const EXPIRED_LINK_MSG: &str = "链接已过期或已处理，请回到来源网站重新点击「在 AIShell 中管理」";
const EXPIRED_SESSION_MSG: &str = "导入会话已过期，请回到来源网站重新点击按钮发起导入";

static ID_COUNTER: AtomicU64 = AtomicU64::new(1);

// ========================= 对外契约类型 =========================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedImportIncoming {
    pub nonce: String,
    pub origin: String,
    pub is_http: bool,
    pub trusted: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FirstRunStatus {
    pub workspace_configured: bool,
    pub has_llm_api_key: bool,
    pub needs_wizard: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewServer {
    pub external_id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_type: String,
    pub is_bastion: bool,
    pub bastion_external_id: Option<String>,
    pub tags: Vec<String>,
    pub status: String,
    pub has_saved_password: bool,
    pub bastion_name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewSkill {
    pub external_id: String,
    pub name: String,
    pub version: Option<String>,
    pub kind: String,
    pub scope: Vec<String>,
    pub status: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedImportPreview {
    pub session_id: String,
    pub origin: String,
    pub is_http: bool,
    pub external_project_id: String,
    pub project_name: String,
    pub description: Option<String>,
    pub existing_project_id: Option<String>,
    pub servers: Vec<PreviewServer>,
    pub skills: Vec<PreviewSkill>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyServerChoice {
    pub external_id: String,
    #[serde(default)]
    pub include: bool,
    #[serde(default)]
    pub restore: bool,
    pub name: String,
    pub host: String,
    pub username: String,
    pub port: u16,
    pub auth_type: String,
    #[serde(default)]
    pub key_path: String,
    #[serde(default)]
    pub password: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplySkillChoice {
    pub external_id: String,
    #[serde(default)]
    pub selected: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyImportRequest {
    pub session_id: String,
    pub project_name: String,
    pub servers: Vec<ApplyServerChoice>,
    #[serde(default)]
    pub skills: Vec<ApplySkillChoice>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyImportResult {
    pub project_id: String,
    pub project_name: String,
    pub imported_servers: usize,
    pub updated_servers: usize,
    pub skipped_servers: Vec<String>,
    pub imported_skills: Vec<String>,
    pub skipped_skills: Vec<String>,
}

// ========================= Manifest 与内部状态 =========================

#[derive(Debug, Clone)]
pub(crate) struct Manifest {
    pub external_project_id: String,
    pub project_name: String,
    pub description: Option<String>,
    pub servers: Vec<ManifestServer>,
    pub skills: Vec<ManifestSkill>,
}

#[derive(Debug, Clone)]
pub(crate) struct ManifestServer {
    pub external_id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_type: String,
    pub is_bastion: bool,
    pub bastion_external_id: Option<String>,
    pub tags: Vec<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct ManifestSkill {
    pub external_id: String,
    pub name: String,
    pub version: Option<String>,
    pub kind: String,
    pub content: Option<String>,
    pub download_url: Option<String>,
    pub sha256: Option<String>,
    pub scope: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawManifest {
    external_project_id: String,
    project_name: String,
    #[serde(default)]
    description: Option<String>,
    servers: Vec<RawServer>,
    #[serde(default)]
    skills: Vec<RawSkill>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawServer {
    external_id: String,
    #[serde(default)]
    name: Option<String>,
    host: String,
    #[serde(default)]
    port: Option<i64>,
    username: String,
    auth_type: String,
    #[serde(default)]
    is_bastion: bool,
    #[serde(default)]
    bastion_external_id: Option<String>,
    #[serde(default)]
    tags: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSkill {
    external_id: String,
    name: String,
    #[serde(default)]
    version: Option<String>,
    kind: String,
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    download_url: Option<String>,
    #[serde(default)]
    sha256: Option<String>,
    #[serde(default)]
    scope: Option<Vec<String>>,
}

pub(crate) struct PendingLink {
    pub nonce: String,
    pub origin: String,
    pub is_http: bool,
    pub ticket: String,
    pub created_at: Instant,
}

pub(crate) struct PreparedImport {
    pub created_at: Instant,
    pub origin: String,
    pub is_http: bool,
    pub manifest: Manifest,
}

#[derive(Default)]
pub struct ManagedImportManager {
    links: Mutex<HashMap<String, PendingLink>>,
    inbox: Mutex<VecDeque<ManagedImportIncoming>>,
    prepared: Mutex<HashMap<String, PreparedImport>>,
}

fn prune_links(links: &mut HashMap<String, PendingLink>, now: Instant) {
    links.retain(|k, link| &link.nonce == k && now.saturating_duration_since(link.created_at) <= LINK_TTL);
    while links.len() > MAX_LINKS {
        let oldest = links
            .iter()
            .min_by_key(|(_, v)| v.created_at)
            .map(|(k, _)| k.clone());
        match oldest {
            Some(k) => { links.remove(&k); }
            None => break,
        }
    }
}

// ========================= 侧车与信任文件 =========================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SidecarFile {
    #[serde(default = "default_sidecar_version")]
    pub version: u32,
    pub origin: String,
    pub external_project_id: String,
    #[serde(default)]
    pub last_import_at: String,
    #[serde(default)]
    pub servers: BTreeMap<String, SidecarServer>,
    #[serde(default)]
    pub skills: BTreeMap<String, SidecarSkill>,
}

fn default_sidecar_version() -> u32 { 1 }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SidecarServer {
    pub local_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SidecarSkill {
    pub name: String,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub dir_sha256: String,
}

fn sidecar_path(project_path: &Path) -> PathBuf {
    project_path.join(".aishell").join("managed-import.json")
}

fn read_sidecar(project_path: &Path) -> Option<SidecarFile> {
    let text = fs::read_to_string(sidecar_path(project_path)).ok()?;
    serde_json::from_str(&text).ok()
}

fn new_sidecar(origin: &str, external_project_id: &str) -> SidecarFile {
    SidecarFile {
        version: 1,
        origin: origin.to_string(),
        external_project_id: external_project_id.to_string(),
        last_import_at: iso8601_now(),
        servers: BTreeMap::new(),
        skills: BTreeMap::new(),
    }
}

fn write_sidecar(project_path: &Path, sidecar: &SidecarFile) -> Result<(), String> {
    fs::create_dir_all(project_path.join(".aishell"))
        .map_err(|e| format!("创建 .aishell 目录失败：{e}"))?;
    let bytes = serde_json::to_vec_pretty(sidecar)
        .map_err(|e| format!("序列化导入侧车失败：{e}"))?;
    atomic_write(&sidecar_path(project_path), &bytes)
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败（{}）：{e}", parent.display()))?;
    }
    let mut tmp_os = path.as_os_str().to_os_string();
    tmp_os.push(".tmp");
    let tmp = PathBuf::from(tmp_os);
    fs::write(&tmp, bytes).map_err(|e| format!("写入临时文件失败（{}）：{e}", tmp.display()))?;
    if let Err(first_err) = fs::rename(&tmp, path) {
        // Windows 上目标文件存在且被占用时先删再 rename 兜底（store.rs 常规 rename 已覆盖常规场景）。
        if path.exists() {
            let _ = fs::remove_file(path);
            fs::rename(&tmp, path).map_err(|e| format!("原子替换文件失败（{}）：{e}（初次错误 {first_err}）", path.display()))?;
        } else {
            let _ = fs::remove_file(&tmp);
            return Err(format!("原子重命名失败（{}）：{first_err}", path.display()));
        }
    }
    Ok(())
}

fn trust_file_path(config_dir: &Path) -> PathBuf {
    config_dir.join("managed-import-trust.json")
}

pub(crate) fn read_trust(config_dir: &Path) -> Vec<String> {
    let raw = fs::read_to_string(trust_file_path(config_dir)).ok();
    let list = raw
        .and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
        .unwrap_or_default();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in list {
        let t = item.trim().to_string();
        if !t.is_empty() && seen.insert(t.clone()) {
            out.push(t);
        }
    }
    out
}

pub(crate) fn add_trust(config_dir: &Path, origin: &str) -> Result<Vec<String>, String> {
    let normalized = normalize_origin(origin)?;
    let mut list = read_trust(config_dir);
    if !list.iter().any(|o| o == &normalized) {
        list.push(normalized);
    }
    let bytes = serde_json::to_vec_pretty(&list)
        .map_err(|e| format!("序列化信任来源失败：{e}"))?;
    atomic_write(&trust_file_path(config_dir), &bytes)?;
    Ok(list)
}

fn is_trusted(config_dir: &Path, origin: &str) -> bool {
    read_trust(config_dir).iter().any(|o| o == origin)
}

// ========================= 深链与 origin 规范化 =========================

/// 判断 argv 参数是否为 aishell:// 深链（scheme 判断大小写不敏感，不做非 ASCII 切片 panic 风险）。
pub fn is_deep_link_url(s: &str) -> bool {
    s.get(..10).map(|h| h.eq_ignore_ascii_case("aishell://")).unwrap_or(false)
}

pub(crate) fn normalize_origin(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("origin 不能为空".to_string());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("origin 不能包含控制字符".to_string());
    }
    let url = reqwest::Url::parse(trimmed).map_err(|e| format!("origin 不是合法的 URL：{e}"))?;
    match url.scheme() {
        "http" | "https" => {}
        other => return Err(format!("origin 协议必须是 http 或 https（当前为 {other}）")),
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("origin 禁止包含用户名或密码（userinfo）".to_string());
    }
    let host = url
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| "origin 必须包含域名或 IP 地址（host）".to_string())?
        .to_string();
    if url.query().is_some() {
        return Err("origin 不能包含 query 查询参数".to_string());
    }
    if url.fragment().is_some() {
        return Err("origin 不能包含 fragment（# 锚点）".to_string());
    }
    let path = url.path();
    if !path.is_empty() && path != "/" {
        return Err("origin 必须是站点根地址（仅协议+域名+端口）".to_string());
    }
    let port_part = match url.port() {
        Some(p) => format!(":{p}"),
        None => String::new(),
    };
    Ok(format!("{}://{}{}", url.scheme(), host, port_part))
}

pub(crate) fn parse_deep_link(raw_url: &str) -> Result<(String, bool, String), String> {
    if raw_url.chars().any(char::is_control) {
        return Err("深链地址包含非法控制字符".to_string());
    }
    let url = reqwest::Url::parse(raw_url.trim())
        .map_err(|_| "深链地址不是合法的 URL".to_string())?;
    if !url.scheme().eq_ignore_ascii_case("aishell") {
        return Err(format!("不支持的深链协议：{}（仅支持 aishell://）", url.scheme()));
    }
    let pairs: Vec<(String, String)> = url.query_pairs().into_owned().collect();
    let query_map: HashMap<&str, &str> = pairs
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    let path_trimmed = url.path().trim_end_matches('/');
    let query_path_ok = query_map
        .get("path")
        .map(|p| p.trim_end_matches('/') == "/import" || p.trim_end_matches('/') == "import")
        .unwrap_or(false);
    let route_ok = (host == "import" && path_trimmed.is_empty())
        || path_trimmed == "/import"
        || (host.is_empty() && path_trimmed == "import")
        || query_path_ok;
    if !route_ok {
        return Err("深链路径无效：仅支持 aishell://import（或 path=/import）".to_string());
    }
    let origin_raw = query_map.get("origin").copied().unwrap_or("").trim();
    if origin_raw.is_empty() {
        return Err("深链缺少 origin 参数".to_string());
    }
    let origin = normalize_origin(origin_raw)?;
    let is_http = origin.starts_with("http://");
    let ticket = query_map.get("ticket").copied().unwrap_or("");
    if ticket.trim().is_empty() {
        return Err("深链缺少有效的 ticket 票据参数".to_string());
    }
    if ticket.chars().count() > MAX_TICKET_CHARS {
        return Err(format!("ticket 票据长度超限（上限 {MAX_TICKET_CHARS} 字符）"));
    }
    if ticket.chars().any(char::is_control) {
        return Err("ticket 票据包含非法控制字符".to_string());
    }
    Ok((origin, is_http, ticket.to_string()))
}

pub fn focus_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn emit_to_main<R: Runtime, S: Serialize + Clone>(app: &AppHandle<R>, event: &str, payload: S) {
    if app.get_webview_window("main").is_some() {
        if let Err(e) = app.emit_to("main", event, payload) {
            eprintln!("发送托管导入事件 {event} 到主窗口失败：{e}");
        }
    } else if let Err(e) = app.emit(event, payload) {
        eprintln!("广播托管导入事件 {event} 失败：{e}");
    }
}

/// 深链入口：解析成功缓存票据并入队 inbox，失败只发错误事件与日志（绝不把 ticket 写日志）。
pub fn handle_deep_link<R: Runtime>(app: &AppHandle<R>, raw_url: &str) {
    focus_main_window(app);
    let (origin, is_http, ticket) = match parse_deep_link(raw_url) {
        Ok(v) => v,
        Err(msg) => {
            eprintln!("托管导入深链解析失败：{msg}");
            emit_to_main(app, "managed-import:incoming-error", msg);
            return;
        }
    };
    let Some(manager) = app.try_state::<ManagedImportManager>() else {
        eprintln!("托管导入管理器尚未就绪，忽略本次深链");
        emit_to_main(app, "managed-import:incoming-error", "托管导入尚未初始化完成，请稍后重试".to_string());
        return;
    };
    let trusted = app
        .try_state::<std::sync::Arc<Store>>()
        .map(|store| is_trusted(store.config_dir(), &origin))
        .unwrap_or(false);
    let nonce = new_nonce();
    let now = Instant::now();
    let incoming = ManagedImportIncoming {
        nonce: nonce.clone(),
        origin: origin.clone(),
        is_http,
        trusted,
    };
    {
        let mut links = match manager.links.lock() {
            Ok(l) => l,
            Err(_) => {
                eprintln!("托管导入 links 锁已损坏");
                return;
            }
        };
        prune_links(&mut links, now);
        while links.len() >= MAX_LINKS {
            let oldest = links.iter().min_by_key(|(_, v)| v.created_at).map(|(k, _)| k.clone());
            match oldest {
                Some(k) => { links.remove(&k); }
                None => break,
            }
        }
        links.insert(
            nonce,
            PendingLink {
                nonce: incoming.nonce.clone(),
                origin,
                is_http,
                ticket,
                created_at: now,
            },
        );
        if let Ok(mut inbox) = manager.inbox.lock() {
            inbox.retain(|item| links.contains_key(&item.nonce));
            inbox.push_back(incoming.clone());
        }
    }
    emit_to_main(app, "managed-import:incoming", incoming);
}

// ========================= 清单校验纯函数 =========================

/// Skill 名称规则：^[a-z0-9]+(?:-[a-z0-9]+)*$ 且长度 <=64（手写校验不依赖正则）。
pub(crate) fn valid_skill_name(name: &str) -> bool {
    if name.is_empty() || name.len() > 64 {
        return false;
    }
    let mut prev_hyphen = true;
    for ch in name.chars() {
        if ch == '-' {
            if prev_hyphen {
                return false;
            }
            prev_hyphen = true;
        } else if ch.is_ascii_lowercase() || ch.is_ascii_digit() {
            prev_hyphen = false;
        } else {
            return false;
        }
    }
    !prev_hyphen
}

fn valid_scope_item(item: &str) -> bool {
    if item == "local" || item == "all" {
        return true;
    }
    if let Some(rest) = item.strip_prefix("remote:") {
        return !rest.trim().is_empty();
    }
    false
}

fn effective_scope(scope: &Option<Vec<String>>) -> Vec<String> {
    match scope {
        Some(list) if !list.is_empty() => list.clone(),
        _ => vec!["all".to_string()],
    }
}

pub(crate) fn sanitize_project_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("项目名称不能为空".to_string());
    }
    if trimmed.chars().count() > 100 {
        return Err("项目名称过长（最多 100 个字符）".to_string());
    }
    // 去除路径分隔符、.. 以及 Windows 非法文件名字符与控制字符，防止目录穿越或创建失败。
    let mut cleaned = trimmed.replace("..", "");
    cleaned.retain(|c| !matches!(c, '/' | '\\' | ':' | '<' | '>' | '"' | '|' | '?' | '*') && !c.is_control());
    let cleaned = cleaned.trim().trim_end_matches('.').trim().to_string();
    if cleaned.is_empty() {
        return Err("项目名称不能为空（不能仅包含路径分隔符或特殊字符）".to_string());
    }
    if cleaned.chars().count() > 100 {
        return Err("项目名称过长（最多 100 个字符）".to_string());
    }
    Ok(cleaned)
}

fn parse_auth_type_str(raw: &str, label: &str) -> Result<(&'static str, AuthType), String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "password" => Ok(("password", AuthType::Password)),
        "key" => Ok(("key", AuthType::Key)),
        "publickey" => Ok(("publickey", AuthType::PublicKey)),
        _ => Err(format!("服务器「{label}」不支持的认证方式：{}（仅支持 password/key/publickey）", raw)),
    }
}

pub(crate) fn parse_and_validate_manifest(bytes: &[u8], origin: &str) -> Result<Manifest, String> {
    normalize_origin(origin)?;
    let raw: RawManifest = serde_json::from_slice(bytes)
        .map_err(|e| format!("导入清单 JSON 解析失败或缺少必填字段（如 servers）：{e}"))?;
    let external_project_id = raw.external_project_id.trim().to_string();
    if external_project_id.is_empty() {
        return Err("externalProjectId 不能为空".to_string());
    }
    if external_project_id.chars().count() > 128 {
        return Err("externalProjectId 长度不能超过 128 个字符".to_string());
    }
    let project_name = sanitize_project_name(&raw.project_name)?;

    let mut servers = Vec::with_capacity(raw.servers.len());
    let mut seen_ext = HashSet::new();
    for s in raw.servers {
        let external_id = s.external_id.trim().to_string();
        if external_id.is_empty() {
            return Err("服务器 externalId 不能为空".to_string());
        }
        if !seen_ext.insert(external_id.clone()) {
            return Err(format!("服务器 externalId 重复：{external_id}"));
        }
        let host = s.host.trim().to_string();
        let label = s.name.as_deref().map(str::trim).filter(|n| !n.is_empty()).unwrap_or(&external_id).to_string();
        if host.is_empty() {
            return Err(format!("服务器「{label}」host 不能为空"));
        }
        let port = s.port.unwrap_or(22);
        if !(1..=65535).contains(&port) {
            return Err(format!("服务器「{label}」端口非法：{port}（须在 1..=65535 之间）"));
        }
        let (auth_norm, _) = parse_auth_type_str(&s.auth_type, &label)?;
        let name = s.name.map(|n| n.trim().to_string()).filter(|n| !n.is_empty()).unwrap_or_else(|| host.clone());
        let bastion_external_id = s.bastion_external_id.map(|b| b.trim().to_string()).filter(|b| !b.is_empty());
        let tags = crate::store::normalize_tags(&s.tags.unwrap_or_default());
        servers.push(ManifestServer {
            external_id,
            name,
            host,
            port: port as u16,
            username: s.username.trim().to_string(),
            auth_type: auth_norm.to_string(),
            is_bastion: s.is_bastion,
            bastion_external_id,
            tags,
        });
    }

    let by_ext: HashMap<&str, &ManifestServer> = servers.iter().map(|s| (s.external_id.as_str(), s)).collect();
    for s in &servers {
        if s.is_bastion && s.bastion_external_id.is_some() {
            return Err(format!("堡垒机引用无效：堡垒机「{}」自身不能关联其它堡垒机", s.name));
        }
        if let Some(b_ext) = &s.bastion_external_id {
            let target = by_ext.get(b_ext.as_str()).copied();
            match target {
                None => return Err(format!("堡垒机引用无效：服务器「{}」引用的堡垒机 {} 不在导入清单中", s.name, b_ext)),
                Some(t) if !t.is_bastion => {
                    return Err(format!("堡垒机引用无效：服务器「{}」引用的目标 {} 不是堡垒机", s.name, t.name));
                }
                _ => {}
            }
        }
    }

    let mut skills = Vec::with_capacity(raw.skills.len());
    let mut seen_skill_ext = HashSet::new();
    let mut seen_skill_name = HashSet::new();
    for sk in raw.skills {
        let external_id = sk.external_id.trim().to_string();
        if external_id.is_empty() {
            return Err("Skill externalId 不能为空".to_string());
        }
        if !seen_skill_ext.insert(external_id.clone()) {
            return Err(format!("Skill externalId 重复：{external_id}"));
        }
        if !valid_skill_name(&sk.name) {
            return Err(format!("Skill「{external_id}」名称非法：{}（须匹配 ^[a-z0-9]+(?:-[a-z0-9]+)*$ 且长度 ≤64）", sk.name));
        }
        if !seen_skill_name.insert(sk.name.clone()) {
            return Err(format!("Skill 名称重复：{}", sk.name));
        }
        let kind = sk.kind.trim().to_ascii_lowercase();
        if kind != "markdown" && kind != "zip" {
            return Err(format!("Skill「{}」kind 非法：{}（仅支持 markdown/zip）", sk.name, sk.kind));
        }
        if let Some(scope) = &sk.scope {
            for item in scope {
                if !valid_scope_item(item.trim()) {
                    return Err(format!("Skill「{}」scope 值非法：{item}（支持 local/all/remote:<标识>）", sk.name));
                }
            }
        }
        skills.push(ManifestSkill {
            external_id,
            name: sk.name,
            version: sk.version.map(|v| v.trim().to_string()).filter(|v| !v.is_empty()),
            kind,
            content: sk.content,
            download_url: sk.download_url,
            sha256: sk.sha256,
            scope: sk.scope.map(|list| list.into_iter().map(|s| s.trim().to_string()).collect()),
        });
    }

    Ok(Manifest {
        external_project_id,
        project_name,
        description: raw.description.map(|d| d.trim().to_string()).filter(|d| !d.is_empty()),
        servers,
        skills,
    })
}

// ========================= 目录哈希与项目匹配 =========================

pub(crate) fn dir_sha256(dir: &Path) -> Option<String> {
    if !dir.is_dir() {
        return None;
    }
    let mut files: Vec<(String, PathBuf)> = Vec::new();
    fn collect(dir: &Path, prefix: &str, out: &mut Vec<(String, PathBuf)>) -> Option<()> {
        let mut entries: Vec<_> = fs::read_dir(dir).ok()?.filter_map(|e| e.ok()).collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let ft = entry.file_type().ok()?;
            if ft.is_symlink() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            let rel = if prefix.is_empty() { name } else { format!("{prefix}/{name}") };
            let path = entry.path();
            if ft.is_dir() {
                collect(&path, &rel, out)?;
            } else if ft.is_file() {
                out.push((rel, path));
            }
        }
        Some(())
    }
    collect(dir, "", &mut files)?;
    files.sort_by(|a, b| a.0.cmp(&b.0));
    let mut hasher = Sha256::new();
    for (rel, full) in files {
        let content = fs::read(&full).ok()?;
        hasher.update(rel.as_bytes());
        hasher.update([0u8]);
        hasher.update(Sha256::digest(&content));
    }
    Some(hex::encode(hasher.finalize()))
}

pub(crate) fn find_existing_project(
    store: &Store,
    origin: &str,
    external_project_id: &str,
    project_name: &str,
) -> Option<Project> {
    let projects = store.projects_all();
    for p in &projects {
        let Some(path) = p.path.as_deref().filter(|s| !s.trim().is_empty()) else { continue; };
        let sc_path = sidecar_path(Path::new(path));
        if !sc_path.is_file() {
            continue;
        }
        if let Some(sc) = read_sidecar(Path::new(path)) {
            if sc.origin == origin && sc.external_project_id == external_project_id {
                return Some(p.clone());
            }
        }
    }
    for p in &projects {
        if p.name != project_name {
            continue;
        }
        let sidecar_exists = p.path.as_deref().filter(|s| !s.trim().is_empty())
            .map(|path| sidecar_path(Path::new(path)).exists())
            .unwrap_or(false);
        if !sidecar_exists {
            return Some(p.clone());
        }
        if let Some(path) = p.path.as_deref() {
            if let Some(sc) = read_sidecar(Path::new(path)) {
                if sc.origin == origin {
                    return Some(p.clone());
                }
            }
        }
    }
    None
}

fn server_has_saved_password(store: &Store, server: &Server) -> bool {
    server
        .credential_id
        .as_deref()
        .and_then(|cid| store.read_secret(&format!("credential:{cid}")).ok())
        .map(|pw| !pw.is_empty())
        .unwrap_or(false)
}

fn build_preview(
    store: &Store,
    session_id: &str,
    origin: &str,
    is_http: bool,
    manifest: &Manifest,
    existing_project: Option<&Project>,
) -> ManagedImportPreview {
    let sidecar = existing_project
        .and_then(|p| p.path.as_deref())
        .filter(|s| !s.trim().is_empty())
        .and_then(|p| read_sidecar(Path::new(p)));
    let all_servers = store.servers_all();

    let mut servers = Vec::with_capacity(manifest.servers.len());
    for ms in &manifest.servers {
        let (status, has_saved_password) = match sidecar.as_ref().and_then(|s| s.servers.get(&ms.external_id)) {
            Some(se) => {
                match all_servers.iter().find(|sv| sv.id == se.local_id) {
                    Some(local) => ("update", server_has_saved_password(store, local)),
                    None => ("deleted_local", false),
                }
            }
            None => ("new", false),
        };
        let bastion_name = ms.bastion_external_id.as_deref().and_then(|b_ext| {
            manifest.servers.iter().find(|m| m.external_id == b_ext).map(|m| m.name.clone()).or_else(|| {
                let local_id = sidecar.as_ref().and_then(|s| s.servers.get(b_ext)).map(|se| se.local_id.as_str())?;
                all_servers.iter().find(|sv| sv.id == local_id).map(|sv| sv.name.clone())
            })
        });
        servers.push(PreviewServer {
            external_id: ms.external_id.clone(),
            name: ms.name.clone(),
            host: ms.host.clone(),
            port: ms.port,
            username: ms.username.clone(),
            auth_type: ms.auth_type.clone(),
            is_bastion: ms.is_bastion,
            bastion_external_id: ms.bastion_external_id.clone(),
            tags: ms.tags.clone(),
            status: status.to_string(),
            has_saved_password,
            bastion_name,
        });
    }

    // 预览只读计算 skills root，不创建任何目录。
    let preview_skills_root: Option<PathBuf> = existing_project
        .and_then(|p| p.path.as_deref())
        .filter(|s| !s.trim().is_empty())
        .map(|p| Path::new(p).join(".aishell").join("skills"))
        .or_else(|| {
            store.settings().workspace_dir.filter(|ws| !ws.trim().is_empty()).map(|ws| {
                Path::new(&ws).join(&manifest.project_name).join(".aishell").join("skills")
            })
        });

    let mut skills = Vec::with_capacity(manifest.skills.len());
    for sk in &manifest.skills {
        let md_exists = preview_skills_root.as_ref().map(|r| r.join(&sk.name).join("SKILL.md").is_file()).unwrap_or(false);
        let status = if !md_exists {
            "new"
        } else {
            match sidecar.as_ref().and_then(|s| s.skills.get(&sk.external_id)) {
                Some(rec) => {
                    let current_hash = dir_sha256(&preview_skills_root.as_ref().unwrap().join(&sk.name));
                    if rec.name == sk.name && current_hash.as_deref() == Some(rec.dir_sha256.as_str()) {
                        "update_clean"
                    } else {
                        "conflict_local_modified"
                    }
                }
                None => "conflict_existing",
            }
        };
        skills.push(PreviewSkill {
            external_id: sk.external_id.clone(),
            name: sk.name.clone(),
            version: sk.version.clone(),
            kind: sk.kind.clone(),
            scope: effective_scope(&sk.scope),
            status: status.to_string(),
        });
    }

    ManagedImportPreview {
        session_id: session_id.to_string(),
        origin: origin.to_string(),
        is_http,
        external_project_id: manifest.external_project_id.clone(),
        project_name: manifest.project_name.clone(),
        description: manifest.description.clone(),
        existing_project_id: existing_project.map(|p| p.id.clone()),
        servers,
        skills,
    }
}

// ========================= Tauri 命令（前三个） =========================

#[tauri::command]
pub fn managed_import_take_incoming(
    app: AppHandle,
    state: State<'_, ManagedImportManager>,
    store: State<'_, std::sync::Arc<Store>>,
) -> Result<Vec<ManagedImportIncoming>, String> {
    let trust = read_trust(store.config_dir());
    let out = drain_inbox(&state, &trust, Instant::now())?;
    for item in &out {
        emit_to_main(&app, "managed-import:incoming", item.clone());
    }
    Ok(out)
}

fn drain_inbox(
    manager: &ManagedImportManager,
    trust: &[String],
    now: Instant,
) -> Result<Vec<ManagedImportIncoming>, String> {
    let mut links = manager.links.lock().map_err(|_| "内部状态锁异常".to_string())?;
    prune_links(&mut links, now);
    let mut inbox = manager.inbox.lock().map_err(|_| "内部状态锁异常".to_string())?;
    let mut drained = Vec::new();
    for mut item in inbox.drain(..) {
        if links.contains_key(&item.nonce) {
            item.trusted = trust.iter().any(|t| t == &item.origin);
            drained.push(item);
        }
    }
    Ok(drained)
}

fn take_prepared_session(
    manager: &ManagedImportManager,
    session_id: &str,
) -> Result<PreparedImport, String> {
    let now = Instant::now();
    let mut prepared_map = manager.prepared.lock().map_err(|_| "内部状态锁异常".to_string())?;
    prepared_map.retain(|_, p| now.saturating_duration_since(p.created_at) <= PREPARED_TTL);
    prepared_map
        .remove(session_id)
        .ok_or_else(|| EXPIRED_SESSION_MSG.to_string())
}

pub(crate) fn compute_first_run_status(store: &Store) -> FirstRunStatus {
    let workspace_configured = store
        .settings()
        .workspace_dir
        .map(|w| !w.trim().is_empty())
        .unwrap_or(false);
    let has_llm_api_key = store
        .read_secret("llm:apikey")
        .map(|k| !k.trim().is_empty())
        .unwrap_or(false);
    FirstRunStatus {
        workspace_configured,
        has_llm_api_key,
        needs_wizard: !workspace_configured || !has_llm_api_key,
    }
}

#[tauri::command]
pub fn managed_import_first_run_status(
    store: State<'_, std::sync::Arc<Store>>,
) -> Result<FirstRunStatus, String> {
    Ok(compute_first_run_status(&store))
}

fn build_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(HTTP_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败：{e}"))
}

#[tauri::command]
pub async fn managed_import_confirm_source(
    nonce: String,
    trust: bool,
    state: State<'_, ManagedImportManager>,
    store: State<'_, std::sync::Arc<Store>>,
) -> Result<ManagedImportPreview, String> {
    confirm_source_inner(nonce, trust, &state, &store).await
}

async fn confirm_source_inner(
    nonce: String,
    trust: bool,
    manager: &ManagedImportManager,
    store: &Store,
) -> Result<ManagedImportPreview, String> {
    let pending = {
        let mut links = manager.links.lock().map_err(|_| "内部状态锁异常".to_string())?;
        prune_links(&mut links, Instant::now());
        links.remove(&nonce)
    }
    .ok_or_else(|| EXPIRED_LINK_MSG.to_string())?;
    if let Ok(mut inbox) = manager.inbox.lock() {
        inbox.retain(|item| item.nonce != nonce);
    }
    let origin = normalize_origin(&pending.origin)?;
    if trust {
        add_trust(store.config_dir(), &origin)?;
    }
    let client = build_http_client()?;
    let redeem_url = format!("{origin}/api/aishell/v1/import/redeem");
    let resp = client
        .post(&redeem_url)
        .json(&serde_json::json!({ "ticket": pending.ticket }))
        .send()
        .await
        .map_err(|e| format!("兑换导入票据失败（无法连接来源服务器或超时）：{e}"))?;
    let status = resp.status();
    if status.is_redirection() {
        return Err("来源服务器返回重定向，托管导入不支持重定向".to_string());
    }
    if !status.is_success() {
        let bytes = resp.bytes().await.unwrap_or_default();
        let text = String::from_utf8_lossy(&bytes);
        let summary: String = text.chars().take(200).collect();
        return Err(format!("兑换导入票据失败（HTTP {}）：{}", status.as_u16(), summary.trim()));
    }
    if let Some(len) = resp.content_length() {
        if len > MAX_MANIFEST_BYTES as u64 {
            return Err("导入清单响应超过 10 MiB 上限".to_string());
        }
    }
    let body = resp.bytes().await.map_err(|e| format!("读取导入清单响应失败：{e}"))?;
    if body.len() > MAX_MANIFEST_BYTES {
        return Err("导入清单响应超过 10 MiB 上限".to_string());
    }
    let manifest = parse_and_validate_manifest(&body, &origin)?;
    let existing = find_existing_project(
        store,
        &origin,
        &manifest.external_project_id,
        &manifest.project_name,
    );
    let session_id = new_id("mi");
    let preview = build_preview(store, &session_id, &origin, pending.is_http, &manifest, existing.as_ref());

    {
        let now = Instant::now();
        let mut prepared = manager.prepared.lock().map_err(|_| "内部状态锁异常".to_string())?;
        prepared.retain(|_, p| now.saturating_duration_since(p.created_at) <= PREPARED_TTL);
        while prepared.len() >= MAX_PREPARED {
            let oldest = prepared.iter().min_by_key(|(_, v)| v.created_at).map(|(k, _)| k.clone());
            match oldest {
                Some(k) => { prepared.remove(&k); }
                None => break,
            }
        }
        prepared.insert(
            session_id,
            PreparedImport {
                created_at: now,
                origin,
                is_http: pending.is_http,
                manifest,
            },
        );
    }
    Ok(preview)
}

// ========================= apply 幂等落盘 =========================

#[tauri::command]
pub async fn managed_import_apply(
    app: AppHandle,
    request: ApplyImportRequest,
    state: State<'_, ManagedImportManager>,
    store: State<'_, std::sync::Arc<Store>>,
    ssh: State<'_, std::sync::Arc<crate::ssh::SshManager>>,
) -> Result<ApplyImportResult, String> {
    let prepared = take_prepared_session(&state, &request.session_id)?;

    let result = apply_import_inner(&store, &ssh, &request, &prepared).await?;

    let project_id = Some(result.project_id.clone());
    for kind in [crate::ai_actions::ConfigChangedKind::Project, crate::ai_actions::ConfigChangedKind::Skill] {
        let evt = crate::ai_actions::ConfigChanged { kind, project_id: project_id.clone() };
        if let Err(e) = app.emit("config:changed", evt) {
            eprintln!("发送 config:changed 事件失败：{e}");
        }
    }
    Ok(result)
}

struct ValidatedServerChoice {
    ext_id: String,
    name: String,
    host: String,
    port: u16,
    username: String,
    auth_type: AuthType,
    key_path: String,
    tags: Vec<String>,
    is_bastion: bool,
    bastion_external_id: Option<String>,
    password_arg: Option<String>,
    matched: Option<Server>,
}

pub(crate) async fn apply_import_inner(
    store: &Store,
    ssh: &crate::ssh::SshManager,
    request: &ApplyImportRequest,
    prepared: &PreparedImport,
) -> Result<ApplyImportResult, String> {
    let _is_http_source = prepared.is_http;
    let manifest = &prepared.manifest;
    let clean_project_name = sanitize_project_name(&request.project_name)?;

    // 1. 与 preview 一致的项目匹配（优先侧车 origin+externalProjectId，回退同名无侧车或同 origin）。
    let existing_project = find_existing_project(
        store,
        &prepared.origin,
        &manifest.external_project_id,
        &manifest.project_name,
    );

    let mut sidecar = existing_project
        .as_ref()
        .and_then(|p| p.path.as_deref())
        .filter(|s| !s.trim().is_empty())
        .and_then(|p| read_sidecar(Path::new(p)))
        .unwrap_or_else(|| new_sidecar(&prepared.origin, &manifest.external_project_id));
    sidecar.version = 1;
    sidecar.origin = prepared.origin.clone();
    sidecar.external_project_id = manifest.external_project_id.clone();

    // 2. 预校验本次要导入的所有服务器（在任何写盘副作用之前完成参数与密码校验）。
    let mut planned: Vec<ValidatedServerChoice> = Vec::new();
    let mut skipped_servers: Vec<String> = Vec::new();
    let mut claimed: HashSet<String> = HashSet::new();
    let all_servers_snapshot = store.servers_all();

    for ms in &manifest.servers {
        let sidecar_local_id = sidecar.servers.get(&ms.external_id).map(|se| se.local_id.clone());
        let sidecar_live = sidecar_local_id
            .as_deref()
            .and_then(|lid| all_servers_snapshot.iter().find(|sv| sv.id == lid).cloned());
        let is_deleted_local = sidecar_local_id.is_some() && sidecar_live.is_none();

        let choice = request.servers.iter().find(|c| c.external_id == ms.external_id);
        let should_import = match choice {
            Some(c) => c.include && (!is_deleted_local || c.restore),
            None => false,
        };
        if !should_import {
            if !skipped_servers.contains(&ms.external_id) {
                skipped_servers.push(ms.external_id.clone());
            }
            continue;
        }
        let choice = choice.unwrap();

        let label = {
            let t = choice.name.trim();
            if t.is_empty() { ms.name.as_str() } else { t }
        };
        let name = {
            let t = choice.name.trim();
            if t.is_empty() { ms.name.clone() } else { t.to_string() }
        };
        let host = choice.host.trim().to_string();
        if host.is_empty() {
            return Err(format!("服务器「{label}」主机地址（host）不能为空"));
        }
        let username = choice.username.trim().to_string();
        if username.is_empty() {
            return Err(format!("服务器「{label}」用户名（username）不能为空"));
        }
        if choice.port == 0 {
            return Err(format!("服务器「{label}」端口必须在 1..=65535 之间"));
        }
        let (_, auth_type) = parse_auth_type_str(&choice.auth_type, label)?;
        let key_path = choice.key_path.trim().to_string();
        if matches!(auth_type, AuthType::Key | AuthType::PublicKey) && key_path.is_empty() {
            return Err(format!("服务器「{label}」请选择私钥路径"));
        }

        // 匹配已有本地服务器：a) 侧车 localId 且仍存在且未被本批认领；b) host+port+username 匹配且未认领。
        let matched = sidecar_live
            .filter(|sv| !claimed.contains(&sv.id))
            .or_else(|| {
                all_servers_snapshot.iter().find(|sv| {
                    !claimed.contains(&sv.id)
                        && sv.host.trim() == host
                        && sv.port == choice.port
                        && sv.username.trim() == username
                }).cloned()
            });

        let non_blank_pw: Option<String> = choice
            .password
            .as_deref()
            .filter(|p| !p.trim().is_empty())
            .map(str::to_string);
        let password_arg = if auth_type == AuthType::Password {
            if non_blank_pw.is_some() {
                non_blank_pw
            } else {
                let ok_saved = matched.as_ref().map(|sv| server_has_saved_password(store, sv)).unwrap_or(false);
                if !ok_saved {
                    return Err(format!("服务器「{label}」尚未设置密码，请在预览页填写密码"));
                }
                None
            }
        } else {
            non_blank_pw
        };

        if let Some(m) = &matched {
            claimed.insert(m.id.clone());
        }
        planned.push(ValidatedServerChoice {
            ext_id: ms.external_id.clone(),
            name,
            host,
            port: choice.port,
            username,
            auth_type,
            key_path,
            tags: ms.tags.clone(),
            is_bastion: ms.is_bastion,
            bastion_external_id: ms.bastion_external_id.clone(),
            password_arg,
            matched,
        });
    }

    // 3. 准备项目目录与 Project 记录（复用项目保留原 name/path/server_ids）。
    let (project_id, project_path) = match &existing_project {
        Some(proj) => {
            let path_str = match proj.path.as_deref().filter(|s| !s.trim().is_empty()) {
                Some(p) => {
                    fs::create_dir_all(Path::new(p).join(".aishell"))
                        .map_err(|e| format!("创建项目 .aishell 目录失败：{e}"))?;
                    p.to_string()
                }
                None => store.ensure_project_dirs(None, &proj.name)?,
            };
            if proj.path.as_deref() != Some(path_str.as_str()) {
                let mut updated = proj.clone();
                updated.path = Some(path_str.clone());
                store.upsert_project(updated)?;
            }
            (proj.id.clone(), PathBuf::from(path_str))
        }
        None => {
            let dir_str = store.ensure_project_dirs(None, &clean_project_name)?;
            let new_proj = Project {
                id: new_id("proj"),
                name: clean_project_name.clone(),
                path: Some(dir_str.clone()),
                server_ids: Vec::new(),
                quick_commands: Vec::new(),
                folder: String::new(),
                ai_mode: Default::default(),
                pinned: false,
            };
            let new_id = new_proj.id.clone();
            store.upsert_project(new_proj)?;
            (new_id, PathBuf::from(dir_str))
        }
    };

    // 4. 第一遍全部 upsert 服务器。
    let mut imported_servers = 0usize;
    let mut updated_servers = 0usize;
    let mut imported_bastion_ids: HashMap<String, String> = HashMap::new();
    let mut imported_children: Vec<(String, Option<String>, String)> = Vec::new();

    for item in &planned {
        let was_existing = item.matched.is_some();
        let mut sv = item.matched.clone().unwrap_or_else(|| Server {
            id: new_id("srv"),
            name: item.name.clone(),
            host: item.host.clone(),
            port: item.port,
            auth_type: item.auth_type,
            username: item.username.clone(),
            key_path: item.key_path.clone(),
            credential_id: None,
            locked: false,
            pinned: false,
            is_bastion: item.is_bastion,
            bastion_id: None,
            tags: item.tags.clone(),
        });
        sv.name = item.name.clone();
        sv.host = item.host.clone();
        sv.port = item.port;
        sv.auth_type = item.auth_type;
        sv.username = item.username.clone();
        sv.key_path = if item.auth_type == AuthType::Password { String::new() } else { item.key_path.clone() };
        // credential_id 置 None 让 upsert_server 走「为当前服务器新建专用凭据并 copy_from 旧凭据密码」分支，
        // 避免复用共享凭据时 save_server_with_credential 用旧凭据覆盖本次修改的 username/auth_type/key_path。
        sv.credential_id = None;
        sv.is_bastion = item.is_bastion;
        sv.bastion_id = None;
        sv.tags = item.tags.clone();

        store.upsert_server(sv.clone(), item.password_arg.as_deref())
            .map_err(|e| format!("保存服务器「{}」失败：{e}", item.name))?;
        let real = store.server(&sv.id).ok_or_else(|| format!("服务器「{}」保存后未找到记录", item.name))?;

        if was_existing {
            updated_servers += 1;
            ssh.disconnect(&real.id).await;
        } else {
            imported_servers += 1;
        }
        sidecar.servers.insert(item.ext_id.clone(), SidecarServer { local_id: real.id.clone() });
        imported_bastion_ids.insert(item.ext_id.clone(), real.id.clone());
        if !item.is_bastion {
            imported_children.push((item.ext_id.clone(), item.bastion_external_id.clone(), real.id.clone()));
        }
    }

    // 5. 第二遍绑定堡垒机 bastion_id（密码传 None，避免改密）。
    for (_child_ext, b_ext_opt, child_local_id) in &imported_children {
        if let Some(b_ext) = b_ext_opt {
            let resolved = imported_bastion_ids
                .get(b_ext)
                .and_then(|lid| store.server(lid))
                .filter(|sv| sv.is_bastion)
                .or_else(|| {
                    sidecar.servers.get(b_ext).and_then(|se| store.server(&se.local_id)).filter(|sv| sv.is_bastion)
                });
            let b_local_id = match resolved {
                Some(b_sv) => b_sv.id,
                None => {
                    return Err(format!("服务器堡垒机引用未就绪：引用的堡垒机 {b_ext} 未在本次导入且本地不可用，请勾选关联的堡垒机后重试"));
                }
            };
            if let Some(mut child_sv) = store.server(child_local_id) {
                if child_sv.bastion_id.as_deref() != Some(b_local_id.as_str()) {
                    child_sv.bastion_id = Some(b_local_id);
                    store.upsert_server(child_sv, None)
                        .map_err(|e| format!("绑定服务器堡垒机失败：{e}"))?;
                }
            }
        }
    }

    // 6. 更新项目 server_ids（保留原有配置去重并入）与侧车 servers 映射。
    if let Some(mut proj) = store.project(&project_id) {
        for lid in imported_bastion_ids.values() {
            if !proj.server_ids.contains(lid) {
                proj.server_ids.push(lid.clone());
            }
        }
        if proj.path.as_deref().map(|s| s.trim().is_empty()).unwrap_or(true) {
            proj.path = Some(project_path.to_string_lossy().to_string());
        }
        store.upsert_project(proj)?;
    }
    let project_name_actual = store.project(&project_id).map(|p| p.name).unwrap_or(clean_project_name);
    sidecar.last_import_at = iso8601_now();
    write_sidecar(&project_path, &sidecar)?;

    // 7. 安装勾选的 Skill 并逐项更新侧车。
    let skills_root = crate::skills::project_skills_root(store, &project_id)
        .unwrap_or_else(|_| project_path.join(".aishell").join("skills"));
    let mut imported_skills: Vec<String> = Vec::new();
    let mut skipped_skills: Vec<String> = Vec::new();
    let mut http_client: Option<reqwest::Client> = None;

    for sk in &manifest.skills {
        let selected = request
            .skills
            .iter()
            .find(|c| c.external_id == sk.external_id)
            .map(|c| c.selected)
            .unwrap_or(false);
        if !selected {
            skipped_skills.push(sk.external_id.clone());
            continue;
        }
        install_one_skill(&skills_root, &prepared.origin, sk, &mut http_client).await?;
        let target_dir = skills_root.join(&sk.name);
        let dir_hash = dir_sha256(&target_dir)
            .ok_or_else(|| format!("Skill「{}」安装后计算目录哈希失败", sk.name))?;
        sidecar.skills.insert(
            sk.external_id.clone(),
            SidecarSkill { name: sk.name.clone(), version: sk.version.clone(), dir_sha256: dir_hash },
        );
        sidecar.last_import_at = iso8601_now();
        write_sidecar(&project_path, &sidecar)?;
        imported_skills.push(sk.external_id.clone());
    }

    Ok(ApplyImportResult {
        project_id,
        project_name: project_name_actual,
        imported_servers,
        updated_servers,
        skipped_servers,
        imported_skills,
        skipped_skills,
    })
}

// ========================= Skill 安装 =========================

/// 防 SSRF：把 downloadUrl 解析为与 origin 完全同源（scheme、host_str、port_or_known_default 一致）的 URL。
pub(crate) fn resolve_download_url(origin: &str, download_url: &str) -> Result<reqwest::Url, String> {
    let base = reqwest::Url::parse(origin).map_err(|e| format!("来源 origin 解析失败：{e}"))?;
    let trimmed = download_url.trim();
    if trimmed.is_empty() {
        return Err("Skill 下载地址为空".to_string());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("Skill 下载地址包含非法控制字符".to_string());
    }
    let url = base.join(trimmed).map_err(|e| format!("Skill 下载地址无法解析：{e}"))?;
    let same_origin = url.scheme() == base.scheme()
        && url.host_str() == base.host_str()
        && url.port_or_known_default() == base.port_or_known_default()
        && url.username().is_empty()
        && url.password().is_none();
    if !same_origin {
        return Err("Skill 下载地址必须与来源站点同源".to_string());
    }
    Ok(url)
}

async fn download_bytes_capped(
    client: &reqwest::Client,
    origin: &str,
    download_url: &str,
    max_bytes: u64,
    label: &str,
) -> Result<Vec<u8>, String> {
    let url = resolve_download_url(origin, download_url)?;
    let mut resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("下载 {label} 失败（网络错误或超时）：{e}"))?;
    let status = resp.status();
    if status.is_redirection() {
        return Err(format!("下载 {label} 失败：来源服务器返回重定向，不支持重定向"));
    }
    if !status.is_success() {
        return Err(format!("下载 {label} 失败（HTTP {}）", status.as_u16()));
    }
    if let Some(len) = resp.content_length() {
        if len > max_bytes {
            return Err(format!("{label} 超过大小上限（{} MiB）", max_bytes / (1024 * 1024)));
        }
    }
    let mut buf: Vec<u8> = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| format!("读取 {label} 响应流失败：{e}"))? {
        if (buf.len() as u64) + (chunk.len() as u64) > max_bytes {
            return Err(format!("{label} 超过大小上限（{} MiB）", max_bytes / (1024 * 1024)));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

fn verify_sha256_hex(bytes: &[u8], expected: &Option<String>, name: &str) -> Result<(), String> {
    if let Some(want) = expected.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let got = hex::encode(Sha256::digest(bytes));
        if !got.eq_ignore_ascii_case(want) {
            return Err(format!("Skill「{name}」SHA-256 校验失败"));
        }
    }
    Ok(())
}

/// 复刻 skills.rs split_frontmatter 的切分：返回 (fm 正文含换行, nl, 闭合 --- 行之后的正文)。
fn split_frontmatter_parts(content: &str) -> Result<(String, String, String), String> {
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);
    let nl = if content.contains("\r\n") { "\r\n" } else { "\n" };
    let Some(open_end) = content.find(nl) else {
        return Err("Skill 文档缺少 frontmatter（必须以 --- 行开头）".to_string());
    };
    if content[..open_end].trim() != "---" {
        return Err("Skill 文档缺少 frontmatter（必须以 --- 行开头）".to_string());
    }
    let after_open = &content[open_end + nl.len()..];
    let mut offset = 0usize;
    for line in after_open.split_inclusive(nl) {
        if line.trim_end_matches(['\r', '\n']).trim() == "---" {
            let close_line = &after_open[offset..];
            let close_line_len = close_line.find(nl).map(|p| p + nl.len()).unwrap_or(close_line.len());
            let after_close = close_line[close_line_len..].to_string();
            return Ok((after_open[..offset].to_string(), nl.to_string(), after_close));
        }
        offset += line.len();
    }
    Err("Skill frontmatter 未闭合（缺少结尾 --- 行）".to_string())
}

pub(crate) fn apply_scope_to_markdown(text: &str, scope: &[String]) -> Result<String, String> {
    let (fm, nl, after_close) = split_frontmatter_parts(text)?;
    let new_fm = crate::skills::set_scope_text(&fm, scope, &nl)?;
    Ok(format!("---{nl}{new_fm}---{nl}{after_close}"))
}

fn validate_skill_text(text: &str, item: &ManifestSkill) -> Result<(), String> {
    let name = crate::skills::skill_name_of(text)
        .map_err(|e| format!("Skill「{}」frontmatter 不合法：{e}", item.name))?;
    if name != item.name {
        return Err("Skill 文件内名称与清单不一致".to_string());
    }
    Ok(())
}

async fn install_one_skill(
    skills_root: &Path,
    origin: &str,
    item: &ManifestSkill,
    client_slot: &mut Option<reqwest::Client>,
) -> Result<(), String> {
    if !valid_skill_name(&item.name) {
        return Err(format!("Skill 名称非法：{}", item.name));
    }
    fs::create_dir_all(skills_root).map_err(|e| format!("创建技能目录失败：{e}"))?;
    let scope = effective_scope(&item.scope);

    match item.kind.as_str() {
        "markdown" => {
            let text = match item.content.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(_) => item.content.clone().unwrap_or_default(),
                None => {
                    let url = item.download_url.as_deref().map(str::trim).filter(|s| !s.is_empty())
                        .ok_or_else(|| format!("Skill「{}」缺少下载地址（content 为空时 downloadUrl 必填）", item.name))?;
                    let client = ensure_http_client(client_slot)?;
                    let bytes = download_bytes_capped(client, origin, url, MAX_MD_BYTES, &format!("Skill「{}」", item.name)).await?;
                    String::from_utf8(bytes).map_err(|_| format!("Skill「{}」下载内容不是有效 UTF-8 文本", item.name))?
                }
            };
            verify_sha256_hex(text.as_bytes(), &item.sha256, &item.name)?;
            validate_skill_text(&text, item)?;
            let final_text = apply_scope_to_markdown(&text, &scope)?;
            let target_dir = skills_root.join(&item.name);
            fs::create_dir_all(&target_dir).map_err(|e| format!("创建 Skill 目录失败：{e}"))?;
            atomic_write(&target_dir.join("SKILL.md"), final_text.as_bytes())?;
            let written = fs::read_to_string(target_dir.join("SKILL.md"))
                .map_err(|e| format!("Skill「{}」写入后回读失败：{e}", item.name))?;
            validate_skill_text(&written, item)?;
            Ok(())
        }
        "zip" => {
            let zip_bytes: Vec<u8> = match item.content.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(b64) => {
                    let clean: String = b64.chars().filter(|c| !c.is_whitespace()).collect();
                    base64::engine::general_purpose::STANDARD
                        .decode(clean.as_bytes())
                        .map_err(|e| format!("Skill「{}」ZIP base64 解码失败：{e}", item.name))?
                }
                None => {
                    let url = item.download_url.as_deref().map(str::trim).filter(|s| !s.is_empty())
                        .ok_or_else(|| "Skill ZIP 缺少下载地址".to_string())?;
                    let client = ensure_http_client(client_slot)?;
                    download_bytes_capped(client, origin, url, MAX_ZIP_BYTES_U64, &format!("Skill「{}」ZIP", item.name)).await?
                }
            };
            if zip_bytes.len() > MAX_ZIP_BYTES {
                return Err(format!("Skill「{}」ZIP 包超过 50 MiB 上限", item.name));
            }
            verify_sha256_hex(&zip_bytes, &item.sha256, &item.name)?;
            install_zip_from_bytes(skills_root, &zip_bytes, item, &scope)
        }
        other => Err(format!("Skill「{}」不支持的 kind：{other}", item.name)),
    }
}

fn ensure_http_client(slot: &mut Option<reqwest::Client>) -> Result<&reqwest::Client, String> {
    if slot.is_none() {
        *slot = Some(build_http_client()?);
    }
    slot.as_ref().ok_or_else(|| "HTTP 客户端未初始化".to_string())
}

pub(crate) fn extract_zip_safely(zip_bytes: &[u8], staging: &Path) -> Result<(), String> {
    fs::create_dir_all(staging).map_err(|e| format!("创建 ZIP 解压暂存目录失败：{e}"))?;
    let cursor = std::io::Cursor::new(zip_bytes);
    let mut archive = zip::ZipArchive::new(cursor).map_err(|e| format!("ZIP 文件损坏或格式不支持：{e}"))?;
    if archive.len() > MAX_ZIP_ENTRIES {
        return Err(format!("ZIP 条目数超过上限（{} > {MAX_ZIP_ENTRIES}）", archive.len()));
    }

    let mut total_unpacked: u64 = 0;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| format!("读取 ZIP 条目失败：{e}"))?;
        if entry.is_symlink() || entry.unix_mode().is_some_and(|m| m & 0o170000 == 0o120000) {
            return Err(format!("ZIP 包含符号链接（symlink），拒绝解压：{}", entry.name()));
        }
        let raw_name = entry.name();
        if raw_name.contains('\0') || raw_name.chars().any(char::is_control) {
            return Err("ZIP 包含非法控制字符路径".to_string());
        }
        let replaced = raw_name.replace('\\', "/");
        if replaced.starts_with('/') {
            return Err(format!("ZIP 包含绝对路径条目，拒绝解压：{raw_name}"));
        }
        if replaced.contains(':') {
            return Err(format!("ZIP 包含盘符或冒号路径，拒绝解压：{raw_name}"));
        }
        let is_dir_entry = entry.is_dir() || replaced.ends_with('/');
        let check_str = if is_dir_entry { replaced.trim_end_matches('/') } else { replaced.as_str() };
        if check_str.is_empty() {
            continue;
        }
        let mut rel = PathBuf::new();
        for seg in check_str.split('/') {
            if seg.is_empty() || seg == ".." {
                return Err(format!("ZIP 包含非法路径段（空段或 ..），拒绝解压：{raw_name}"));
            }
            if seg != "." {
                rel.push(seg);
            }
        }
        let dest = staging.join(&rel);
        if !dest.starts_with(staging) {
            return Err(format!("ZIP 路径越界，拒绝解压：{raw_name}"));
        }
        if is_dir_entry {
            fs::create_dir_all(&dest).map_err(|e| format!("创建解压子目录失败：{e}"))?;
        } else {
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent).map_err(|e| format!("创建解压父目录失败：{e}"))?;
            }
            let remaining = MAX_UNPACK_BYTES.saturating_sub(total_unpacked);
            let mut out_file = fs::File::create(&dest).map_err(|e| format!("创建解压文件失败：{e}"))?;
            let mut limited = entry.by_ref().take(remaining + 1);
            let copied = std::io::copy(&mut limited, &mut out_file)
                .map_err(|e| format!("解压文件写入失败：{e}"))?;
            out_file.flush().ok();
            total_unpacked += copied;
            if total_unpacked > MAX_UNPACK_BYTES {
                return Err("ZIP 解压后总大小超过 100 MiB 上限（疑似 zip bomb），已终止".to_string());
            }
        }
    }
    Ok(())
}

fn find_zip_content_root(staging: &Path) -> Result<PathBuf, String> {
    if staging.join("SKILL.md").is_file() {
        return Ok(staging.to_path_buf());
    }
    let entries: Vec<PathBuf> = fs::read_dir(staging)
        .map_err(|e| format!("读取 ZIP 解压目录失败：{e}"))?
        .filter_map(|e| e.ok().map(|x| x.path()))
        .collect();
    if entries.len() == 1 && entries[0].is_dir() && entries[0].join("SKILL.md").is_file() {
        return Ok(entries[0].clone());
    }
    Err("ZIP 包根目录（或唯一顶层目录）必须包含 SKILL.md".to_string())
}

pub(crate) fn install_zip_from_bytes(
    skills_root: &Path,
    zip_bytes: &[u8],
    item: &ManifestSkill,
    scope: &[String],
) -> Result<(), String> {
    fs::create_dir_all(skills_root).map_err(|e| format!("创建技能根目录失败：{e}"))?;
    let staging = skills_root.join(format!(".managed-staging-{}", new_nonce()));
    if let Err(e) = extract_zip_safely(zip_bytes, &staging) {
        let _ = fs::remove_dir_all(&staging);
        return Err(e);
    }

    let result = install_zip_staged(&staging, item, scope, skills_root);
    // 无论成功失败都清理本次解压暂存目录，杜绝残留 .managed-* 目录。
    if staging.exists() {
        let _ = fs::remove_dir_all(&staging);
    }
    result
}

fn collect_files_rel(root: &Path, dir: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
    let entries = fs::read_dir(dir).map_err(|e| format!("读取 Skill 目录失败（{}）：{e}", dir.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("读取 Skill 目录项失败：{e}"))?;
        let ft = entry.file_type().map_err(|e| format!("读取文件类型失败：{e}"))?;
        let path = entry.path();
        if ft.is_dir() {
            collect_files_rel(root, &path, out)?;
        } else {
            let rel = path
                .strip_prefix(root)
                .map_err(|_| "计算 Skill 相对路径失败".to_string())?
                .to_path_buf();
            out.push(rel);
        }
    }
    Ok(())
}

fn sync_dir_contents(src_root: &Path, dst_dir: &Path) -> Result<(), String> {
    let mut new_files = Vec::new();
    collect_files_rel(src_root, src_root, &mut new_files)?;
    let keep: std::collections::HashSet<PathBuf> = new_files.iter().cloned().collect();
    fs::create_dir_all(dst_dir).map_err(|e| format!("创建 Skill 目标目录失败：{e}"))?;

    for rel in &new_files {
        let src = src_root.join(rel);
        let dst = dst_dir.join(rel);
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建 Skill 子目录失败：{e}"))?;
        }
        // 若目标位置是符号链接或目录，先移除再按普通文件写入。
        if let Ok(meta) = fs::symlink_metadata(&dst) {
            if meta.file_type().is_symlink() || meta.is_dir() {
                if meta.is_dir() {
                    let _ = fs::remove_dir_all(&dst);
                } else {
                    let _ = fs::remove_file(&dst);
                }
            }
        }
        let bytes = fs::read(&src).map_err(|e| format!("读取 Skill 暂存文件失败：{e}"))?;
        fs::write(&dst, &bytes).map_err(|e| format!("写入 Skill 文件失败（{}）：{e}", dst.display()))?;
    }

    // 清理目标目录中不在新包内的陈旧文件（不 rename 目标目录本身，避免 Windows 目录监控句柄导致 os error 5）。
    let mut old_files = Vec::new();
    collect_files_rel(dst_dir, dst_dir, &mut old_files)?;
    for rel in old_files {
        if !keep.contains(&rel) {
            let p = dst_dir.join(&rel);
            if let Ok(meta) = fs::symlink_metadata(&p) {
                if meta.is_dir() {
                    let _ = fs::remove_dir_all(&p);
                } else {
                    fs::remove_file(&p).map_err(|e| format!("清理旧 Skill 文件失败（{}）：{e}", p.display()))?;
                }
            }
        }
    }

    // 自底向上移除空子目录（保留 dst_dir 本身）。
    let mut dirs: Vec<PathBuf> = Vec::new();
    fn collect_dirs(dir: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
        for entry in fs::read_dir(dir).map_err(|e| format!("读取 Skill 目录失败：{e}"))? {
            let entry = entry.map_err(|e| format!("读取目录项失败：{e}"))?;
            let ft = entry.file_type().map_err(|e| format!("读取文件类型失败：{e}"))?;
            if ft.is_dir() {
                out.push(entry.path());
                collect_dirs(&entry.path(), out)?;
            }
        }
        Ok(())
    }
    collect_dirs(dst_dir, &mut dirs)?;
    dirs.sort_by_key(|p| std::cmp::Reverse(p.components().count()));
    for d in dirs {
        let _ = fs::remove_dir(&d);
    }
    Ok(())
}

fn install_zip_staged(
    staging: &Path,
    item: &ManifestSkill,
    scope: &[String],
    skills_root: &Path,
) -> Result<(), String> {
    let content_root = find_zip_content_root(staging)?;
    let md_path = content_root.join("SKILL.md");
    let text = fs::read_to_string(&md_path).map_err(|e| format!("读取 ZIP 内 SKILL.md 失败（需为 UTF-8）：{e}"))?;
    validate_skill_text(&text, item)?;
    let updated_md = apply_scope_to_markdown(&text, scope)?;
    fs::write(&md_path, updated_md.as_bytes())
        .map_err(|e| format!("写入 SKILL.md（应用 scope）失败：{e}"))?;

    let target = skills_root.join(&item.name);
    sync_dir_contents(&content_root, &target)
}

// ========================= 时间与随机标识工具 =========================

fn new_nonce() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let counter = ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id() as u64;
    let digest = Sha256::digest(format!("{nanos}:{pid}:{counter}").as_bytes());
    hex::encode(&digest[..16])
}

fn new_id(prefix: &str) -> String {
    format!("{prefix}-{}", &new_nonce()[..20])
}

fn iso8601_now() -> String {
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) as i64;
    let days = secs.div_euclid(86_400);
    let day_secs = secs.rem_euclid(86_400);
    let hour = day_secs / 3600;
    let min = (day_secs % 3600) / 60;
    let sec = day_secs % 60;
    // Howard Hinnant 公历 civil_from_days 算法。
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}Z")
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{test_store, Settings};
    use std::sync::atomic::{AtomicBool, AtomicU64};
    use std::sync::Arc;

    static TEST_SEQ: AtomicU64 = AtomicU64::new(50_000);

    struct TempGuard {
        dir: PathBuf,
        ws: PathBuf,
    }

    impl TempGuard {
        fn new(tag: &str) -> Self {
            let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
            let pid = std::process::id();
            let base = std::env::temp_dir();
            let dir = base.join(format!("aishell-mi-test-{tag}-{pid}-{seq}"));
            let ws = base.join(format!("aishell-mi-test-{tag}-ws-{pid}-{seq}"));
            let _ = fs::remove_dir_all(&dir);
            let _ = fs::remove_dir_all(&ws);
            fs::create_dir_all(&dir).unwrap();
            fs::create_dir_all(&ws).unwrap();
            Self { dir, ws }
        }

        fn store(&self) -> Arc<Store> {
            let st = Arc::new(test_store(self.dir.clone()));
            let mut s: Settings = st.settings();
            s.workspace_dir = Some(self.ws.to_string_lossy().into_owned());
            st.save_settings(s, None, None).unwrap();
            st
        }
    }

    impl Drop for TempGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
            let _ = fs::remove_dir_all(&self.ws);
        }
    }

    fn sample_md(name: &str) -> String {
        format!("---\nname: {name}\ndescription: 测试技能 {name}\n---\n# {name}\n\n正文内容\n")
    }

    fn make_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let cursor = std::io::Cursor::new(Vec::new());
        let mut zw = zip::ZipWriter::new(cursor);
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        for (name, data) in entries {
            zw.start_file(*name, opts).unwrap();
            zw.write_all(data).unwrap();
        }
        zw.finish().unwrap().into_inner()
    }

    fn make_symlink_zip(entry_name: &str, target: &str) -> Vec<u8> {
        let mut bytes = make_zip(&[(entry_name, target.as_bytes())]);
        let sig = [0x50u8, 0x4b, 0x01, 0x02];
        let pos = bytes.windows(4).position(|w| w == sig).expect("ZIP 缺少中央目录");
        // version_made_by 高字节 3 表示 Unix；external_attributes 高 16 位写 Unix mode S_IFLNK|0777。
        bytes[pos + 4] = 20;
        bytes[pos + 5] = 3;
        bytes[pos + 38..pos + 42].copy_from_slice(&(0o120777u32 << 16).to_le_bytes());
        bytes
    }

    fn sha_hex(bytes: &[u8]) -> String {
        hex::encode(Sha256::digest(bytes))
    }

    fn server_json(external_id: &str, host: &str) -> serde_json::Value {
        serde_json::json!({
            "externalId": external_id,
            "name": format!("名称-{external_id}"),
            "host": host,
            "port": 22,
            "username": "root",
            "authType": "password"
        })
    }

    fn manifest_json(servers: Vec<serde_json::Value>, skills: Vec<serde_json::Value>) -> Vec<u8> {
        serde_json::json!({
            "externalProjectId": "ext-proj-1",
            "projectName": "托管项目A",
            "description": "示例描述",
            "servers": servers,
            "skills": skills
        })
        .to_string()
        .into_bytes()
    }

    fn skill_choice(ext: &str, selected: bool) -> ApplySkillChoice {
        ApplySkillChoice { external_id: ext.to_string(), selected }
    }

    fn choice_from_preview(p: &ManagedImportPreview, pw: Option<&str>) -> Vec<ApplyServerChoice> {
        p.servers
            .iter()
            .map(|ps| ApplyServerChoice {
                external_id: ps.external_id.clone(),
                include: ps.status != "deleted_local",
                restore: false,
                name: ps.name.clone(),
                host: ps.host.clone(),
                username: ps.username.clone(),
                port: ps.port,
                auth_type: ps.auth_type.clone(),
                key_path: String::new(),
                password: pw.map(str::to_string),
            })
            .collect()
    }

    // ---------------- origin / 深链解析 ----------------

    #[test]
    fn origin_normalize_valid_forms() {
        assert_eq!(normalize_origin("http://10.10.1.126:18080/").unwrap(), "http://10.10.1.126:18080");
        assert_eq!(normalize_origin("  https://Example.COM  ").unwrap(), "https://example.com");
        assert_eq!(normalize_origin("http://example.com:80").unwrap(), "http://example.com");
        assert_eq!(normalize_origin("https://example.com:8443").unwrap(), "https://example.com:8443");
    }

    #[test]
    fn origin_normalize_rejects_bad_forms() {
        for bad in [
            "http://user:pass@example.com",
            "http://example.com/sub",
            "http://example.com/sub/",
            "http://example.com/?a=1",
            "http://example.com/#frag",
            "ftp://example.com",
            "aishell://import",
            "http://",
            "",
        ] {
            assert!(normalize_origin(bad).is_err(), "应当拒绝 origin: {bad}");
        }
        let err = normalize_origin("http://example.com/sub").unwrap_err();
        assert!(err.contains("origin 必须是站点根地址（仅协议+域名+端口）"));
    }

    #[test]
    fn deep_link_valid_shapes() {
        let o = "%20http%3A%2F%2F10.10.1.126%3A18080%2F%20";
        let (origin, is_http, ticket) = parse_deep_link(&format!("aishell://import?origin={o}&ticket=t-123")).unwrap();
        assert_eq!(origin, "http://10.10.1.126:18080");
        assert!(is_http);
        assert_eq!(ticket, "t-123");

        let (o2, h2, t2) = parse_deep_link("aishell://import/?origin=https%3A%2F%2Fexample.com&ticket=abc%2Bdef").unwrap();
        assert_eq!(o2, "https://example.com");
        assert!(!h2);
        assert_eq!(t2, "abc+def");

        assert!(parse_deep_link("aishell://import?path=/import&origin=https%3A%2F%2Fexample.com&ticket=t").is_ok());
        assert!(parse_deep_link("aishell:///import?origin=https%3A%2F%2Fexample.com&ticket=t").is_ok());
        assert!(parse_deep_link("aishell://open?path=/import/&origin=https%3A%2F%2Fexample.com&ticket=t").is_ok());
    }

    #[test]
    fn deep_link_rejects_missing_params_and_ticket_rules() {
        assert!(parse_deep_link("aishell://import?ticket=t").is_err());
        assert!(parse_deep_link("aishell://import?origin=https%3A%2F%2Fexample.com").is_err());
        assert!(parse_deep_link("aishell://import?origin=https%3A%2F%2Fexample.com&ticket=").is_err());
        assert!(parse_deep_link("aishell://other?origin=https%3A%2F%2Fexample.com&ticket=t").is_err());
        assert!(parse_deep_link("https://example.com/import?ticket=t").is_err());

        let t512 = "a".repeat(512);
        assert!(parse_deep_link(&format!("aishell://import?origin=https%3A%2F%2Fexample.com&ticket={t512}")).is_ok());
        let t513 = "a".repeat(513);
        assert!(parse_deep_link(&format!("aishell://import?origin=https%3A%2F%2Fexample.com&ticket={t513}")).is_err());
        // 控制字符（URL 编码 %0A 解码后换行）拒绝
        assert!(parse_deep_link("aishell://import?origin=https%3A%2F%2Fexample.com&ticket=a%0Ab").is_err());
        assert!(!is_deep_link_url("https://example.com"));
        assert!(is_deep_link_url("AISHell://import?x=1"));
    }

    // ---------------- manifest 校验 ----------------

    #[test]
    fn manifest_rejects_invalid_bastion_references() {
        let mut child = server_json("c1", "10.0.0.2");
        child["bastionExternalId"] = serde_json::json!("missing-bastion");
        let err = parse_and_validate_manifest(&manifest_json(vec![child], vec![]), "https://example.com").unwrap_err();
        assert!(err.contains("堡垒机引用无效"), "{err}");

        let mut child2 = server_json("c1", "10.0.0.2");
        child2["bastionExternalId"] = serde_json::json!("s2");
        let s2 = server_json("s2", "10.0.0.3");
        let err = parse_and_validate_manifest(&manifest_json(vec![child2, s2], vec![]), "https://example.com").unwrap_err();
        assert!(err.contains("堡垒机引用无效"), "{err}");

        let mut b = server_json("b1", "10.0.0.1");
        b["isBastion"] = serde_json::json!(true);
        b["bastionExternalId"] = serde_json::json!("b1");
        let err = parse_and_validate_manifest(&manifest_json(vec![b], vec![]), "https://example.com").unwrap_err();
        assert!(err.contains("堡垒机引用无效"), "{err}");
    }

    #[test]
    fn manifest_rejects_dup_ids_bad_auth_port_and_validates_defaults() {
        let err = parse_and_validate_manifest(
            &manifest_json(vec![server_json("s1", "h1"), server_json("s1", "h2")], vec![]),
            "https://example.com",
        ).unwrap_err();
        assert!(err.contains("externalId 重复"));

        let mut bad_auth = server_json("s1", "h1");
        bad_auth["authType"] = serde_json::json!("kerberos");
        assert!(parse_and_validate_manifest(&manifest_json(vec![bad_auth], vec![]), "https://example.com").is_err());

        for bad_port in [serde_json::json!(0), serde_json::json!(70000), serde_json::json!(-1)] {
            let mut s = server_json("s1", "h1");
            s["port"] = bad_port;
            assert!(parse_and_validate_manifest(&manifest_json(vec![s], vec![]), "https://example.com").is_err());
        }

        // port null 缺省 22、publickey 宽容接受、name 为空回退 host、username trim
        let mut pk = server_json("s1", "10.1.1.1");
        pk["port"] = serde_json::Value::Null;
        pk["authType"] = serde_json::json!("PublicKey");
        pk["name"] = serde_json::json!("  ");
        pk["username"] = serde_json::json!("  ubuntu  ");
        let m = parse_and_validate_manifest(&manifest_json(vec![pk], vec![]), "https://example.com").unwrap();
        assert_eq!(m.servers[0].port, 22);
        assert_eq!(m.servers[0].auth_type, "publickey");
        assert_eq!(m.servers[0].name, "10.1.1.1");
        assert_eq!(m.servers[0].username, "ubuntu");

        // projectName 去斜杠与 ..
        let raw = serde_json::json!({ "externalProjectId": "ep", "projectName": "a/b\\c..d", "servers": [server_json("s1", "h1")] });
        let m = parse_and_validate_manifest(raw.to_string().as_bytes(), "https://example.com").unwrap();
        assert!(!m.project_name.contains(['/', '\\']) && !m.project_name.contains(".."), "{}", m.project_name);

        assert!(parse_and_validate_manifest(&serde_json::json!({ "externalProjectId": "ep", "projectName": "ok" }).to_string().into_bytes(), "https://example.com").is_err());
        assert!(parse_and_validate_manifest(&manifest_json(vec![], vec![serde_json::json!({"externalId":"k1","name":"Bad_Name","kind":"markdown"})]), "https://example.com").is_err());
        assert!(parse_and_validate_manifest(&manifest_json(vec![], vec![serde_json::json!({"externalId":"k1","name":"good-name","kind":"exe"})]), "https://example.com").is_err());
        assert!(parse_and_validate_manifest(&manifest_json(vec![], vec![serde_json::json!({"externalId":"k1","name":"good-name","kind":"markdown","scope":["bad-scope"]})]), "https://example.com").is_err());
    }

    // ---------------- 信任文件与侧车 ----------------

    #[test]
    fn trust_file_roundtrip_dedup_and_corrupt_fallback() {
        let tmp = TempGuard::new("trust");
        assert!(read_trust(&tmp.dir).is_empty());
        add_trust(&tmp.dir, "https://a.example.com").unwrap();
        let list = add_trust(&tmp.dir, "https://a.example.com").unwrap();
        assert_eq!(list, vec!["https://a.example.com".to_string()]);
        add_trust(&tmp.dir, "http://10.0.0.1:8080").unwrap();
        assert_eq!(read_trust(&tmp.dir).len(), 2);
        assert!(is_trusted(&tmp.dir, "http://10.0.0.1:8080"));
        assert!(!tmp.dir.join("managed-import-trust.json.tmp").exists());

        // 损坏文件按空列表读
        fs::write(tmp.dir.join("managed-import-trust.json"), b"{broken").unwrap();
        assert!(read_trust(&tmp.dir).is_empty());
    }

    #[test]
    fn sidecar_camel_case_serialization_roundtrip() {
        let tmp = TempGuard::new("sidecar");
        let pdir = tmp.dir.join("proj");
        fs::create_dir_all(&pdir).unwrap();
        assert!(read_sidecar(&pdir).is_none());
        let mut sc = new_sidecar("https://a.example.com", "ep-1");
        sc.servers.insert("ext-s1".to_string(), SidecarServer { local_id: "srv-1".to_string() });
        sc.skills.insert("ext-k1".to_string(), SidecarSkill { name: "demo-skill".to_string(), version: Some("1.0".to_string()), dir_sha256: "abc".to_string() });
        write_sidecar(&pdir, &sc).unwrap();
        let raw = fs::read_to_string(pdir.join(".aishell").join("managed-import.json")).unwrap();
        assert!(raw.contains("externalProjectId") && raw.contains("lastImportAt") && raw.contains("dirSha256") && raw.contains("localId"));
        assert!(!pdir.join(".aishell").join("managed-import.json.tmp").exists());
        let back = read_sidecar(&pdir).unwrap();
        assert_eq!(back.servers["ext-s1"].local_id, "srv-1");
        assert_eq!(back.skills["ext-k1"].name, "demo-skill");
    }

    // ---------------- 深链队列 / 会话管理器纯状态 ----------------

    #[test]
    fn inbox_drain_preserves_links_filters_expired_and_refreshes_trust() {
        let mgr = ManagedImportManager::default();
        let now = Instant::now();
        {
            let mut links = mgr.links.lock().unwrap();
            links.insert("n1".to_string(), PendingLink { nonce: "n1".to_string(), origin: "https://a.example.com".to_string(), is_http: false, ticket: "tk1".to_string(), created_at: now });
            links.insert("expired".to_string(), PendingLink { nonce: "expired".to_string(), origin: "https://old.example.com".to_string(), is_http: false, ticket: "tk2".to_string(), created_at: now - Duration::from_secs(16 * 60) });
        }
        {
            let mut inbox = mgr.inbox.lock().unwrap();
            inbox.push_back(ManagedImportIncoming { nonce: "n1".to_string(), origin: "https://a.example.com".to_string(), is_http: false, trusted: false });
            inbox.push_back(ManagedImportIncoming { nonce: "expired".to_string(), origin: "https://old.example.com".to_string(), is_http: false, trusted: false });
        }
        let trust = vec!["https://a.example.com".to_string()];
        let drained = drain_inbox(&mgr, &trust, now).unwrap();
        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].nonce, "n1");
        assert!(drained[0].trusted);
        // inbox 已清空、links 保留供 confirm 使用、过期 links 已清理
        assert!(mgr.inbox.lock().unwrap().is_empty());
        assert!(mgr.links.lock().unwrap().contains_key("n1"));
        assert!(!mgr.links.lock().unwrap().contains_key("expired"));
        assert!(drain_inbox(&mgr, &trust, now).unwrap().is_empty());
    }

    #[test]
    fn prepared_session_take_once_and_expiry_error_message() {
        let mgr = ManagedImportManager::default();
        let manifest = parse_and_validate_manifest(&manifest_json(vec![server_json("s1", "h1")], vec![]), "https://example.com").unwrap();
        {
            let mut pm = mgr.prepared.lock().unwrap();
            pm.insert("sess-1".to_string(), PreparedImport { created_at: Instant::now(), origin: "https://example.com".to_string(), is_http: false, manifest: manifest.clone() });
            pm.insert("sess-old".to_string(), PreparedImport { created_at: Instant::now() - Duration::from_secs(31 * 60), origin: "https://example.com".to_string(), is_http: false, manifest });
        }
        assert!(take_prepared_session(&mgr, "sess-1").is_ok());
        assert_eq!(take_prepared_session(&mgr, "sess-1").err().unwrap(), EXPIRED_SESSION_MSG);
        assert_eq!(take_prepared_session(&mgr, "sess-old").err().unwrap(), EXPIRED_SESSION_MSG);
        assert!(mgr.prepared.lock().unwrap().is_empty());
    }

    // ---------------- 目录哈希 ----------------

    #[test]
    fn dir_sha256_stable_order_sensitive_and_none_for_missing() {
        let tmp = TempGuard::new("hash");
        let a = tmp.dir.join("a");
        let b = tmp.dir.join("b");
        fs::create_dir_all(a.join("sub")).unwrap();
        fs::create_dir_all(b.join("sub")).unwrap();
        // 不同写入顺序
        fs::write(a.join("z.txt"), b"zzz").unwrap();
        fs::write(a.join("sub").join("a.txt"), b"aaa").unwrap();
        fs::write(a.join("SKILL.md"), b"md").unwrap();
        fs::write(b.join("SKILL.md"), b"md").unwrap();
        fs::write(b.join("sub").join("a.txt"), b"aaa").unwrap();
        fs::write(b.join("z.txt"), b"zzz").unwrap();
        assert_eq!(dir_sha256(&a), dir_sha256(&b));
        fs::write(b.join("sub").join("a.txt"), b"changed").unwrap();
        assert_ne!(dir_sha256(&a), dir_sha256(&b));
        assert_eq!(dir_sha256(&tmp.dir.join("not-exist")), None);
    }

    // ---------------- ZIP 安全与安装 ----------------

    #[test]
    fn zip_rejects_traversal_absolute_backslash_and_drive_colon() {
        for bad in ["../evil.txt", "sub/../../evil.txt", "a\\..\\evil.txt", "/abs.txt", "C:/evil.txt", "./sub/../../evil.txt"] {
            let bytes = make_zip(&[(bad, b"x")]);
            let tmp = TempGuard::new("zip-bad");
            let stg = tmp.dir.join("staging");
            let err = extract_zip_safely(&bytes, &stg).unwrap_err();
            assert!(err.contains("拒绝解压") || err.contains("路径"), "{bad} 报错信息: {err}");
            assert!(!tmp.dir.join("evil.txt").exists());
        }
    }

    #[test]
    fn zip_rejects_symlink_entries() {
        let bytes = make_symlink_zip("link.txt", "../../outside");
        // 先确认构造出的条目在 zip crate 视角确实是 symlink
        let mut ar = zip::ZipArchive::new(std::io::Cursor::new(&bytes)).unwrap();
        assert!(ar.by_index(0).unwrap().is_symlink());
        drop(ar);
        let tmp = TempGuard::new("zip-link");
        let err = extract_zip_safely(&bytes, &tmp.dir.join("stg")).unwrap_err();
        assert!(err.contains("符号链接") || err.contains("symlink"), "{err}");
    }

    #[test]
    fn zip_requires_skill_md_root_or_single_top_dir() {
        let tmp = TempGuard::new("zip-nomd");
        let item = ManifestSkill {
            external_id: "k1".to_string(), name: "demo-skill".to_string(), version: None, kind: "zip".to_string(),
            content: None, download_url: None, sha256: None, scope: None,
        };
        let bytes = make_zip(&[("README.md", b"no skill md here")]);
        let err = install_zip_from_bytes(&tmp.dir.join("skills"), &bytes, &item, &["all".to_string()]).unwrap_err();
        assert!(err.contains("ZIP 包根目录（或唯一顶层目录）必须包含 SKILL.md"));

        // 两个顶层目录，均非唯一内容根
        let md = sample_md("demo-skill");
        let bytes2 = make_zip(&[("d1/SKILL.md", md.as_bytes()), ("d2/SKILL.md", md.as_bytes())]);
        assert!(install_zip_from_bytes(&tmp.dir.join("skills"), &bytes2, &item, &["all".to_string()]).is_err());
    }

    #[test]
    fn zip_installs_root_and_subdir_layout_with_scope_and_replaces_cleanly() {
        let tmp = TempGuard::new("zip-ok");
        let root_skills = tmp.dir.join("skills");
        let item = ManifestSkill {
            external_id: "k1".to_string(), name: "demo-skill".to_string(), version: Some("2.0".to_string()), kind: "zip".to_string(),
            content: None, download_url: None, sha256: None, scope: Some(vec!["local".to_string()]),
        };

        // 1. 根目录直接含 SKILL.md 布局
        let md = sample_md("demo-skill");
        let zip1 = make_zip(&[("SKILL.md", md.as_bytes()), ("scripts/run.py", b"print(1)")]);
        install_zip_from_bytes(&root_skills, &zip1, &item, &effective_scope(&item.scope)).unwrap();
        let target = root_skills.join("demo-skill");
        assert!(target.join("scripts").join("run.py").is_file());
        let t1 = fs::read_to_string(target.join("SKILL.md")).unwrap();
        assert!(t1.contains("local"), "scope 未写入: {t1}");
        assert_eq!(crate::skills::skill_name_of(&t1).unwrap(), "demo-skill");

        // 2. 覆盖安装：内容根为 sub/<name>/，含附属文件，替换后旧附属文件消失且无备份/暂存残留
        fs::write(target.join("stale.txt"), b"old").unwrap();
        let md2 = sample_md("demo-skill").replace("正文内容", "新版正文");
        let zip2 = make_zip(&[("demo-skill/SKILL.md", md2.as_bytes()), ("demo-skill/assets/a.txt", b"asset")]);
        install_zip_from_bytes(&root_skills, &zip2, &item, &effective_scope(&item.scope)).unwrap();
        assert!(!target.join("stale.txt").exists());
        assert!(target.join("assets").join("a.txt").is_file());
        assert!(!target.join("scripts").exists());
        let t2 = fs::read_to_string(target.join("SKILL.md")).unwrap();
        assert!(t2.contains("新版正文") && t2.contains("local"));
        let leftover: Vec<String> = fs::read_dir(&root_skills).unwrap().filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.starts_with(".managed-")).collect();
        assert!(leftover.is_empty(), "残留临时目录: {leftover:?}");

        // 3. name 不一致失败时绝不破坏已有目标目录
        let wrong_md = sample_md("other-skill");
        let zip3 = make_zip(&[("SKILL.md", wrong_md.as_bytes())]);
        let err = install_zip_from_bytes(&root_skills, &zip3, &item, &["all".to_string()]).unwrap_err();
        assert_eq!(err, "Skill 文件内名称与清单不一致");
        assert!(fs::read_to_string(target.join("SKILL.md")).unwrap().contains("新版正文"));
        assert!(target.join("assets").join("a.txt").is_file());
    }

    #[test]
    fn markdown_skill_sha_scope_and_zip_sha_validation() {
        let tmp = TempGuard::new("skill-sha");
        let root = tmp.dir.join("skills");
        let rt = tokio::runtime::Runtime::new().unwrap();

        let bad_md_sha = sha_hex(b"different");
        let md_item = ManifestSkill {
            external_id: "m1".to_string(), name: "demo-skill".to_string(), version: None, kind: "markdown".to_string(),
            content: Some(sample_md("demo-skill")), download_url: None, sha256: Some(bad_md_sha), scope: None,
        };
        let mut client = None;
        let err = rt.block_on(install_one_skill(&root, "https://example.com", &md_item, &mut client)).unwrap_err();
        assert_eq!(err, "Skill「demo-skill」SHA-256 校验失败");

        let zip_bytes = make_zip(&[("SKILL.md", sample_md("demo-skill").as_bytes())]);
        let zip_item = ManifestSkill {
            external_id: "z1".to_string(), name: "demo-skill".to_string(), version: None, kind: "zip".to_string(),
            content: Some(base64::engine::general_purpose::STANDARD.encode(&zip_bytes)),
            download_url: None, sha256: Some(sha_hex(b"not-zip")), scope: None,
        };
        let err = rt.block_on(install_one_skill(&root, "https://example.com", &zip_item, &mut client)).unwrap_err();
        assert_eq!(err, "Skill「demo-skill」SHA-256 校验失败");

        // markdown 正常安装 + scope 覆盖且保留目录内附属文件
        let extra_dir = root.join("demo-skill");
        fs::create_dir_all(&extra_dir).unwrap();
        fs::write(extra_dir.join("keep.txt"), b"keep").unwrap();
        let mut ok_item = md_item.clone();
        ok_item.sha256 = None;
        ok_item.scope = Some(vec!["remote:web-01".to_string(), "local".to_string()]);
        rt.block_on(install_one_skill(&root, "https://example.com", &ok_item, &mut client)).unwrap();
        let out = fs::read_to_string(extra_dir.join("SKILL.md")).unwrap();
        assert!(out.contains("remote:web-01") && out.contains("local"));
        assert!(extra_dir.join("keep.txt").exists());

        // ZIP 缺下载地址且 content 为空
        let empty_zip = ManifestSkill {
            external_id: "z2".to_string(), name: "demo-skill".to_string(), version: None, kind: "zip".to_string(),
            content: None, download_url: None, sha256: None, scope: None,
        };
        let err = rt.block_on(install_one_skill(&root, "https://example.com", &empty_zip, &mut client)).unwrap_err();
        assert_eq!(err, "Skill ZIP 缺少下载地址");
    }

    #[test]
    fn skill_download_url_same_origin_enforced() {
        assert!(resolve_download_url("http://10.0.0.1:8080", "/api/aishell/v1/skills/a.zip").is_ok());
        assert!(resolve_download_url("http://10.0.0.1:8080", "skills/a.zip").is_ok());
        assert!(resolve_download_url("https://example.com", "https://example.com:443/a.zip").is_ok());
        assert_eq!(
            resolve_download_url("http://10.0.0.1:8080", "http://10.0.0.1:9090/a.zip").unwrap_err(),
            "Skill 下载地址必须与来源站点同源",
        );
        assert_eq!(
            resolve_download_url("http://10.0.0.1:8080", "https://10.0.0.1:8080/a.zip").unwrap_err(),
            "Skill 下载地址必须与来源站点同源",
        );
        assert_eq!(
            resolve_download_url("http://10.0.0.1:8080", "http://evil.com/a.zip").unwrap_err(),
            "Skill 下载地址必须与来源站点同源",
        );
        assert_eq!(
            resolve_download_url("http://10.0.0.1:8080", "http://user@10.0.0.1:8080/a.zip").unwrap_err(),
            "Skill 下载地址必须与来源站点同源",
        );
    }

    // ---------------- 项目匹配与 first_run ----------------

    #[test]
    fn find_existing_project_two_pass_rules() {
        let tmp = TempGuard::new("proj-match");
        let store = tmp.store();

        // 项目 P1：同名但侧车属于别的 origin
        let p1_dir = tmp.dir.join("p1");
        fs::create_dir_all(p1_dir.join(".aishell")).unwrap();
        let mut sc1 = new_sidecar("https://other.example.com", "other-ep");
        sc1.version = 1;
        write_sidecar(&p1_dir, &sc1).unwrap();
        store.upsert_project(Project {
            id: "proj-p1".to_string(), name: "托管项目A".to_string(), path: Some(p1_dir.to_string_lossy().into_owned()),
            server_ids: vec![], quick_commands: vec![], folder: String::new(), ai_mode: Default::default(), pinned: false,
        }).unwrap();

        assert!(find_existing_project(&store, "https://a.example.com", "ext-proj-1", "托管项目A").is_none());

        // 项目 P2：同名、无侧车 → 第二遍同名回退命中
        let p2_dir = tmp.dir.join("p2");
        fs::create_dir_all(&p2_dir).unwrap();
        store.upsert_project(Project {
            id: "proj-p2".to_string(), name: "托管项目A".to_string(), path: Some(p2_dir.to_string_lossy().into_owned()),
            server_ids: vec![], quick_commands: vec![], folder: String::new(), ai_mode: Default::default(), pinned: false,
        }).unwrap();
        assert_eq!(find_existing_project(&store, "https://a.example.com", "ext-proj-1", "托管项目A").unwrap().id, "proj-p2");

        // 项目 P3：侧车 origin+externalProjectId 完全一致 → 第一遍精确命中优先于第二遍同名
        let p3_dir = tmp.dir.join("p3");
        fs::create_dir_all(p3_dir.join(".aishell")).unwrap();
        write_sidecar(&p3_dir, &new_sidecar("https://a.example.com", "ext-proj-1")).unwrap();
        store.upsert_project(Project {
            id: "proj-p3".to_string(), name: "另一个名字".to_string(), path: Some(p3_dir.to_string_lossy().into_owned()),
            server_ids: vec![], quick_commands: vec![], folder: String::new(), ai_mode: Default::default(), pinned: false,
        }).unwrap();
        assert_eq!(find_existing_project(&store, "https://a.example.com", "ext-proj-1", "托管项目A").unwrap().id, "proj-p3");
    }

    #[test]
    fn first_run_status_uses_memory_secrets_and_workspace() {
        let tmp = TempGuard::new("firstrun");
        let st = test_store(tmp.dir.clone());
        let s0 = compute_first_run_status(&st);
        assert!(!s0.workspace_configured && !s0.has_llm_api_key && s0.needs_wizard);

        let mut s = st.settings();
        s.workspace_dir = Some(tmp.ws.to_string_lossy().into_owned());
        st.save_settings(s, Some("sk-test-key"), None).unwrap();
        let s1 = compute_first_run_status(&st);
        assert!(s1.workspace_configured && s1.has_llm_api_key && !s1.needs_wizard);
    }

    // ---------------- apply 幂等 / 堡垒机 / 防复活 tombstone / Skill 生命周期 ----------------

    fn make_prepared(origin: &str, manifest: Manifest) -> PreparedImport {
        PreparedImport { created_at: Instant::now(), origin: origin.to_string(), is_http: origin.starts_with("http://"), manifest }
    }

    #[tokio::test]
    async fn apply_idempotent_password_bastion_and_tombstone_lifecycle() {
        let tmp = TempGuard::new("apply-full");
        let store = tmp.store();
        let ssh = crate::ssh::SshManager::new(store.clone());
        let origin = "https://panel.example.com";

        let mut bastion = server_json("b1", "10.0.0.1");
        bastion["name"] = serde_json::json!("跳板机");
        bastion["isBastion"] = serde_json::json!(true);
        let mut child = server_json("c1", "10.0.0.2");
        child["bastionExternalId"] = serde_json::json!("b1");
        child["tags"] = serde_json::json!(["生产", "web"]);
        let s3 = server_json("s3", "10.0.0.3");
        let manifest = parse_and_validate_manifest(&manifest_json(vec![bastion, child, s3], vec![]), origin).unwrap();
        let prep = make_prepared(origin, manifest);

        // 第一次导入：全部密码必填，堡垒机密码也正常保存
        let pv = build_preview(&store, "sess-a", origin, false, &prep.manifest, find_existing_project(&store, origin, "ext-proj-1", &prep.manifest.project_name).as_ref());
        assert_eq!(pv.servers.len(), 3);
        assert!(pv.servers.iter().all(|s| s.status == "new"));
        assert_eq!(pv.servers[1].bastion_name.as_deref(), Some("跳板机"));

        let mut choices = choice_from_preview(&pv, None);
        choices[0].password = Some("pw-bastion-1".to_string());
        choices[1].password = Some("pw-child-1".to_string());
        choices[2].password = Some("pw-s3-1".to_string());
        choices[2].include = false; // s3 本次不导入
        let r1 = apply_import_inner(&store, &ssh, &ApplyImportRequest {
            session_id: "sess-a".to_string(), project_name: pv.project_name.clone(), servers: choices, skills: vec![],
        }, &prep).await.unwrap();
        assert_eq!(r1.imported_servers, 2);
        assert_eq!(r1.updated_servers, 0);
        assert_eq!(r1.skipped_servers, vec!["s3".to_string()]);

        let proj = store.project(&r1.project_id).unwrap();
        assert_eq!(proj.server_ids.len(), 2);
        let pdir = PathBuf::from(proj.path.clone().unwrap());
        let sc = read_sidecar(&pdir).unwrap();
        assert_eq!(sc.servers.len(), 2);
        assert!(sc.servers.contains_key("b1") && sc.servers.contains_key("c1") && !sc.servers.contains_key("s3"));

        let b_local = sc.servers["b1"].local_id.clone();
        let c_local = sc.servers["c1"].local_id.clone();
        let c_srv = store.server(&c_local).unwrap();
        assert_eq!(c_srv.bastion_id.as_deref(), Some(b_local.as_str()));
        assert_eq!(store.read_server_secret(&c_srv).unwrap(), "pw-child-1");

        // 密码绝不写进 aishell.json
        let json_disk = fs::read_to_string(store.config_dir().join("aishell.json")).unwrap();
        assert!(!json_disk.contains("pw-child-1") && !json_disk.contains("pw-bastion-1"));

        // 第二次导入：b1 未改密码（password=None）但存在保存密码 → 允许；修改 c1 的 username 验证匹配保留密码与 id/locked
        let pv2 = build_preview(&store, "sess-b", origin, false, &prep.manifest, find_existing_project(&store, origin, "ext-proj-1", &prep.manifest.project_name).as_ref());
        assert_eq!(pv2.existing_project_id.as_deref(), Some(r1.project_id.as_str()));
        assert!(pv2.servers.iter().filter(|s| s.external_id != "s3").all(|s| s.status == "update"));
        assert_eq!(pv2.servers[1].status, "update");
        assert!(pv2.servers[1].has_saved_password);
        assert_eq!(pv2.servers[2].status, "new");

        let mut choices2 = choice_from_preview(&pv2, None);
        choices2[1].password = Some("   ".to_string()); // 空白密码等价未填写
        choices2[1].name = "改名后的子机".to_string();
        choices2[2].include = true;
        choices2[2].password = Some("pw-s3-2".to_string());
        let r2 = apply_import_inner(&store, &ssh, &ApplyImportRequest {
            session_id: "sess-b".to_string(), project_name: "用户尝试改名".to_string(), servers: choices2, skills: vec![],
        }, &prep).await.unwrap();
        assert_eq!(r2.project_name, "托管项目A"); // 复用项目保留原名
        assert_eq!(r2.project_id, r1.project_id);
        assert_eq!(r2.imported_servers, 1);
        assert_eq!(r2.updated_servers, 2);

        let sc2 = read_sidecar(&pdir).unwrap();
        assert_eq!(sc2.servers["c1"].local_id, c_local);
        let c_srv2 = store.server(&c_local).unwrap();
        assert_eq!(c_srv2.name, "改名后的子机");
        assert_eq!(c_srv2.bastion_id.as_deref(), Some(b_local.as_str()));
        assert_eq!(store.read_server_secret(&c_srv2).unwrap(), "pw-child-1");
        assert_eq!(store.servers_all().len(), 3);

        // 本地删除 c1 → preview status = deleted_local → 未 restore 时跳过且保留 tombstone → restore=true 才恢复
        store.delete_server_with_credentials(&c_local).unwrap();
        let pv3 = build_preview(&store, "sess-c", origin, false, &prep.manifest, find_existing_project(&store, origin, "ext-proj-1", &prep.manifest.project_name).as_ref());
        let pv_c1 = pv3.servers.iter().find(|s| s.external_id == "c1").unwrap();
        assert_eq!(pv_c1.status, "deleted_local");
        assert!(!pv_c1.has_saved_password);

        let mut ch_tomb = choice_from_preview(&pv3, Some("unused"));
        for c in &mut ch_tomb {
            if c.external_id == "c1" { c.include = true; c.restore = false; }
        }
        let r3 = apply_import_inner(&store, &ssh, &ApplyImportRequest {
            session_id: "sess-c".to_string(), project_name: pv3.project_name.clone(), servers: ch_tomb, skills: vec![],
        }, &prep).await.unwrap();
        assert!(r3.skipped_servers.contains(&"c1".to_string()));
        assert!(store.servers_all().iter().all(|s| s.host != "10.0.0.2"));
        assert_eq!(read_sidecar(&pdir).unwrap().servers["c1"].local_id, c_local); // tombstone 映射未被覆盖/删除

        let mut ch_restore = choice_from_preview(&pv3, None);
        for c in &mut ch_restore {
            if c.external_id == "c1" { c.include = true; c.restore = true; c.password = Some("pw-restored".to_string()); }
        }
        let r4 = apply_import_inner(&store, &ssh, &ApplyImportRequest {
            session_id: "sess-d".to_string(), project_name: pv3.project_name.clone(), servers: ch_restore, skills: vec![],
        }, &prep).await.unwrap();
        assert!(r4.imported_servers >= 1);
        let sc4 = read_sidecar(&pdir).unwrap();
        let restored_id = &sc4.servers["c1"].local_id;
        assert_ne!(restored_id, &c_local);
        let restored = store.server(restored_id).unwrap();
        assert_eq!(restored.bastion_id.as_deref(), Some(b_local.as_str()));
        assert_eq!(store.read_server_secret(&restored).unwrap(), "pw-restored");

        // 密码缺失保护：host+port+username 匹配规则 (b) —— 外部同名服务器可免密码复用其已保存密码
        let orphan = Server {
            id: "srv-external-match".to_string(), name: "外部机器".to_string(), host: "10.9.9.9".to_string(), port: 2222,
            auth_type: AuthType::Password, username: "ops".to_string(), key_path: String::new(), credential_id: None,
            locked: true, pinned: true, is_bastion: false, bastion_id: None, tags: vec![],
        };
        store.upsert_server(orphan, Some("ext-saved-pw")).unwrap();
        let m2 = parse_and_validate_manifest(
            &manifest_json(vec![{ let mut s = server_json("ext-new", "10.9.9.9"); s["port"] = serde_json::json!(2222); s["username"] = serde_json::json!("ops"); s }], vec![]),
            "https://b.example.com",
        ).unwrap();
        let prep2 = make_prepared("https://b.example.com", m2);
        let pv_b = build_preview(&store, "s-b", "https://b.example.com", false, &prep2.manifest, None);
        assert_eq!(pv_b.servers[0].status, "new");
        let req = ApplyImportRequest {
            session_id: "s-b".to_string(), project_name: "外部匹配测试".to_string(),
            servers: vec![ApplyServerChoice {
                external_id: "ext-new".to_string(), include: true, restore: false, name: "新名称".to_string(),
                host: "10.9.9.9".to_string(), username: "ops".to_string(), port: 2222, auth_type: "password".to_string(),
                key_path: String::new(), password: None,
            }],
            skills: vec![],
        };
        let rb = apply_import_inner(&store, &ssh, &req, &prep2).await.unwrap();
        assert_eq!(rb.updated_servers, 1);
        let after = store.server("srv-external-match").unwrap();
        assert!(after.locked && after.pinned);
        assert_eq!(store.read_server_secret(&after).unwrap(), "ext-saved-pw");

        // key/publickey 缺私钥路径校验精确报错
        let mut bad_key_req = req.clone();
        bad_key_req.servers[0].auth_type = "key".to_string();
        bad_key_req.servers[0].key_path = "  ".to_string();
        bad_key_req.servers[0].password = None;
        let err = apply_import_inner(&store, &ssh, &bad_key_req, &prep2).await.unwrap_err();
        assert!(err.contains("请选择私钥路径"));
    }

    #[tokio::test]
    async fn skill_status_lifecycle_new_clean_modified_existing_and_skip() {
        let tmp = TempGuard::new("skill-life");
        let store = tmp.store();
        let ssh = crate::ssh::SshManager::new(store.clone());
        let origin = "https://panel.example.com";
        let md_text = sample_md("demo-skill");
        let sk_json = serde_json::json!({ "externalId": "sk1", "name": "demo-skill", "version": "1.0.0", "kind": "markdown", "content": md_text, "scope": ["local"] });
        let manifest = parse_and_validate_manifest(&manifest_json(vec![server_json("s1", "10.0.0.1")], vec![sk_json]), origin).unwrap();
        let prep = make_prepared(origin, manifest);

        let pv0 = build_preview(&store, "p0", origin, false, &prep.manifest, None);
        assert_eq!(pv0.skills[0].status, "new");

        let mut ch = choice_from_preview(&pv0, Some("pw-s1"));
        for c in &mut ch { c.include = false; } // 不导服务器只导 skill
        let r1 = apply_import_inner(&store, &ssh, &ApplyImportRequest {
            session_id: "p1".to_string(), project_name: pv0.project_name.clone(), servers: ch.clone(),
            skills: vec![skill_choice("sk1", true)],
        }, &prep).await.unwrap();
        assert_eq!(r1.imported_skills, vec!["sk1".to_string()]);
        assert!(r1.skipped_skills.is_empty());

        let proj = store.project(&r1.project_id).unwrap();
        let pdir = PathBuf::from(proj.path.clone().unwrap());
        let existing = store.project(&r1.project_id);
        let pv1 = build_preview(&store, "p2", origin, false, &prep.manifest, existing.as_ref());
        assert_eq!(pv1.skills[0].status, "update_clean", "侧车哈希与实际目录一致应为 update_clean");

        // 用户本地修改 Skill 文件 → conflict_local_modified
        let md_path = pdir.join(".aishell").join("skills").join("demo-skill").join("SKILL.md");
        fs::write(&md_path, format!("{}\n<!-- 本地修改 -->\n", fs::read_to_string(&md_path).unwrap())).unwrap();
        let pv2 = build_preview(&store, "p3", origin, false, &prep.manifest, existing.as_ref());
        assert_eq!(pv2.skills[0].status, "conflict_local_modified");

        // selected=false 记 skippedSkills 且不覆盖本地修改与侧车哈希
        let hash_before = read_sidecar(&pdir).unwrap().skills["sk1"].dir_sha256.clone();
        let r2 = apply_import_inner(&store, &ssh, &ApplyImportRequest {
            session_id: "p4".to_string(), project_name: pv2.project_name.clone(), servers: ch,
            skills: vec![skill_choice("sk1", false)],
        }, &prep).await.unwrap();
        assert_eq!(r2.skipped_skills, vec!["sk1".to_string()]);
        assert_eq!(read_sidecar(&pdir).unwrap().skills["sk1"].dir_sha256, hash_before);

        // 另一个 externalId 指向同名本地已有技能 → conflict_existing
        let sk_json2 = serde_json::json!({ "externalId": "sk-other", "name": "demo-skill", "kind": "markdown", "content": sample_md("demo-skill") });
        let manifest2 = parse_and_validate_manifest(&manifest_json(vec![server_json("s1", "10.0.0.1")], vec![sk_json2]), origin).unwrap();
        let pv3 = build_preview(&store, "p5", origin, false, &manifest2, existing.as_ref());
        assert_eq!(pv3.skills[0].status, "conflict_existing");
    }

    // ---------------- 序列化字段名核对（绝不外泄 ticket / password / content） ----------------

    #[test]
    fn wire_struct_field_names_camel_case() {
        let inc = serde_json::to_value(ManagedImportIncoming { nonce: "n".into(), origin: "https://x".into(), is_http: true, trusted: false }).unwrap();
        assert_eq!(inc, serde_json::json!({ "nonce": "n", "origin": "https://x", "isHttp": true, "trusted": false }));

        let fs_status = serde_json::to_value(FirstRunStatus { workspace_configured: true, has_llm_api_key: false, needs_wizard: true }).unwrap();
        assert_eq!(fs_status, serde_json::json!({ "workspaceConfigured": true, "hasLlmApiKey": false, "needsWizard": true }));

        let ps = PreviewServer {
            external_id: "e".into(), name: "n".into(), host: "h".into(), port: 22, username: "u".into(), auth_type: "password".into(),
            is_bastion: false, bastion_external_id: Some("b".into()), tags: vec!["t".into()], status: "new".into(),
            has_saved_password: false, bastion_name: Some("bn".into()),
        };
        let psv = serde_json::to_value(&ps).unwrap();
        let obj = psv.as_object().unwrap();
        for k in ["externalId","name","host","port","username","authType","isBastion","bastionExternalId","tags","status","hasSavedPassword","bastionName"] {
            assert!(obj.contains_key(k), "缺少字段 {k}");
        }
        assert_eq!(obj.len(), 12);

        let pv = ManagedImportPreview {
            session_id: "s".into(), origin: "o".into(), is_http: false, external_project_id: "ep".into(), project_name: "pn".into(),
            description: None, existing_project_id: None, servers: vec![], skills: vec![],
        };
        let j = serde_json::to_string(&pv).unwrap();
        for k in ["sessionId","origin","isHttp","externalProjectId","projectName","description","existingProjectId","servers","skills"] {
            assert!(j.contains(k), "preview 缺少 {k}");
        }

        let req: ApplyImportRequest = serde_json::from_value(serde_json::json!({
            "sessionId": "s1", "projectName": "P",
            "servers": [{ "externalId": "e1", "include": true, "restore": false, "name": "n", "host": "h", "username": "u", "port": 22, "authType": "password", "keyPath": "", "password": null }],
            "skills": [{ "externalId": "k1", "selected": true }]
        })).unwrap();
        assert_eq!(req.session_id, "s1");
        assert_eq!(req.servers[0].port, 22);
        assert!(req.skills[0].selected);

        let res = serde_json::to_value(ApplyImportResult {
            project_id: "p".into(), project_name: "n".into(), imported_servers: 1, updated_servers: 2,
            skipped_servers: vec![], imported_skills: vec![], skipped_skills: vec!["x".into()],
        }).unwrap();
        assert_eq!(res, serde_json::json!({
            "projectId": "p", "projectName": "n", "importedServers": 1, "updatedServers": 2,
            "skippedServers": [], "importedSkills": [], "skippedSkills": ["x"]
        }));
    }

    // ---------------- 本机回环 HTTP 集成（redeem 一次性/禁重定向、Skill 同源下载） ----------------

    struct StubServer {
        origin: String,
        hits: Arc<Mutex<Vec<String>>>,
        stop: Arc<AtomicBool>,
        handle: Option<std::thread::JoinHandle<()>>,
    }

    impl StubServer {
        fn spawn<F>(handler: F) -> Self
        where
            F: Fn(&str, &str) -> (u16, Vec<(String, String)>, Vec<u8>) + Send + 'static,
        {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let port = listener.local_addr().unwrap().port();
            let origin = format!("http://127.0.0.1:{port}");
            let hits = Arc::new(Mutex::new(Vec::new()));
            let stop = Arc::new(AtomicBool::new(false));
            let h_hits = hits.clone();
            let h_stop = stop.clone();
            let handle = std::thread::spawn(move || {
                while !h_stop.load(Ordering::Relaxed) {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            // Windows 下 accept 的 socket 会继承 listener 的非阻塞模式，必须显式设回阻塞。
                            let _ = stream.set_nonblocking(false);
                            let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                            let mut head = Vec::new();
                            let mut byte = [0u8; 1];
                            while head.len() < 32 * 1024 {
                                match stream.read(&mut byte) {
                                    Ok(1) => {
                                        head.push(byte[0]);
                                        if head.ends_with(b"\r\n\r\n") { break; }
                                    }
                                    _ => break,
                                }
                            }
                            let head_text = String::from_utf8_lossy(&head).to_string();
                            let path = head_text.split_whitespace().nth(1).unwrap_or("/").to_string();
                            let mut content_len = 0usize;
                            for line in head_text.lines() {
                                let lower = line.to_ascii_lowercase();
                                if let Some(v) = lower.strip_prefix("content-length:") {
                                    content_len = v.trim().parse().unwrap_or(0);
                                }
                            }
                            let mut body = vec![0u8; content_len];
                            if content_len > 0 {
                                let _ = stream.read_exact(&mut body);
                            }
                            let body_text = String::from_utf8_lossy(&body).to_string();
                            h_hits.lock().unwrap().push(format!("{path} {body_text}"));
                            let (status, extra, payload) = handler(&path, &body_text);
                            let reason = match status { 200 => "OK", 302 => "Found", 404 => "Not Found", _ => "Status" };
                            let mut resp = format!("HTTP/1.1 {status} {reason}\r\nConnection: close\r\nContent-Length: {}\r\n", payload.len());
                            for (k, v) in extra {
                                resp.push_str(&format!("{k}: {v}\r\n"));
                            }
                            resp.push_str("\r\n");
                            let _ = stream.write_all(resp.as_bytes());
                            let _ = stream.write_all(&payload);
                            let _ = stream.flush();
                        }
                        Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(5));
                        }
                        Err(_) => break,
                    }
                }
            });
            Self { origin, hits, stop, handle: Some(handle) }
        }
    }

    impl Drop for StubServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    #[tokio::test]
    async fn confirm_source_redeems_once_rejects_redirect_and_apply_via_session() {
        let tmp = TempGuard::new("redeem-http");
        let store = tmp.store();
        let manifest_body = manifest_json(
            vec![server_json("s1", "10.10.10.1")],
            vec![serde_json::json!({ "externalId": "sk-dl", "name": "dl-skill", "kind": "markdown", "downloadUrl": "/skills/dl-skill.md" })]
        );
        let mb_clone = manifest_body.clone();
        let srv = StubServer::spawn(move |path, body| {
            if path == "/api/aishell/v1/import/redeem" {
                if !body.contains("\"ticket\":\"ticket-live-1\"") {
                    return (400, vec![], format!("unexpected body: {body}").into_bytes());
                }
                (200, vec![("Content-Type".to_string(), "application/json".to_string())], mb_clone.clone())
            } else if path == "/redirect" {
                (302, vec![("Location".to_string(), "/evil-target".to_string())], b"redirecting".to_vec())
            } else if path == "/skills/dl-skill.md" {
                (200, vec![], sample_md("dl-skill").into_bytes())
            } else {
                (404, vec![], b"not found".to_vec())
            }
        });

        let mgr = ManagedImportManager::default();
        let now = Instant::now();
        mgr.links.lock().unwrap().insert("nonce-live".to_string(), PendingLink {
            nonce: "nonce-live".to_string(), origin: format!("{}/", srv.origin), is_http: true, ticket: "ticket-live-1".to_string(), created_at: now,
        });
        mgr.inbox.lock().unwrap().push_back(ManagedImportIncoming { nonce: "nonce-live".to_string(), origin: srv.origin.clone(), is_http: true, trusted: false });

        let pv = confirm_source_inner("nonce-live".to_string(), true, &mgr, &store).await.unwrap();
        assert_eq!(pv.origin, srv.origin);
        assert!(pv.is_http);
        assert!(is_trusted(store.config_dir(), &srv.origin));
        assert!(!mgr.links.lock().unwrap().contains_key("nonce-live"));
        assert!(mgr.inbox.lock().unwrap().is_empty());
        assert!(mgr.prepared.lock().unwrap().contains_key(&pv.session_id));

        // 票据一次性：同一 nonce 第二次 confirm 直接报 EXPIRED_LINK_MSG，不再请求 redeem
        let err = confirm_source_inner("nonce-live".to_string(), false, &mgr, &store).await.unwrap_err();
        assert_eq!(err, EXPIRED_LINK_MSG);

        // 3xx 重定向拒绝且不跟随 Location：单独起一个固定返回 302 的来源服务
        drop(srv);

        let srv2 = StubServer::spawn(|_path, _body| {
            (302, vec![("Location".to_string(), "https://evil.example.com/steal".to_string())], b"go".to_vec())
        });
        mgr.links.lock().unwrap().insert("nonce-redir".to_string(), PendingLink {
            nonce: "nonce-redir".to_string(), origin: srv2.origin.clone(), is_http: true, ticket: "tk-redir".to_string(), created_at: Instant::now(),
        });
        let err2 = confirm_source_inner("nonce-redir".to_string(), false, &mgr, &store).await.unwrap_err();
        assert_eq!(err2, "来源服务器返回重定向，托管导入不支持重定向");
        assert_eq!(srv2.hits.lock().unwrap().len(), 1); // 未跟随到其它主机/路径

        // 非 2xx 带 HTTP 状态码与摘要
        let srv3 = StubServer::spawn(|_path, _body| (404, vec![], "票据不存在或已使用".as_bytes().to_vec()));
        mgr.links.lock().unwrap().insert("nonce-404".to_string(), PendingLink {
            nonce: "nonce-404".to_string(), origin: srv3.origin.clone(), is_http: true, ticket: "tk404".to_string(), created_at: Instant::now(),
        });
        let err3 = confirm_source_inner("nonce-404".to_string(), false, &mgr, &store).await.unwrap_err();
        assert!(err3.contains("404") && err3.contains("票据不存在或已使用"), "{err3}");

        // apply + 同源 downloadUrl 下载安装 markdown Skill
        let ssh = crate::ssh::SshManager::new(store.clone());
        // 注意：必须同源 —— 使用 srv4 的 origin 作为 manifest 来源 origin。
        // 重新生成 manifest 不需要 downloadUrl 指向旧端口，因此这里新建 manifest。
        let srv4 = StubServer::spawn(|path, _body| {
            if path == "/skills/dl-skill.md" {
                (200, vec![], sample_md("dl-skill").into_bytes())
            } else {
                (404, vec![], b"missing".to_vec())
            }
        });
        let sk_json = serde_json::json!({ "externalId": "sk-dl", "name": "dl-skill", "kind": "markdown", "downloadUrl": "/skills/dl-skill.md", "scope": ["local"] });
        let manifest_dl = parse_and_validate_manifest(&manifest_json(vec![server_json("s1", "10.10.10.1")], vec![sk_json]), &srv4.origin).unwrap();
        let pv_dl = build_preview(&store, "sess-dl", &srv4.origin, true, &manifest_dl, None);
        // 跨源拒绝：把 downloadUrl 指向 127.0.0.1 的别名 localhost（不同 host_str）
        let port4: u16 = srv4.origin.rsplit(':').next().unwrap().parse().unwrap();
        let mut evil_manifest = manifest_dl.clone();
        evil_manifest.skills[0].download_url = Some(format!("http://localhost:{port4}/skills/dl-skill.md"));
        let prep_evil = make_prepared(&srv4.origin, evil_manifest);
        let req_evil = ApplyImportRequest {
            session_id: "s-evil".to_string(), project_name: "同源校验".to_string(),
            servers: choice_from_preview(&pv_dl, Some("pw1")),
            skills: vec![skill_choice("sk-dl", true)],
        };
        let err_evil = apply_import_inner(&store, &ssh, &req_evil, &prep_evil).await.unwrap_err();
        assert_eq!(err_evil, "Skill 下载地址必须与来源站点同源");

        // 同源下载成功
        let prep_ok = make_prepared(&srv4.origin, manifest_dl);
        let req_ok = ApplyImportRequest {
            session_id: "s-ok".to_string(), project_name: pv_dl.project_name.clone(),
            servers: choice_from_preview(&pv_dl, Some("pw1")),
            skills: vec![skill_choice("sk-dl", true)],
        };
        let ok_res = apply_import_inner(&store, &ssh, &req_ok, &prep_ok).await.unwrap();
        assert_eq!(ok_res.imported_skills, vec!["sk-dl".to_string()]);
        let proj = store.project(&ok_res.project_id).unwrap();
        let md_installed = PathBuf::from(proj.path.unwrap()).join(".aishell").join("skills").join("dl-skill").join("SKILL.md");
        assert!(fs::read_to_string(md_installed).unwrap().contains("local"));
    }
}
