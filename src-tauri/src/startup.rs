// SPDX-License-Identifier: GPL-3.0-or-later
use crate::commands::launch::LaunchPaths;
use recto::engine::Engine;
use tauri::{Manager, Url, Webview, WebviewWindowBuilder, Wry, plugin, webview::PageLoadEvent};
use tauri_plugin_frame::WebviewWindowExt;
use tauri_plugin_store::StoreExt;

// Tauri normally creates configured windows before setup and panics on
// failure. Build the main window here so a missing runtime has a native UI.
pub fn initialize(app: &tauri::App) -> Result<(), String> {
    // Wry shows its own release-only dialog during window creation if
    // this probe fails. Report the problem once, in both build modes.
    #[cfg(windows)]
    tauri::webview_version().map_err(|_| {
        "Recto requires the Microsoft Edge WebView2 Runtime. Install or repair it and try again."
    })?;
    let resources = app
        .path()
        .resource_dir()
        .map_err(|e| format!("Cannot locate Recto's resources.\n\n{e}"))?;
    let recovery = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Cannot locate application data: {e}"))?
        .join("recovery");
    let engine = Engine::start_with_recovery(resources, recovery).map_err(|e| {
        format!("Recto could not load PDFium. Reinstall Recto to restore pdfium.dll.\n\n{e}")
    })?;
    app.manage(engine);
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "main")
        .ok_or("The main window configuration is missing.")?;
    let window = WebviewWindowBuilder::from_config(app, config)
        .and_then(|builder| {
            #[cfg(windows)]
            let builder = builder.browser_accelerator_keys(cfg!(debug_assertions));
            builder.build()
        })
        .map_err(|e| {
            format!("Recto could not open its window. Install or repair the Microsoft Edge WebView2 Runtime and try again.\n\n{e}")
        })?;
    // Without the overlay the caption buttons still work; only the Snap
    // Layouts flyout over Maximize is lost.
    if let Err(error) = window.create_overlay_titlebar() {
        eprintln!("Snap Layouts overlay unavailable: {error}");
    }
    // The UI may only open this store; it cannot load one at another path.
    // A damaged settings file must not stop Recto from opening documents.
    if let Err(error) = app.store("recto.json") {
        eprintln!("Settings storage unavailable: {error}");
    }
    Ok(())
}

pub fn fatal(message: &str) -> ! {
    eprintln!("{message}");
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{MB_ICONERROR, MB_OK, MessageBoxW};
        let text: Vec<_> = message.encode_utf16().chain([0]).collect();
        // SAFETY: no parent window is required and both strings remain
        // NUL-terminated and live for the duration of this blocking call.
        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                text.as_ptr(),
                windows_sys::w!("Recto"),
                MB_ICONERROR | MB_OK,
            );
        }
    }
    std::process::exit(1)
}

// Derive the trusted URL independently of the current (navigable) page.
// convert_file_src uses the webview's platform and useHttpsScheme setting.
pub fn app_origin(webview: &Webview) -> Option<String> {
    if tauri::is_dev()
        && let Some(url) = webview.config().build.dev_url.as_ref()
    {
        return origin(url);
    }
    let url = webview.convert_file_src("index.html", Some("tauri")).ok()?;
    origin(&Url::parse(&url).ok()?)
}

fn origin(url: &Url) -> Option<String> {
    // Url::origin() is opaque for custom protocols on macOS/Linux.
    if !url.has_host() || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let mut base = url.clone();
    base.set_path("");
    base.set_query(None);
    base.set_fragment(None);
    Some(base.as_str().trim_end_matches('/').to_owned())
}

pub fn main_webview() -> plugin::TauriPlugin<Wry> {
    plugin::Builder::new("recto-main")
        .on_navigation(|webview, url| {
            webview.label() != "main"
                || app_origin(webview).is_some_and(|trusted| origin(url).as_ref() == Some(&trusted))
        })
        .on_page_load(|webview, payload| {
            if webview.label() == "main" && payload.event() == PageLoadEvent::Started {
                webview.state::<LaunchPaths>().rearm();
                if let Some(ai) = webview.try_state::<recto::ai::Assistant>() {
                    let _ = ai.reload();
                }
                let _ = webview.state::<Engine>().close_all();
            }
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn navigation_origin_includes_scheme_host_and_port_only() {
        let get = |value: &str| origin(&Url::parse(value).unwrap());
        for base in [
            "http://localhost:1420",
            "https://tauri.localhost",
            "tauri://localhost",
        ] {
            assert_eq!(
                get(&format!("{base}/reader?q=1#page")).as_deref(),
                Some(base)
            );
        }
        for foreign in [
            "http://tauri.localhost",
            "https://tauri.localhost:8844",
            "https://tauri.localhost.example",
            "https://tauri.localhost@evil.example",
            "data:text/html,anything",
            "blob:https://tauri.localhost/id",
        ] {
            assert_ne!(get(foreign), get("https://tauri.localhost"));
        }
    }
}
