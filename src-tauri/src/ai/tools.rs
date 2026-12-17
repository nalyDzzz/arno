// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;
use crate::engine::{
    Anchor, AnnotationPatch, FormField, NewAnnotation, Rect, SearchOptions, Snapshot,
};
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
}

#[derive(Clone, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Target {
    Highlight {
        page: u32,
        anchor: Anchor,
        color: [u8; 3],
        note: Option<String>,
    },
    Comment {
        page: u32,
        anchor: Option<Anchor>,
        rect: Rect,
        text: String,
    },
    Form {
        page: u32,
        field: FormField,
        new_value: String,
    },
}

fn visible(s: &str) -> String {
    let mut result = String::from("\"");
    for c in s.chars() {
        if c.is_control()
            || matches!(c,'\u{ad}'|'\u{34f}'|'\u{61c}'|'\u{180e}'|'\u{200b}'..='\u{200f}'|'\u{2028}'..='\u{202e}'|'\u{2060}'..='\u{206f}'|'\u{feff}')
        {
            result.extend(c.escape_unicode());
        } else {
            if matches!(c, '"' | '\\') {
                result.push('\\');
            }
            result.push(c);
        }
    }
    result.push('"');
    result
}
impl Target {
    fn description(&self) -> String {
        let location = |a: &Anchor| {
            format!(
                "{} (occurrence {}, context {})",
                visible(&a.quote),
                a.occurrence,
                visible(&a.context)
            )
        };
        match self {
            Self::Highlight {
                page,
                anchor,
                color,
                note,
            } => format!(
                "Highlight {} on page {page}, RGB {color:?}, note {}",
                location(anchor),
                note.as_deref()
                    .map(visible)
                    .unwrap_or_else(|| "none".into())
            ),
            Self::Comment {
                page, anchor, text, ..
            } => format!(
                "Comment {} on page {page} at {}",
                visible(text),
                anchor
                    .as_ref()
                    .map(location)
                    .unwrap_or_else(|| "top left".into())
            ),
            Self::Form {
                page,
                field,
                new_value,
            } => format!(
                "Set {:?} field {} on page {page} from {} to {}",
                field.kind,
                visible(&field.name),
                visible(&field.value),
                visible(new_value)
            ),
        }
    }
    async fn apply(self, doc: &Document<'_>, emit: &Sink) -> Result<String> {
        let id = doc.id.to_owned();
        let rev = doc.info.revision;
        let (result, summary) = match self {
            Self::Form {
                page,
                field,
                new_value,
            } => (
                doc.engine
                    .set_form_value_at(
                        id,
                        page - 1,
                        field.id.clone(),
                        new_value,
                        Some((rev, field)),
                    )
                    .await?,
                "Updated field",
            ),
            Self::Highlight {
                page,
                anchor,
                color,
                note,
            } => {
                let props = AnnotationPatch {
                    rect: Some(bounds(&anchor)),
                    quads: Some(anchor.quads.clone()),
                    color: Some(color),
                    contents: note,
                    ..Default::default()
                };
                (
                    doc.engine
                        .create_annotation_at(
                            id,
                            page - 1,
                            NewAnnotation {
                                role: None,
                                subtype: "Highlight".into(),
                                props,
                            },
                            Some((rev, Some(anchor))),
                        )
                        .await?,
                    "Added highlight",
                )
            }
            Self::Comment {
                page,
                anchor,
                rect,
                text,
            } => {
                let props = AnnotationPatch {
                    rect: Some(rect),
                    contents: Some(text),
                    ..Default::default()
                };
                (
                    doc.engine
                        .create_annotation_at(
                            id,
                            page - 1,
                            NewAnnotation {
                                role: None,
                                subtype: "Text".into(),
                                props,
                            },
                            Some((rev, anchor)),
                        )
                        .await?,
                    "Added comment",
                )
            }
        };
        emit(Event::Edit {
            result: Box::new(result),
        });
        Ok(summary.into())
    }
}

fn bounds(anchor: &Anchor) -> Rect {
    let (mut x, mut y, mut right, mut bottom) = (
        f32::INFINITY,
        f32::INFINITY,
        f32::NEG_INFINITY,
        f32::NEG_INFINITY,
    );
    for p in anchor.quads.iter().flatten() {
        x = x.min(p.x);
        y = y.min(p.y);
        right = right.max(p.x);
        bottom = bottom.max(p.y);
    }
    Rect {
        x,
        y,
        width: right - x,
        height: bottom - y,
    }
}

fn escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}
// Reserve room for a marker even when a page happens to end at the limit.
// Escaped content cannot contain a literal '>' except in the page tags.
fn append_page(text: &mut String, part: &str, more: bool) -> bool {
    const MARK: &str = "[truncated]";
    const END: &str = "</page>\n";
    let left = 60_000 - text.chars().count();
    if part.chars().count() + if more { MARK.len() } else { 0 } <= left {
        text.push_str(part);
        return true;
    }
    let room = left.saturating_sub(MARK.len() + END.len());
    let mut prefix: String = part
        .strip_suffix(END)
        .unwrap_or(part)
        .chars()
        .take(room)
        .collect();
    if prefix.contains('>') {
        if let Some(i) = prefix.rfind('&')
            && !prefix[i..].contains(';')
        {
            prefix.truncate(i);
        }
        text.push_str(&prefix);
        text.push_str(MARK);
        text.push_str(END);
    } else {
        text.push_str(MARK);
    }
    false
}
#[cfg(test)]
#[test]
fn page_truncation_keeps_tags_and_entities_intact() {
    let mut text = String::new();
    let part = format!("<page>{}</page>\n", "é&amp;".repeat(12000));
    assert!(!append_page(&mut text, &part, true));
    assert!(text.chars().count() <= 60_000 && text.ends_with("[truncated]</page>\n"));
    assert_eq!(text.matches('&').count(), text.matches(';').count());
    let mut text = "a".repeat(59989);
    assert!(!append_page(&mut text, &part, false));
    assert!(text.ends_with("[truncated]"));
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
    async fn resolve(&self, tool: &Tool) -> Result<Option<Target>> {
        let anchor = |page: u32, q: &String, n| {
            self.engine
                .quote_anchor(self.id.into(), page - 1, q.clone(), n)
        };
        Ok(Some(match tool {
            Tool::AddHighlight {
                page,
                quote,
                occurrence,
                color,
                note,
            } => Target::Highlight {
                page: *page,
                anchor: anchor(*page, quote, occurrence.unwrap_or(1)).await?,
                color: color.unwrap_or([255, 235, 0]),
                note: note.clone(),
            },
            Tool::AddComment {
                page,
                text,
                anchor_quote,
            } => {
                let anchor = match anchor_quote {
                    Some(q) => Some(anchor(*page, q, 1).await?),
                    None => None,
                };
                let (x, y) = anchor
                    .as_ref()
                    .map(|a| {
                        let r = bounds(a);
                        ((r.x - 22.).max(0.), r.y.max(0.))
                    })
                    .unwrap_or((8., 8.));
                Target::Comment {
                    page: *page,
                    anchor,
                    rect: Rect {
                        x,
                        y,
                        width: 20.,
                        height: 20.,
                    },
                    text: text.clone(),
                }
            }
            Tool::FillFormField { field_id, value } => {
                for page in 1..=self.info.pages {
                    if let Some(field) = self
                        .engine
                        .background_fields(self.id.into(), page - 1)
                        .await?
                        .into_iter()
                        .find(|f| f.id == *field_id)
                    {
                        return Ok(Some(Target::Form {
                            page,
                            field,
                            new_value: value.clone(),
                        }));
                    }
                }
                return Err(AppError::new(ErrorCode::InvalidEdit, "Field not found."));
            }
            _ => return Ok(None),
        }))
    }
    async fn read(&self, tool: Tool, out: &mut Output) -> Result<()> {
        let engine = self.engine;
        let id = self.id.to_string();
        out.content = match tool {
            Tool::ReadPages { from, to } => {
                let mut text = String::new();
                for page in from..=to {
                    let part = self.page(page).await?;
                    if !append_page(&mut text, &part, page < to) {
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
            _ => return Err(invalid()),
        };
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
        let resolved = run.interruptible(doc.resolve(&tool)).await;
        match resolved {
            Err(e) if e.code == ErrorCode::Cancelled => return Err(e),
            Err(e) => {
                description = "Invalid target".into();
                out.content = json!(e).to_string();
            }
            Ok(target) => {
                description = target
                    .as_ref()
                    .map(Target::description)
                    .unwrap_or_else(|| call.name.replace('_', " "));
                let approval = if target.is_some() {
                    Some(run.wait_for(&call.id)?)
                } else {
                    None
                };
                emit(Event::ToolCall {
                    call_id: call.id.clone(),
                    name: call.name,
                    input,
                    target: target.clone().map(Box::new),
                    status: if approval.is_some() {
                        "awaitingApproval"
                    } else {
                        "running"
                    },
                    description: description.clone(),
                });
                // Once approved, always deliver the edit invalidation.
                let result = if let (Some(target), Some(approval)) = (target, approval) {
                    if run
                        .interruptible(async { approval.await.map_err(|_| cancelled()) })
                        .await?
                    {
                        target.apply(doc, emit).await.map(|content| {
                            out.content = content;
                            false
                        })
                    } else {
                        out.content = "The user declined this action.".into();
                        Ok(true)
                    }
                } else {
                    run.interruptible(doc.read(tool, &mut out))
                        .await
                        .map(|_| false)
                };
                match result {
                    Ok(declined) => out.error = declined,
                    Err(e) if e.code == ErrorCode::Cancelled => return Err(e),
                    Err(e) => out.content = json!(e).to_string(),
                }
            }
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
