// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;
use reqwest::{
    Client, Response,
    header::{HeaderMap, HeaderValue, RETRY_AFTER},
};
use std::time::{Duration, SystemTime};
use vault::Secret;

pub(super) struct Http {
    client: Client,
    base: String,
    anthropic: bool,
}
impl Http {
    pub fn new(p: &Provider, key: Option<Secret>) -> Result<Self> {
        let url = p.endpoint()?;
        let anthropic = p.protocol == Protocol::Anthropic;
        let mut headers = HeaderMap::new();
        if anthropic {
            headers.insert("anthropic-version", HeaderValue::from_static("2026-10-21"));
        }
        if let Some(Secret(token)) = key {
            let (name, value) = if anthropic {
                ("x-api-key", token)
            } else {
                ("authorization", format!("Bearer {token}"))
            };
            let mut header = HeaderValue::from_str(&value).map_err(|_| settings::missing())?;
            header.set_sensitive(true);
            headers.insert(name, header);
        } else if anthropic || !settings::local(&url) {
            return Err(settings::missing());
        }
        #[expect(
            deprecated,
            reason = "ring keeps the Windows installer small, without post-quantum key exchange"
        )]
        let _ = rustls::crypto::ring::default_provider().install_default();
        let client = Client::builder()
            .no_proxy()
            .resolve_to_addrs(
                "localhost",
                &[
                    std::net::SocketAddr::from(([127, 0, 0, 1], 0)),
                    std::net::SocketAddr::from((std::net::Ipv6Addr::LOCALHOST, 0)),
                ],
            )
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .default_headers(headers)
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(120))
            .build()
            .map_err(|_| network())?;
        Ok(Self {
            client,
            base: url.as_str().trim_end_matches('/').to_string(),
            anthropic,
        })
    }
    pub async fn request(
        &self,
        path: &str,
        body: Option<&Value>,
        beta: bool,
        after: Option<&str>,
    ) -> Result<(Response, Vec<u8>)> {
        let url = format!(
            "{}{}/{}",
            self.base,
            if self.anthropic { "/v1" } else { "" },
            path
        );
        for attempt in 0..=2 {
            let mut req = if let Some(body) = body {
                self.client.post(&url).json(body)
            } else {
                self.client.get(&url)
            };
            if beta {
                req = req.header("anthropic-beta", "server-side-fallback-2026-07-01")
            }
            if let Some(id) = after {
                req = req.query(&[("after_id", id)])
            }
            let mut delay = Duration::from_millis((250 << attempt) + fastrand::u64(0..150));
            match req.send().await {
                Ok(mut res) if res.status().is_success() => {
                    // Success headers alone do not commit a stream. Once the first
                    // bytes arrive the caller exclusively owns the response.
                    match res.chunk().await {
                        Ok(Some(first)) => return Ok((res, first.to_vec())),
                        _ if attempt == 2 => return Err(network()),
                        _ => {}
                    }
                }
                Ok(res) => {
                    let status = res.status().as_u16();
                    if attempt == 2 || !matches!(status, 408 | 429 | 500..=599) {
                        let data = read_json((res, vec![])).await.unwrap_or_default();
                        return Err(provider_error(status, &data["error"]));
                    }
                    if let Some(value) =
                        res.headers().get(RETRY_AFTER).and_then(|h| h.to_str().ok())
                    {
                        if let Ok(secs) = value.parse::<u64>() {
                            delay = Duration::from_secs(secs)
                        } else if let Ok(date) = httpdate::parse_http_date(value) {
                            delay = date.duration_since(SystemTime::now()).unwrap_or_default()
                        }
                    }
                }
                Err(_) if attempt == 2 => return Err(network()),
                Err(_) => {}
            }
            tokio::time::sleep(delay).await;
        }
        Err(network())
    }
    pub async fn models(&self) -> Result<Vec<Model>> {
        let mut models = vec![];
        let mut after = None::<String>;
        let mut seen = std::collections::HashSet::new();
        loop {
            let response = self
                .request("models", None, false, after.as_deref())
                .await?;
            let data = read_json(response).await?;
            for item in data["data"].as_array().ok_or_else(invalid)? {
                models.push(Model {
                    id: string(&item["id"])?.into(),
                    display_name: item["display_name"].as_str().map(str::to_owned),
                    max_tokens: item["max_tokens"].as_u64(),
                    max_input_tokens: item["max_input_tokens"].as_u64(),
                    capabilities: item["capabilities"].clone(),
                });
            }
            if !self.anthropic || data["has_more"] != true {
                break;
            }
            let cursor = string(&data["last_id"])?.to_owned();
            if !seen.insert(cursor.clone()) {
                return Err(invalid());
            }
            after = Some(cursor);
        }
        if self.anthropic {
            models.sort_by_key(|m| m.id != "claude-opus-5-5");
        }
        Ok(models)
    }
    pub async fn count(&self, body: &Value) -> Result<u64> {
        let res = self
            .request("messages/count_tokens", Some(body), false, None)
            .await?;
        read_json(res).await?["input_tokens"]
            .as_u64()
            .ok_or_else(invalid)
    }
}

pub fn network() -> AppError {
    AppError::new(
        ErrorCode::AiNetwork,
        "Provider connection failed or stream ended unexpectedly.",
    )
}
async fn read_json((mut response, mut bytes): (Response, Vec<u8>)) -> Result<Value> {
    if bytes.len() > 8 * 1024 * 1024 {
        return Err(invalid());
    }
    while let Some(chunk) = response.chunk().await.map_err(|_| network())? {
        if bytes.len() + chunk.len() > 8 * 1024 * 1024 {
            return Err(invalid());
        }
        bytes.extend_from_slice(&chunk)
    }
    serde_json::from_slice(&bytes).map_err(|_| invalid())
}
pub fn provider_error(status: u16, error: &Value) -> AppError {
    use ErrorCode::*;
    let code = match status {
        401 => AiAuth,
        402 => AiBilling,
        403 => AiPermission,
        404 => AiNotFound,
        413 => AiTooLarge,
        429 if error["details"]["error_code"] == "enforced_spend_limit_reached" => AiSpendLimit,
        429 => AiRateLimited,
        529 => AiOverloaded,
        500..=599 => AiServer,
        408 => AiNetwork,
        0 => match error["type"].as_str().unwrap_or("") {
            "authentication_error" => AiAuth,
            "billing_error" => AiBilling,
            "permission_error" => AiPermission,
            "not_found_error" => AiNotFound,
            "request_too_large" => AiTooLarge,
            "rate_limit_error" => return provider_error(429, error),
            "overloaded_error" => AiOverloaded,
            "invalid_request_error" => AiInvalidRequest,
            _ => AiServer,
        },
        _ => AiInvalidRequest,
    };
    // Servers and proxies sometimes echo headers or the entire request.
    AppError::new(
        code,
        if status == 0 {
            "Provider reported a streaming error.".to_string()
        } else {
            format!("Provider returned HTTP {status}.")
        },
    )
}

#[derive(Default)]
pub struct Sse {
    line: Vec<u8>,
    data: String,
}
impl Sse {
    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<String>> {
        let mut events = vec![];
        for &byte in chunk {
            if self.line.len() + self.data.len() > 8 * 1024 * 1024 {
                return Err(invalid());
            }
            if byte != b'\n' {
                self.line.push(byte);
                continue;
            }
            let line = std::str::from_utf8(&self.line)
                .map_err(|_| invalid())?
                .trim_end_matches('\r');
            if line.is_empty() && !self.data.is_empty() {
                self.data.pop();
                events.push(std::mem::take(&mut self.data));
            } else if let Some(value) = line.strip_prefix("data:") {
                self.data.push_str(value.strip_prefix(' ').unwrap_or(value));
                self.data.push('\n');
            }
            self.line.clear();
        }
        Ok(events)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn credential_headers_are_sensitive() {
        tauri::async_runtime::block_on(async {
            for p in Settings::default().providers.into_iter().take(2) {
                let http = Http::new(&p, Some(Secret("test-marker".into()))).unwrap();
                assert!(!format!("{:?}", http.client).contains("test-marker"));
            }
        });
    }
    #[test]
    fn all_splits() {
        for sep in ["\n", "\r\n"] {
            let wire = ": hi\nevent: ping\ndata: hé\ndata:there\n\ndata: OK\n\n".replace('\n', sep);
            for i in 0..=wire.len() {
                let (a, b) = wire.as_bytes().split_at(i);
                let mut s = Sse::default();
                let mut events = s.push(a).unwrap();
                events.extend(s.push(b).unwrap());
                assert_eq!(events, ["hé\nthere", "OK"]);
            }
        }
    }
}
