// SPDX-License-Identifier: GPL-3.0-or-later
use super::{Rect, geometry::Display};
use crate::error::AppError;
use pdfium_render::prelude::*;
use serde::Serialize;
use std::collections::HashSet;

#[derive(Debug, Serialize)]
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

#[derive(Debug, Serialize)]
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

fn destination(doc: &PdfDocument<'_>, dest: PdfDestination<'_>) -> Option<Destination> {
    use PdfDestinationViewSettings::*;
    let index = dest.page_index().ok()?;
    if !(0..doc.pages().len()).contains(&index) {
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
    if let Ok(page) = doc.pages().get(index)
        && let Ok(display) = Display::new(&page)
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

// Expose only local jumps and URI data. Never execute a document action.
fn target(
    doc: &PdfDocument<'_>,
    direct: Option<PdfDestination<'_>>,
    action: Option<PdfAction<'_>>,
) -> (Option<Destination>, Option<String>) {
    if let Some(dest) = direct {
        return (destination(doc, dest), None);
    }
    match action {
        Some(PdfAction::Uri(action)) => (None, action.uri().ok()),
        Some(PdfAction::LocalDestination(action)) => (
            action.destination().ok().and_then(|d| destination(doc, d)),
            None,
        ),
        _ => (None, None),
    }
}

pub(super) fn outline(doc: &PdfDocument<'_>) -> Vec<OutlineItem> {
    fn siblings<'a>(
        doc: &PdfDocument<'_>,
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
    siblings(doc, doc.bookmarks().root(), &mut HashSet::new(), 0)
}

pub(super) fn links(doc: &PdfDocument<'_>, index: u32) -> Result<Vec<PageLink>, AppError> {
    let page = super::document::page(doc, index)?;
    let display = Display::new(&page)?;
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
