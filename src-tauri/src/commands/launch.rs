// SPDX-License-Identifier: GPL-3.0-or-later
use recto::error::AppError;
use serde::Serialize;
use std::{path::Path, sync::Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenPaths {
    paths: Vec<String>,
}

// A second launch can race WebView creation. Until the listener is ready
// and calls takeLaunchPaths, collect forwarded paths alongside startup paths.
pub struct LaunchPaths(Mutex<Option<Vec<String>>>);

fn file_paths(args: impl IntoIterator<Item = String>, cwd: &Path) -> Vec<String> {
    args.into_iter()
        .skip(1)
        // A file name can start with "-" or have any extension.
        .map(|arg| cwd.join(arg))
        .filter(|path| path.is_file())
        .map(|path| path.to_string_lossy().into_owned())
        .collect()
}

impl LaunchPaths {
    pub fn startup() -> Self {
        let args = std::env::args_os().map(|arg| arg.to_string_lossy().into_owned());
        Self(Mutex::new(Some(file_paths(
            args,
            &std::env::current_dir().unwrap_or_default(),
        ))))
    }

    pub fn rearm(&self) {
        self.0.lock().unwrap().get_or_insert_with(Vec::new);
    }

    fn take(&self) -> Vec<String> {
        self.0.lock().unwrap().take().unwrap_or_default()
    }

    fn forward(&self, paths: Vec<String>) -> Option<OpenPaths> {
        if paths.is_empty() {
            return None;
        }
        if let Some(queue) = self.0.lock().unwrap().as_mut() {
            queue.extend(paths);
            None
        } else {
            Some(OpenPaths { paths })
        }
    }
}

#[tauri::command(rename = "takeLaunchPaths")]
pub async fn take_launch_paths(state: State<'_, LaunchPaths>) -> Result<Vec<String>, AppError> {
    Ok(state.take())
}

pub fn second_instance(app: &AppHandle, args: Vec<String>, cwd: String) {
    let event = app
        .state::<LaunchPaths>()
        .forward(file_paths(args, Path::new(&cwd)));
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.set_focus();
        if let Some(payload) = event {
            let _ = window.emit("open-paths", payload);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_use_the_launching_directory_and_preserve_order() {
        let cwd = std::env::temp_dir().join(format!("recto-launch-{}", std::process::id()));
        std::fs::create_dir(&cwd).unwrap();
        let names = ["one file.PDF", "-download", "two.pdf.part", "other.txt"];
        for name in names {
            std::fs::write(cwd.join(name), b"test").unwrap();
        }
        let args = [
            "recto.exe",
            "one file.PDF",
            "--flag=bad.pdf",
            "-download",
            "https://example.org/bad.pdf",
            "two.pdf.part",
            ".",
            "other.txt",
        ];
        assert_eq!(
            file_paths(args.map(String::from), &cwd),
            names.map(|n| cwd.join(n).to_string_lossy().into_owned())
        );
        for name in names {
            std::fs::remove_file(cwd.join(name)).unwrap();
        }
        std::fs::remove_dir(cwd).unwrap();
    }

    #[test]
    fn startup_drains_once_and_later_launches_emit() {
        let state = LaunchPaths(Mutex::new(Some(vec!["first.pdf".into()])));
        state.rearm();
        assert!(state.forward(vec!["early.pdf".into()]).is_none());
        assert_eq!(state.take(), ["first.pdf", "early.pdf"]);
        assert!(state.take().is_empty());
        assert!(state.forward(vec![]).is_none());
        let payload = state.forward(vec!["later.pdf".into()]).unwrap();
        assert_eq!(
            serde_json::to_value(payload).unwrap(),
            serde_json::json!({"paths":["later.pdf"]})
        );
        state.rearm();
        assert!(state.forward(vec!["reload.pdf".into()]).is_none());
        state.rearm();
        assert_eq!(state.take(), ["reload.pdf"]);
        assert!(state.take().is_empty());
    }
}
