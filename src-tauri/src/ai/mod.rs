// SPDX-License-Identifier: GPL-3.0-or-later
mod http;
mod settings;
#[cfg(test)]
mod tests;
mod tools;
mod vault;
mod wire;

use crate::{
    engine::{EditResult, Engine},
    error::{AppError, ErrorCode},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
pub use settings::{Effort, Protocol, Provider, Settings};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tokio::sync::{oneshot, watch};
use vault::{Secret, Vault};

type Result<T> = std::result::Result<T, AppError>;
type Sink = dyn Fn(Event) + Send + Sync;
fn invalid() -> AppError {
    AppError::new(
        ErrorCode::AiInvalidRequest,
        "Invalid assistant settings, request or provider response.",
    )
}
fn cancelled() -> AppError {
    AppError::new(ErrorCode::Cancelled, "Cancelled")
}
fn string(value: &Value) -> Result<&str> {
    value.as_str().ok_or_else(invalid)
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    pub id: String,
    display_name: Option<String>,
    max_input_tokens: Option<u64>,
    max_tokens: Option<u64>,
    capabilities: Value,
}
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    model: String,
    message_id: Option<String>,
    input_tokens: u64,
    output_tokens: u64,
    cache_creation_input_tokens: u64,
    cache_read_input_tokens: u64,
}
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Context {
    page_index: Option<u32>,
    selection: Option<Selection>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Selection {
    page_index: u32,
    text: String,
}
#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Event {
    TextDelta {
        text: String,
    },
    ReasoningDelta {
        text: String,
    },
    ToolCall {
        call_id: String,
        name: String,
        input: Value,
        status: &'static str,
        description: String,
    },
    ToolResult {
        call_id: String,
        ok: bool,
        summary: String,
    },
    Edit {
        result: Box<EditResult>,
    },
    Fallback {
        from: String,
        to: String,
    },
    Usage {
        usage: Usage,
    },
    Refused {
        category: Option<String>,
    },
    Done {
        stop_reason: String,
    },
    Error {
        #[serde(flatten)]
        error: AppError,
    },
}

struct Conversation {
    doc: Option<String>,
    provider: Provider,
    model: String,
    tools: Value,
    history: Vec<Value>,
    revision: Option<u64>,
    usage: Vec<Usage>,
    active: Option<Arc<Run>>,
    _lifetime: watch::Sender<()>,
}
struct Run {
    id: String,
    cancel: watch::Sender<bool>,
    approval: Mutex<Option<(String, oneshot::Sender<bool>)>>,
}
impl Run {
    async fn interruptible<T>(&self, work: impl Future<Output = Result<T>>) -> Result<T> {
        let mut cancel = self.cancel.subscribe();
        if *cancel.borrow() {
            return Err(cancelled());
        }
        tokio::select! {
            biased;
            _ = cancel.changed() => Err(cancelled()),
            result = work => result,
        }
    }
    fn wait_for(&self, id: &str) -> Result<oneshot::Receiver<bool>> {
        let (tx, rx) = oneshot::channel();
        *self.approval.lock().map_err(AppError::internal)? = Some((id.into(), tx));
        Ok(rx)
    }
    fn resolve(&self, id: &str, approved: bool) -> Result<()> {
        self.approval
            .lock()
            .map_err(AppError::internal)?
            .take_if(|(call, _)| call == id)
            .ok_or_else(invalid)?
            .1
            .send(approved)
            .map_err(|_| cancelled())
    }
}
#[derive(Default)]
struct Registry {
    next: u64,
    chats: HashMap<String, Conversation>,
    models: HashMap<String, Vec<Model>>,
}
impl Registry {
    fn id(&mut self) -> String {
        self.next += 1;
        self.next.to_string()
    }
    fn close(&mut self, id: &str) {
        if let Some(chat) = self.chats.remove(id)
            && let Some(run) = chat.active
        {
            run.cancel.send_replace(true);
        }
    }
    fn run(&self, id: &str) -> Option<&Run> {
        self.chats
            .values()
            .filter_map(|c| c.active.as_deref())
            .find(|r| r.id == id)
    }
}
#[derive(Clone)]
pub struct Assistant {
    engine: Engine,
    path: PathBuf,
    vault: Arc<dyn Vault>,
    state: Arc<Mutex<Registry>>,
}
impl Assistant {
    pub fn new(engine: Engine, path: PathBuf) -> Self {
        Self {
            engine,
            path,
            vault: Arc::new(vault::WindowsVault),
            state: Default::default(),
        }
    }
    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Registry>> {
        self.state.lock().map_err(AppError::internal)
    }
    pub fn settings(&self) -> Result<Settings> {
        Settings::load(&self.path)
    }
    pub fn configure(&self, settings: Settings) -> Result<()> {
        let mut state = self.lock()?;
        let previous = self.settings()?;
        settings.save(&self.path)?;
        let mut close = vec![];
        for (id, chat) in &mut state.chats {
            let p = &chat.provider;
            match settings.find(&p.id) {
                Ok(new)
                    if new.target().ok() == p.target().ok()
                        && (previous.provider_id == settings.provider_id
                            || settings.provider_id == p.id)
                        && new.consent_for == p.consent_for
                        && new.chat_only == p.chat_only
                        && new.images == p.images =>
                {
                    if p.model != new.model && !new.model.is_empty() {
                        chat.model = new.model.clone()
                    }
                    chat.provider = new.clone();
                }
                _ => close.push(id.clone()),
            }
        }
        for id in close {
            state.close(&id)
        }
        Ok(())
    }
    fn provider(&self, id: &str) -> Result<Provider> {
        self.settings()?.find(id).cloned()
    }
    pub fn set_key(&self, id: &str, key: Option<String>) -> Result<()> {
        if key
            .as_ref()
            .is_some_and(|k| k.trim().is_empty() || !k.bytes().all(|b| b.is_ascii_graphic()))
        {
            return Err(invalid());
        }
        let target = self.provider(id)?.target()?;
        self.vault.set(&target, key.map(Secret))
    }
    pub fn has_key(&self, id: &str) -> Result<bool> {
        Ok(self.vault.get(&self.provider(id)?.target()?)?.is_some())
    }
    fn client(&self, p: &Provider) -> Result<http::Http> {
        http::Http::new(p, self.vault.get(&p.target()?)?)
    }
    pub async fn models(&self, id: &str) -> Result<Vec<Model>> {
        let p = self.provider(id)?;
        let models = self.client(&p)?.models().await?;
        self.lock()?.models.insert(p.target()?, models.clone());
        Ok(models)
    }
    pub async fn start(
        &self,
        doc: Option<String>,
        provider_id: String,
        model: String,
    ) -> Result<String> {
        let closed = if let Some(id) = &doc {
            Some(self.engine.snapshot(id.clone()).await?.closed)
        } else {
            None
        };
        let mut state = self.lock()?;
        let provider = self.provider(&provider_id)?;
        let target = provider.target()?;
        let model = if !model.is_empty() {
            model
        } else if !provider.model.is_empty() {
            provider.model.clone()
        } else if let Some(m) = state.models.get(&target).and_then(|v| v.first()) {
            m.id.clone()
        } else if provider.protocol == Protocol::Anthropic {
            "claude-opus-5-5".into()
        } else {
            return Err(settings::missing());
        };
        let id = state.id();
        let (lifetime, _) = watch::channel(());
        if let Some(mut closed) = closed {
            let service = self.clone();
            let chat_id = id.clone();
            let mut dropped = lifetime.subscribe();
            tauri::async_runtime::spawn(async move {
                tokio::select! {
                    _ = closed.changed() => { let _ = service.close(&chat_id); },
                    _ = dropped.changed() => {}
                }
            });
        }
        let tools = tools::definitions(&provider, doc.is_some());
        state.chats.insert(
            id.clone(),
            Conversation {
                doc,
                provider,
                tools,
                model,
                revision: None,
                history: vec![],
                usage: vec![],
                active: None,
                _lifetime: lifetime,
            },
        );
        Ok(id)
    }
    pub fn close(&self, id: &str) -> Result<()> {
        self.lock()?.close(id);
        Ok(())
    }
    pub fn cancel(&self, id: &str) -> Result<()> {
        if let Some(run) = self.lock()?.run(id) {
            run.cancel.send_replace(true);
        }
        Ok(())
    }
    pub fn resolve(&self, id: &str, call: &str, approved: bool) -> Result<()> {
        self.lock()?
            .run(id)
            .ok_or_else(invalid)?
            .resolve(call, approved)
    }
    pub fn usage(&self, id: &str) -> Result<Vec<Usage>> {
        Ok(self
            .lock()?
            .chats
            .get(id)
            .ok_or_else(invalid)?
            .usage
            .clone())
    }
    pub fn send(
        &self,
        id: String,
        text: String,
        context: Context,
        emit: Arc<Sink>,
    ) -> Result<String> {
        if text.trim().is_empty() {
            return Err(invalid());
        }
        let mut state = self.lock()?;
        let settings = self.settings()?;
        let run_id = state.id();
        let chat = state.chats.get(&id).ok_or_else(invalid)?;
        if chat.active.is_some() {
            return Err(invalid());
        }
        let p = settings.find(&chat.provider.id)?;
        if p.target()? != chat.provider.target()? {
            return Err(settings::missing());
        }
        p.consent()?;
        let client = self.client(p)?;
        let model = state
            .models
            .get(&p.target()?)
            .and_then(|list| list.iter().find(|m| m.id == chat.model))
            .cloned()
            .unwrap_or_else(|| Model {
                id: chat.model.clone(),
                ..Default::default()
            });
        let (cancel, _) = watch::channel(false);
        let run = Arc::new(Run {
            id: run_id.clone(),
            cancel,
            approval: Mutex::new(None),
        });
        let mut turn = Turn {
            service: self.clone(),
            id: id.clone(),
            run: run.clone(),
            client,
            model,
            protocol: p.protocol,
            settings,
            tools: chat.tools.clone(),
            doc: chat.doc.clone(),
            messages: chat.history.clone(),
            revision: chat.revision,
            emit,
        };
        state.chats.get_mut(&id).unwrap().active = Some(run);
        tauri::async_runtime::spawn(async move {
            let result = turn.execute(text, context).await;
            if let Ok(mut state) = turn.service.lock()
                && let Some(chat) = state.chats.get_mut(&turn.id)
            {
                chat.active = None;
                if result.is_ok() {
                    chat.history = turn.messages;
                    chat.revision = turn.revision
                }
            }
            (turn.emit)(match result {
                Ok(stop_reason) => Event::Done { stop_reason },
                Err(e) if e.code == ErrorCode::Cancelled => Event::Done {
                    stop_reason: "cancelled".into(),
                },
                Err(error) => Event::Error { error },
            })
        });
        Ok(run_id)
    }
}
struct Turn {
    service: Assistant,
    id: String,
    run: Arc<Run>,
    client: http::Http,
    model: Model,
    protocol: Protocol,
    settings: Settings,
    tools: Value,
    doc: Option<String>,
    messages: Vec<Value>,
    revision: Option<u64>,
    emit: Arc<Sink>,
}
impl Turn {
    fn request(&self) -> wire::Request<'_> {
        wire::Request {
            model: &self.model,
            settings: &self.settings,
            tools: &self.tools,
            messages: &self.messages,
        }
    }
    async fn document(&self) -> Result<Option<tools::Document<'_>>> {
        let Some(id) = &self.doc else { return Ok(None) };
        Ok(Some(tools::Document {
            engine: &self.service.engine,
            id,
            info: self.service.engine.snapshot(id.clone()).await?,
        }))
    }
    async fn user(&mut self, text: String, context: Context) -> Result<()> {
        let adapter = wire::adapter(self.protocol);
        let mut prompt = String::new();
        let mut prefix = None;
        let mut inline = false;
        let mut revision = None;
        let budget = u64::from(self.settings.inline_tokens)
            .min(self.model.max_input_tokens.unwrap_or(u64::MAX));
        if let Some(doc) = self.document().await? {
            revision = Some(doc.info.revision);
            if doc.info.extract {
                if self.messages.is_empty() {
                    prefix = doc.context(budget).await?;
                    inline = prefix.is_some();
                    if !inline {
                        prefix = Some(doc.retrieval().await?)
                    }
                } else if revision != self.revision {
                    prompt.push_str("The PDF changed. Use tools for its current contents.\n")
                }
                if let Some(page) = context.page_index.filter(|p| *p < doc.info.pages) {
                    prompt += &format!("Current page: {}\n", page + 1)
                }
                if let Some(s) = context.selection.filter(|s| s.page_index < doc.info.pages) {
                    prompt += &format!(
                        "Selected data on page {}: {}\n",
                        s.page_index + 1,
                        json!(s.text)
                    )
                }
            } else {
                prompt.push_str("PDF extraction is restricted.\n")
            }
        }
        prompt.push_str(&text);
        self.revision = revision;
        self.messages.push(adapter.user(prefix, prompt.clone()));
        if inline {
            let body = wire::count_body(&self.request());
            let count = if self.protocol == Protocol::Anthropic {
                self.client.count(&body).await.ok()
            } else {
                None
            };
            if count.unwrap_or_else(|| (body.to_string().chars().count() as u64 * 2).div_ceil(7))
                > budget
            {
                let retrieval = self
                    .document()
                    .await?
                    .ok_or_else(invalid)?
                    .retrieval()
                    .await?;
                self.messages[0] = adapter.user(Some(retrieval), prompt);
            }
        }
        Ok(())
    }
    async fn execute(&mut self, text: String, context: Context) -> Result<String> {
        let before = self.messages.len();
        let revision = self.revision;
        self.run
            .clone()
            .interruptible(self.user(text, context))
            .await?;
        let mut pauses = 0;
        let mut rounds = 0;
        let mut emitted = HashSet::new();
        loop {
            let mut partial = None;
            let answer = self
                .run
                .interruptible(wire::complete(
                    &self.client,
                    self.protocol,
                    self.request(),
                    &*self.emit,
                    &mut partial,
                ))
                .await;
            if let Some(usage) = answer.as_ref().ok().map(|a| a.usage.clone()).or(partial) {
                self.service
                    .lock()?
                    .chats
                    .get_mut(&self.id)
                    .ok_or_else(cancelled)?
                    .usage
                    .push(usage.clone());
                (self.emit)(Event::Usage { usage });
            }
            let answer = answer?;
            if answer.reason == "refusal" {
                self.messages.truncate(before);
                self.revision = revision;
                (self.emit)(Event::Refused {
                    category: answer.category,
                });
                return Ok(answer.reason);
            }
            let mut seen = HashSet::new();
            if answer
                .calls
                .iter()
                .any(|c| c.id.is_empty() || !seen.insert(&c.id))
            {
                return Err(invalid());
            }
            let content = &answer.message["content"];
            if !answer.calls.is_empty()
                || content.as_array().is_some_and(|blocks| !blocks.is_empty())
                || content.as_str().is_some_and(|s| !s.is_empty())
            {
                self.messages.push(answer.message);
            }
            let execute = answer.reason == "tool_use" && rounds < 25 && !answer.calls.is_empty();
            let mut outputs = vec![];
            for mut call in answer.calls {
                if execute {
                    let doc = self.run.interruptible(self.document()).await?;
                    // Wire IDs can repeat across rounds. Approval handles cannot.
                    let wire_id = call.id.clone();
                    while !emitted.insert(call.id.clone()) {
                        call.id.push('_');
                    }
                    let mut output =
                        tools::run(&self.run, call, &self.tools, doc.as_ref(), &*self.emit).await?;
                    output.id = wire_id;
                    outputs.push(output);
                } else {
                    outputs.push(wire::Output {
                        id: call.id,
                        error: true,
                        png: None,
                        content: match answer.reason.as_str() {
                            "tool_use" => "not run: tool round limit reached",
                            "max_tokens" => "not run: the reply was cut off",
                            _ => "not run: generation stopped",
                        }
                        .into(),
                    });
                }
            }
            if !outputs.is_empty() {
                self.messages
                    .extend(wire::adapter(self.protocol).results(outputs));
            }
            match answer.reason.as_str() {
                "pause_turn" if pauses < 3 => pauses += 1,
                "tool_use" if execute => rounds += 1,
                "tool_use" => return Ok("toolLimit".into()),
                _ => return Ok(answer.reason),
            }
        }
    }
}
