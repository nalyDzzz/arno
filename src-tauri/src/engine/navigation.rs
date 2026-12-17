// SPDX-License-Identifier: GPL-3.0-or-later
use super::Rect;
use crate::error::AppError;
use pdfium_render::prelude::*;
use serde::Serialize;
use std::collections::HashSet;

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Destination {
    pub page_index: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub x: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub y: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub zoom: Option<f32>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutlineItem {
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dest: Option<Destination>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
    pub children: Vec<OutlineItem>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageLink {
    pub rect: Rect,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dest: Option<Destination>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
}

fn destination(doc: &super::document::Document, dest: PdfDestination<'_>) -> Option<Destination> {
    use PdfDestinationViewSettings::*;
    let index = dest.page_index().ok()?;
    if !(0..doc.pdf.pages().len()).contains(&index) {
        return None;
    }
    let mut result = Destination {
        page_index: index as u32,
        x: None,
        y: None,
        zoom: None,
    };
    let settings = dest.view_settings().unwrap_or(Unknown);
    let (x, y) = match settings {
        SpecificCoordinatesAndZoom(x, y, zoom) => {
            result.zoom = zoom.filter(|v| *v > 0.);
            (x, y)
        }
        FitPageHorizontallyToWindow(y) | FitBoundsHorizontallyToWindow(y) => (None, y),
        FitPageVerticallyToWindow(x) | FitBoundsVerticallyToWindow(x) => (x, None),
        FitPageToRectangle(bounds) => (Some(bounds.left()), Some(bounds.top())),
        _ => return Some(result),
    };
    if (x.is_some() || y.is_some())
        && let Some(display) = doc.target_display(index as u32)
    {
        (result.x, result.y) = if let FitPageToRectangle(bounds) = settings {
            let rect = display.rect(bounds);
            (Some(rect.x), Some(rect.y))
        } else {
            display.position(x, y)
        };
    }
    Some(result)
}

fn allowed_uri(uri: &str) -> bool {
    !uri.contains('\\')
        && !uri.chars().any(char::is_control)
        && tauri::Url::parse(uri)
            .is_ok_and(|url| matches!(url.scheme(), "http" | "https" | "mailto"))
}

// Expose only local jumps and URI data. Never execute a document action.
fn target(
    doc: &super::document::Document,
    direct: Option<PdfDestination<'_>>,
    action: Option<PdfAction<'_>>,
) -> (Option<Destination>, Option<String>) {
    if let Some(dest) = direct {
        return (destination(doc, dest), None);
    }
    match action {
        Some(PdfAction::Uri(action)) => (None, action.uri().ok().filter(|uri| allowed_uri(uri))),
        Some(PdfAction::LocalDestination(action)) => (
            action.destination().ok().and_then(|d| destination(doc, d)),
            None,
        ),
        _ => (None, None),
    }
}

pub(super) fn outline(doc: &super::document::Document) -> Vec<OutlineItem> {
    fn siblings<'a>(
        doc: &super::document::Document,
        mut next: Option<PdfBookmark<'a>>,
        visited: &mut HashSet<PdfBookmark<'a>>,
        depth: usize,
    ) -> Vec<OutlineItem> {
        let mut items = Vec::new();
        // Guard against cycles and excessive recursion in untrusted outlines.
        while let Some(bookmark) = next {
            if depth >= 64 || !visited.insert(bookmark.clone()) {
                break;
            }
            let (dest, uri) = target(doc, bookmark.destination(), bookmark.action());
            items.push(OutlineItem {
                title: bookmark.title().unwrap_or_default(),
                dest,
                uri,
                children: siblings(doc, bookmark.first_child(), visited, depth + 1),
            });
            next = bookmark.next_sibling();
        }
        items
    }
    siblings(doc, doc.pdf.bookmarks().root(), &mut HashSet::new(), 0)
}

pub(super) fn links(
    doc: &super::document::Document,
    index: u32,
) -> Result<Vec<PageLink>, AppError> {
    let page = doc.page(index)?;
    let display = doc.display(index, &page)?;
    Ok(page
        .links()
        .iter()
        .filter_map(|link| {
            let rect = display.rect(link.rect().ok()?);
            let (dest, uri) = target(doc, link.destination(), link.action());
            (dest.is_some() || uri.is_some()).then_some(PageLink { rect, dest, uri })
        })
        .collect())
}
