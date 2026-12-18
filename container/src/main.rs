//! ClashKing AI Rust ONNX Runtime HTTP inference container for Cloudflare Containers.
//!
//! Endpoints:
//!   GET  /health — readiness, model filenames, thread config
//!   POST /parse  — parse one screenshot (`image_base64`) or multi-frame sequence (`images_base64`)

mod geometry;
mod layout_solver;
mod pipeline;
mod schema;
mod stitch;
mod video;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use axum::{
    extract::{DefaultBodyLimit, State},
    http::StatusCode,
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use image::RgbImage;
use serde::{Deserialize, Serialize};
use tracing::info;

use crate::layout_solver::round_n;
use crate::pipeline::{ParseOptions, ParseResult, ParserPipeline};
use crate::video::{fuse_multi_frame, sample_video_frames};

const MAX_BODY_BYTES: usize = 128 * 1024 * 1024;
const MAX_MULTI_FRAMES: usize = 16;

struct AppState {
    pipeline: Mutex<ParserPipeline>,
    detector_file: String,
    intra_threads: usize,
    load_ms: f64,
    temporal_video: bool,
}

#[derive(Deserialize)]
struct ParseRequest {
    image_base64: Option<String>,
    images_base64: Option<Vec<String>>,
    video_base64: Option<String>,
    #[serde(default)]
    video_frames: bool,
    #[serde(default)]
    include_source_image: bool,
    #[serde(default = "default_max_seconds")]
    max_seconds: f64,
    #[serde(default = "default_num_frames")]
    num_frames: usize,
    #[serde(default = "default_video_ext")]
    video_ext: String,
    #[serde(default = "default_score_threshold")]
    score_threshold: f64,
    #[serde(default = "default_wall_threshold")]
    wall_occluded_threshold: f64,
    #[serde(default = "default_supercharge_threshold")]
    supercharge_threshold: f64,
    #[serde(default = "default_multi_tile")]
    multi_tile: bool,
}

fn default_max_seconds() -> f64 {
    15.0
}
fn default_num_frames() -> usize {
    12
}
fn default_video_ext() -> String {
    "mp4".to_string()
}
fn default_score_threshold() -> f64 {
    0.35
}
fn default_wall_threshold() -> f64 {
    0.55
}
fn default_supercharge_threshold() -> f64 {
    0.65
}
fn default_multi_tile() -> bool {
    true
}

#[derive(Serialize)]
struct ParseResponse {
    mode: &'static str,
    result: ParseResult,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_jpeg_base64: Option<String>,
    handler_total_ms: f64,
}

#[derive(Serialize)]
struct ErrorBody {
    error: String,
}

fn decode_base64_bytes(raw_str: &str) -> Result<Vec<u8>, String> {
    let trimmed = raw_str.trim();
    let payload = if trimmed.starts_with("data:") {
        match trimmed.find(',') {
            Some(pos) => &trimmed[pos + 1..],
            None => return Err("Malformed data URI".to_string()),
        }
    } else {
        trimmed
    };
    BASE64
        .decode(payload)
        .map_err(|_| "Invalid base64 payload".to_string())
}

fn decode_base64_image(raw_str: &str) -> Result<RgbImage, String> {
    let bytes = decode_base64_bytes(raw_str)?;
    let dyn_img = image::load_from_memory(&bytes)
        .map_err(|_| "Unsupported or corrupted image bytes".to_string())?;
    Ok(dyn_img.to_rgb8())
}

async fn health(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(serde_json::json!({
        "ok": true,
        "runtime": "rust-ort",
        "execution_provider": if cfg!(feature = "cuda") { "cuda" } else { "cpu" },
        "detector_model": state.detector_file,
        "intra_threads": state.intra_threads,
        "startup_load_ms": state.load_ms,
    }))
}

async fn parse_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ParseRequest>,
) -> impl IntoResponse {
    let t_req = Instant::now();
    let has_single = req.image_base64.as_ref().is_some_and(|s| !s.is_empty());
    let has_multi = req.images_base64.as_ref().is_some_and(|v| !v.is_empty());
    let has_video = req.video_base64.as_ref().is_some_and(|s| !s.is_empty());

    let source_count = (has_single as u8) + (has_multi as u8) + (has_video as u8);
    if source_count != 1 {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!(ErrorBody {
                error: "Provide exactly one of image_base64, images_base64, or video_base64"
                    .to_string()
            })),
        );
    }

    let opts = ParseOptions {
        score_threshold: req.score_threshold.clamp(0.05, 0.99),
        wall_occluded_threshold: req.wall_occluded_threshold.clamp(0.05, 0.99),
        supercharge_threshold: req.supercharge_threshold.clamp(0.05, 0.99),
        multi_tile: req.multi_tile,
        ..ParseOptions::default()
    };

    let include_source = req.include_source_image;
    // Studio requests a matching preview. Existing parse clients keep their
    // reference-frame coordinates unless they explicitly opt into the panorama.
    let temporal_video = state.temporal_video && (has_video || req.video_frames);
    let allow_stitch = req.video_frames && include_source && !temporal_video;
    if has_video {
        let video_bytes = match decode_base64_bytes(&req.video_base64.unwrap()) {
            Ok(b) => b,
            Err(msg) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!(ErrorBody { error: msg })),
                );
            }
        };
        let ext = req.video_ext;
        let max_s = req.max_seconds;
        let num_f = req.num_frames;
        let state_cl = state.clone();
        let res = tokio::task::spawn_blocking(move || {
            let (frames, vmeta) = sample_video_frames(&video_bytes, &ext, max_s, num_f)?;
            let mut pipe = state_cl.pipeline.lock().unwrap();
            fuse_multi_frame(&mut pipe, &frames, opts, Some(vmeta), allow_stitch, include_source, temporal_video)
        })
        .await;

        match res {
            Ok(Ok((parsed, source_jpeg_base64))) => (
                StatusCode::OK,
                Json(serde_json::json!(ParseResponse {
                    mode: "video",
                    result: parsed,
                    source_jpeg_base64,
                    handler_total_ms: round_n(t_req.elapsed().as_secs_f64() * 1000.0, 1),
                })),
            ),
            Ok(Err(e)) => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!(ErrorBody {
                    error: format!("Video parse failed: {e}")
                })),
            ),
            Err(e) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!(ErrorBody {
                    error: format!("Worker task failed: {e}")
                })),
            ),
        }
    } else if has_multi {
        let items = req.images_base64.unwrap();
        if items.len() < 2 || items.len() > MAX_MULTI_FRAMES {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!(ErrorBody {
                    error: format!("images_base64 must contain 2 to {MAX_MULTI_FRAMES} frames")
                })),
            );
        }
        let mut frames = Vec::with_capacity(items.len());
        for s in &items {
            match decode_base64_image(s) {
                Ok(im) => frames.push(im),
                Err(msg) => {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(serde_json::json!(ErrorBody { error: msg })),
                    );
                }
            }
        }
        let state_cl = state.clone();
        let res = tokio::task::spawn_blocking(move || {
            let mut pipe = state_cl.pipeline.lock().unwrap();
            fuse_multi_frame(&mut pipe, &frames, opts, None, allow_stitch, include_source, temporal_video)
        })
        .await;

        match res {
            Ok(Ok((parsed, source_jpeg_base64))) => (
                StatusCode::OK,
                Json(serde_json::json!(ParseResponse {
                    mode: "video",
                    result: parsed,
                    source_jpeg_base64,
                    handler_total_ms: round_n(t_req.elapsed().as_secs_f64() * 1000.0, 1),
                })),
            ),
            Ok(Err(e)) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!(ErrorBody {
                    error: format!("Inference failed: {e}")
                })),
            ),
            Err(e) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!(ErrorBody {
                    error: format!("Worker task failed: {e}")
                })),
            ),
        }
    } else {
        let b64 = req.image_base64.unwrap();
        let img = match decode_base64_image(&b64) {
            Ok(im) => im,
            Err(msg) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!(ErrorBody { error: msg })),
                );
            }
        };
        let state_cl = state.clone();
        let res = tokio::task::spawn_blocking(move || {
            let mut pipe = state_cl.pipeline.lock().unwrap();
            pipe.predict_with_cache(&img, opts).map(|(r, _)| r)
        })
        .await;

        match res {
            Ok(Ok(parsed)) => (
                StatusCode::OK,
                Json(serde_json::json!(ParseResponse {
                    mode: "image",
                    result: parsed,
                    source_jpeg_base64: None,
                    handler_total_ms: round_n(t_req.elapsed().as_secs_f64() * 1000.0, 1),
                })),
            ),
            Ok(Err(e)) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!(ErrorBody {
                    error: format!("Inference failed: {e}")
                })),
            ),
            Err(e) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!(ErrorBody {
                    error: format!("Worker task failed: {e}")
                })),
            ),
        }
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            std::env::var("RUST_LOG").unwrap_or_else(|_| "clashking_parser=info".to_string()),
        )
        .init();

    let models_dir = PathBuf::from(
        std::env::var("MODELS_DIR").unwrap_or_else(|_| "/app/onnx_models".to_string()),
    );
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(8080);
    let intra_threads: usize = std::env::var("ORT_INTRA_THREADS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or_else(|| {
            std::thread::available_parallelism()
                .map(|n| n.get().min(4))
                .unwrap_or(4)
        });

    let t0 = Instant::now();
    info!(
        models_dir = %models_dir.display(),
        intra_threads,
        "Loading ONNX models..."
    );
    let pipeline = ParserPipeline::load(&models_dir, intra_threads)?;
    let detector_file = pipeline.detector_file.clone();
    let load_ms = round_n(t0.elapsed().as_secs_f64() * 1000.0, 1);
    info!(detector = %detector_file, load_ms, "Models loaded and ready");

    let state = Arc::new(AppState {
        pipeline: Mutex::new(pipeline),
        detector_file,
        intra_threads,
        load_ms,
        temporal_video: std::env::var("PARSER_VIDEO_FUSION").as_deref() == Ok("temporal_median"),
    });

    let app = Router::new()
        .route("/health", get(health))
        .route("/parse", post(parse_handler))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .with_state(state);

    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    info!(%addr, "Listening for parser requests");
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app).await?;
    Ok(())
}
