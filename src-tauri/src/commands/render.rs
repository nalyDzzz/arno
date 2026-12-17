// SPDX-License-Identifier: GPL-3.0-or-later
use recto::{
    engine::{Engine, Pixels, Priority, RenderRequest, Tile},
    error::{AppError, ErrorCode},
};
use serde::Deserialize;
use tauri::{
    Manager, UriSchemeContext, UriSchemeResponder, Wry,
    http::{Method, Request, Response},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Query {
    scale: f64,
    #[serde(rename = "gen")]
    generation: u64,
    x: Option<i32>,
    y: Option<i32>,
    w: Option<i32>,
    h: Option<i32>,
}

fn parse(request: &Request<Vec<u8>>) -> Result<RenderRequest, AppError> {
    let invalid = || AppError::new(ErrorCode::Unsupported, "Invalid render request");
    let uri = request.uri();
    if request.method() != Method::GET {
        return Err(invalid());
    }
    let (id, index) = uri
        .path()
        .strip_prefix("/render/")
        .and_then(|path| path.split_once('/'))
        .ok_or_else(invalid)?;
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
        return Err(invalid());
    }
    let query: Query =
        serde_urlencoded::from_str(uri.query().ok_or_else(invalid)?).map_err(|_| invalid())?;
    if !query.scale.is_finite() || query.scale <= 0. {
        return Err(invalid());
    }
    let tile = match (query.x, query.y, query.w, query.h) {
        (None, None, None, None) => None,
        (Some(x), Some(y), Some(width), Some(height))
            if x >= 0 && y >= 0 && width > 0 && height > 0 =>
        {
            Some(Tile {
                x,
                y,
                width,
                height,
            })
        }
        _ => return Err(invalid()),
    };
    Ok(RenderRequest {
        doc_id: id.to_owned(),
        page_index: index.parse().map_err(|_| invalid())?,
        scale: query.scale,
        generation: query.generation,
        tile,
    })
}

pub fn handle(
    context: UriSchemeContext<'_, Wry>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let engine = context.app_handle().state::<Engine>().inner().clone();
    tauri::async_runtime::spawn(async move {
        let response = match render(&engine, &request).await {
            Ok(pixels) => success(pixels),
            Err(error) => failure(error),
        };
        responder.respond(response);
    });
}

async fn render(engine: &Engine, request: &Request<Vec<u8>>) -> Result<Pixels, AppError> {
    let job = parse(request)?;
    let priority = if job.scale <= 0.35 {
        Priority::Background
    } else {
        Priority::Interactive
    };
    engine.render(job, priority).await
}

fn response() -> tauri::http::response::Builder {
    let origin = if tauri::is_dev() {
        "http://localhost:1420"
    } else {
        "http://tauri.localhost"
    };
    Response::builder()
        .header("Access-Control-Allow-Origin", origin)
        .header("Access-Control-Expose-Headers", "X-Width, X-Height")
        .header("Cache-Control", "no-store")
}

fn success(pixels: Pixels) -> Response<Vec<u8>> {
    response()
        .header("Content-Type", "application/octet-stream")
        .header("X-Width", pixels.width)
        .header("X-Height", pixels.height)
        .body(pixels.rgba)
        .unwrap()
}

fn failure(error: AppError) -> Response<Vec<u8>> {
    let status = match error.code {
        ErrorCode::Cancelled => 409,
        ErrorCode::DocNotFound | ErrorCode::PageOutOfRange => 404,
        ErrorCode::Internal => 500,
        _ => 400,
    };
    response()
        .status(status)
        .header("Content-Type", "application/json")
        .body(serde_json::to_vec(&error).unwrap())
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(path: &str) -> Request<Vec<u8>> {
        Request::get(format!("recto://localhost{path}"))
            .body(vec![])
            .unwrap()
    }

    #[test]
    fn whole_page_and_optional_device_rect() {
        let page = parse(&request("/render/15/0?scale=1.25&gen=4")).unwrap();
        assert_eq!(
            (
                page.doc_id.as_str(),
                page.page_index,
                page.scale,
                page.generation
            ),
            ("15", 0, 1.25, 4)
        );
        assert!(page.tile.is_none());
        let tile = parse(&request("/render/15/0?gen=5&scale=3&x=1&y=2&w=3&h=4"))
            .unwrap()
            .tile
            .unwrap();
        assert_eq!((tile.x, tile.y, tile.width, tile.height), (1, 2, 3, 4));
    }

    #[test]
    fn malformed_requests_and_stable_errors() {
        for path in [
            "/render/1/0?scale=1",
            "/render/1/0?scale=0&gen=1",
            "/render/1/2?gen=1&scale=NaN",
            "/render/1/2?gen=1&scale=1&x=2",
            "/render/1/-1?gen=2&scale=1",
            "/render/1/2?gen=1&gen=2&scale=2",
        ] {
            assert_eq!(
                parse(&request(path)).unwrap_err().code,
                ErrorCode::Unsupported
            );
        }
        let result = failure(AppError::missing_document());
        assert_eq!(result.status(), 404);
        let json: serde_json::Value = serde_json::from_slice(result.body()).unwrap();
        assert_eq!(json["code"], "docNotFound");
        assert!(json["message"].is_string());
    }
}
