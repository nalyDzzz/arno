// SPDX-License-Identifier: GPL-3.0-or-later
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::Manager;
mod commands;
mod startup;

fn main() {
    let result = tauri::Builder::default()
        .manage(commands::launch::LaunchPaths::startup())
        .plugin(tauri_plugin_single_instance::init(
            commands::launch::second_instance,
        ))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        // Native hit-test window over the HTML maximize button, for Snap Layouts.
        // Sizes match --size-titlebar and --size-caption-button-width.
        .plugin(
            tauri_plugin_frame::FramePluginBuilder::new()
                .titlebar_height(40)
                .button_width(46)
                .build(),
        )
        .plugin(startup::main_webview())
        .setup(|app| {
            startup::initialize(app).unwrap_or_else(|message| startup::fatal(&message));
            app.manage(recto::ai::Assistant::new(
                app.state::<recto::engine::Engine>().inner().clone(),
                app.path().app_config_dir()?.join("ai.json"),
            ));
            Ok(())
        })
        .on_window_event(commands::edit::guard_close)
        .register_asynchronous_uri_scheme_protocol("recto", commands::render::handle)
        .invoke_handler(tauri::generate_handler![
            commands::launch::take_launch_paths,
            commands::ai::get_settings,
            commands::ai::set_settings,
            commands::ai::request_consent,
            commands::ai::set_provider_key,
            commands::ai::delete_provider_key,
            commands::ai::has_provider_key,
            commands::ai::list_models,
            commands::ai::start_conversation,
            commands::ai::send,
            commands::ai::cancel,
            commands::ai::resolve_action,
            commands::ai::get_usage,
            commands::ai::close_conversation,
            commands::open_document,
            commands::close_document,
            commands::edit::confirm_window_close,
            commands::edit::list_recovery_files,
            commands::edit::delete_recovery_file,
            commands::edit::list_form_fields,
            commands::edit::set_form_value,
            commands::edit::reset_form,
            commands::edit::flatten_form,
            commands::edit::default_comment_author,
            commands::edit::get_edit_state,
            commands::edit::undo,
            commands::edit::redo,
            commands::edit::save_document,
            commands::edit::save_flattened_copy,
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
            #[cfg(windows)]
            commands::ocr::ocr_languages,
            #[cfg(windows)]
            commands::ocr::recognize_pages,
            #[cfg(windows)]
            commands::ocr::make_searchable,
            #[cfg(windows)]
            commands::ocr::ocr_layer_pages,
            #[cfg(windows)]
            commands::ocr::remove_ocr_layer,
            #[cfg(windows)]
            commands::ocr::cancel_ocr,
            #[cfg(windows)]
            commands::ocr::page_needs_ocr,
            #[cfg(windows)]
            commands::print::print_document,
            #[cfg(windows)]
            commands::print::cancel_print,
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
