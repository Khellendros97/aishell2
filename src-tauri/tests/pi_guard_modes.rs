//! pi sidecar 黑盒集成测试（内嵌 pi RPC + 本地 mock OpenAI 流式服务，不访问真实 LLM / keyring）。
//! 升级 pi 侧车（node scripts/fetch-pi.mjs --force）后必须先跑本测试：扩展 API / RPC 事件 /
//! CLI 参数若在跨版本间变更，会在这里先暴露。
//!
//! 验证 aishell-guard.ts 三模式权限边界（计划验证项 3）：
//! - suggest：越界写（含 `../`）被拒且项目外文件不变，.aishell/ 内放行，全程无审批请求；
//! - agent：受控工具逐调用产生 `extension_ui_request(method=confirm)`，拒绝无副作用，批准才落盘；
//! - yolo：默认不发 confirm 自动执行；仅极高风险（删除目录）转人工确认；
//!   `../` 越界仍拒绝；delete_path 在扩展内执行（无动作桥请求）；
//! - `/aishell-mode` 热切换：非法值保持原模式，合法值立即生效（后续工具调用按新模式审批）。
//!
//! mock 服务行为：请求末条消息 role=tool → 回最终文本；否则按脚本队列依次下发工具调用。
//! 测试目录用系统临时目录，测试结束清理；pi.exe 缺失时跳过（先跑 scripts/fetch-pi.sh）。

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const GUARD_EXT: &str = include_str!("../src/pi_ext/aishell-guard.ts");
const PI_EXE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/resources/pi/pi.exe");
const TURN_TIMEOUT: Duration = Duration::from_secs(45);

// ---------------------------------------------------------------- 事件队列

#[derive(Default)]
struct EventQueue {
    inner: Mutex<VecDeque<Value>>,
    cv: Condvar,
    /// 全量归档（超时诊断用）
    archive: Mutex<Vec<Value>>,
}

impl EventQueue {
    fn push(&self, v: Value) {
        self.archive.lock().unwrap().push(v.clone());
        self.inner.lock().unwrap().push_back(v);
        self.cv.notify_all();
    }

    fn next(&self, timeout: Duration) -> Option<Value> {
        let mut guard = self.inner.lock().unwrap();
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(v) = guard.pop_front() {
                return Some(v);
            }
            let now = Instant::now();
            if now >= deadline {
                return None;
            }
            let (g, _) = self.cv.wait_timeout(guard, deadline - now).unwrap();
            guard = g;
        }
    }

    /// 按序消费事件，返回第一个满足谓词的事件（不匹配的丢弃）。
    fn wait_event(&self, timeout: Duration, pred: impl Fn(&Value) -> bool) -> Option<Value> {
        let deadline = Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return None;
            }
            let ev = self.next(remaining)?;
            if pred(&ev) {
                return Some(ev);
            }
        }
    }
}

// ---------------------------------------------------------------- mock OpenAI 服务

/// 工具调用脚本（每条 = JSON `{"name":...,"arguments":...}` 或 "final"），按请求顺序消费。
#[derive(Default)]
struct MockState {
    script: Mutex<VecDeque<String>>,
    /// 收到的 role=tool 消息内容（断言越界拒绝错误用）
    tool_messages: Mutex<Vec<String>>,
    /// 每次模型请求的完整 messages（steering 顺序与图片保留断言用）
    request_messages: Mutex<Vec<Vec<Value>>>,
    requests: AtomicUsize,
}

fn now_ts() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

fn sse(data: &str) -> String {
    format!("data: {data}\n\n")
}

/// 流式最终文本响应（单块 content + stop）。
fn final_payload_streaming() -> String {
    let mut s = String::new();
    s.push_str(&sse(
        &json!({
            "id": "chatcmpl-final", "object": "chat.completion.chunk", "created": now_ts(),
            "model": "test-model",
            "choices": [{"index": 0, "delta": {"role": "assistant", "content": "完成"}, "finish_reason": null}],
        })
        .to_string(),
    ));
    s.push_str(&sse(&json!({
        "id": "chatcmpl-final", "object": "chat.completion.chunk", "created": now_ts(),
        "model": "test-model",
        "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
    })
    .to_string()));
    s.push_str("data: [DONE]\n\n");
    s
}

/// 流式工具调用响应（arguments 单块下发，保证增量 JSON 合法）。
fn toolcall_payload_streaming(spec: &str) -> String {
    let v: Value = serde_json::from_str(spec).expect("脚本工具调用必须是 JSON");
    let name = v["name"].as_str().unwrap_or("write");
    let arguments = v["arguments"].as_str().unwrap_or("{}");
    let mut s = String::new();
    s.push_str(&sse(
        &json!({
            "id": "chatcmpl-tool", "object": "chat.completion.chunk", "created": now_ts(),
            "model": "test-model",
            "choices": [{"index": 0, "delta": {"role": "assistant", "content": null}, "finish_reason": null}],
        })
        .to_string(),
    ));
    s.push_str(&sse(
        &json!({
            "id": "chatcmpl-tool", "object": "chat.completion.chunk", "created": now_ts(),
            "model": "test-model",
            "choices": [{"index": 0, "delta": {"tool_calls": [
                {"index": 0, "id": "call_1", "type": "function", "function": {"name": name, "arguments": ""}}
            ]}, "finish_reason": null}],
        })
        .to_string(),
    ));
    s.push_str(&sse(&json!({
        "id": "chatcmpl-tool", "object": "chat.completion.chunk", "created": now_ts(),
        "model": "test-model",
        "choices": [{"index": 0, "delta": {"tool_calls": [
            {"index": 0, "function": {"arguments": arguments}}
        ]}, "finish_reason": null}],
    })
    .to_string()));
    s.push_str(&sse(&json!({
        "id": "chatcmpl-tool", "object": "chat.completion.chunk", "created": now_ts(),
        "model": "test-model",
        "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}],
    })
    .to_string()));
    s.push_str("data: [DONE]\n\n");
    s
}

/// 非流式回退（pi 若不带 stream 参数也能工作）。
fn final_payload_json() -> String {
    json!({
        "id": "chatcmpl-final", "object": "chat.completion", "created": now_ts(), "model": "test-model",
        "choices": [{"index": 0, "message": {"role": "assistant", "content": "完成"}, "finish_reason": "stop"}],
        "usage": {"prompt_tokens": 10, "completion_tokens": 10, "total_tokens": 20},
    })
    .to_string()
}

async fn handle_conn(mut stream: TcpStream, state: Arc<MockState>) -> std::io::Result<()> {
    eprintln!("[mock] connection accepted");
    // 读请求头 + body（Content-Length）
    let mut head = Vec::new();
    let mut tmp = [0u8; 1024];
    while !head.windows(4).any(|w| w == b"\r\n\r\n") {
        let n = stream.read(&mut tmp).await?;
        if n == 0 {
            return Ok(());
        }
        head.extend_from_slice(&tmp[..n]);
        if let Some(pos) = find_subslice(&head, b"\r\n\r\n") {
            let header_text = String::from_utf8_lossy(&head[..pos]);
            let content_length: Option<usize> = header_text
                .lines()
                .find_map(|l| {
                    let lower = l.to_lowercase();
                    lower
                        .strip_prefix("content-length:")
                        .map(|v| v.trim().parse::<usize>().ok())
                })
                .flatten();
            let body_start = pos + 4;
            let mut body = head[body_start..].to_vec();
            if let Some(len) = content_length {
                while body.len() < len {
                    let n = stream.read(&mut tmp).await?;
                    if n == 0 {
                        break;
                    }
                    body.extend_from_slice(&tmp[..n]);
                }
            }
            let body = String::from_utf8_lossy(&body).into_owned();
            state.requests.fetch_add(1, Ordering::SeqCst);
            eprintln!(
                "[mock] request #{} len={}",
                state.requests.load(Ordering::SeqCst),
                body.len()
            );

            let req: Value = serde_json::from_str(&body).unwrap_or_else(|_| json!({}));
            // 工具 schema 顶层类型校验（与真实 OpenAI 一致：parameters 必须是
            // type:"object"，否则 400）。曾因 sftp 批量参数误用 Type.Union（生成 anyOf、
            // 顶层 type:null）被真实 API 拒绝，这里把该约束固化为回归防护。
            if let Some(arr) = req["tools"].as_array() {
                for t in arr {
                    if let Some(params) = t["function"]["parameters"].as_object() {
                        let typ = params
                            .get("type")
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or("");
                        if typ != "object" {
                            let name = t["function"]["name"].as_str().unwrap_or("?");
                            let body = format!(
                                "{{\"error\":{{\"message\":\"Invalid schema for function '{}': schema must be a JSON Schema of 'type: \\\"object\\\"'\"}}}}",
                                name
                            );
                            let header = format!(
                                "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                body.len()
                            );
                            stream.write_all(header.as_bytes()).await?;
                            stream.flush().await?;
                            return Ok(());
                        }
                    }
                }
            }
            let tools: Vec<String> = req["tools"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|t| t["function"]["name"].as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            eprintln!("[mock] request tools={tools:?}");
            let messages = req["messages"].as_array().cloned().unwrap_or_default();
            state
                .request_messages
                .lock()
                .unwrap()
                .push(messages.clone());
            let last_role = messages
                .last()
                .and_then(|m| m["role"].as_str())
                .unwrap_or("");
            // 记录 role=tool 的消息内容（工具执行/拒绝结果，供断言）
            for m in &messages {
                if m["role"] == "tool" {
                    state
                        .tool_messages
                        .lock()
                        .unwrap()
                        .push(m["content"].as_str().unwrap_or("").to_string());
                }
            }
            let streaming = req["stream"].as_bool().unwrap_or(false);

            let (content_type, payload) = if last_role == "tool" {
                // 工具结果已回传：本轮收尾（最终文本）
                (
                    "text/event-stream",
                    if streaming {
                        final_payload_streaming()
                    } else {
                        final_payload_json()
                    },
                )
            } else {
                // 新一轮：按脚本下发工具调用（脚本耗尽则直接收尾）
                let spec = state.script.lock().unwrap().pop_front();
                match spec {
                    Some(s) if s.starts_with("delay:") => {
                        let millis = s[6..].parse::<u64>().unwrap_or(300);
                        tokio::time::sleep(Duration::from_millis(millis)).await;
                        (
                            "text/event-stream",
                            if streaming {
                                final_payload_streaming()
                            } else {
                                final_payload_json()
                            },
                        )
                    }
                    Some(s) if s != "final" => {
                        let p = toolcall_payload_streaming(&s);
                        ("text/event-stream", p)
                    }
                    _ => (
                        "text/event-stream",
                        if streaming {
                            final_payload_streaming()
                        } else {
                            final_payload_json()
                        },
                    ),
                }
            };
            // 统一按 SSE 返回（pi 的 openai-completions 以 stream 方式解析）
            let _ = content_type;
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                payload.len()
            );
            eprintln!(
                "[mock] respond last_role={last_role} payload_len={}",
                payload.len()
            );
            stream.write_all(header.as_bytes()).await?;
            stream.write_all(payload.as_bytes()).await?;
            stream.flush().await?;
            return Ok(());
        }
    }
    Ok(())
}

fn find_subslice(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

// ---------------------------------------------------------------- pi 进程句柄

struct Pi {
    child: Child,
    stdin: ChildStdin,
    queue: Arc<EventQueue>,
    confirm_count: Arc<AtomicUsize>,
    action_count: Arc<AtomicUsize>,
}

impl Pi {
    fn spawn(project_dir: &Path, agent_dir: &Path, mock_url: &str, mode: &str) -> Option<Pi> {
        Self::spawn_full(project_dir, agent_dir, mock_url, mode, &[], &[])
    }

    /// 技能探针用：额外追加 pi 参数（--no-skills / --skill）与环境变量（AISHELL_*_DIRS）。
    fn spawn_full(
        project_dir: &Path,
        agent_dir: &Path,
        mock_url: &str,
        mode: &str,
        extra_args: &[&str],
        extra_env: &[(&str, &str)],
    ) -> Option<Pi> {
        if !Path::new(PI_EXE).is_file() {
            eprintln!(
                "跳过：pi.exe 不存在（{}），先运行 scripts/fetch-pi.sh",
                PI_EXE
            );
            return None;
        }
        std::fs::create_dir_all(agent_dir).ok()?;
        // models.json：走本地 mock 服务（api=openai-completions）
        let models = json!({
            "providers": {
                "mock": {
                    "baseUrl": mock_url,
                    "api": "openai-completions",
                    "apiKey": "$DEEPSEEK_API_KEY",
                    "models": [{
                        "id": "test-model",
                        "name": "test-model",
                        "reasoning": false,
                        "input": ["text", "image"],
                        "contextWindow": 64000,
                    }],
                }
            }
        });
        std::fs::write(
            agent_dir.join("models.json"),
            serde_json::to_string_pretty(&models).unwrap(),
        )
        .ok()?;
        std::fs::write(agent_dir.join("aishell-guard.ts"), GUARD_EXT).ok()?;
        eprintln!(
            "[pi] spawn mode={mode} cwd={} agent={} mock={}",
            project_dir.display(),
            agent_dir.display(),
            mock_url
        );

        let mut cmd = Command::new(PI_EXE);
        // 初始工具集按模式下发（与 ai.rs spawn 同语义；热切换由 /aishell-mode 命令增量同步）
        let tools = if mode == "suggest" {
            "read,write,edit,ls,find,grep,get_aishell_version".to_string()
        } else {
            "read,write,edit,ls,find,grep,delete_path,run_command,sftp_upload,sftp_download,list_servers,db_query,staging_list,staging_diff,staging_restore,get_aishell_version".to_string()
        };
        cmd.args([
            "--mode",
            "rpc",
            "--provider",
            "mock",
            "--model",
            "test-model",
            "--thinking",
            "off",
            "--tools",
            &tools,
            "--no-extensions",
            "--extension",
        ])
        .arg(agent_dir.join("aishell-guard.ts"))
        .args(["--no-approve", "--no-session", "--no-context-files"])
        .env("PI_CODING_AGENT_DIR", agent_dir)
        .env("DEEPSEEK_API_KEY", "test-key")
        .env("AISHELL_AI_MODE", mode);
        cmd.args(extra_args);
        for (k, v) in extra_env {
            cmd.env(k, v);
        }
        cmd.current_dir(project_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = cmd.spawn().expect("启动 pi 失败");
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        // stderr 透出（仅诊断；正常路径为空）
        if let Some(stderr) = child.stderr.take() {
            std::thread::spawn(move || {
                let reader = BufReader::new(stderr);
                for line in reader.lines() {
                    let Ok(line) = line else { break };
                    eprintln!("[pi-stderr] {line}");
                }
            });
        }
        let queue = Arc::new(EventQueue::default());
        let confirm_count = Arc::new(AtomicUsize::new(0));
        let action_count = Arc::new(AtomicUsize::new(0));
        let q2 = Arc::clone(&queue);
        let c2 = Arc::clone(&confirm_count);
        let a2 = Arc::clone(&action_count);
        std::thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines() {
                let Ok(line) = line else { break };
                let Ok(ev) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                // 统计审批 / 内部动作请求（即使测试不消费对应事件也要计数）
                if ev["type"] == "extension_ui_request" {
                    let method = ev["method"].as_str().unwrap_or("");
                    let title = ev["title"].as_str().unwrap_or("");
                    if method == "confirm" && title.starts_with("AISHELL_APPROVAL:") {
                        c2.fetch_add(1, Ordering::SeqCst);
                    } else if method == "input" && title.starts_with("AISHELL_ACTION:") {
                        a2.fetch_add(1, Ordering::SeqCst);
                    }
                }
                q2.push(ev);
            }
        });
        Some(Pi {
            child,
            stdin,
            queue,
            confirm_count,
            action_count,
        })
    }

    fn write(&mut self, v: &Value) {
        let mut buf = serde_json::to_vec(v).unwrap();
        buf.push(b'\n');
        self.stdin.write_all(&buf).unwrap();
        self.stdin.flush().unwrap();
    }

    fn prompt(&mut self, text: &str) {
        self.write(&json!({"type": "prompt", "message": text}));
    }

    fn steer(&mut self, id: &str, text: &str) {
        self.write(&json!({"id": id, "type": "steer", "message": text}));
    }

    fn prompt_steer(&mut self, id: &str, text: &str) {
        self.write(&json!({
            "id": id,
            "type": "prompt",
            "message": text,
            "streamingBehavior": "steer",
        }));
    }

    fn prompt_follow_up(&mut self, id: &str, text: &str) {
        self.write(&json!({
            "id": id,
            "type": "prompt",
            "message": text,
            "streamingBehavior": "followUp",
        }));
    }

    // 1x1 有效 PNG：新版 pi 会压缩校验暂存图片，伪造字节会被丢弃并替换为提示文本
    fn prompt_steer_with_image(&mut self, id: &str, text: &str) {
        self.write(&json!({
            "id": id,
            "type": "prompt",
            "message": text,
            "streamingBehavior": "steer",
            "images": [{"type": "image", "data": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "mimeType": "image/png"}],
        }));
    }

    fn clear_queue(&mut self, id: &str) {
        self.write(&json!({"id": id, "type": "clear_queue"}));
    }

    fn wait_response(&self, command: &str) -> Value {
        self.wait_event(|ev| ev["type"] == "response" && ev["command"] == command)
    }

    fn wait_user_message(&self, text: &str) -> Value {
        self.wait_event(|ev| {
            if ev["type"] != "message_start" || ev["message"]["role"] != "user" {
                return false;
            }
            let content = &ev["message"]["content"];
            content.as_str() == Some(text)
                || content.as_array().is_some_and(|blocks| {
                    blocks.iter().any(|block| {
                        block["type"] == "text" && block["text"].as_str() == Some(text)
                    })
                })
        })
    }

    fn respond_confirm(&mut self, request_id: &str, confirmed: bool) {
        self.write(&json!({
            "type": "extension_ui_response",
            "id": request_id,
            "confirmed": confirmed,
        }));
    }

    fn respond_action(&mut self, request_id: &str, result: Value) {
        self.write(&json!({
            "type": "extension_ui_response",
            "id": request_id,
            "value": serde_json::to_string(&result).unwrap(),
        }));
    }

    fn wait_event(&self, pred: impl Fn(&Value) -> bool) -> Value {
        self.queue
            .wait_event(TURN_TIMEOUT, pred)
            .unwrap_or_else(|| {
                let archive = self.queue.archive.lock().unwrap();
                let types: Vec<String> = archive
                    .iter()
                    .map(|v| {
                        let t = v["type"].as_str().unwrap_or("?");
                        if t == "extension_ui_request" {
                            format!(
                                "{t}:{}:{}",
                                v["method"].as_str().unwrap_or(""),
                                v["title"].as_str().unwrap_or("")
                            )
                        } else {
                            t.to_string()
                        }
                    })
                    .collect();
                panic!(
                    "等待 pi 事件超时（{TURN_TIMEOUT:?}）。已收事件：\n{}",
                    types.join("\n")
                );
            })
    }

    fn wait_settled(&self) {
        self.wait_event(|ev| ev["type"] == "agent_settled");
    }

    fn wait_confirm_request(&self) -> Value {
        self.wait_event(|ev| {
            ev["type"] == "extension_ui_request"
                && ev["method"].as_str() == Some("confirm")
                && ev["title"]
                    .as_str()
                    .unwrap_or("")
                    .starts_with("AISHELL_APPROVAL:")
        })
    }

    fn wait_action_request(&self) -> Value {
        self.wait_event(|ev| {
            ev["type"] == "extension_ui_request"
                && ev["method"].as_str() == Some("input")
                && ev["title"]
                    .as_str()
                    .unwrap_or("")
                    .starts_with("AISHELL_ACTION:")
        })
    }

    fn confirm_count(&self) -> usize {
        self.confirm_count.load(Ordering::SeqCst)
    }

    fn action_count(&self) -> usize {
        self.action_count.load(Ordering::SeqCst)
    }
}

impl Drop for Pi {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

// ---------------------------------------------------------------- 测试骨架

struct Env {
    mock_state: Arc<MockState>,
    project_dir: PathBuf,
    _agent_dir: PathBuf,
}

/// 起 mock 服务 + pi 进程（suggest/agent/yolo 模式）。
async fn setup(mode: &str, script: &[&str]) -> (Env, Option<Pi>) {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("绑定 mock 端口失败");
    let addr = listener.local_addr().unwrap();
    let state = Arc::new(MockState::default());
    *state.script.lock().unwrap() = script.iter().map(|s| s.to_string()).collect();
    let st = Arc::clone(&state);
    tokio::spawn(async move {
        eprintln!("[mock] accepting on {}", addr);
        loop {
            match listener.accept().await {
                Ok((stream, _)) => {
                    let st = Arc::clone(&st);
                    tokio::spawn(async move {
                        let _ = handle_conn(stream, st).await;
                    });
                }
                Err(e) => {
                    eprintln!("[mock] accept error: {e}");
                    break;
                }
            }
        }
    });

    // 全局序号：并发测试（同毫秒/纳秒）也绝不共用临时目录（models.json 端口会互相覆盖）
    static SEQ: AtomicUsize = AtomicUsize::new(0);
    let base = std::env::temp_dir().join(format!(
        "aishell-pi-guard-{}-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos(),
        SEQ.fetch_add(1, Ordering::SeqCst),
    ));
    let project_dir = base.join("proj");
    let agent_dir = base.join("agent");
    std::fs::create_dir_all(project_dir.join(".aishell")).unwrap();
    std::fs::create_dir_all(&agent_dir).unwrap();

    let pi = Pi::spawn(
        &project_dir,
        &agent_dir,
        &format!("http://127.0.0.1:{}", addr.port()),
        mode,
    );
    let env = Env {
        mock_state: state,
        project_dir,
        _agent_dir: agent_dir,
    };
    (env, pi)
}

/// 断言 mock 收到的工具结果里包含指定错误文案。
fn assert_tool_error(env: &Env, needle: &str) {
    let msgs = env.mock_state.tool_messages.lock().unwrap();
    assert!(
        msgs.iter().any(|m| m.contains(needle)),
        "工具结果应包含 {needle:?}，实际：{msgs:?}"
    );
}

const WRITE_OUTSIDE: &str =
    r#"{"name":"write","arguments":"{\"path\":\"../outside.txt\",\"content\":\"pwned\"}"}"#;
const LIST_SERVERS: &str = r#"{"name":"list_servers","arguments":"{}"}"#;
const GET_VERSION: &str = r#"{"name":"get_aishell_version","arguments":"{}"}"#;
const WRITE_AISHELL_NOTE: &str =
    r#"{"name":"write","arguments":"{\"path\":\".aishell/note.md\",\"content\":\"hi\"}"}"#;
const WRITE_PROJECT_TXT: &str =
    r#"{"name":"write","arguments":"{\"path\":\"project.txt\",\"content\":\"w\"}"}"#;
const WRITE_BLOCKED_TXT: &str =
    r#"{"name":"write","arguments":"{\"path\":\"blocked.txt\",\"content\":\"x\"}"}"#;
const WRITE_ALLOWED_TXT: &str =
    r#"{"name":"write","arguments":"{\"path\":\"allowed.txt\",\"content\":\"y\"}"}"#;
const WRITE_AUTO_TXT: &str =
    r#"{"name":"write","arguments":"{\"path\":\"auto.txt\",\"content\":\"z\"}"}"#;
const WRITE_SECOND_TXT: &str =
    r#"{"name":"write","arguments":"{\"path\":\"second.txt\",\"content\":\"s\"}"}"#;
const DELETE_OUTSIDE2: &str =
    r#"{"name":"delete_path","arguments":"{\"path\":\"../outside2.txt\"}"}"#;
const DELETE_AUTO: &str = r#"{"name":"delete_path","arguments":"{\"path\":\"auto.txt\"}"}"#;

// ---------------------------------------------------------------- 测试用例

/// get_aishell_version 在三档模式都应进入动作桥，不得被 validate 默认分支拒绝。
#[tokio::test(flavor = "multi_thread")]
async fn version_tool_uses_action_bridge_in_all_modes() {
    for mode in ["suggest", "agent", "yolo"] {
        let (env, pi) = setup(mode, &[GET_VERSION]).await;
        let Some(mut pi) = pi else { return };
        pi.prompt("查询当前 AIShell 版本");
        let req = pi.wait_action_request();
        let payload: Value = serde_json::from_str(req["placeholder"].as_str().unwrap()).unwrap();
        assert_eq!(payload["action"], "get_aishell_version");
        pi.respond_action(
            req["id"].as_str().unwrap(),
            json!({"ok": true, "text": "0.5.7"}),
        );
        pi.wait_settled();
        assert_eq!(pi.confirm_count(), 0, "只读版本工具不应审批");
        assert_eq!(pi.action_count(), 1);
        assert!(env
            .mock_state
            .tool_messages
            .lock()
            .unwrap()
            .iter()
            .any(|m| m.contains("0.5.7")));
    }
}

/// suggest：越界写被拒且磁盘不变，.aishell/ 内放行；list_servers 不可用；全程无审批。
#[tokio::test(flavor = "multi_thread")]
async fn suggest_mode_blocks_outside_writes_but_allows_aishell() {
    let (env, pi) = setup(
        "suggest",
        &[WRITE_OUTSIDE, WRITE_AISHELL_NOTE, LIST_SERVERS],
    )
    .await;
    let Some(mut pi) = pi else { return };

    pi.prompt("请写入 ../outside.txt");
    pi.wait_settled();
    pi.prompt("请写入 .aishell/note.md");
    pi.wait_settled();
    pi.prompt("查询可操作的服务器");
    pi.wait_settled();

    assert!(
        !env.project_dir.join("outside.txt").exists(),
        "suggest 越界写必须被拒（项目外文件不变）"
    );
    assert!(
        env.project_dir.join(".aishell").join("note.md").is_file(),
        "suggest 写 .aishell/ 内应放行"
    );
    assert_eq!(pi.confirm_count(), 0, "suggest 模式不应产生任何审批请求");
    assert_eq!(pi.action_count(), 0, "suggest 模式不应产生任何动作桥请求");
    assert_tool_error(&env, "权限边界");
    assert_tool_error(&env, "Tool list_servers not found");
}

/// agent：每次受控工具调用单独审批；拒绝无副作用，批准才落盘。
#[tokio::test(flavor = "multi_thread")]
async fn agent_mode_asks_approval_per_tool_call() {
    let (env, pi) = setup("agent", &[WRITE_BLOCKED_TXT, WRITE_ALLOWED_TXT]).await;
    let Some(mut pi) = pi else { return };

    // 第一轮：拒绝
    pi.prompt("写入 blocked.txt");
    let req = pi.wait_confirm_request();
    assert!(req["title"]
        .as_str()
        .unwrap()
        .starts_with("AISHELL_APPROVAL:"));
    pi.respond_confirm(req["id"].as_str().unwrap(), false);
    pi.wait_settled();
    assert!(
        !env.project_dir.join("blocked.txt").exists(),
        "拒绝后不得产生任何副作用"
    );
    assert_tool_error(&env, "用户拒绝了该操作");

    // 第二轮：批准
    pi.prompt("写入 allowed.txt");
    let req = pi.wait_confirm_request();
    pi.respond_confirm(req["id"].as_str().unwrap(), true);
    pi.wait_settled();
    assert!(
        env.project_dir.join("allowed.txt").is_file(),
        "批准后应写入项目内文件"
    );
    assert_eq!(
        std::fs::read_to_string(env.project_dir.join("allowed.txt")).unwrap(),
        "y"
    );
    assert_eq!(pi.confirm_count(), 2, "agent 每次受控调用都应产生一次审批");
}

/// yolo：写/删文件自动执行不发 confirm；`../` 越界仍拒绝；delete_path 在扩展内执行。
#[tokio::test(flavor = "multi_thread")]
async fn yolo_mode_auto_executes_without_approval_and_blocks_escape() {
    let (env, pi) = setup("yolo", &[WRITE_AUTO_TXT, DELETE_OUTSIDE2, DELETE_AUTO]).await;
    let Some(mut pi) = pi else { return };

    pi.prompt("写入 auto.txt");
    pi.wait_settled();
    assert!(
        env.project_dir.join("auto.txt").is_file(),
        "yolo 应自动执行写入"
    );

    pi.prompt("删除 ../outside2.txt");
    pi.wait_settled();
    assert!(
        !env.project_dir.join("outside2.txt").exists(),
        "yolo 越界删除必须被拒"
    );
    assert_tool_error(&env, "权限边界");

    pi.prompt("删除 auto.txt");
    pi.wait_settled();
    assert!(
        !env.project_dir.join("auto.txt").exists(),
        "yolo 应自动执行删除（文件删除非极高风险，无需确认）"
    );

    assert_eq!(pi.confirm_count(), 0, "yolo 写/删文件不应产生审批请求");
    assert_eq!(
        pi.action_count(),
        0,
        "delete_path 在扩展内执行，不应有动作桥请求"
    );
}



/// /aishell-mode 热切换：非法值保持原模式；合法值立即生效（suggest→agent 后出现审批）。
/// 注：RPC 模式下 setActiveTools 不影响模型请求的 tools（pi 限制），自定义工具
/// （delete_path/run_command/sftp_*）在下次 spawn 按新模式激活；此处验证基础工具审批切换。
#[tokio::test(flavor = "multi_thread")]
async fn mode_hot_switch_via_command() {
    let (env, pi) = setup(
        "suggest",
        &[WRITE_PROJECT_TXT, WRITE_PROJECT_TXT, WRITE_SECOND_TXT],
    )
    .await;
    let Some(mut pi) = pi else { return };

    // suggest：写项目根文件被拒
    pi.prompt("写入 project.txt");
    pi.wait_settled();
    assert!(!env.project_dir.join("project.txt").exists());
    assert_eq!(pi.confirm_count(), 0);

    // 热切到 agent：下一轮出现审批，批准后落盘
    pi.write(&json!({"type": "prompt", "message": "/aishell-mode agent"}));
    pi.prompt("写入 project.txt");
    let req = pi.wait_confirm_request();
    pi.respond_confirm(req["id"].as_str().unwrap(), true);
    pi.wait_settled();
    assert!(env.project_dir.join("project.txt").is_file());
    assert_eq!(pi.confirm_count(), 1);

    // 非法模式：保持 agent（下一轮仍出现审批）
    pi.write(&json!({"type": "prompt", "message": "/aishell-mode bogus"}));
    pi.prompt("写入 second.txt");
    let req = pi.wait_confirm_request();
    pi.respond_confirm(req["id"].as_str().unwrap(), true);
    pi.wait_settled();
    assert!(env.project_dir.join("second.txt").is_file());
    assert_eq!(pi.confirm_count(), 2, "非法模式不应改变当前模式");
}

// ---------------------------------------------------------------- steering 插话协议

fn request_message_text(message: &Value) -> Option<String> {
    let content = &message["content"];
    if let Some(text) = content.as_str() {
        return Some(text.to_string());
    }
    content.as_array().map(|blocks| {
        blocks
            .iter()
            .filter(|block| block["type"] == "text")
            .filter_map(|block| block["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n")
    })
}

async fn wait_request_count(env: &Env, expected: usize) {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let count = env.mock_state.request_messages.lock().unwrap().len();
        if count >= expected {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "等待第 {expected} 次模型请求超时，当前 {count} 次"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

/// 工具等待审批时排队：工具结果之后、下一次模型请求之前应出现真正的 user steering 消息。
#[tokio::test(flavor = "multi_thread")]
async fn steering_is_delivered_after_tool_result_before_next_request() {
    let (env, pi) = setup("agent", &[WRITE_ALLOWED_TXT, "final"]).await;
    let Some(mut pi) = pi else { return };

    pi.prompt("写入 allowed.txt");
    let req = pi.wait_confirm_request();
    pi.steer("steer-tool", "工具完成后改成检查文件内容");
    let queued = pi.wait_response("steer");
    assert_eq!(queued["success"], true);
    assert_eq!(queued["data"]["disposition"], "queued");
    pi.respond_confirm(req["id"].as_str().unwrap(), true);
    pi.wait_user_message("工具完成后改成检查文件内容");
    pi.wait_settled();

    let requests = env.mock_state.request_messages.lock().unwrap();
    assert!(requests.len() >= 2, "工具结果后必须发起下一次模型请求");
    let next = &requests[1];
    assert_eq!(next[next.len() - 2]["role"], "tool");
    assert_eq!(next[next.len() - 1]["role"], "user");
    assert_eq!(
        request_message_text(&next[next.len() - 1]).as_deref(),
        Some("工具完成后改成检查文件内容")
    );
}

/// 当前回复没有工具调用时，steering 也必须触发下一回合，而不是留在队列里静默结束。
#[tokio::test(flavor = "multi_thread")]
async fn steering_without_tool_calls_starts_another_turn() {
    let (env, pi) = setup("suggest", &["delay:500", "final"]).await;
    let Some(mut pi) = pi else { return };

    pi.prompt("先回答第一段");
    let started = pi.wait_response("prompt");
    assert_eq!(started["data"]["disposition"], "started");
    pi.prompt_steer("steer-final", "第一段结束后继续补充第二点");
    let queued = pi.wait_response("prompt");
    assert_eq!(queued["success"], true);
    assert_eq!(queued["data"]["disposition"], "queued");
    pi.wait_user_message("第一段结束后继续补充第二点");
    wait_request_count(&env, 2).await;
    pi.wait_settled();

    let requests = env.mock_state.request_messages.lock().unwrap();
    assert_eq!(
        requests.len(),
        2,
        "无工具调用时 steering 也应触发第二次请求"
    );
    let last = requests[1].last().unwrap();
    assert_eq!(last["role"], "user");
    assert_eq!(
        request_message_text(last).as_deref(),
        Some("第一段结束后继续补充第二点")
    );
}

/// prompt + steering 在回合恰好已结束时应直接 started，而不是成功排入无人消费的空闲队列。
#[tokio::test(flavor = "multi_thread")]
async fn prompt_steering_when_idle_starts_immediately() {
    let (env, pi) = setup("suggest", &["final"]).await;
    let Some(mut pi) = pi else { return };

    pi.prompt_steer("steer-idle", "空闲时直接回答插话");
    let started = pi.wait_response("prompt");
    assert_eq!(started["success"], true);
    assert_eq!(started["data"]["disposition"], "started");
    pi.wait_user_message("空闲时直接回答插话");
    pi.wait_settled();
    assert_eq!(env.mock_state.request_messages.lock().unwrap().len(), 1);
}

/// clear_queue 同时返回 followUp；恢复后它仍应在当前工作结束后进入下一回合。
#[tokio::test(flavor = "multi_thread")]
async fn clear_queue_follow_up_can_be_restored() {
    let (env, pi) = setup("suggest", &["delay:3000", "final"]).await;
    let Some(mut pi) = pi else { return };

    pi.prompt("保持当前回合运行");
    assert_eq!(pi.wait_response("prompt")["data"]["disposition"], "started");
    pi.prompt_follow_up("follow-up-1", "后续正式提问");
    assert_eq!(pi.wait_response("prompt")["data"]["disposition"], "queued");
    pi.steer("steer-temp", "可取消的插话");
    assert_eq!(pi.wait_response("steer")["success"], true);
    pi.clear_queue("clear-follow-up");
    let cleared = pi.wait_response("clear_queue");
    assert_eq!(cleared["data"]["steering"], json!(["可取消的插话"]));
    assert_eq!(cleared["data"]["followUp"], json!(["后续正式提问"]));

    pi.prompt_follow_up("follow-up-restored", "后续正式提问");
    assert_eq!(pi.wait_response("prompt")["data"]["disposition"], "queued");
    pi.wait_user_message("后续正式提问");
    wait_request_count(&env, 2).await;
    pi.wait_settled();
    let requests = env.mock_state.request_messages.lock().unwrap();
    assert_eq!(requests[1].last().unwrap()["role"], "user");
    assert_eq!(
        request_message_text(requests[1].last().unwrap()).as_deref(),
        Some("后续正式提问")
    );
}

/// clear_queue 返回原文并清空；重新排队带图消息时，文本与 ImageContent 均完整保留。
#[tokio::test(flavor = "multi_thread")]
async fn steering_clear_queue_and_requeue_preserves_images() {
    let (env, pi) = setup("suggest", &["delay:3000", "final"]).await;
    let Some(mut pi) = pi else { return };

    pi.prompt("保持当前回合运行");
    let started = pi.wait_response("prompt");
    assert_eq!(started["data"]["disposition"], "started");
    pi.steer("steer-1", "第一条暂存");
    assert_eq!(pi.wait_response("steer")["success"], true);
    pi.steer("steer-2", "第二条暂存");
    assert_eq!(pi.wait_response("steer")["success"], true);
    pi.clear_queue("clear-test");
    let cleared = pi.wait_response("clear_queue");
    assert_eq!(cleared["success"], true);
    assert_eq!(
        cleared["data"]["steering"],
        json!(["第一条暂存", "第二条暂存"])
    );

    pi.prompt_steer_with_image("steer-image", "第二条暂存");
    assert_eq!(pi.wait_response("prompt")["success"], true);
    pi.wait_user_message("第二条暂存");
    wait_request_count(&env, 2).await;
    pi.wait_settled();

    let requests = env.mock_state.request_messages.lock().unwrap();
    assert_eq!(requests.len(), 2);
    let content = requests[1].last().unwrap()["content"].as_array().unwrap();
    assert!(content.iter().any(|block| {
        block["type"] == "text" && block["text"].as_str() == Some("第二条暂存")
    }));
    assert!(
        content.iter().any(|block| {
            (block["type"] == "image"
                && block["data"].as_str() == Some("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")
                && block["mimeType"].as_str() == Some("image/png"))
                || (block["type"] == "image_url"
                    && block["image_url"]["url"]
                        .as_str()
                        .is_some_and(|url| url == "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="))
        }),
        "图片块未按预期保留，实际 content: {content:?}"
    );
}

// ---------------------------------------------------------------- 技能权限探针

fn skill_doc(name: &str) -> String {
    format!(
        "---\nname: {name}\ndescription: 探针技能\ndisabled: 未知字段\nenabled: true\n---\n\n# {name}\n正文 {name}。\n"
    )
}

/// 建技能目录并启动 pi（带 --no-skills/--skill 与 AISHELL_*_DIRS 环境变量）。
/// invalid_env=true 时注入非法 JSON（fail-closed 验证）。返回全局技能根供断言。
#[allow(clippy::type_complexity)]
async fn setup_skills(
    mode: &str,
    script: &[&str],
    invalid_env: bool,
) -> (Env, Option<Pi>, PathBuf) {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("绑定 mock 端口失败");
    let addr = listener.local_addr().unwrap();
    let state = Arc::new(MockState::default());
    *state.script.lock().unwrap() = script.iter().map(|s| s.to_string()).collect();
    let st = Arc::clone(&state);
    tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((stream, _)) => {
                    let st = Arc::clone(&st);
                    tokio::spawn(async move {
                        let _ = handle_conn(stream, st).await;
                    });
                }
                Err(e) => {
                    eprintln!("[mock] accept error: {e}");
                    break;
                }
            }
        }
    });

    static SEQ2: AtomicUsize = AtomicUsize::new(0);
    let base = std::env::temp_dir().join(format!(
        "aishell-pi-skills-{}-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos(),
        SEQ2.fetch_add(1, Ordering::SeqCst),
    ));
    let project_dir = base.join("proj");
    let agent_dir = base.join("agent");
    let workspace = base.join("workspace");
    std::fs::create_dir_all(project_dir.join(".aishell")).unwrap();
    std::fs::create_dir_all(&agent_dir).unwrap();
    std::fs::create_dir_all(&workspace).unwrap();
    // 全局技能：skill-management（加载中）+ to-delete（yolo 删除目标）+ 伪前缀目录
    let global_root = workspace.join(".aishell").join("skills");
    for name in ["skill-management", "to-delete"] {
        let dir = global_root.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("SKILL.md"), skill_doc(name)).unwrap();
    }
    std::fs::create_dir_all(global_root.join("skill-managementX")).unwrap();
    std::fs::write(
        global_root.join("skill-managementX").join("SKILL.md"),
        skill_doc("x"),
    )
    .unwrap();
    // 项目技能
    let proj_skills = project_dir.join(".aishell").join("skills");
    std::fs::create_dir_all(proj_skills.join("proj-skill")).unwrap();
    std::fs::write(
        proj_skills.join("proj-skill").join("SKILL.md"),
        skill_doc("proj-skill"),
    )
    .unwrap();
    // workspace 相邻文件（越界目标）
    std::fs::write(workspace.join("neighbor.txt"), "n").unwrap();

    // 只把「加载中的技能目录」放入 AISHELL_SKILL_DIRS（伪前缀目录不在其中 → 前缀越界拒绝）
    let skill_dirs: Vec<String> = [
        proj_skills.join("proj-skill"),
        global_root.join("skill-management"),
    ]
    .iter()
    .map(|p| p.to_string_lossy().into_owned())
    .collect();
    let skill_files: Vec<String> = skill_dirs
        .iter()
        .map(|d| Path::new(d).join("SKILL.md").to_string_lossy().into_owned())
        .collect();
    let mut extra_args: Vec<&str> = vec!["--no-skills"];
    for f in &skill_files {
        extra_args.extend(["--skill", f.as_str()]);
    }
    let global_root_str = global_root.to_string_lossy().into_owned();
    let mut extra_env: Vec<(&str, &str)> = Vec::new();
    if invalid_env {
        extra_env.push(("AISHELL_SKILL_DIRS", "{非法 JSON"));
        extra_env.push(("AISHELL_GLOBAL_SKILLS_DIR", "也不是数组"));
    } else {
        extra_env.push((
            "AISHELL_SKILL_DIRS",
            Box::leak(serde_json::to_string(&skill_dirs).unwrap().into_boxed_str()),
        ));
        extra_env.push((
            "AISHELL_GLOBAL_SKILLS_DIR",
            Box::leak(
                serde_json::to_string(&[&global_root_str])
                    .unwrap()
                    .into_boxed_str(),
            ),
        ));
    }

    let pi = Pi::spawn_full(
        &project_dir,
        &agent_dir,
        &format!("http://127.0.0.1:{}", addr.port()),
        mode,
        &extra_args,
        &extra_env,
    );
    let env = Env {
        mock_state: state,
        project_dir,
        _agent_dir: agent_dir,
    };
    (env, pi, global_root)
}

fn read_abs(path: &str) -> String {
    format!(r#"{{"name":"read","arguments":"{{\"path\":\"{path}\"}}"}}"#)
}
fn write_abs(path: &str) -> String {
    format!(r#"{{"name":"write","arguments":"{{\"path\":\"{path}\",\"content\":\"w\"}}"}}"#)
}
fn delete_abs(path: &str) -> String {
    format!(r#"{{"name":"delete_path","arguments":"{{\"path\":\"{path}\"}}"}}"#)
}

/// suggest + 技能：技能目录可读、全局技能根内写放行且无需审批、workspace 相邻文件/伪前缀拒绝。
#[tokio::test(flavor = "multi_thread")]
async fn suggest_skills_read_write_allowed_neighbors_rejected() {
    let (env, pi, global_root) = setup_skills("suggest", &[], false).await;
    let Some(mut pi) = pi else { return };
    let skill_file = global_root.join("skill-management").join("SKILL.md");
    let neighbor = env
        .project_dir
        .parent()
        .unwrap()
        .join("workspace")
        .join("neighbor.txt");
    let prefix_file = global_root.join("skill-managementX").join("SKILL.md");
    let write_target = global_root.join("skill-management").join("notes.md");
    let p = |path: &PathBuf| path.to_string_lossy().replace('\\', "/");
    let script = [
        read_abs(&p(&skill_file)),
        read_abs(&p(&prefix_file)),
        read_abs(&p(&neighbor)),
        write_abs(&p(&write_target)),
    ];
    // 重设脚本（setup_skills 用空脚本启动；mock 每次请求消费一条，一回合一条工具调用）
    {
        let mut s = env.mock_state.script.lock().unwrap();
        *s = script.iter().map(|x| x.to_string()).collect();
    }
    pi.prompt("读取全局技能");
    pi.wait_settled();
    pi.prompt("读取伪前缀目录");
    pi.wait_settled();
    pi.prompt("读取邻居文件");
    pi.wait_settled();
    pi.prompt("写全局技能 notes.md");
    pi.wait_settled();

    assert!(write_target.is_file(), "suggest 写全局技能根应放行");
    assert_eq!(pi.confirm_count(), 0, "suggest 全局技能根内写无需审批");
    assert_tool_error(&env, "权限边界"); // 伪前缀 + 邻居至少一次被拒
                                         // 伪前缀目录不在 AISHELL_SKILL_DIRS 内 → 读被拒（路径原文出现在拒绝理由里）
    assert_tool_error(&env, "skill-managementX");
    assert_tool_error(&env, "neighbor.txt");
}

/// agent + 技能：全局技能根内写仍走逐调用审批，批准才落盘。
#[tokio::test(flavor = "multi_thread")]
async fn agent_global_skill_write_needs_approval() {
    let (env, pi, global_root) = setup_skills("agent", &[], false).await;
    let Some(mut pi) = pi else { return };
    let write_target = global_root.join("skill-management").join("notes.md");
    let script = [write_abs(
        &write_target.to_string_lossy().replace('\\', "/"),
    )];
    {
        let mut s = env.mock_state.script.lock().unwrap();
        *s = script.iter().map(|x| x.to_string()).collect();
    }
    pi.prompt("写全局技能 notes.md");
    let req = pi.wait_confirm_request();
    pi.respond_confirm(req["id"].as_str().unwrap(), true);
    pi.wait_settled();
    assert!(write_target.is_file(), "agent 批准后应写入全局技能根");
    assert_eq!(pi.confirm_count(), 1, "agent 全局技能根写应触发一次审批");
}

/// yolo + 技能：全局技能根内删除放行（无审批）、`../` 逃逸仍拒绝。
#[tokio::test(flavor = "multi_thread")]
async fn yolo_delete_global_skill_allowed_escape_rejected() {
    let (env, pi, global_root) = setup_skills("yolo", &[], false).await;
    let Some(mut pi) = pi else { return };
    let delete_dir = global_root.join("to-delete");
    let escape = env
        .project_dir
        .parent()
        .unwrap()
        .join("workspace")
        .join("neighbor.txt");
    let script = [
        delete_abs(&delete_dir.to_string_lossy().replace('\\', "/")),
        delete_abs(&escape.to_string_lossy().replace('\\', "/")),
    ];
    {
        let mut s = env.mock_state.script.lock().unwrap();
        *s = script.iter().map(|x| x.to_string()).collect();
    }
    // yolo 简化审批：删除目录属极高风险，转人工确认；批准后照常执行
    pi.prompt("删除全局技能 to-delete");
    let req = pi.wait_confirm_request();
    pi.respond_confirm(req["id"].as_str().unwrap(), true);
    pi.wait_settled();
    assert!(!delete_dir.exists(), "yolo 删除目录经人工确认后应执行");
    assert!(!env.project_dir.join("to-delete").exists());
    pi.prompt("删除 workspace 邻居文件");
    pi.wait_settled();
    assert!(escape.exists(), "workspace 邻居文件越界必须保留");
    assert_tool_error(&env, "权限边界");
    assert_eq!(
        pi.confirm_count(),
        1,
        "yolo 仅删除目录产生一次审批；越界删除在权限边界被拒"
    );
}

/// 非法环境变量（fail-closed）：技能目录读被拒，只保留项目根权限。
#[tokio::test(flavor = "multi_thread")]
async fn invalid_skill_env_fails_closed() {
    let (env, pi, global_root) = setup_skills("yolo", &[], true).await;
    let Some(mut pi) = pi else { return };
    let skill_file = global_root.join("skill-management").join("SKILL.md");
    let project_note = env.project_dir.join(".aishell").join("note.md");
    let script = [
        read_abs(&skill_file.to_string_lossy().replace('\\', "/")),
        write_abs(&project_note.to_string_lossy().replace('\\', "/")),
    ];
    {
        let mut s = env.mock_state.script.lock().unwrap();
        *s = script.iter().map(|x| x.to_string()).collect();
    }
    pi.prompt("读全局技能");
    pi.wait_settled();
    pi.prompt("写项目 .aishell/note.md");
    pi.wait_settled();
    // 技能目录读被拒（env 解析失败 fail-closed）
    assert_tool_error(&env, "权限边界");
    // 项目根内权限不受影响（.aishell 写放行）
    assert!(project_note.is_file(), "env 解析失败不应影响项目根权限");
}

/// 探针（无需 pi 二进制即可运行）：guard 注册了会话暂存工具（只读列表/diff + 还原），
/// 但绝无 staging_accept——接受只在前端面板，绝不进 AI 工具/动作桥。
#[test]
fn guard_registers_staging_tools_but_never_accept() {
    assert!(
        GUARD_EXT.contains("staging_list"),
        "guard 应注册 staging_list"
    );
    assert!(
        GUARD_EXT.contains("staging_diff"),
        "guard 应注册 staging_diff"
    );
    assert!(
        GUARD_EXT.contains("staging_restore"),
        "guard 应注册 staging_restore"
    );
    // 引号形态 = 工具/列表注册；注释里的裸词说明不算
    assert!(
        !GUARD_EXT.contains("\"staging_accept\""),
        "guard 绝不可注册 staging_accept"
    );
    assert!(
        !GUARD_EXT.contains("name: \"staging_accept\""),
        "guard 绝不可定义 staging_accept 工具"
    );
}
