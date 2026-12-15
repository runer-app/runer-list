//! The `widget` command: the file the iOS home screen widget reads, Today's
//! tasks in plaintext, in the App Group container the widget shares. The
//! Swift side (`gen/apple/runer-widget/WidgetFile.swift`) writes it
//! with its Data Protection class and tells WidgetKit to reload. Elsewhere
//! there is no widget and the command does nothing.

use crate::wire::Result;
use serde::{Deserialize, Serialize};

/// What the widget shows (`WidgetSnapshot` in client-core). Parsed and written
/// again, so the widget only ever reads this shape.
#[derive(Deserialize, Serialize)]
pub struct Snapshot {
    tasks: Vec<Task>,
    #[serde(skip_serializing_if = "Option::is_none")]
    clock: Option<Clock>,
    /// The device's theme, for the accent color.
    #[serde(skip_serializing_if = "Option::is_none")]
    theme: Option<String>,
}

/// The fields past `due` are left out when the widget shows counts only.
#[derive(Deserialize, Serialize)]
struct Task {
    /// `YYYY-MM-DD`.
    due: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    /// The task's time, Unix milliseconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    at: Option<u64>,
    /// The list's name.
    #[serde(skip_serializing_if = "Option::is_none")]
    list: Option<String>,
}

#[derive(Deserialize, Serialize)]
enum Clock {
    #[serde(rename = "12h")]
    H12,
    #[serde(rename = "24h")]
    H24,
}

/// Replaces the widget's file; `None` deletes it (sign-out).
#[tauri::command]
pub fn widget_save(snapshot: Option<Snapshot>) -> Result<()> {
    let json = snapshot
        .map(|s| serde_json::to_vec(&s))
        .transpose()
        .map_err(|e| crate::wire::Error::new("widget", e.to_string()))?;
    #[cfg(target_os = "ios")]
    ios::save(json.as_deref())?;
    #[cfg(not(target_os = "ios"))]
    let _ = json;
    Ok(())
}

#[cfg(target_os = "ios")]
mod ios {
    use crate::wire::{Error, Result};
    use objc2::msg_send;
    use objc2::runtime::{AnyClass, Bool};
    use objc2_foundation::NSData;

    pub fn save(json: Option<&[u8]>) -> Result<()> {
        let class =
            AnyClass::get(c"RunerWidgetFile").ok_or_else(|| Error::new("widget", "no RunerWidgetFile class"))?;
        let data = json.map(NSData::with_bytes);
        // SAFETY: `+[RunerWidgetFile save:]` takes a nullable NSData and returns a BOOL.
        let ok: Bool = unsafe { msg_send![class, save: data.as_deref()] };
        if ok.as_bool() { Ok(()) } else { Err(Error::new("widget", "the widget's file wasn't written")) }
    }
}

#[cfg(test)]
mod tests {
    use super::Snapshot;

    /// The widget (`gen/apple/runer-widget/TodayWidget.swift`) reads exactly this; anything else from the webview is refused.
    #[test]
    fn the_file_keeps_its_shape() {
        let s: Snapshot = serde_json::from_str(
            r#"{"tasks":[{"due":"2026-10-02","title":"Call Anna","at":1790000000000,"list":"Home"},{"due":"2026-10-03"}],"clock":"24h","theme":"harbor","extra":1}"#,
        )
        .unwrap();
        assert_eq!(
            serde_json::to_string(&s).unwrap(),
            r#"{"tasks":[{"due":"2026-10-02","title":"Call Anna","at":1790000000000,"list":"Home"},{"due":"2026-10-03"}],"clock":"24h","theme":"harbor"}"#
        );
        assert!(serde_json::from_str::<Snapshot>(r#"{"tasks":[{"title":"no date"}]}"#).is_err());
        assert!(serde_json::from_str::<Snapshot>(r#"{"tasks":[],"clock":"25h"}"#).is_err());
    }
}
