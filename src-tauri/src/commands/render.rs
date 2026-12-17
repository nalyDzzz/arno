// SPDX-License-Identifier: GPL-3.0-or-later
use recto::{
    engine::{Engine, Pixels, RenderRequest, Tile, View},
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
    #[serde(default)]
    view: View,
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
        view: query.view,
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
        let result = serve(&engine, &request).await;
        responder.respond(result.unwrap_or_else(failure));
    });
}

async fn serve(engine: &Engine, request: &Request<Vec<u8>>) -> Result<Response<Vec<u8>>, AppError> {
    let job = parse(request)?;
    let pixels = engine.render(job).await?;
    #[cfg(feature = "transport-bench")]
    if request
        .headers()
        .get("Accept")
        .is_some_and(|v| v == "application/octet-stream")
    {
        return Ok(super::benchmark::raw(pixels));
    }
    // Encoding neither touches PDFium nor occupies an async runtime worker.
    tauri::async_runtime::spawn_blocking(move || encode(pixels))
        .await
        .map_err(AppError::internal)?
}

pub(super) fn response() -> tauri::http::response::Builder {
    let origin = if tauri::is_dev() {
        "http://localhost:1420"
    } else {
        "http://tauri.localhost"
    };
    Response::builder()
        .header("Access-Control-Allow-Origin", origin)
        .header("Cache-Control", "no-store")
}

fn png(pixels: &Pixels) -> Result<Vec<u8>, png::EncodingError> {
    let mut bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut bytes, pixels.width as u32, pixels.height as u32);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fastest);
        let mut writer = encoder.write_header()?;
        writer.write_image_data(&pixels.rgba)?;
        writer.finish()?;
    }
    Ok(bytes)
}

fn encode(pixels: Pixels) -> Result<Response<Vec<u8>>, AppError> {
    #[cfg(feature = "transport-bench")]
    let start = std::time::Instant::now();
    let bytes = png(&pixels).map_err(AppError::internal)?;
    let builder = response().header("Content-Type", "image/png");
    #[cfg(feature = "transport-bench")]
    let builder = super::benchmark::timings(builder, pixels.elapsed, start.elapsed(), bytes.len());
    Ok(builder.body(bytes).unwrap())
}

fn failure(error: AppError) -> Response<Vec<u8>> {
    let status = match error.code {
        ErrorCode::Cancelled => 409,
        ErrorCode::DocNotFound | ErrorCode::PageOutOfRange => 404,
        ErrorCode::Internal => 500,
        ErrorCode::EngineUnavailable => 503,
        ErrorCode::BrokenPage => 422,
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

    #[test]
    fn error_status_and_body_are_stable() {
        for (code, status) in [
            (ErrorCode::Unsupported, 400),
            (ErrorCode::Cancelled, 409),
            (ErrorCode::DocNotFound, 404),
            (ErrorCode::PageOutOfRange, 404),
            (ErrorCode::BrokenPage, 422),
            (ErrorCode::Internal, 500),
            (ErrorCode::EngineUnavailable, 503),
        ] {
            let response = failure(AppError::new(code, "message"));
            assert_eq!(response.status(), status);
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(response.body()).unwrap(),
                serde_json::json!({"code":code,"message":"message"})
            );
        }
    }

    #[test]
    fn encodes_rgba_as_png() {
        let pixels = Pixels {
            width: 2,
            height: 1,
            rgba: vec![255, 0, 0, 255, 0, 0, 255, 255],
            #[cfg(feature = "transport-bench")]
            elapsed: std::time::Duration::ZERO,
        };
        let bytes = png(&pixels).unwrap();
        let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes))
            .read_info()
            .unwrap();
        let mut decoded = [0; 8];
        let frame = decoder.next_frame(&mut decoded).unwrap();
        assert_eq!((frame.width, frame.height), (2, 1));
        assert_eq!(pixels.rgba, decoded);
    }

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
        assert_eq!(page.view, View::Main);
        assert_eq!(
            parse(&request("/render/15/0?scale=2&gen=1&view=thumbs"))
                .unwrap()
                .view,
            View::Thumbs
        );
        let tile = parse(&request("/render/15/0?gen=5&scale=3&x=1&y=2&w=3&h=4"))
            .unwrap()
            .tile
            .unwrap();
        assert_eq!((tile.x, tile.y, tile.width, tile.height), (1, 2, 3, 4));
    }

    #[test]
    fn malformed_requests_and_stable_errors() {
        for path in [
            "/render/1/0?scale=1&gen=2&view=other",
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
