//! Vard AI desktop shell.
//!
//! Responsibilities:
//! - Store provider API keys in the macOS Keychain. Keys never reach the WebView.
//! - Spawn and supervise the agent sidecar: the `vard` binary (the TypeScript harness) run as
//!   `vard agent --stdio`. The same binary is the command-line tool (see `cli.rs`).
//! - Relay JSON-lines between the WebView and the sidecar, injecting API keys
//!   into outgoing requests on the way through.

mod cli;
mod oauth;

use std::sync::Mutex;

use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};

const KEYCHAIN_SERVICE: &str = "ai.vard.desktop";
const PROVIDERS: &[&str] = &["anthropic", "openai", "google", "ollama", "openai-compatible", "groq"];
const EVENT_AGENT: &str = "agent://event";
const EVENT_AGENT_STATUS: &str = "agent://status";

/// The running sidecar, tagged with a generation number. Each spawn gets a new generation, so
/// the exit event of a process that was already replaced (after a restart) can't clear its
/// successor from the slot. Without the tag, a late exit left the new process running but
/// untracked, and the next request spawned yet another one.
struct Slot<C> {
    generation: u64,
    child: Option<C>,
}

impl<C> Default for Slot<C> {
    fn default() -> Self {
        Self {
            generation: 0,
            child: None,
        }
    }
}

impl<C> Slot<C> {
    /// Stores a newly spawned child and returns its generation.
    fn install(&mut self, child: C) -> u64 {
        self.generation += 1;
        self.child = Some(child);
        self.generation
    }

    /// Removes the current child (to kill it), whatever its generation.
    fn take(&mut self) -> Option<C> {
        self.child.take()
    }

    /// Called when the process of `generation` exits. Clears the slot only if that process is
    /// still the current one; returns whether it was.
    fn exited(&mut self, generation: u64) -> bool {
        if self.generation == generation {
            self.child = None;
            true
        } else {
            false
        }
    }
}

#[derive(Default)]
struct Agent(Mutex<Slot<CommandChild>>);

fn check_provider(provider: &str) -> Result<(), String> {
    if PROVIDERS.contains(&provider) {
        Ok(())
    } else {
        Err(format!("unknown provider: {provider}"))
    }
}

fn entry(provider: &str) -> Result<keyring::Entry, String> {
    check_provider(provider)?;
    keyring::Entry::new(KEYCHAIN_SERVICE, provider).map_err(|e| e.to_string())
}

fn read_key(provider: &str) -> Option<String> {
    entry(provider).ok()?.get_password().ok()
}

#[tauri::command]
fn set_api_key(provider: String, key: String) -> Result<(), String> {
    let key = key.trim();
    if key.is_empty() {
        return Err("key is empty".into());
    }
    entry(&provider)?.set_password(key).map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_api_key(provider: String) -> Result<(), String> {
    match entry(&provider)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// Which providers have a key saved, plus a masked hint (last 4 characters).
#[tauri::command]
fn api_key_status() -> Value {
    let mut out = serde_json::Map::new();
    for p in PROVIDERS {
        let hint = read_key(p).map(|k| {
            let tail: String = k.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect();
            format!("••••{tail}")
        });
        out.insert((*p).into(), hint.map(Value::String).unwrap_or(Value::Null));
    }
    Value::Object(out)
}

/// Providers that can't be called without a key.
const KEYED: &[&str] = &["anthropic", "openai", "google", "openai-compatible", "groq"];

fn provider_label(p: &str) -> &str {
    match p {
        "anthropic" => "Anthropic",
        "openai" => "OpenAI",
        "google" => "Google Gemini",
        "openai-compatible" => "OpenRouter",
        "groq" => "Groq",
        other => other,
    }
}

/// Adds `apiKey` to any object in the request that names a `provider`
/// (top level, or a nested `provider` / `model` object, as in the harness's
/// `ProviderConfig`) and has no key of its own. Fails with a readable message
/// when a provider needs a key and none is saved (or macOS denies access).
fn inject_keys(msg: &mut Value) -> Result<(), String> {
    fn fill(obj: &mut Value) -> Result<(), String> {
        let Some(map) = obj.as_object_mut() else { return Ok(()) };
        let Some(p) = map.get("provider").and_then(Value::as_str).map(str::to_owned) else {
            return Ok(());
        };
        if map.contains_key("apiKey") {
            return Ok(());
        }
        match entry(&p).and_then(|e| e.get_password().map_err(|e| e.to_string())) {
            Ok(k) => {
                map.insert("apiKey".into(), Value::String(k));
                Ok(())
            }
            Err(e) if KEYED.contains(&p.as_str()) => {
                eprintln!("[vard] no usable {p} key: {e}");
                Err(format!(
                    "No {} API key saved. Add one in Settings → API keys.",
                    provider_label(&p)
                ))
            }
            Err(_) => Ok(()),
        }
    }
    fill(msg)?;
    for nested in ["provider", "model"] {
        if let Some(v) = msg.get_mut(nested) {
            fill(v)?;
        }
    }
    // Team runs: per-role models (`team.models.<role>`).
    if let Some(models) = msg.pointer_mut("/team/models").and_then(Value::as_object_mut) {
        for v in models.values_mut() {
            fill(v)?;
        }
    }
    Ok(())
}

/// Starts the sidecar and stores it in `slot`. The caller holds the `Agent` lock, so two
/// requests arriving together can't both see "not running" and start two agents.
fn spawn_agent(app: &AppHandle, slot: &mut Slot<CommandChild>) -> Result<(), String> {
    let (mut rx, child) = app
        .shell()
        .sidecar("vard")
        .map_err(|e| e.to_string())?
        .args(["agent", "--stdio"])
        .spawn()
        .map_err(|e| e.to_string())?;

    let generation = slot.install(child);
    let _ = app.emit(EVENT_AGENT_STATUS, "running");

    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // Sidecar stdout is JSON-lines; partial lines are buffered until '\n'.
        let mut buf = String::new();
        while let Some(event) = rx.recv().await {
            match event {
                CommandEvent::Stdout(bytes) => {
                    buf.push_str(&String::from_utf8_lossy(&bytes));
                    while let Some(i) = buf.find('\n') {
                        let line: String = buf.drain(..=i).collect();
                        let line = line.trim();
                        if line.is_empty() {
                            continue;
                        }
                        match serde_json::from_str::<Value>(line) {
                            Ok(v) => {
                                let _ = app.emit(EVENT_AGENT, v);
                            }
                            Err(_) => eprintln!("[vard agent] {line}"),
                        }
                    }
                }
                CommandEvent::Stderr(bytes) => {
                    eprint!("[vard agent] {}", String::from_utf8_lossy(&bytes));
                }
                CommandEvent::Terminated(status) => {
                    // A process replaced by a restart exits after its successor started: leave
                    // the successor alone and don't tell the UI the agent stopped.
                    let current = app.state::<Agent>().0.lock().unwrap().exited(generation);
                    if current {
                        let _ = app.emit(EVENT_AGENT_STATUS, format!("stopped:{:?}", status.code));
                    }
                    break;
                }
                _ => {}
            }
        }
    });
    Ok(())
}

/// Send one request to the sidecar, starting it first if needed.
#[tauri::command]
fn agent_send(app: AppHandle, agent: State<'_, Agent>, mut message: Value) -> Result<(), String> {
    // Keys first: reading the Keychain can wait on a macOS prompt, so don't hold the lock for it.
    inject_keys(&mut message)?;
    let mut line = serde_json::to_vec(&message).map_err(|e| e.to_string())?;
    line.push(b'\n');
    let mut slot = agent.0.lock().unwrap();
    if slot.child.is_none() {
        spawn_agent(&app, &mut slot)?;
    }
    let child = slot.child.as_mut().ok_or("agent is not running")?;
    child.write(&line).map_err(|e| e.to_string())
}

#[tauri::command]
fn agent_restart(app: AppHandle, agent: State<'_, Agent>) -> Result<(), String> {
    let mut slot = agent.0.lock().unwrap();
    if let Some(child) = slot.take() {
        let _ = child.kill();
    }
    spawn_agent(&app, &mut slot)
}

/// Appends one line from the WebView's boot log to `~/Library/Logs/ai.vard.desktop/frontend.log`.
/// Startup problems (a window that never draws) leave no other trace in a release build. Lines are
/// short status text; the file is rotated at 512 KB.
#[tauri::command]
fn log_frontend(app: AppHandle, line: String) -> Result<(), String> {
    use std::io::Write;
    const MAX: u64 = 512 * 1024;
    let dir = app.path().app_log_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("frontend.log");
    if std::fs::metadata(&path).map(|m| m.len() > MAX).unwrap_or(false) {
        let _ = std::fs::rename(&path, dir.join("frontend.log.1"));
    }
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let line: String = line.chars().filter(|c| *c != '\n' && *c != '\r').take(2000).collect();
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| e.to_string())?;
    writeln!(f, "{secs} {line}").map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(Agent::default())
        .invoke_handler(tauri::generate_handler![
            set_api_key,
            delete_api_key,
            api_key_status,
            agent_send,
            agent_restart,
            log_frontend,
            oauth::google_sign_in,
            cli::cli_status,
            cli::install_cli,
            cli::uninstall_cli
        ])
        .build(tauri::generate_context!())
        .expect("error while building Vard AI")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(child) = app.state::<Agent>().0.lock().unwrap().take() {
                    let _ = child.kill();
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::Slot;

    #[test]
    fn exit_of_current_process_clears_the_slot() {
        let mut slot = Slot::default();
        let gen = slot.install("first");
        assert!(slot.exited(gen));
        assert!(slot.child.is_none());
    }

    #[test]
    fn late_exit_after_restart_keeps_the_new_process() {
        let mut slot = Slot::default();
        let old = slot.install("old");
        // Restart: kill the old one and start a new one before the old exit event arrives.
        assert_eq!(slot.take(), Some("old"));
        let new = slot.install("new");
        // The old process's exit event comes in late.
        assert!(!slot.exited(old));
        assert_eq!(slot.child, Some("new"));
        // The new process's own exit still clears it.
        assert!(slot.exited(new));
        assert!(slot.child.is_none());
    }

    #[test]
    fn exit_after_failed_restart_is_reported() {
        let mut slot = Slot::default();
        let gen = slot.install("only");
        slot.take(); // restart killed it, but the new spawn failed
        assert!(slot.exited(gen));
    }
}
