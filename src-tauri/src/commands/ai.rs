// SPDX-License-Identifier: GPL-3.0-or-later
use recto::{ai::*, error::AppError};
use std::sync::Arc;
use tauri::{State, ipc::Channel};

#[tauri::command(rename = "aiGetSettings")]
pub async fn get_settings(assistant: State<'_, Assistant>) -> Result<Settings, AppError> {
    assistant.settings()
}

#[tauri::command(rename = "aiSetSettings")]
pub async fn set_settings(
    assistant: State<'_, Assistant>,
    settings: Settings,
) -> Result<(), AppError> {
    assistant.configure(settings)
}

#[tauri::command(rename = "aiRequestConsent")]
pub async fn request_consent(
    assistant: State<'_, Assistant>,
    app: tauri::AppHandle,
    provider_id: String,
) -> Result<bool, AppError> {
    assistant.request_consent(&provider_id, &app).await
}

#[tauri::command(rename = "aiSetProviderKey")]
pub async fn set_provider_key(
    assistant: State<'_, Assistant>,
    provider_id: String,
    key: String,
) -> Result<(), AppError> {
    assistant.set_key(&provider_id, Some(key))
}

#[tauri::command(rename = "aiDeleteProviderKey")]
pub async fn delete_provider_key(
    assistant: State<'_, Assistant>,
    provider_id: String,
) -> Result<(), AppError> {
    assistant.set_key(&provider_id, None)
}

#[tauri::command(rename = "aiHasProviderKey")]
pub async fn has_provider_key(
    assistant: State<'_, Assistant>,
    provider_id: String,
) -> Result<bool, AppError> {
    assistant.has_key(&provider_id)
}

#[tauri::command(rename = "aiListModels")]
pub async fn list_models(
    assistant: State<'_, Assistant>,
    provider_id: String,
) -> Result<Vec<Model>, AppError> {
    assistant.models(&provider_id).await
}

#[tauri::command(rename = "aiStartConversation")]
pub async fn start_conversation(
    assistant: State<'_, Assistant>,
    doc_id: Option<String>,
    provider_id: String,
    model: String,
) -> Result<String, AppError> {
    assistant.start(doc_id, provider_id, model).await
}

#[tauri::command(rename = "aiSend")]
pub async fn send(
    assistant: State<'_, Assistant>,
    conversation_id: String,
    text: String,
    context: Context,
    on_event: Channel<Event>,
) -> Result<String, AppError> {
    assistant.send(
        conversation_id,
        text,
        context,
        Arc::new(move |event| {
            let _ = on_event.send(event);
        }),
    )
}

#[tauri::command(rename = "aiCancel")]
pub async fn cancel(assistant: State<'_, Assistant>, run_id: String) -> Result<(), AppError> {
    assistant.cancel(&run_id)
}

#[tauri::command(rename = "aiResolveAction")]
pub async fn resolve_action(
    assistant: State<'_, Assistant>,
    run_id: String,
    call_id: String,
    approved: bool,
) -> Result<(), AppError> {
    assistant.resolve(&run_id, &call_id, approved)
}

#[tauri::command(rename = "aiGetUsage")]
pub async fn get_usage(
    assistant: State<'_, Assistant>,
    conversation_id: String,
) -> Result<Vec<Usage>, AppError> {
    assistant.usage(&conversation_id)
}

#[tauri::command(rename = "aiCloseConversation")]
pub async fn close_conversation(
    assistant: State<'_, Assistant>,
    conversation_id: String,
) -> Result<(), AppError> {
    assistant.close(&conversation_id)
}
