// SPDX-License-Identifier: GPL-3.0-or-later
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod startup;

fn main() {
    let result = tauri::Builder::default()
        .manage(commands::launch::LaunchPaths::startup())
        .plugin(tauri_plugin_single_instance::init(
            commands::launch::second_instance,
        ))
        .plugin(tauri_plugin_dialog::init())
        .plugin(startup::main_webview())
        .setup(|app| {
            startup::initialize(app).unwrap_or_else(|message| startup::fatal(&message));
            Ok(())
        })
        .on_window_event(commands::edit::guard_close)
        .register_asynchronous_uri_scheme_protocol("recto", commands::render::handle)
        .invoke_handler(tauri::generate_handler![
            commands::launch::take_launch_paths,
            commands::open_document,
            commands::close_document,
            commands::edit::confirm_window_close,
            commands::edit::list_recovery_files,
            commands::edit::list_form_fields,
            commands::edit::set_form_value,
            commands::edit::reset_form,
            commands::edit::flatten_form,
            commands::edit::get_edit_state,
            commands::edit::undo,
            commands::edit::redo,
            commands::edit::save_document,
            commands::edit::save_document_as,
            commands::edit::list_annotations,
            commands::edit::create_annotation,
            commands::edit::update_annotation,
            commands::edit::delete_annotation,
            commands::edit::flatten_annotation,
            commands::organize::organize,
            commands::organize::run_organize_job,
            commands::organize::cancel_organize_job,
            commands::search_document,
            commands::cancel_search,
            commands::get_page_text,
            commands::get_selection,
            commands::get_page_links,
            commands::get_outline,
            #[cfg(feature = "transport-bench")]
            commands::benchmark::record_samples
        ])
        .run(tauri::generate_context!());
    if let Err(error) = result {
        startup::fatal(&format!("Recto could not start.\n\n{error}"));
    }
}
