//! The Tauri shell: the `Platform` capabilities behind
//! commands. Protocol logic in Rust is only the vault; sync, the list
//! document and the views stay in `client-core`.
//!
//! The webview gets exactly the commands listed in `build.rs` and the
//! `default` capability: no plugin commands, no filesystem, no shell. The
//! URLs the app opens are fixed here (`open_site`, `report_problem`).

mod debuglog;
mod device;
mod net;
mod notify;
mod store;
mod update;
mod vault;
mod wake;
mod widget;
mod wire;

use tauri::{Emitter, Manager};
use tauri_plugin_deep_link::DeepLinkExt;

/// The event that carries an incoming `runer://` link to the webview.
const LINK_EVENT: &str = "runer://link";

/// Opens one of runer.app's pages in the system browser. The webview names
/// the page, never the URL, so it can't open anything else.
#[tauri::command]
fn open_site(app: tauri::AppHandle, page: &str) -> wire::Result<()> {
    use tauri_plugin_opener::OpenerExt;
    let url = match page {
        "privacy" => "https://runer.app/privacy.html",
        "support" => "https://runer.app/support.html",
        _ => return Err(wire::Error::new("open", "unknown page")),
    };
    app.opener().open_url(url, None::<&str>).map_err(|e| wire::Error::new("open", e.to_string()))
}

/// Percent-encodes a `mailto:` query value.
fn encode_mail(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// The support address. Settings shows it too (`settings.supportAddress`) when the mail app can't be opened.
const SUPPORT_ADDRESS: &str = "support@runer.app";

/// A `mailto:` URL longer than this may be cut or refused by the mail app or the OS.
const MAX_MAILTO: usize = 2000;

/// The server this build signs up on, the Welcome screen's default (`VITE_RUNER_SERVER`, as for the webview).
const DEFAULT_SERVER: Option<&str> = option_env!("VITE_RUNER_SERVER");

/// "Runer" for this build's default server, otherwise its host (and port). Only the host, never a path.
fn server_label(server: Option<&str>, default: Option<&str>) -> String {
    let Some(server) = server else { return "none".into() };
    let trim = |s: &str| s.trim().trim_end_matches('/').to_owned();
    if default.is_some_and(|d| trim(d) == trim(server)) {
        return "Runer".into();
    }
    match url::Url::parse(server.trim()) {
        Ok(u) => match (u.host_str(), u.port()) {
            (Some(host), Some(port)) => format!("{host}:{port}"),
            (Some(host), None) => host.to_owned(),
            _ => "unknown".into(),
        },
        Err(_) => "unknown".into(),
    }
}

/// A log line (`<unix ms> <text>`) with its time in UTC: the app doesn't know the device's zone here.
fn log_line_utc(line: &str) -> String {
    let (ms, text) = line.split_once(' ').unwrap_or(("", line));
    let at =
        ms.parse::<i128>().ok().and_then(|ms| time::OffsetDateTime::from_unix_timestamp_nanos(ms * 1_000_000).ok());
    match at {
        Some(t) => format!(
            "{:04}-{:02}-{:02} {:02}:{:02}:{:02} {text}",
            t.year(),
            u8::from(t.month()),
            t.day(),
            t.hour(),
            t.minute(),
            t.second()
        ),
        None => line.to_owned(),
    }
}

/// The `mailto:` link of the support email: the app version, platform and sync server, then as many of the log's
/// newest lines as keep the link within `MAX_MAILTO`.
fn report_problem_url(version: &str, platform: &str, server: &str, log: &str) -> String {
    let head = format!(
        "mailto:{SUPPORT_ADDRESS}?subject={}&body={}",
        encode_mail("Problem with runer-list"),
        encode_mail(&format!(
            "Describe the problem:\n\n\n---\nApp version: {version}\nPlatform: {platform}\nSync server: {server}\n"
        ))
    );
    let log_head = encode_mail("\nLog, newest first (UTC):\n");
    let mut lines = String::new();
    for line in log.lines().rev().filter(|l| !l.is_empty()) {
        let line = encode_mail(&format!("{}\n", log_line_utc(line)));
        if head.len() + log_head.len() + lines.len() + line.len() > MAX_MAILTO {
            break;
        }
        lines.push_str(&line);
    }
    if lines.is_empty() { head } else { head + &log_head + &lines }
}

/// Opens the mail app with a draft to support, with the version, platform, sync server and the log's newest lines.
/// The webview names no address or text, and the log and server are read here; nothing is sent until the user sends
/// the mail.
#[tauri::command]
async fn report_problem(app: tauri::AppHandle, vault: tauri::State<'_, vault::VaultState>) -> wire::Result<()> {
    use tauri_plugin_opener::OpenerExt;
    let server = vault.servers().into_iter().next();
    let url = report_problem_url(
        &app.package_info().version.to_string(),
        std::env::consts::OS,
        &server_label(server.as_deref(), DEFAULT_SERVER),
        &debuglog::read(),
    );
    app.opener().open_url(url, None::<&str>).map_err(|e| wire::Error::new("open", e.to_string()))
}

/// The link the app was opened with, if any.
#[tauri::command]
fn links_initial(app: tauri::AppHandle) -> Option<String> {
    // A dev profile isn't the registered handler of `runer://`: hand it an invite link by hand.
    if let Some(link) = profile().and_then(|_| std::env::var("RUNER_LINK").ok()).filter(|l| !l.is_empty()) {
        return Some(link);
    }
    app.deep_link().get_current().ok().flatten()?.first().map(|u| u.to_string())
}

/// Dev only: `RUNER_PROFILE=anna` gives this copy of the app its
/// own data directory and keychain entries and lets it run beside another,
/// so two accounts can share a list on one machine. Ignored in release builds.
pub(crate) fn profile() -> Option<String> {
    if !cfg!(debug_assertions) {
        return None;
    }
    let name = std::env::var("RUNER_PROFILE").ok()?;
    (!name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric())).then_some(name)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // The process default too, for libraries that build their own TLS config (the updater). First wins, so first.
    let _ = net::tls_provider().install_default();
    #[cfg_attr(mobile, allow(unused_mut))]
    let mut builder = tauri::Builder::default();
    #[cfg(desktop)]
    if profile().is_none() {
        // First, so a second launch (e.g. from a link) hands over to the running app and exits.
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }));
    }
    builder
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let mut dir = app.path().app_data_dir()?;
            if let Some(profile) = profile() {
                dir = dir.join("profiles").join(profile);
            }
            std::fs::create_dir_all(&dir)?;
            debuglog::init(&dir);
            debuglog::catch_panics();
            debuglog::log(&format!("app: started, {} on {}", app.package_info().version, std::env::consts::OS));
            let keychain = device::OsKeychain::new(&app.config().identifier);
            let vault = device::SqliteVaultStore::open(&dir.join("vault.sqlite"))
                .inspect_err(|_| debuglog::log("vault: opening the store failed"))
                .and_then(|s| {
                    runer_vault::Vault::open(Box::new(keychain), Box::new(s)).map_err(|e| {
                        debuglog::log(&format!("vault: opening failed: {}", e.code()));
                        e.to_string()
                    })
                });
            if let Err(e) = &vault {
                eprintln!("vault: {e}");
            }
            app.manage(vault::VaultState::new(vault));
            app.manage(store::LocalStore::open(&dir.join("store.sqlite"))?);
            app.manage(net::Net::new());
            #[cfg(desktop)]
            app.manage(notify::Reminders::default());
            #[cfg(desktop)]
            update::start(app.handle())?;
            #[cfg(target_os = "ios")]
            wake::register(app.handle());
            #[cfg(target_os = "ios")]
            notify::log_delivered();
            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    let _ = handle.emit(LINK_EVENT, url.to_string());
                }
            });
            Ok(())
        })
        .on_window_event(|_, _event| {
            #[cfg(mobile)]
            match _event {
                tauri::WindowEvent::Suspended => {
                    debuglog::log("app: to background");
                    // Ask again on leaving the foreground, so the next refresh comes a while after this sync.
                    #[cfg(target_os = "ios")]
                    wake::schedule();
                }
                tauri::WindowEvent::Resumed => {
                    debuglog::log("app: to foreground");
                    #[cfg(target_os = "ios")]
                    {
                        notify::log_delivered();
                        notify::log_pending(|| ());
                    }
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            vault::vault_accounts,
            vault::vault_set_inbox,
            vault::vault_sign_in,
            vault::vault_start_sign_up,
            vault::vault_solve_sign_up_pow,
            vault::vault_confirm_sign_up,
            vault::vault_sign_out,
            vault::vault_show_words,
            vault::vault_seal_account_settings,
            vault::vault_open_account_settings,
            vault::vault_sign_server_message,
            vault::vault_device_id,
            vault::vault_load_identity,
            vault::vault_change_account_key,
            vault::vault_pending_account_key,
            vault::vault_sign_pending_login,
            vault::vault_account_key_taken,
            vault::vault_discard_account_key,
            vault::vault_commit_account_key,
            vault::vault_apply_log,
            vault::vault_list_state,
            vault::vault_check_head,
            vault::vault_forget_list,
            vault::vault_sign_list_deletion,
            vault::vault_check_list_deletion,
            vault::vault_lone_genesis,
            vault::vault_create_list,
            vault::vault_rotate,
            vault::vault_seal_content,
            vault::vault_open_contents,
            vault::vault_add_member,
            vault::vault_remove_member,
            vault::vault_leave,
            vault::vault_known_contacts,
            vault::vault_safety_code,
            vault::vault_create_invite,
            vault::vault_uninvite,
            vault::vault_open_invite_link,
            vault::vault_read_invite_package,
            vault::vault_join,
            store::store_get,
            store::store_range,
            store::store_write,
            net::net_request,
            net::net_socket_open,
            net::net_socket_send,
            net::net_socket_close,
            notify::notify_replace_all,
            notify::notify_permission,
            notify::notify_request_permission,
            notify::notify_open_settings,
            wake::wake_pending,
            wake::wake_done,
            widget::widget_save,
            debuglog::debug_log_append,
            debuglog::debug_log_read,
            debuglog::debug_log_clear,
            links_initial,
            open_site,
            report_problem,
            update::update_restart,
        ])
        .run(tauri::generate_context!())
        .expect("error while running the app");
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use super::{report_problem_url, server_label};

    /// Settings shows the address when the mail app can't be opened (`settings.supportAddress`).
    #[test]
    fn the_address_shown_in_settings_is_the_one_mailed() {
        let messages = include_str!("../../../../packages/ui/src/messages.ts");
        assert!(messages.contains(&format!("'settings.supportAddress': '{}'", super::SUPPORT_ADDRESS)));
        assert!(report_problem_url("1", "x", "Runer", "").starts_with("mailto:support@runer.app?"));
    }

    #[test]
    fn report_problem_url_prefills_version_platform_and_server() {
        let url = report_problem_url("1.2.3", "linux", "Runer", "");
        assert!(url.starts_with("mailto:support@runer.app?subject="));
        assert!(url.contains("App%20version%3A%201.2.3"));
        assert!(url.contains("Platform%3A%20linux"));
        assert!(url.contains("Sync%20server%3A%20Runer"));
        assert!(!url.contains("Log"), "no log heading without a log");
        assert!(!url.contains(' ') && !url.contains('\n'));
    }

    #[test]
    fn the_newest_log_lines_are_kept_within_the_limit() {
        // 1 Jan 2025 00:00:00 UTC, one line a second.
        let log: String = (0..500).map(|i| format!("{} sync: step {i}\n", 1_735_689_600_000_u64 + i * 1000)).collect();
        let url = report_problem_url("1.2.3", "linux", "Runer", &log);
        assert!(url.len() <= super::MAX_MAILTO, "{} characters", url.len());
        assert!(url.len() > super::MAX_MAILTO - 100, "the room is used: {} characters", url.len());
        assert!(url.contains("Log%2C%20newest%20first%20%28UTC%29"));
        let newest = url.find("2025-01-01%2000%3A08%3A19%20sync%3A%20step%20499").expect("the newest line, in UTC");
        let older = url.find("step%20498").expect("the one before it");
        assert!(newest < older, "newest first");
        assert!(!url.contains("step%200%0A"), "the oldest lines are left out");
    }

    #[test]
    fn the_server_is_runer_on_the_default_and_the_host_elsewhere() {
        let default = Some("https://api.runer.app");
        assert_eq!(server_label(Some("https://api.runer.app/"), default), "Runer");
        assert_eq!(server_label(Some("https://lists.example.org/base"), default), "lists.example.org");
        assert_eq!(server_label(Some("http://localhost:8080"), default), "localhost:8080");
        assert_eq!(server_label(Some("https://api.runer.app"), None), "api.runer.app");
        assert_eq!(server_label(Some("not a url"), default), "unknown");
        assert_eq!(server_label(None, default), "none");
    }

    /// Linux and Windows replace the window list (a JSON merge replaces arrays whole): their window must be the main
    /// config's, without macOS's overlay title bar and with no system title bar (the app draws its own).
    #[test]
    fn linux_and_windows_have_the_same_window_without_a_title_bar() {
        let window = |src: &str| -> serde_json::Value {
            let config: serde_json::Value = serde_json::from_str(src).unwrap();
            config["app"]["windows"][0].clone()
        };
        let mut expected = window(include_str!("../tauri.conf.json"));
        let fields = expected.as_object_mut().unwrap();
        for macos_only in ["titleBarStyle", "hiddenTitle", "trafficLightPosition"] {
            assert!(fields.remove(macos_only).is_some(), "{macos_only} is no longer in tauri.conf.json");
        }
        fields.insert("decorations".into(), false.into());
        assert_eq!(window(include_str!("../tauri.linux.conf.json")), expected, "tauri.linux.conf.json");
        assert_eq!(window(include_str!("../tauri.windows.conf.json")), expected, "tauri.windows.conf.json");
    }

    /// A command is written in three places: the invoke handler above, `COMMANDS` in `build.rs` (which makes its
    /// permission) and the `default` capability (which grants it to the window). One that is missing from the last
    /// two compiles, and is then refused when the webview calls it: "not allowed. Command not found".
    #[test]
    fn every_command_is_declared_and_allowed() {
        // The first `open … close` after `start` in `src`, split at commas.
        fn items<'a>(src: &'a str, start: &str, open: &str, close: &str) -> BTreeSet<&'a str> {
            let from = src.find(start).expect("the list's start") + start.len();
            let from = from + src[from..].find(open).expect("the list's opening") + open.len();
            let to = from + src[from..].find(close).expect("the list's end");
            src[from..to].split(',').map(str::trim).filter(|s| !s.is_empty()).collect()
        }
        let handler: BTreeSet<String> = items(include_str!("lib.rs"), ".invoke_handler(", "generate_handler![", "]")
            .into_iter()
            .map(|path| path.rsplit("::").next().unwrap().to_owned())
            .collect();
        let declared: BTreeSet<String> = items(include_str!("../build.rs"), "const COMMANDS", "= &[", "]")
            .into_iter()
            .map(|quoted| quoted.trim_matches('"').to_owned())
            .collect();
        let capability: serde_json::Value = serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        let permissions: Vec<&str> =
            capability["permissions"].as_array().unwrap().iter().map(|p| p.as_str().unwrap()).collect();
        let allowed: BTreeSet<String> =
            permissions.iter().filter_map(|p| p.strip_prefix("allow-")).map(|name| name.replace('-', "_")).collect();

        assert!(handler.len() > 40, "the handler's list wasn't read: {handler:?}");
        assert_eq!(handler, declared, "the invoke handler (left) and COMMANDS in build.rs (right)");
        assert_eq!(handler, allowed, "the invoke handler (left) and capabilities/default.json (right)");
        assert_eq!(
            permissions.len(),
            permissions.iter().collect::<BTreeSet<_>>().len(),
            "a permission is listed twice"
        );
    }
}
