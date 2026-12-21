//! Feature-gated live QA bridge (`--features qa-bridge`).
//!
//! Completely compiled out of default release builds. When enabled and launched
//! with `BEZIER_QA_SOCKET=/path/to/sock`, opens a local newline-delimited JSON-RPC
//! server that forwards commands into the live WebView (`js/dev/qa-bridge.js`)
//! so external test runners and MCP agents can drive the real binary.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;
use tauri::{Manager, State};

const MAX_QA_LINE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_ACTIVE_CONNECTIONS: usize = 16;

struct ConnectionSlot(Arc<AtomicUsize>);
impl Drop for ConnectionSlot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

type PendingSender = mpsc::SyncSender<(bool, serde_json::Value)>;

#[derive(Default)]
pub struct QaBridgeState {
    pending: Mutex<HashMap<u64, PendingSender>>,
    next_id: AtomicU64,
}

impl QaBridgeState {
    pub fn register(&self) -> (u64, mpsc::Receiver<(bool, serde_json::Value)>) {
        let id = self.next_id.fetch_add(1, Ordering::AcqRel) + 1;
        let (tx, rx) = mpsc::sync_channel(1);
        if let Ok(mut guard) = self.pending.lock() {
            guard.insert(id, tx);
        }
        (id, rx)
    }

    pub fn complete(&self, id: u64, ok: bool, payload: serde_json::Value) -> bool {
        let sender = self
            .pending
            .lock()
            .ok()
            .and_then(|mut guard| guard.remove(&id));
        if let Some(tx) = sender {
            tx.send((ok, payload)).is_ok()
        } else {
            false
        }
    }

    pub fn cancel(&self, id: u64) {
        if let Ok(mut guard) = self.pending.lock() {
            guard.remove(&id);
        }
    }
}

#[derive(serde::Deserialize)]
struct QaRequest {
    #[serde(default)]
    id: serde_json::Value,
    method: String,
    #[serde(default)]
    params: serde_json::Value,
    #[serde(default)]
    token: Option<String>,
}

fn error_line(id: &serde_json::Value, msg: impl Into<String>) -> String {
    serde_json::json!({
        "id": id,
        "ok": false,
        "error": msg.into(),
    })
    .to_string()
}

fn ok_line(id: &serde_json::Value, result: serde_json::Value) -> String {
    serde_json::json!({
        "id": id,
        "ok": true,
        "result": result,
    })
    .to_string()
}

#[tauri::command]
pub fn qa_bridge_reply(
    id: u64,
    ok: bool,
    payload: serde_json::Value,
    state: State<'_, QaBridgeState>,
) -> Result<(), String> {
    let _ = state.complete(id, ok, payload);
    Ok(())
}

fn handle_request_line(app: &tauri::AppHandle, line: &str, expected_token: Option<&str>) -> String {
    let req: QaRequest = match serde_json::from_str(line) {
        Ok(r) => r,
        Err(e) => return error_line(&serde_json::Value::Null, format!("invalid request JSON: {e}")),
    };
    if let Some(tok) = expected_token {
        if req.token.as_deref() != Some(tok) {
            return error_line(&req.id, "unauthorized QA bridge token");
        }
    }
    if req.method == "ping" {
        return ok_line(
            &req.id,
            serde_json::json!({
                "status": "ok",
                "pid": std::process::id(),
            }),
        );
    }

    let Some(webview) = app.get_webview_window("main") else {
        return error_line(&req.id, "main webview window not found");
    };

    let qa_state = app.state::<QaBridgeState>();
    let (tx_id, rx) = qa_state.register();
    let method_json = match serde_json::to_string(&req.method) {
        Ok(s) => s,
        Err(e) => {
            qa_state.cancel(tx_id);
            return error_line(&req.id, format!("failed to encode method: {e}"));
        }
    };
    let params_json = match serde_json::to_string(&req.params) {
        Ok(s) => s,
        Err(e) => {
            qa_state.cancel(tx_id);
            return error_line(&req.id, format!("failed to encode params: {e}"));
        }
    };

    let script = format!(
        "(function(){{\
           var inv = (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) || null;\
           import(new URL('js/dev/qa-bridge.js', window.location.href).href)\
             .then(function(m){{ return m.handleQaRequest({tx_id}, {method_json}, {params_json}); }})\
             .catch(function(err){{\
               if (inv) inv('qa_bridge_reply', {{ id: {tx_id}, ok: false, payload: {{ error: String(err && err.stack ? err.stack : err) }} }}).catch(function(){{}});\
             }});\
         }})();"
    );

    if let Err(e) = webview.eval(&script) {
        qa_state.cancel(tx_id);
        return error_line(&req.id, format!("webview eval failed: {e}"));
    }

    match rx.recv_timeout(Duration::from_secs(30)) {
        Ok((true, payload)) => ok_line(&req.id, payload),
        Ok((false, payload)) => {
            let msg = payload
                .get("error")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| payload.to_string());
            error_line(&req.id, msg)
        }
        Err(_) => {
            qa_state.cancel(tx_id);
            error_line(&req.id, format!("QA request timed out after 30s: {}", req.method))
        }
    }
}

fn serve_stream<R: std::io::Read, W: Write>(
    app: &tauri::AppHandle,
    reader_stream: R,
    mut writer: W,
    expected_token: Option<&str>,
) {
    let mut reader = BufReader::new(reader_stream);
    loop {
        let mut line = String::new();
        let bytes_read = match (&mut reader).take(MAX_QA_LINE_BYTES + 1).read_line(&mut line) {
            Ok(n) => n,
            Err(_) => break,
        };
        if bytes_read == 0 {
            break;
        }
        if line.len() as u64 > MAX_QA_LINE_BYTES {
            let resp = error_line(&serde_json::Value::Null, "QA request exceeded 2 MiB line limit");
            let _ = writer.write_all(resp.as_bytes());
            let _ = writer.write_all(b"\n");
            let _ = writer.flush();
            break;
        }
        if line.trim().is_empty() {
            continue;
        }
        let resp = handle_request_line(app, &line, expected_token);
        if writer.write_all(resp.as_bytes()).is_err()
            || writer.write_all(b"\n").is_err()
            || writer.flush().is_err()
        {
            break;
        }
    }
}

pub fn start(app: tauri::AppHandle) {
    let Ok(endpoint) = std::env::var("BEZIER_QA_SOCKET") else {
        return;
    };
    let endpoint = endpoint.trim().to_string();
    if endpoint.is_empty() {
        return;
    }

    let expected_token: Option<Arc<String>> = std::env::var("BEZIER_QA_TOKEN")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(Arc::new);
    let active_conns = Arc::new(AtomicUsize::new(0));

    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        use std::os::unix::net::UnixListener;

        let path = std::path::PathBuf::from(&endpoint);
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            if let Err(e) = std::fs::create_dir_all(parent) {
                eprintln!("[inkwell/qa-bridge] Failed to create socket dir {parent:?}: {e}");
                return;
            }
            if let Ok(meta) = std::fs::symlink_metadata(parent) {
                if !meta.is_dir() || meta.file_type().is_symlink() {
                    eprintln!("[inkwell/qa-bridge] Refusing unsafe socket directory {parent:?}");
                    return;
                }
                if let Ok(self_meta) = std::fs::metadata("/proc/self") {
                    if meta.uid() == self_meta.uid() {
                        let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
                    }
                }
            }
        }
        if let Ok(meta) = std::fs::symlink_metadata(&path) {
            if meta.file_type().is_symlink() {
                eprintln!("[inkwell/qa-bridge] Refusing symlink socket path {path:?}");
                return;
            }
            let _ = std::fs::remove_file(&path);
        }
        match UnixListener::bind(&path) {
            Ok(listener) => {
                let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
                eprintln!("[inkwell/qa-bridge] Listening on Unix socket {path:?}");
                std::thread::Builder::new()
                    .name("inkwell-qa-bridge".into())
                    .spawn(move || {
                        for stream in listener.incoming() {
                            let Ok(stream) = stream else { continue };
                            if active_conns.fetch_add(1, Ordering::AcqRel) >= MAX_ACTIVE_CONNECTIONS {
                                active_conns.fetch_sub(1, Ordering::AcqRel);
                                continue;
                            }
                            let slot = ConnectionSlot(active_conns.clone());
                            let app_clone = app.clone();
                            let tok_clone = expected_token.clone();
                            std::thread::spawn(move || {
                                let _slot = slot;
                                let Ok(writer) = stream.try_clone() else { return };
                                serve_stream(&app_clone, stream, writer, tok_clone.as_deref().map(|s| s.as_str()));
                            });
                        }
                    })
                    .ok();
            }
            Err(e) => {
                eprintln!("[inkwell/qa-bridge] Failed to bind Unix socket {path:?}: {e}");
            }
        }
    }

    #[cfg(not(unix))]
    {
        use std::net::{SocketAddr, TcpListener};

        if expected_token.is_none() {
            eprintln!("[inkwell/qa-bridge] Refusing TCP QA bridge without non-empty BEZIER_QA_TOKEN");
            return;
        }
        let bind_addr = if endpoint.contains(':') {
            endpoint
        } else {
            format!("127.0.0.1:{endpoint}")
        };
        let parsed: SocketAddr = match bind_addr.parse::<SocketAddr>() {
            Ok(addr) if addr.ip().is_loopback() => addr,
            Ok(addr) => {
                eprintln!("[inkwell/qa-bridge] Refusing non-loopback TCP QA bind address: {addr}");
                return;
            }
            Err(e) => {
                eprintln!("[inkwell/qa-bridge] Invalid TCP bind address {bind_addr:?}: {e}");
                return;
            }
        };
        match TcpListener::bind(parsed) {
            Ok(listener) => {
                eprintln!("[inkwell/qa-bridge] Listening on TCP {parsed}");
                std::thread::Builder::new()
                    .name("inkwell-qa-bridge".into())
                    .spawn(move || {
                        for stream in listener.incoming() {
                            let Ok(stream) = stream else { continue };
                            if active_conns.fetch_add(1, Ordering::AcqRel) >= MAX_ACTIVE_CONNECTIONS {
                                active_conns.fetch_sub(1, Ordering::AcqRel);
                                continue;
                            }
                            let slot = ConnectionSlot(active_conns.clone());
                            let app_clone = app.clone();
                            let tok_clone = expected_token.clone();
                            std::thread::spawn(move || {
                                let _slot = slot;
                                let Ok(writer) = stream.try_clone() else { return };
                                serve_stream(&app_clone, stream, writer, tok_clone.as_deref().map(|s| s.as_str()));
                            });
                        }
                    })
                    .ok();
            }
            Err(e) => {
                eprintln!("[inkwell/qa-bridge] Failed to bind TCP {parsed}: {e}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_request_round_trips_ok_and_error() {
        let state = QaBridgeState::default();
        let (id1, rx1) = state.register();
        assert!(state.complete(id1, true, serde_json::json!({"pages": 3})));
        let (ok1, val1) = rx1.recv_timeout(Duration::from_millis(50)).unwrap();
        assert!(ok1);
        assert_eq!(val1["pages"], 3);

        let (id2, rx2) = state.register();
        assert!(state.complete(id2, false, serde_json::json!({"error": "boom"})));
        let (ok2, val2) = rx2.recv_timeout(Duration::from_millis(50)).unwrap();
        assert!(!ok2);
        assert_eq!(val2["error"], "boom");

        // Completing an already-resolved ID returns false safely.
        assert!(!state.complete(id1, true, serde_json::Value::Null));
    }

    #[test]
    fn cancel_removes_stale_pending_entry() {
        let state = QaBridgeState::default();
        let (id, rx) = state.register();
        state.cancel(id);
        assert!(!state.complete(id, true, serde_json::Value::Null));
        assert!(rx.recv_timeout(Duration::from_millis(10)).is_err());
    }
}
