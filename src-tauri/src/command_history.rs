//! 命令历史：本地终端与 SSH 终端中提交的命令记录，供输入补全与历史标签页使用。
//!
//! 独立存储 `<config_dir>/command-history.json`（与 aishell.json 分离：写入频繁、
//! 丢失不可惜，避免撑大主配置），不进 AppState；内存 Mutex 查询，变更后先写
//! `.tmp` 再 rename 原子替换（同 store.rs persist_locked 的 Windows 兼容写法）。
//!
//! 与后端接口点：前端 api.ts 的 `command_history_record / command_history_complete /
//! command_history_list / command_history_delete / command_history_clear` 五个命令。
//! 隐私规则统一在 [`should_store_command`] 实施：疑似凭据命令整条忽略（不落盘、
//! 不出现在补全/历史里），宁可少记也不泄露。

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::store::Store;

/// 历史文件（config_dir 下，与 aishell.json 平级）
const HISTORY_FILE: &str = "command-history.json";
/// 容量上限：超出后丢弃最久未使用的条目（按 MRU 序截尾）
const MAX_ENTRIES: usize = 5000;
/// 单条命令长度上限（字符数，不是字节）；超长多半是粘贴内容，不记
const MAX_COMMAND_CHARS: usize = 4000;
/// 补全默认/最大返回条数
const DEFAULT_COMPLETE_LIMIT: u32 = 8;
const MAX_COMPLETE_LIMIT: u32 = 50;
/// 历史列表默认/最大返回条数
const DEFAULT_LIST_LIMIT: u32 = 200;
const MAX_LIST_LIMIT: u32 = 1000;

/// 命令来源：`local`（本地终端）/ `ssh`（远程终端）。其他值拒绝。
const KINDS: [&str; 2] = ["local", "ssh"];

/// 命令历史条目（前端契约；serde camelCase，字段严格为这四个）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandHistoryEntry {
    /// 完整单行命令（已 trim；作为去重键）
    pub command: String,
    /// 最近一次执行时间（epoch millis，与前端 Date 对齐）
    pub last_used_at: u64,
    /// 累计执行次数
    pub use_count: u64,
    /// 来源：local / ssh
    pub kind: String,
}

// ---------------------------------------------------------------- 纯函数（便于单测）

/// 当前 epoch millis（系统时间异常时回退 0，不 panic）
fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 来源归一化：仅接受 local/ssh（大小写与首尾空白宽容），其余返回中文错误。
fn normalize_kind(kind: &str) -> Result<&'static str, String> {
    match kind.trim().to_ascii_lowercase().as_str() {
        "local" => Ok("local"),
        "ssh" => Ok("ssh"),
        other => Err(format!("未知命令来源类型「{other}」（仅支持 local/ssh）")),
    }
}

/// 历史文件里存的 kind 是否合法（大小写不敏感；加载清洗用）。
fn is_valid_kind(kind: &str) -> bool {
    KINDS.contains(&kind.trim().to_ascii_lowercase().as_str())
}

/// 键名是否为敏感凭据名（忽略大小写与 `_`/`-` 分隔）：
/// password / passwd / passphrase / token / secret / apikey / accesskey / privatekey。
fn is_sensitive_key(key: &str) -> bool {
    // "API_KEY" / "api-key" / "apikey" 统一成 "apikey" 后再匹配
    let compact: String = key
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect::<String>()
        .to_ascii_lowercase();
    if compact.is_empty() {
        return false;
    }
    compact.contains("password")
        || compact.contains("passwd")
        || compact.contains("passphrase")
        || compact.contains("token")
        || compact.contains("secret")
        || compact.contains("apikey")
        || compact.contains("accesskey")
        || compact.contains("privatekey")
}

/// 单个 token 是否携带敏感键：
/// - 选项形态：`--password` / `--password=x` / `--api-key=x`（键名取 `=` 左侧）；
/// - 赋值形态：`PASSWORD=x` / `export TOKEN=x` / `db_password=x`（token 内 `=` 左侧）。
///
/// 只看键名不看值，避免把普通命令里出现的「password」单词（如提交信息）误判；
/// `sudo apt install`、`ssh -p 2222`（-p 是端口）等普通命令不受影响。
fn token_has_sensitive_key(token: &str) -> bool {
    if let Some(bare) = token.strip_prefix('-') {
        let bare = bare.trim_start_matches('-');
        let key = bare.split_once('=').map(|(k, _)| k).unwrap_or(bare);
        return is_sensitive_key(key);
    }
    match token.split_once('=') {
        Some((key, _)) => is_sensitive_key(key),
        None => false,
    }
}

/// 取 token 的程序名（去引号、取路径末段、去 .exe、转小写）用于识别 mysql 系短选项。
fn program_name(token: &str) -> String {
    let token = token.trim_matches(|c| c == '"' || c == '\'');
    let base = token.rsplit(['/', '\\']).next().unwrap_or(token);
    base.to_ascii_lowercase()
        .trim_end_matches(".exe")
        .to_string()
}

/// mysql 系客户端与服务端：`-pXXX` 是密码（`-P` 才是端口），需要按其短选项语义过滤。
/// sshpass 同样用 `-p` 传密码。其他程序（如 `ssh -p 22`）的 `-p` 不是密码，不能误伤。
const SHORT_PASSWORD_FLAG_PROGRAMS: [&str; 7] = [
    "mysql",
    "mariadb",
    "mysqldump",
    "mysqladmin",
    "mysqlshow",
    "mysqlimport",
    "sshpass",
];

/// `mysql -uroot -pXXX` / `sshpass -p XXX` 形态：命令里出现相应程序，
/// 且有紧贴值或后接值的 `-p`（`-p` 单独出现是提示输入密码，不包含密码本身；
/// mysql 的裸 `-p` 后接的是库名，只有 sshpass 的 `-p` 后接密码）。
fn has_short_password_flag(tokens: &[&str]) -> bool {
    // sshpass -p <密码>：空格分隔形态
    let has_sshpass = tokens.iter().any(|t| program_name(t) == "sshpass");
    if has_sshpass
        && tokens
            .iter()
            .enumerate()
            .any(|(i, t)| *t == "-p" && tokens.get(i + 1).is_some_and(|v| !v.starts_with('-')))
    {
        return true;
    }
    let has_program = tokens
        .iter()
        .any(|t| SHORT_PASSWORD_FLAG_PROGRAMS.contains(&program_name(t).as_str()));
    if !has_program {
        return false;
    }
    tokens
        .iter()
        .any(|t| t.starts_with("-p") && !t.starts_with("--") && t.chars().count() > 2)
}

/// 命令是否允许入库：trim 后非空、单行、长度不超限，且未命中敏感凭据规则。
/// 多行命令一律忽略（粘贴的脚本/私钥块常含敏感内容）。
pub(crate) fn should_store_command(command: &str) -> bool {
    let cmd = command.trim();
    if cmd.is_empty() || cmd.chars().count() > MAX_COMMAND_CHARS {
        return false;
    }
    if cmd.contains('\r') || cmd.contains('\n') {
        return false;
    }
    let tokens: Vec<&str> = cmd.split_whitespace().collect();
    if tokens.iter().any(|t| t.eq_ignore_ascii_case("bearer")) {
        return false;
    }
    !has_short_password_flag(&tokens) && !tokens.iter().any(|t| token_has_sensitive_key(t))
}

/// 入库前归一化：trim 且通过 [`should_store_command`] 才返回 Some。
fn prepare_command(raw: &str) -> Option<String> {
    let cmd = raw.trim();
    should_store_command(cmd).then(|| cmd.to_string())
}

/// 内存里的记录动作（纯内存，便于容量测试）：命中同命令则去重置顶、次数 +1、
/// 刷新时间与来源；新命令插到 MRU 队首；超上限截尾。
fn record_entry(entries: &mut Vec<CommandHistoryEntry>, command: &str, kind: &str, now: u64) {
    match entries.iter().position(|e| e.command == command) {
        Some(pos) => {
            let mut entry = entries.remove(pos);
            entry.last_used_at = now;
            entry.use_count = entry.use_count.saturating_add(1);
            entry.kind = kind.to_string();
            entries.insert(0, entry);
        }
        None => {
            entries.insert(
                0,
                CommandHistoryEntry {
                    command: command.to_string(),
                    last_used_at: now,
                    use_count: 1,
                    kind: kind.to_string(),
                },
            );
            entries.truncate(MAX_ENTRIES);
        }
    }
}

/// 加载后的清洗：丢弃非法来源/非法命令（含疑似敏感），同命令去重（保留最近时间与来源、
/// 次数累加），按最近使用时间降序截尾。损坏条目不影响其余条目。
fn sanitize_entries(entries: Vec<CommandHistoryEntry>) -> Vec<CommandHistoryEntry> {
    let mut out: Vec<CommandHistoryEntry> = Vec::new();
    for entry in entries {
        if !is_valid_kind(&entry.kind) || !should_store_command(&entry.command) {
            continue;
        }
        let command = entry.command.trim().to_string();
        match out.iter_mut().find(|e| e.command == command) {
            Some(slot) => {
                if entry.last_used_at >= slot.last_used_at {
                    slot.last_used_at = entry.last_used_at;
                    slot.kind = entry.kind.trim().to_ascii_lowercase();
                }
                slot.use_count = slot.use_count.saturating_add(entry.use_count.max(1));
            }
            None => out.push(CommandHistoryEntry {
                command,
                last_used_at: entry.last_used_at,
                use_count: entry.use_count.max(1),
                kind: entry.kind.trim().to_ascii_lowercase(),
            }),
        }
    }
    // MRU 序（稳定排序：同时间戳条目保留文件内的先后）
    out.sort_by_key(|e| std::cmp::Reverse(e.last_used_at));
    out.truncate(MAX_ENTRIES);
    out
}

/// 读取历史文件：不存在按空历史；损坏/读取失败只记 stderr 并按空历史起步（不阻断应用）。
fn load_entries(path: &Path) -> Vec<CommandHistoryEntry> {
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Vec::new(),
        Err(e) => {
            eprintln!("读取命令历史失败（按空历史起步）: {e}");
            return Vec::new();
        }
    };
    match serde_json::from_str::<Vec<CommandHistoryEntry>>(&text) {
        Ok(entries) => sanitize_entries(entries),
        Err(e) => {
            eprintln!("命令历史文件损坏（按空历史起步）: {e}");
            Vec::new()
        }
    }
}

// ---------------------------------------------------------------- Manager

/// 命令历史管理器（独立文件，不进 AppState）。
pub struct CommandHistory {
    path: PathBuf,
    entries: Mutex<Vec<CommandHistoryEntry>>,
}

impl CommandHistory {
    /// 启动时加载 `<config_dir>/command-history.json`；任何读取/解析失败都按空历史起步。
    pub fn load(config_dir: &Path) -> Self {
        let path = config_dir.join(HISTORY_FILE);
        let entries = load_entries(&path);
        Self {
            path,
            entries: Mutex::new(entries),
        }
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Vec<CommandHistoryEntry>>, String> {
        self.entries
            .lock()
            .map_err(|_| "命令历史状态锁损坏".to_string())
    }

    /// 先写 `<文件>.tmp` 再 rename，避免半截文件（同 store.rs persist_locked）。
    fn persist_locked(&self, entries: &[CommandHistoryEntry]) -> Result<(), String> {
        let json = serde_json::to_string_pretty(entries)
            .map_err(|e| format!("序列化命令历史失败: {e}"))?;
        let tmp = self.path.with_extension("json.tmp");
        fs::write(&tmp, json).map_err(|e| format!("写入命令历史临时文件失败: {e}"))?;
        fs::rename(&tmp, &self.path).map_err(|e| format!("原子替换命令历史文件失败: {e}"))
    }

    /// 记录一条命令：空/多行/超长/疑似敏感直接忽略（返回 Ok，不影响终端主流程）。
    /// 同命令去重置顶并累加次数，超容量截尾，成功后立即原子落盘。
    pub fn record(&self, command: &str, kind: &str) -> Result<(), String> {
        let Some(command) = prepare_command(command) else {
            return Ok(());
        };
        let mut guard = self.lock()?;
        record_entry(&mut guard, &command, kind, now_millis());
        self.persist_locked(&guard)
    }

    /// 前缀补全：大小写敏感 `starts_with`，保持 MRU 序，最多 limit 条。
    pub fn complete(&self, prefix: &str, limit: usize) -> Result<Vec<CommandHistoryEntry>, String> {
        let guard = self.lock()?;
        Ok(guard
            .iter()
            .filter(|e| e.command.starts_with(prefix))
            .take(limit)
            .cloned()
            .collect())
    }

    /// 历史列表：query 大小写不敏感子串匹配命令；kind 精确过滤（空值 = 不过滤）；
    /// 保持 MRU 序，最多 limit 条。
    pub fn list(
        &self,
        query: Option<&str>,
        kind: Option<&str>,
        limit: usize,
    ) -> Result<Vec<CommandHistoryEntry>, String> {
        let query = query.unwrap_or("").trim().to_lowercase();
        let kind = kind
            .map(|k| k.trim().to_ascii_lowercase())
            .filter(|k| !k.is_empty());
        let guard = self.lock()?;
        Ok(guard
            .iter()
            .filter(|e| {
                (query.is_empty() || e.command.to_lowercase().contains(&query))
                    && kind.as_deref().is_none_or(|k| e.kind == k)
            })
            .take(limit)
            .cloned()
            .collect())
    }

    /// 按完整命令精确删除（入参 trim 后比较）；不存在时报中文错误。
    pub fn delete(&self, command: &str) -> Result<(), String> {
        let command = command.trim();
        let mut guard = self.lock()?;
        let Some(pos) = guard.iter().position(|e| e.command == command) else {
            return Err("命令历史中未找到该命令".to_string());
        };
        guard.remove(pos);
        self.persist_locked(&guard)
    }

    /// 清空历史并落盘（写空数组，重启后仍为空）。
    pub fn clear(&self) -> Result<(), String> {
        let mut guard = self.lock()?;
        guard.clear();
        self.persist_locked(&guard)
    }
}

// ---------------------------------------------------------------- Tauri 命令

/// 记录命令：受设置 `commandHistoryEnabled` 控制（关闭时不记录，直接 Ok）。
/// command 为空/多行/超长/疑似敏感时静默忽略；kind 仅 local/ssh。
#[tauri::command]
pub async fn command_history_record(
    history: State<'_, Arc<CommandHistory>>,
    store: State<'_, Arc<Store>>,
    command: String,
    kind: String,
) -> Result<(), String> {
    if !store.settings().command_history_enabled {
        return Ok(());
    }
    let kind = normalize_kind(&kind)?;
    history.record(&command, kind)
}

/// 前缀补全：默认 8 条，上限 50。
#[tauri::command]
pub async fn command_history_complete(
    history: State<'_, Arc<CommandHistory>>,
    store: State<'_, Arc<Store>>,
    prefix: String,
    limit: Option<u32>,
) -> Result<Vec<CommandHistoryEntry>, String> {
    if !store.settings().command_history_enabled {
        return Ok(Vec::new());
    }
    let limit = limit
        .unwrap_or(DEFAULT_COMPLETE_LIMIT)
        .clamp(1, MAX_COMPLETE_LIMIT) as usize;
    history.complete(&prefix, limit)
}

/// 历史列表：query 大小写不敏感子串、kind 可选过滤；默认 200 条，上限 1000。
#[tauri::command]
pub async fn command_history_list(
    history: State<'_, Arc<CommandHistory>>,
    query: Option<String>,
    kind: Option<String>,
    limit: Option<u32>,
) -> Result<Vec<CommandHistoryEntry>, String> {
    let limit = limit.unwrap_or(DEFAULT_LIST_LIMIT).clamp(1, MAX_LIST_LIMIT) as usize;
    history.list(query.as_deref(), kind.as_deref(), limit)
}

/// 按完整命令精确删除。
#[tauri::command]
pub async fn command_history_delete(
    history: State<'_, Arc<CommandHistory>>,
    command: String,
) -> Result<(), String> {
    history.delete(&command)
}

/// 清空历史并持久化。
#[tauri::command]
pub async fn command_history_clear(history: State<'_, Arc<CommandHistory>>) -> Result<(), String> {
    history.clear()
}

// ---------------------------------------------------------------- tests

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// 独立临时基目录（pid + 序号，测试间不冲突；照 notes.rs tmp_base 模式）。
    fn tmp_dir(tag: &str) -> PathBuf {
        static SEQ: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "aishell-cmdhist-{tag}-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::SeqCst)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn entry(command: &str, last_used_at: u64, use_count: u64, kind: &str) -> CommandHistoryEntry {
        CommandHistoryEntry {
            command: command.to_string(),
            last_used_at,
            use_count,
            kind: kind.to_string(),
        }
    }

    #[test]
    fn record_dedups_moves_to_front_and_counts() {
        let mut entries = Vec::new();
        record_entry(&mut entries, "ls", "local", 100);
        record_entry(&mut entries, "pwd", "local", 101);
        record_entry(&mut entries, "ls", "ssh", 102);
        assert_eq!(entries.len(), 2, "同命令应去重");
        assert_eq!(entries[0].command, "ls", "重复命令应置顶");
        assert_eq!(entries[0].last_used_at, 102);
        assert_eq!(entries[0].use_count, 2, "次数应累加");
        assert_eq!(entries[0].kind, "ssh", "来源应更新为最近一次");
        assert_eq!(entries[1].command, "pwd");
        assert_eq!(entries[1].use_count, 1);
    }

    #[test]
    fn record_truncates_capacity_dropping_oldest() {
        // 纯内存构造满容量，避免真的写 5000 次磁盘
        let mut entries: Vec<CommandHistoryEntry> = (0..MAX_ENTRIES)
            .map(|i| {
                entry(
                    &format!("cmd{i}"),
                    (MAX_ENTRIES - i) as u64, // 0 最新，队尾最旧
                    1,
                    "local",
                )
            })
            .collect();
        record_entry(&mut entries, "fresh", "ssh", u64::MAX);
        assert_eq!(entries.len(), MAX_ENTRIES, "超容量应截尾");
        assert_eq!(entries[0].command, "fresh");
        assert_eq!(entries[0].last_used_at, u64::MAX);
        assert!(
            !entries
                .iter()
                .any(|e| e.command == format!("cmd{}", MAX_ENTRIES - 1)),
            "最旧的条目应被丢弃"
        );
    }

    #[test]
    fn sensitive_commands_are_filtered() {
        // 命中即整条忽略
        assert!(!should_store_command("mysql -uroot -pS3cret db"));
        assert!(!should_store_command("mysqldump -uroot -p'p a s s' db"));
        assert!(!should_store_command("sshpass -p hunter2 ssh host"));
        assert!(!should_store_command("export GITHUB_TOKEN=ghp_xxx"));
        assert!(!should_store_command("DB_PASSWORD=hunter2 ./run.sh"));
        assert!(!should_store_command(
            "curl --password hunter2 https://example.com"
        ));
        assert!(!should_store_command("tool --password=hunter2"));
        assert!(!should_store_command("tool --api-key=abc123"));
        assert!(!should_store_command("tool --access-token abc123"));
        assert!(!should_store_command("tool --client-secret abc123"));
        assert!(!should_store_command(
            "curl -H 'Authorization: Bearer abc123' https://example.com"
        ));
        assert!(!should_store_command("echo passphrase=abc"));
        // 普通命令不得误伤（sudo / ssh -p 端口 / 参数里的 password 单词）
        assert!(should_store_command("sudo apt install -y nginx"));
        assert!(should_store_command("ssh -p 2222 user@host"));
        assert!(should_store_command(
            "mysql -P 3306 -uroot -e 'show databases'"
        ));
        assert!(should_store_command(
            "git commit -m \"fix password handling\""
        ));
        assert!(should_store_command("ls -la"));
    }

    #[test]
    fn multiline_empty_and_overlong_are_rejected() {
        assert!(!should_store_command(""));
        assert!(!should_store_command("   \t  "));
        assert!(!should_store_command("ls\necho hi"));
        assert!(!should_store_command("ls\r\necho hi"));
        assert!(!should_store_command(&"a".repeat(MAX_COMMAND_CHARS + 1)));
        assert!(should_store_command(&"a".repeat(MAX_COMMAND_CHARS)));
        // 前后空白只 trim，不影响入库内容
        assert_eq!(prepare_command("  ls -la  ").as_deref(), Some("ls -la"));
    }

    #[test]
    fn record_persists_and_reloads() {
        let dir = tmp_dir("persist");
        let history = CommandHistory::load(&dir);
        history.record("git status", "local").unwrap();
        history.record("git push origin main", "ssh").unwrap();
        history.record("git status", "ssh").unwrap();

        // 重载：顺序、次数、来源都应保留
        let reloaded = CommandHistory::load(&dir);
        let entries = reloaded.list(None, None, 100).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].command, "git status");
        assert_eq!(entries[0].use_count, 2);
        assert_eq!(entries[0].kind, "ssh");
        assert_eq!(entries[1].command, "git push origin main");
        assert_eq!(entries[1].kind, "ssh");
    }

    #[test]
    fn corrupt_history_file_starts_empty_and_recovers() {
        let dir = tmp_dir("corrupt");
        fs::write(dir.join(HISTORY_FILE), "{not valid json").unwrap();
        let history = CommandHistory::load(&dir);
        assert!(history.list(None, None, 10).unwrap().is_empty());

        // 空历史可正常记录并覆盖损坏文件
        history.record("ls", "local").unwrap();
        let reloaded = CommandHistory::load(&dir);
        assert_eq!(reloaded.list(None, None, 10).unwrap().len(), 1);
    }

    #[test]
    fn loading_filters_invalid_and_sensitive_entries() {
        let dir = tmp_dir("sanitize");
        let raw = vec![
            entry("ls", 10, 1, "LOCAL"),
            entry("mysql -uroot -pSecret", 11, 1, "ssh"),
            entry("multi\nline", 12, 1, "local"),
            entry("echo hi", 13, 1, "weird"),
            entry("ls", 9, 2, "local"),
            entry("pwd", 14, 0, "ssh"),
        ];
        fs::write(dir.join(HISTORY_FILE), serde_json::to_string(&raw).unwrap()).unwrap();
        let history = CommandHistory::load(&dir);
        let entries = history.list(None, None, 10).unwrap();
        // 敏感/多行/非法来源剔除；重复 ls 合并（时间取较新、次数累加、kind 归一化小写）
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].command, "pwd");
        assert_eq!(entries[0].use_count, 1, "useCount=0 按 1 兜底");
        assert_eq!(entries[1].command, "ls");
        assert_eq!(entries[1].last_used_at, 10);
        assert_eq!(entries[1].use_count, 3);
        assert_eq!(entries[1].kind, "local");
    }

    #[test]
    fn complete_is_case_sensitive_prefix_in_mru_order() {
        let dir = tmp_dir("complete");
        let history = CommandHistory::load(&dir);
        history.record("git status", "local").unwrap();
        history.record("git push", "local").unwrap();
        history.record("git log", "local").unwrap();
        history.record("npm test", "local").unwrap();

        let all_git = history.complete("git ", 10).unwrap();
        assert_eq!(
            all_git
                .iter()
                .map(|e| e.command.as_str())
                .collect::<Vec<_>>(),
            vec!["git log", "git push", "git status"],
            "MRU 序（最近使用在前）"
        );
        let one = history.complete("git s", 10).unwrap();
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].command, "git status");
        assert!(
            history.complete("GIT", 10).unwrap().is_empty(),
            "前缀大小写敏感"
        );
        assert_eq!(history.complete("", 2).unwrap().len(), 2, "limit 生效");
    }

    #[test]
    fn list_filters_query_kind_and_limit() {
        let dir = tmp_dir("list");
        let history = CommandHistory::load(&dir);
        history.record("docker ps", "local").unwrap();
        history.record("Docker images", "ssh").unwrap();
        history.record("ls -la", "local").unwrap();

        // query 大小写不敏感子串
        let hits = history.list(Some("DOCKER"), None, 10).unwrap();
        assert_eq!(hits.len(), 2);
        // kind 精确过滤
        let ssh = history.list(None, Some("ssh"), 10).unwrap();
        assert_eq!(ssh.len(), 1);
        assert_eq!(ssh[0].command, "Docker images");
        // query + kind 组合与 limit
        assert_eq!(
            history
                .list(Some("docker"), Some("local"), 10)
                .unwrap()
                .len(),
            1
        );
        assert_eq!(history.list(None, None, 2).unwrap().len(), 2);
        // 空 kind 视为不过滤
        assert_eq!(history.list(None, Some(""), 10).unwrap().len(), 3);
    }

    #[test]
    fn delete_is_exact_and_clear_persists() {
        let dir = tmp_dir("delete");
        let history = CommandHistory::load(&dir);
        history.record("ls -la", "local").unwrap();
        history.record("ls", "local").unwrap();

        // 完整命令精确删除；前缀不误删
        assert!(history.delete("ls -la").is_ok());
        assert_eq!(history.list(None, None, 10).unwrap().len(), 1);
        assert_eq!(
            history.delete("ls -la").unwrap_err(),
            "命令历史中未找到该命令"
        );
        let reloaded = CommandHistory::load(&dir);
        assert_eq!(
            reloaded.list(None, None, 10).unwrap().len(),
            1,
            "删除已落盘"
        );

        // 清空后文件写空数组，重载仍为空
        history.clear().unwrap();
        assert!(history.list(None, None, 10).unwrap().is_empty());
        let text = fs::read_to_string(dir.join(HISTORY_FILE)).unwrap();
        assert_eq!(text, "[]");
        assert!(CommandHistory::load(&dir)
            .list(None, None, 10)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn record_ignores_sensitive_without_writing() {
        let dir = tmp_dir("record-sensitive");
        let history = CommandHistory::load(&dir);
        history.record("export TOKEN=abc123", "local").unwrap();
        history.record("ls\necho hi", "local").unwrap();
        history.record("", "local").unwrap();
        assert!(history.list(None, None, 10).unwrap().is_empty());
        assert!(!dir.join(HISTORY_FILE).exists(), "全部忽略时不应落盘");
    }
}
