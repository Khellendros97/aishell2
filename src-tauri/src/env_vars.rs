//! 环境变量配置：元数据进 AppState，值只进 SecretStore 的 `env:<id>` 账号。

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::store::Store;

pub const ENV_NAME_MAX: usize = 128;

static NEXT_ENV_ID: AtomicU64 = AtomicU64::new(0);

/// 持久化及前端可见的环境变量元数据，刻意不提供任何值字段。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnvVarInfo {
    pub id: String,
    pub name: String,
}

pub(crate) fn account(id: &str) -> String {
    format!("env:{id}")
}

pub(crate) fn validate_name(name: &str) -> Result<(), String> {
    if name.is_empty() || name.len() > ENV_NAME_MAX {
        return Err(format!("环境变量名须为 1–{ENV_NAME_MAX} 个字符"));
    }
    if name.as_bytes().first().is_some_and(|c| !c.is_ascii_alphabetic() && *c != b'_')
        || !name.as_bytes()[1..].iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_')
    {
        return Err("环境变量名须以字母或下划线开头，且只能包含英文字母、数字或下划线".into());
    }
    Ok(())
}

pub(crate) fn validate_secret(value: &str) -> Result<(), String> {
    if value.contains('\0') {
        return Err("环境变量值不能包含 NUL 字符".into());
    }
    Ok(())
}

/// 不把值编入错误文本（包括密钥后端的错误信息）。
pub(crate) fn secret_error(action: &str) -> String {
    format!("{action}失败，请检查系统凭据存储是否可用；原环境变量未更改")
}

pub(crate) fn new_id() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let serial = NEXT_ENV_ID.fetch_add(1, Ordering::Relaxed);
    format!("env-{nanos:032x}-{}-{serial}", std::process::id())
}

/// 列表只返回 id 与名称；不读取或返回密钥，读取失败与加载失败无关。
#[tauri::command]
pub async fn env_var_list(store: State<'_, Arc<Store>>) -> Result<Vec<EnvVarInfo>, String> {
    store.env_var_list()
}

/// `value: None` 表示更新时保留原值；新建仍须提供值。命令不回传任何值。
#[tauri::command]
pub async fn env_var_save(
    store: State<'_, Arc<Store>>,
    id: Option<String>,
    name: String,
    value: Option<String>,
) -> Result<EnvVarInfo, String> {
    store.save_env_var(id, name, value)
}

#[tauri::command]
pub async fn env_var_delete(store: State<'_, Arc<Store>>, id: String) -> Result<(), String> {
    store.delete_env_var(&id)
}
