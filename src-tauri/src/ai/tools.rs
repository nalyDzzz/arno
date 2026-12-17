// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;
use crate::engine::{AnnotationPatch, NewAnnotation, Rect, SearchOptions, Snapshot};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use wire::{Call, Output};

pub fn definitions(p: &Provider, doc: bool) -> Value {
    if !doc || p.chat_only {
        return json!([]);
    }
    let page = json!({"type":"integer","minimum":1});
    let text = json!({"type":"string","minLength":1,"maxLength":60000});
    let boolean = json!({"type":"boolean"});
    let mut tools = vec![];
    let mut add = |name: &str, description: &str, properties: Value, required: &[&str]| {
        let schema = json!({"type":"object","properties":properties,"required":required,"additionalProperties":false});
        let definition = match p.protocol {
            Protocol::Anthropic => {
                json!({"name":name,"description":description,"input_schema":schema,"eager_input_streaming":true})
            }
            Protocol::OpenAi => {
                json!({"type":"function","function":{"name":name,"description":description,"parameters":schema}})
            }
        };
        tools.push(definition);
    };
    add(
        "read_pages",
        "Read current text before quoting or summarizing missing or changed pages. Use inclusive physical page numbers, up to 20 pages or 60000 characters.",
        json!({"from":page,"to":page}),
        &["from", "to"],
    );
    add(
        "search_document",
        "Find a phrase when its page is unknown. Read the matching pages for context.",
        json!({"query":text,"matchCase":boolean,"wholeWord":boolean}),
        &["query"],
    );
    add(
        "get_outline",
        "Use bookmarks to locate sections before reading a long document.",
        json!({}),
        &[],
    );
    add(
        "list_annotations",
        "Inspect existing comments and markups before discussing a page's annotations.",
        json!({"page":page}),
        &["page"],
    );
    add(
        "list_form_fields",
        "Find field IDs, choices and values before proposing a form change. Limit to one page when known.",
        json!({"page":page}),
        &[],
    );
    if p.images || p.protocol == Protocol::Anthropic {
        add(
            "view_page",
            "Inspect charts, layout and pages without text when text extraction is insufficient.",
            json!({"page":page}),
            &["page"],
        )
    }
    add(
        "add_highlight",
        "Propose highlighting an exact quote when requested. Occurrence is one-based and color is RGB.",
        json!({"page":page,"quote":text,"occurrence":page,"note":text,"color":{"type":"array","items":{"type":"integer","minimum":0,"maximum":255},"minItems":3,"maxItems":3}}),
        &["page", "quote"],
    );
    add(
        "add_comment",
        "Propose adding a requested note next to an exact anchor quote or at the top left.",
        json!({"page":page,"text":text,"anchorQuote":text}),
        &["page", "text"],
    );
    add(
        "fill_form_field",
        "Propose setting a requested field using the listed ID and option or export value.",
        json!({"fieldId":text,"value":{"type":"string","maxLength":60000}}),
        &["fieldId", "value"],
    );
    Value::Array(tools)
}

#[derive(Deserialize)]
#[serde(
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Tool {
    ReadPages {
        from: u32,
        to: u32,
    },
    SearchDocument {
        query: String,
        #[serde(default)]
        match_case: bool,
        #[serde(default)]
        whole_word: bool,
    },
    GetOutline {},
    ListAnnotations {
        page: u32,
    },
    ListFormFields {
        page: Option<u32>,
    },
    ViewPage {
        page: u32,
    },
    AddHighlight {
        page: u32,
        quote: String,
        occurrence: Option<usize>,
        color: Option<[u8; 3]>,
        note: Option<String>,
    },
    AddComment {
        page: u32,
        text: String,
        anchor_quote: Option<String>,
    },
    FillFormField {
        field_id: String,
        value: String,
    },
}
impl Tool {
    fn parse(call: &Call, tools: &Value, pages: u32) -> Option<(Self, Value)> {
        if !tools
            .as_array()?
            .iter()
            .any(|t| t["name"] == call.name || t["function"]["name"] == call.name)
        {
            return None;
        }
        let input: Value = serde_json::from_str(&call.raw).ok()?;
        for (name, v) in input.as_object()? {
            if v.is_null()
                || v.as_str().is_some_and(|s| {
                    s.contains('\0')
                        || s.chars().count() > 60000
                        || (name != "value" && s.trim().is_empty())
                })
            {
                return None;
            }
        }
        // Deserialize the original bytes too, so duplicate fields are rejected.
        let tool: Self =
            serde_json::from_str(&format!(r#"{{"{}":{}}}"#, call.name, call.raw)).ok()?;
        let ok = |p: &u32| (1..=pages).contains(p);
        let valid = match &tool {
            Self::ReadPages { from, to } => ok(from) && ok(to) && from <= to && to - from < 20,
            Self::AddHighlight {
                page, occurrence, ..
            } => ok(page) && occurrence.unwrap_or(1) > 0,
            Self::ListAnnotations { page }
            | Self::ViewPage { page }
            | Self::AddComment { page, .. }
            | Self::ListFormFields { page: Some(page) } => ok(page),
            _ => true,
        };
        valid.then_some((tool, input))
    }
    fn effect(&self) -> Option<String> {
        match self {
            Self::AddHighlight { page, quote, .. } => {
                Some(format!("Highlight “{quote}” on page {page}"))
            }
            Self::AddComment { page, text, .. } => {
                Some(format!("Comment on page {page}: “{text}”"))
            }
            Self::FillFormField { field_id, value } => {
                Some(format!("Set field {field_id} to “{value}”"))
            }
            _ => None,
        }
    }
}

fn escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}
pub struct Document<'a> {
    pub engine: &'a Engine,
    pub id: &'a str,
    pub info: Snapshot,
}
impl Document<'_> {
    async fn page(&self, n: u32) -> Result<String> {
        let (label, page) = self.engine.background_text(self.id.into(), n - 1).await?;
        let mut text = String::new();
        for run in page.runs {
            text.push_str(&run.text);
            if run.eol {
                text.push('\n')
            }
        }
        if text.trim().is_empty() {
            text = "[No text layer. Use view_page if available.]".into()
        }
        Ok(format!(
            "<page number=\"{n}\" label=\"{}\">{}</page>\n",
            escape(&label.unwrap_or_else(|| n.to_string())),
            escape(&text)
        ))
    }
    pub async fn context(&self, budget: u64) -> Result<Option<String>> {
        let mut text = format!(
            "<document title=\"{}\" pages=\"{}\">\n",
            escape(&self.info.title),
            self.info.pages
        );
        let mut chars = text.chars().count() as u64;
        for n in 1..=self.info.pages {
            if chars * 2 > budget * 7 {
                return Ok(None);
            }
            let page = match self.page(n).await {
                Ok(page) => page,
                Err(e) if e.code == ErrorCode::BrokenPage => {
                    format!("<page number=\"{n}\">[Unreadable]</page>")
                }
                Err(e) => return Err(e),
            };
            chars += page.chars().count() as u64;
            if chars * 2 > budget * 7 {
                return Ok(None);
            }
            text.push_str(&page);
        }
        text.push_str("</document>");
        Ok(Some(text))
    }
    async fn outline(&self) -> Result<String> {
        Ok(json!(self.engine.outline(self.id.into()).await?).to_string())
    }
    pub async fn retrieval(&self) -> Result<String> {
        Ok(format!(
            "<document title=\"{}\" pages=\"{}\"><outline>{}</outline></document>",
            escape(&self.info.title),
            self.info.pages,
            escape(&self.outline().await?)
        ))
    }
    async fn anchor(
        &self,
        page: u32,
        quote: String,
        occurrence: usize,
    ) -> Result<(Vec<crate::engine::Quad>, Rect)> {
        let quads = self
            .engine
            .quote_quads(self.id.into(), page - 1, quote, occurrence)
            .await?;
        if quads.is_empty() {
            return Err(AppError::new(
                ErrorCode::InvalidEdit,
                "Exact quote not found.",
            ));
        }
        let (mut x, mut y, mut right, mut bottom) = (
            f32::INFINITY,
            f32::INFINITY,
            f32::NEG_INFINITY,
            f32::NEG_INFINITY,
        );
        for p in quads.iter().flatten() {
            x = x.min(p.x);
            y = y.min(p.y);
            right = right.max(p.x);
            bottom = bottom.max(p.y)
        }
        Ok((
            quads,
            Rect {
                x,
                y,
                width: right - x,
                height: bottom - y,
            },
        ))
    }
    async fn execute(&self, tool: Tool, emit: &Sink, out: &mut Output, run: &Run) -> Result<()> {
        let engine = self.engine;
        let id = self.id.to_string();
        let mut edit = None;
        out.content = match tool {
            Tool::ReadPages { from, to } => {
                let mut text = String::new();
                for page in from..=to {
                    let part = self.page(page).await?;
                    let left = 60000 - text.chars().count();
                    text.extend(part.chars().take(left));
                    if part.chars().count() >= left {
                        break;
                    }
                }
                text
            }
            Tool::SearchDocument {
                query,
                match_case,
                whole_word,
            } => {
                let mut hits = vec![];
                for page in 1..=self.info.pages {
                    let found = engine
                        .background_search(
                            id.clone(),
                            page - 1,
                            query.clone(),
                            SearchOptions {
                                match_case,
                                whole_word,
                            },
                        )
                        .await?;
                    hits.extend(
                        found
                            .into_iter()
                            .take(50 - hits.len())
                            .map(|hit| json!({"page":page,"snippet":hit.snippet})),
                    );
                    if hits.len() == 50 {
                        break;
                    }
                }
                json!(hits).to_string()
            }
            Tool::GetOutline {} => self.outline().await?,
            Tool::ListAnnotations { page } => {
                json!(engine.list_annotations(id, page - 1).await?).to_string()
            }
            Tool::ListFormFields { page } => {
                let mut fields = vec![];
                for n in page.unwrap_or(1)..=page.unwrap_or(self.info.pages) {
                    let items = engine.background_fields(id.clone(), n - 1).await?;
                    if !items.is_empty() {
                        fields.push(json!({"page":n,"fields":items}))
                    }
                }
                json!(fields).to_string()
            }
            Tool::ViewPage { page } => {
                let pixels = engine.page_preview(id, page - 1).await?;
                out.png = Some(
                    tokio::task::spawn_blocking(move || {
                        let mut data = vec![];
                        let mut enc =
                            png::Encoder::new(&mut data, pixels.width as u32, pixels.height as u32);
                        enc.set_color(png::ColorType::Rgba);
                        enc.set_compression(png::Compression::Fastest);
                        enc.write_header()
                            .map_err(AppError::internal)?
                            .write_image_data(&pixels.rgba)
                            .map_err(AppError::internal)?;
                        Ok::<_, AppError>(STANDARD.encode(data))
                    })
                    .await
                    .map_err(AppError::internal)??,
                );
                format!("Image of page {page}")
            }
            Tool::AddHighlight {
                page,
                quote,
                occurrence,
                color,
                note,
            } => {
                let (quads, rect) = self.anchor(page, quote, occurrence.unwrap_or(1)).await?;
                edit = Some(
                    engine
                        .create_annotation_at(
                            id,
                            page - 1,
                            NewAnnotation {
                                subtype: "Highlight".into(),
                                props: AnnotationPatch {
                                    rect: Some(rect),
                                    quads: Some(quads),
                                    color: Some(color.unwrap_or([255, 235, 0])),
                                    contents: note,
                                    ..Default::default()
                                },
                            },
                            Some(self.info.revision),
                        )
                        .await?,
                );
                "Added highlight".into()
            }
            Tool::AddComment {
                page,
                text,
                anchor_quote,
            } => {
                let (x, y) = if let Some(q) = anchor_quote {
                    let (_, r) = self.anchor(page, q, 1).await?;
                    ((r.x - 22.).max(0.), r.y.max(0.))
                } else {
                    (8., 8.)
                };
                edit = Some(
                    engine
                        .create_annotation_at(
                            id,
                            page - 1,
                            NewAnnotation {
                                subtype: "Text".into(),
                                props: AnnotationPatch {
                                    rect: Some(Rect {
                                        x,
                                        y,
                                        width: 20.,
                                        height: 20.,
                                    }),
                                    contents: Some(text),
                                    ..Default::default()
                                },
                            },
                            Some(self.info.revision),
                        )
                        .await?,
                );
                "Added comment".into()
            }
            Tool::FillFormField { field_id, value } => {
                for page in 0..self.info.pages {
                    if *run.cancel.borrow() {
                        return Err(cancelled());
                    }
                    if engine
                        .background_fields(id.clone(), page)
                        .await?
                        .iter()
                        .any(|f| f.id == field_id)
                    {
                        edit = Some(
                            engine
                                .set_form_value_at(
                                    id,
                                    page,
                                    field_id,
                                    value,
                                    Some(self.info.revision),
                                )
                                .await?,
                        );
                        break;
                    }
                }
                if edit.is_none() {
                    return Err(AppError::new(ErrorCode::InvalidEdit, "Field not found."));
                }
                "Updated field".into()
            }
        };
        if let Some(result) = edit {
            emit(Event::Edit {
                result: Box::new(result),
            })
        }
        Ok(())
    }
}

pub async fn run(
    run: &Run,
    call: Call,
    tools: &Value,
    doc: Option<&Document<'_>>,
    emit: &Sink,
) -> Result<Output> {
    let mut out = Output {
        id: call.id.clone(),
        error: true,
        content: String::new(),
        png: None,
    };
    let description;
    if let Some(doc) = doc
        && !doc.info.extract
    {
        out.content = "restricted".into();
        description = out.content.clone()
    } else if let Some(doc) = doc
        && let Some((tool, input)) = Tool::parse(&call, tools, doc.info.pages)
    {
        let effect = tool.effect();
        description = effect
            .clone()
            .unwrap_or_else(|| call.name.replace('_', " "));
        let approval = if effect.is_some() {
            Some(run.wait_for(&call.id)?)
        } else {
            None
        };
        emit(Event::ToolCall {
            call_id: call.id.clone(),
            name: call.name,
            input,
            status: if approval.is_some() {
                "awaitingApproval"
            } else {
                "running"
            },
            description: description.clone(),
        });
        // Cancellation can drop all read futures. Once an approved edit enters
        // the engine queue, always deliver its invalidation before finishing.
        let result = if let Some(approval) = approval {
            if run
                .interruptible(async { approval.await.map_err(|_| cancelled()) })
                .await?
            {
                doc.execute(tool, emit, &mut out, run).await.map(|_| false)
            } else {
                out.content = "The user declined this action.".into();
                Ok(true)
            }
        } else {
            run.interruptible(doc.execute(tool, emit, &mut out, run))
                .await
                .map(|_| false)
        };
        match result {
            Ok(declined) => out.error = declined,
            Err(e) if e.code == ErrorCode::Cancelled => return Err(e),
            Err(e) => out.content = json!(e).to_string(),
        }
    } else {
        out.content = json!({"INVALID_JSON":call.raw}).to_string();
        description = "Invalid tool input".into();
    }
    emit(Event::ToolResult {
        call_id: call.id,
        ok: !out.error,
        summary: if out.error && !out.content.contains("INVALID_JSON") {
            out.content.clone()
        } else {
            description
        },
    });
    Ok(out)
}
