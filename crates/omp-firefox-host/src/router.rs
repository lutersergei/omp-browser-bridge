use crate::platform::{remove_metadata, write_metadata_atomic};
use crate::protocol::*;
use serde_json::value::RawValue;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use tokio::sync::mpsc;

pub type ClientId = usize;

pub enum RouterCmd {
    ClientConnected {
        client_id: ClientId,
        tx: mpsc::Sender<Vec<u8>>,
    },
    ClientDisconnected {
        client_id: ClientId,
    },
    ClientMessage {
        client_id: ClientId,
        line: Vec<u8>,
    },
    ExtensionMessage(Vec<u8>),
    Shutdown,
}

struct Client {
    tx: mpsc::Sender<Vec<u8>>,
    label: Option<String>,
}

pub struct Router {
    rx: mpsc::Receiver<RouterCmd>,
    stdout_tx: mpsc::Sender<Vec<u8>>,
    pending_requests: HashMap<u64, (ClientId, Option<Box<RawValue>>)>,
    clients: HashMap<ClientId, Client>,
    seq: u64,
    extension_browser_session: Option<String>,
    bridge_dir: PathBuf,
    pid: u32,
    endpoint: String,
}

impl Router {
    pub fn new(
        rx: mpsc::Receiver<RouterCmd>,
        stdout_tx: mpsc::Sender<Vec<u8>>,
        bridge_dir: PathBuf,
        pid: u32,
        endpoint: String,
    ) -> Self {
        Self {
            rx,
            stdout_tx,
            pending_requests: HashMap::new(),
            clients: HashMap::new(),
            seq: 0,
            extension_browser_session: None,
            bridge_dir,
            pid,
            endpoint,
        }
    }

    pub async fn run(mut self) {
        while let Some(cmd) = self.rx.recv().await {
            match cmd {
                RouterCmd::ClientConnected { client_id, tx } => {
                    self.clients.insert(client_id, Client { tx, label: None });
                    self.broadcast_clients().await;
                }
                RouterCmd::ClientDisconnected { client_id } => {
                    self.clients.remove(&client_id);
                    self.pending_requests.retain(|_, (cid, _)| *cid != client_id);
                    self.broadcast_clients().await;
                }
                RouterCmd::ClientMessage { client_id, line } => {
                    self.handle_client_message(client_id, &line).await;
                }
                RouterCmd::ExtensionMessage(bytes) => {
                    self.handle_extension_message(&bytes).await;
                }
                RouterCmd::Shutdown => {
                    break;
                }
            }
        }

        self.cleanup();
    }

    async fn broadcast_clients(&self) {
        let mut sessions: Vec<_> = self.clients.iter().filter_map(|(id, client)| {
            client.label.as_ref().map(|label| (*id, label))
        }).collect();
        sessions.sort_unstable_by_key(|(id, _)| *id);
        let sessions: Vec<_> = sessions.into_iter()
            .map(|(id, label)| json!({ "id": id, "label": label }))
            .collect();
        let msg = json!({
            "type": "clients", "count": self.clients.len(),
            "clientIds": self.clients.keys().collect::<Vec<_>>(), "sessions": sessions
        });
        let _ = self.stdout_tx.send(msg.to_string().into_bytes()).await;
    }

    async fn send_handoff_result(&self, handoff_id: u64, client_id: ClientId, ok: bool) {
        let msg = json!({ "type": "tabHandoffResult", "handoffId": handoff_id, "clientId": client_id, "ok": ok });
        let _ = self.stdout_tx.send(msg.to_string().into_bytes()).await;
    }

    async fn handle_client_message(&mut self, client_id: ClientId, line: &[u8]) {
        let Some(client) = self.clients.get_mut(&client_id) else { return };
        let env: Envelope = match serde_json::from_slice(line) {
            Ok(e) => e,
            Err(_) => return,
        };
        if extract_type(&env).as_deref() == Some("tabHandoffResult") {
            if client.label.is_some() {
                if let Some(handoff_id) = env.get("handoffId").and_then(|v| v.get().parse().ok()) {
                    self.send_handoff_result(handoff_id, client_id, env.get("ok").is_some_and(|v| v.get() == "true")).await;
                }
            }
            return;
        }

        let orig_id = env.get("id").map(|v| RawValue::from_string(v.get().to_string()).unwrap());

        if let Some(method) = extract_method(&env) {
            if method == "registerSession" {
                let label = env.get("params")
                    .and_then(|v| serde_json::from_str::<Value>(v.get()).ok())
                    .and_then(|params| params["label"].as_str().map(|label| label.trim().chars().take(160).collect::<String>()))
                    .filter(|label| !label.is_empty());
                if let Some(label) = label {
                    client.label = Some(label);
                    self.broadcast_clients().await;
                    let id = orig_id.as_deref().map(RawValue::get).unwrap_or("null");
                    self.send_to_client(client_id, format!("{{\"id\":{id},\"ok\":true}}\n").into_bytes());
                } else {
                    self.send_to_client(client_id, make_error_response(orig_id.as_deref(), "Missing session label"));
                }
                return;
            }
            if method == "ping" && !env.contains_key("params") {
                let resp = make_ping_response(
                    orig_id.as_deref(),
                    self.pid,
                    self.extension_browser_session.as_deref(),
                );
                self.send_to_client(client_id, resp);
                return;
            }
        }

        self.seq += 1;
        let new_id = self.seq;

        let (ext_msg, stashed_id) = match rewrite_request_id(env, new_id, client_id) {
            Ok(res) => res,
            Err(e) => {
                let err_resp = make_error_response(orig_id.as_deref(), &format!("Failed to frame request: {}", e));
                self.send_to_client(client_id, err_resp);
                return;
            }
        };

        if ext_msg.len() > MAX_NATIVE_MSG_SIZE {
            let err_resp = make_oversize_error(orig_id.as_deref(), ext_msg.len());
            self.send_to_client(client_id, err_resp);
            return;
        }

        self.pending_requests.insert(new_id, (client_id, stashed_id));
        let _ = self.stdout_tx.send(ext_msg).await;
    }

    async fn handle_extension_message(&mut self, bytes: &[u8]) {
        let env: Envelope = match serde_json::from_slice(bytes) {
            Ok(e) => e,
            Err(_) => return,
        };

        if let Some(msg_type) = extract_type(&env) {
            if msg_type == "hello" {
                if let Some(session_val) = env.get("browserSession") {
                    if let Ok(session_str) = serde_json::from_str::<String>(session_val.get()) {
                        self.extension_browser_session = Some(session_str.clone());
                        let _ = write_metadata_atomic(
                            &self.bridge_dir,
                            self.pid,
                            &self.endpoint,
                            Some(&session_str),
                        );
                    }
                }
                self.broadcast_clients().await;
                return;
            }
            if msg_type == "tabHandoff" {
                let Some(handoff_id) = env.get("handoffId").and_then(|v| v.get().parse().ok()) else { return };
                let Some(client_id) = env.get("clientId").and_then(|v| v.get().parse().ok()) else { return };
                if self.clients.get(&client_id).is_some_and(|client| client.label.is_some()) {
                    let msg = json!({ "type": "tabHandoff", "handoffId": handoff_id, "tab": env.get("tab") });
                    if self.send_to_client(client_id, format!("{msg}\n").into_bytes()) {
                        return;
                    }
                    self.broadcast_clients().await;
                }
                self.send_handoff_result(handoff_id, client_id, false).await;
                return;
            }
            if msg_type != "response" { return; }
        }

        if let Some(id) = extract_numeric_id(&env) {
            if let Some((client_id, orig_id)) = self.pending_requests.remove(&id) {
                if let Ok(client_resp) = restore_response_id(bytes, orig_id.as_deref()) {
                    self.send_to_client(client_id, client_resp);
                }
            }
        }
    }

    fn send_to_client(&mut self, client_id: ClientId, msg: Vec<u8>) -> bool {
        let Some(client) = self.clients.get(&client_id) else { return false };
        // A slow client must not block requests to other sessions.
        if client.tx.try_send(msg).is_err() {
            eprintln!("omp-firefox-host: client {} unavailable, disconnecting", client_id);
            self.clients.remove(&client_id);
            return false;
        }
        true
    }

    fn cleanup(&self) {
        remove_metadata(&self.bridge_dir, self.pid);
        #[cfg(unix)]
        {
            let _ = std::fs::remove_file(&self.endpoint);
        }
    }
}
