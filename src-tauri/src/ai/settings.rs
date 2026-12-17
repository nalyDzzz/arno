// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;
use reqwest::Url;
use sha2::{Digest, Sha256};
use std::path::Path;

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Protocol {
    Anthropic,
    OpenAi,
}
#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Effort {
    Low,
    Medium,
    High,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Provider {
    pub id: String,
    pub protocol: Protocol,
    pub base_url: String,
    pub model: String,
    pub images: bool,
    pub chat_only: bool,
    pub consent_for: Option<String>,
    pub inline_tokens: Option<u32>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    pub providers: Vec<Provider>,
    pub provider_id: String,
    pub inline_tokens: u32,
    pub effort: Effort,
    pub refusal_fallback: bool,
}
impl Default for Settings {
    fn default() -> Self {
        let providers = [
            ("anthropic", "https://api.anthropic.com"),
            ("openai", "https://api.openai.com/v1"),
            (
                "gemini",
                "https://generativelanguage.googleapis.com/v1beta/openai",
            ),
            ("ollama", "http://localhost:11434/v1"),
            ("lmstudio", "http://localhost:1234/v1"),
            ("custom", ""),
        ]
        .into_iter()
        .map(|(id, url)| Provider {
            id: id.into(),
            protocol: if id == "anthropic" {
                Protocol::Anthropic
            } else {
                Protocol::OpenAi
            },
            base_url: url.into(),
            model: String::new(),
            images: false,
            chat_only: id == "custom",
            consent_for: None,
            inline_tokens: None,
        })
        .collect();
        Self {
            providers,
            provider_id: "anthropic".into(),
            inline_tokens: 100000,
            effort: Effort::Medium,
            refusal_fallback: true,
        }
    }
}
pub(super) fn missing() -> AppError {
    AppError::new(
        ErrorCode::AiNotConfigured,
        "Configure a provider, model and any required key.",
    )
}
// The file has its own compatibility boundary. IPC structs stay strict.
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct StoredSettings {
    providers: Option<Vec<StoredProvider>>,
    provider_id: Option<String>,
    inline_tokens: Option<u32>,
    effort: Option<Effort>,
    refusal_fallback: Option<bool>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredProvider {
    id: String,
    protocol: Protocol,
    base_url: String,
    #[serde(default)]
    model: String,
    #[serde(default)]
    images: bool,
    chat_only: Option<bool>,
    consent_for: Option<String>,
    inline_tokens: Option<u32>,
}
impl StoredSettings {
    fn restore(self) -> Result<Settings> {
        let defaults = Settings::default();
        let providers = self
            .providers
            .map(|items| {
                items
                    .into_iter()
                    .map(|p| Provider {
                        chat_only: p.chat_only.unwrap_or(p.id == "custom"),
                        id: p.id,
                        protocol: p.protocol,
                        base_url: p.base_url,
                        model: p.model,
                        images: p.images,
                        consent_for: p.consent_for,
                        inline_tokens: p.inline_tokens,
                    })
                    .collect()
            })
            .unwrap_or(defaults.providers);
        let provider_id = self
            .provider_id
            .or_else(|| providers.first().map(|p| p.id.clone()))
            .ok_or_else(invalid)?;
        let settings = Settings {
            providers,
            provider_id,
            inline_tokens: self.inline_tokens.unwrap_or(defaults.inline_tokens),
            effort: self.effort.unwrap_or(defaults.effort),
            refusal_fallback: self.refusal_fallback.unwrap_or(defaults.refusal_fallback),
        };
        settings.validate()?;
        Ok(settings)
    }
}
impl Settings {
    pub(super) fn load(path: &Path, state: &mut Registry) -> Result<Self> {
        match std::fs::read(path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Self::default()),
            Ok(bytes) => {
                if let Ok(file) = serde_json::from_slice::<StoredSettings>(&bytes)
                    && let Ok(settings) = file.restore()
                {
                    return Ok(settings);
                }
            }
            Err(_) => {}
        }
        state.close_all();
        let timestamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        std::fs::rename(
            path,
            path.with_file_name(format!("ai.json.bad-{timestamp}")),
        )?;
        Ok(Self::default())
    }
    pub(super) fn save(&self, path: &Path) -> Result<()> {
        self.validate()?;
        let dir = path.parent().ok_or_else(invalid)?;
        std::fs::create_dir_all(dir)?;
        let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
        serde_json::to_writer(&mut tmp, self).map_err(AppError::internal)?;
        tmp.as_file().sync_all()?;
        tmp.persist(path).map_err(|e| AppError::from(e.error))?;
        Ok(())
    }
    pub(super) fn validate(&self) -> Result<()> {
        let mut ids = std::collections::HashSet::new();
        for p in &self.providers {
            if p.inline_tokens.is_some_and(|n| n > 2_000_000)
                || p.id.is_empty()
                || !ids.insert(&p.id)
            {
                return Err(invalid());
            }
            if !p.base_url.is_empty() {
                p.endpoint()?;
            }
        }
        if !ids.contains(&self.provider_id) || self.inline_tokens > 2_000_000 {
            return Err(invalid());
        }
        Ok(())
    }
    pub(super) fn find(&self, id: &str) -> Result<&Provider> {
        self.providers
            .iter()
            .find(|p| p.id == id)
            .ok_or_else(missing)
    }
}
pub(super) fn local(url: &Url) -> bool {
    matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
}
impl Provider {
    pub(super) fn endpoint(&self) -> Result<Url> {
        if self.base_url.is_empty() {
            return Err(missing());
        }
        if self
            .base_url
            .chars()
            .any(|c| c.is_control() || c.is_whitespace())
        {
            return Err(invalid());
        }
        let url = Url::parse(&self.base_url).map_err(|_| invalid())?;
        if !(url.scheme() == "https" || url.scheme() == "http" && local(&url))
            || url.host().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(invalid());
        }
        Ok(url)
    }
    pub(super) fn consent(&self) -> Result<()> {
        if !local(&self.endpoint()?) && self.consent_for.as_ref() != Some(&self.base_url) {
            return Err(AppError::new(
                ErrorCode::AiConsentRequired,
                "Acknowledge sending document content to this provider first.",
            ));
        }
        Ok(())
    }
    // Changing an endpoint must never transfer a secret to the new host.
    pub(super) fn target(&self) -> Result<String> {
        let bytes = serde_json::to_vec(&(&self.id, self.protocol, self.endpoint()?.as_str()))
            .map_err(|_| invalid())?;
        use base64::Engine as _;
        Ok(format!(
            "Recto/AI/{}",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(bytes))
        ))
    }
}
